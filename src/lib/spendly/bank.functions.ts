import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

import type { BankAccountRow, BankTxnRow } from "./bank-shared";

const connectSchema = z.object({ mobileNumber: z.string().regex(/^[6-9]\d{9}$/) });
const idSchema = z.object({ accountId: z.string().uuid() });
const consentSchema = z.object({ consentId: z.string().uuid() });
const disconnectSchema = z.object({
  accountId: z.string().uuid(),
  keepTransactions: z.boolean().default(true),
});
const importSchema = z.object({
  accountId: z.string().uuid(),
  rows: z
    .array(
      z.object({
        amount: z.number().positive(),
        direction: z.enum(["debit", "credit"]),
        description: z.string().max(200),
        postedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        category: z.string().max(40),
      }),
    )
    .min(1)
    .max(1000),
});
const manualAccountSchema = z.object({
  bankName: z.string().min(2).max(80),
  maskedNumber: z.string().min(2).max(40),
  balance: z.number(),
  currency: z.string().min(1).max(6).default("INR"),
});

type AccountRecord = {
  id: string;
  provider: string;
  bank_name: string;
  masked_number: string;
  account_type: string;
  balance: number;
  currency: string;
  status: string;
  last_synced_at: string | null;
};

function toAccount(row: AccountRecord): BankAccountRow {
  return {
    id: row.id,
    provider: row.provider,
    bankName: row.bank_name,
    maskedNumber: row.masked_number,
    accountType: row.account_type,
    balance: Number(row.balance),
    currency: row.currency,
    status: row.status,
    lastSyncedAt: row.last_synced_at,
  };
}

const ACCOUNT_COLUMNS =
  "id, provider, bank_name, masked_number, account_type, balance, currency, status, last_synced_at";

export const listBankData = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const [{ data: accounts, error: accErr }, { data: txns, error: txErr }] = await Promise.all([
      supabase
        .from("bank_accounts")
        .select(ACCOUNT_COLUMNS)
        .eq("user_id", userId)
        .order("created_at"),
      supabase
        .from("bank_transactions")
        .select("id, account_id, amount, direction, description, posted_at, category, source")
        .eq("user_id", userId)
        .order("posted_at", { ascending: false })
        .limit(500),
    ]);
    if (accErr) throw accErr;
    if (txErr) throw txErr;
    const { readSetuCredentials } = await import("./bank.server");
    return {
      live: readSetuCredentials() !== null,
      accounts: ((accounts ?? []) as AccountRecord[]).map(toAccount),
      transactions: ((txns ?? []) as Array<Record<string, unknown>>).map((t): BankTxnRow => ({
        id: String(t["id"]),
        accountId: String(t["account_id"]),
        amount: Number(t["amount"]),
        direction: t["direction"] === "credit" ? "credit" : "debit",
        description: String(t["description"]),
        postedAt: String(t["posted_at"]),
        category: String(t["category"]),
        source: String(t["source"]),
      })),
    };
  });

export const connectBankAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => connectSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const { createSetuApi, extractSetuConsentStart, readSetuCredentials } =
      await import("./bank.server");
    const credentials = readSetuCredentials();
    if (!credentials) {
      throw new Error(
        "Setu is not configured yet. Add your Setu client ID, secret, and product ID in Project Settings → Secrets.",
      );
    }

    const { getRequest } = await import("@tanstack/react-start/server");
    const redirectUrl = new URL("/accounts", getRequest().url).toString();
    const api = createSetuApi(credentials);
    const response = await api.createConsent({ mobileNumber: data.mobileNumber, redirectUrl });
    const { consentId: setuConsentId, approvalUrl } = extractSetuConsentStart(response);
    if (!setuConsentId)
      throw new Error("Setu did not return a consent reference. Please try again.");

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: consent, error } = await supabaseAdmin
      .from("bank_consents")
      .insert({
        user_id: userId,
        provider: "setu",
        consent_handle: setuConsentId,
        status: "pending",
      })
      .select("id")
      .single();
    if (error) {
      try {
        await api.revokeConsent(setuConsentId);
      } catch {
        // Keep the database error as the user-facing failure.
      }
      throw error;
    }
    return { consentId: consent.id, approvalUrl };
  });

export const completeSetuConsent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => consentSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: savedConsent, error: consentErr } = await supabaseAdmin
      .from("bank_consents")
      .select("id, consent_handle")
      .eq("id", data.consentId)
      .eq("user_id", userId)
      .eq("provider", "setu")
      .maybeSingle();
    if (consentErr) throw consentErr;
    if (!savedConsent?.consent_handle) throw new Error("Setu consent request not found.");

    const {
      createSetuApi,
      decodeSetuAccountReference,
      encodeSetuAccountReference,
      extractSetuSessionId,
      linkedAccountsFromConsent,
      readSetuCredentials,
      setuConsentState,
      transactionsFromDataSession,
    } = await import("./bank.server");
    const credentials = readSetuCredentials();
    if (!credentials) throw new Error("Setu credentials are not configured.");
    const api = createSetuApi(credentials);
    const consent = await api.getConsent(savedConsent.consent_handle);
    const state = setuConsentState(consent);
    const savedStatus = state === "approved" ? "active" : state;
    const { error: updateConsentError } = await supabaseAdmin
      .from("bank_consents")
      .update({ status: savedStatus })
      .eq("id", savedConsent.id)
      .eq("user_id", userId);
    if (updateConsentError) throw updateConsentError;
    if (state !== "approved") {
      return { status: state, accountsAdded: 0, transactionsAdded: 0 };
    }

    const linked = linkedAccountsFromConsent(consent);
    const { data: existingAccounts, error: existingError } = await supabase
      .from("bank_accounts")
      .select("id, provider_account_ref")
      .eq("user_id", userId)
      .eq("provider", "setu");
    if (existingError) throw existingError;

    const accountsToSync: Array<{ id: string; linkRefNumber: string }> = [];
    for (const linkedAccount of linked) {
      const providerRef = encodeSetuAccountReference({
        consentId: savedConsent.consent_handle,
        linkRefNumber: linkedAccount.linkRefNumber,
      });
      const existing = (existingAccounts ?? []).find((account) => {
        const reference = account.provider_account_ref
          ? decodeSetuAccountReference(account.provider_account_ref)
          : null;
        return reference?.linkRefNumber === linkedAccount.linkRefNumber;
      });

      if (existing) {
        const { error } = await supabase
          .from("bank_accounts")
          .update({
            provider_account_ref: providerRef,
            bank_name: linkedAccount.bankName,
            masked_number: linkedAccount.maskedNumber,
            account_type: linkedAccount.accountType,
            status: "active",
          })
          .eq("id", existing.id)
          .eq("user_id", userId);
        if (error) throw error;
        accountsToSync.push({ id: existing.id, linkRefNumber: linkedAccount.linkRefNumber });
      } else {
        const { data: account, error } = await supabase
          .from("bank_accounts")
          .insert({
            user_id: userId,
            provider: "setu",
            provider_account_ref: providerRef,
            bank_name: linkedAccount.bankName,
            masked_number: linkedAccount.maskedNumber,
            account_type: linkedAccount.accountType,
            balance: 0,
            currency: "INR",
            status: "active",
          })
          .select("id")
          .single();
        if (error) throw error;
        accountsToSync.push({ id: account.id, linkRefNumber: linkedAccount.linkRefNumber });
      }
    }

    let transactionsAdded = 0;
    try {
      const sessionResponse = await api.createDataSession(savedConsent.consent_handle);
      const sessionId = extractSetuSessionId(sessionResponse);
      if (!sessionId) throw new Error("Setu did not return a data-session reference.");
      const session = await api.getDataSession(sessionId);
      const transactions = transactionsFromDataSession(session);
      for (const account of accountsToSync) {
        const accountTransactions = transactions.filter(
          (transaction) =>
            transaction.linkRefNumber === account.linkRefNumber ||
            (transaction.linkRefNumber === null && accountsToSync.length === 1),
        );
        if (accountTransactions.length > 0) {
          const { error } = await supabase.from("bank_transactions").upsert(
            accountTransactions.map((transaction) => ({
              user_id: userId,
              account_id: account.id,
              provider_txn_id: transaction.providerTxnId,
              amount: transaction.amount,
              direction: transaction.direction,
              description: transaction.description,
              posted_at: transaction.postedAt,
              category: transaction.category,
              source: "bank",
            })),
            { onConflict: "account_id,provider_txn_id", ignoreDuplicates: true },
          );
          if (error) throw error;
          transactionsAdded += accountTransactions.length;
        }
        const { error: syncError } = await supabase
          .from("bank_accounts")
          .update({ last_synced_at: new Date().toISOString() })
          .eq("id", account.id)
          .eq("user_id", userId);
        if (syncError) throw syncError;
      }
    } catch (syncError) {
      console.error("Setu initial transaction sync failed", syncError);
    }

    return { status: "approved" as const, accountsAdded: accountsToSync.length, transactionsAdded };
  });

export const addManualAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => manualAccountSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: row, error } = await supabase
      .from("bank_accounts")
      .insert({
        user_id: userId,
        provider: "manual",
        bank_name: data.bankName,
        masked_number: data.maskedNumber,
        balance: data.balance,
        currency: data.currency,
      })
      .select(ACCOUNT_COLUMNS)
      .single();
    if (error) throw error;
    return { account: toAccount(row as AccountRecord) };
  });

export const syncBankAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => idSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: account, error } = await supabase
      .from("bank_accounts")
      .select("id, provider, provider_account_ref, last_synced_at")
      .eq("id", data.accountId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (!account) throw new Error("Account not found.");
    if (account.provider === "manual") return { added: 0, manual: true };
    const ref = account.provider_account_ref;
    if (!ref) throw new Error("Reconnect this account through Setu to enable live syncing.");
    if (account.provider !== "setu") {
      throw new Error("This account is not linked to Setu. Reconnect it to enable live syncing.");
    }

    const {
      createSetuApi,
      decodeSetuAccountReference,
      extractSetuSessionId,
      readSetuCredentials,
      transactionsFromDataSession,
    } = await import("./bank.server");
    const credentials = readSetuCredentials();
    if (!credentials) throw new Error("Setu credentials are not configured.");
    const reference = decodeSetuAccountReference(ref);
    if (!reference.consentId)
      throw new Error("Reconnect this account through Setu to enable live syncing.");

    const api = createSetuApi(credentials);
    const sessionResponse = await api.createDataSession(reference.consentId);
    const sessionId = extractSetuSessionId(sessionResponse);
    if (!sessionId)
      throw new Error("Setu did not return a data-session reference. Please try again.");
    const session = await api.getDataSession(sessionId);
    const transactions = transactionsFromDataSession(session).filter(
      (transaction) => transaction.linkRefNumber === reference.linkRefNumber,
    );

    if (transactions.length > 0) {
      const { error: upErr } = await supabase.from("bank_transactions").upsert(
        transactions.map((transaction) => ({
          user_id: userId,
          account_id: data.accountId,
          provider_txn_id: transaction.providerTxnId,
          amount: transaction.amount,
          direction: transaction.direction,
          description: transaction.description,
          posted_at: transaction.postedAt,
          category: transaction.category,
          source: "bank",
        })),
        { onConflict: "account_id,provider_txn_id", ignoreDuplicates: true },
      );
      if (upErr) throw upErr;
    }

    const { error: updateError } = await supabase
      .from("bank_accounts")
      .update({ last_synced_at: new Date().toISOString() })
      .eq("id", data.accountId)
      .eq("user_id", userId);
    if (updateError) throw updateError;

    return { added: transactions.length, manual: false };
  });

export const importStatementRows = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => importSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: existing, error: exErr } = await supabase
      .from("bank_transactions")
      .select("amount, description, posted_at")
      .eq("user_id", userId)
      .eq("account_id", data.accountId);
    if (exErr) throw exErr;
    const seen = new Set(
      ((existing ?? []) as Array<Record<string, unknown>>).map(
        (t) => `${t["posted_at"]}|${Number(t["amount"])}|${String(t["description"]).toLowerCase()}`,
      ),
    );

    const fresh = data.rows.filter((r) => {
      const key = `${r.postedAt}|${r.amount}|${r.description.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (fresh.length === 0) return { added: 0, skipped: data.rows.length };

    const { error } = await supabase.from("bank_transactions").insert(
      fresh.map((r) => ({
        user_id: userId,
        account_id: data.accountId,
        amount: r.amount,
        direction: r.direction,
        description: r.description,
        posted_at: r.postedAt,
        category: r.category,
        source: "import",
      })),
    );
    if (error) throw error;
    return { added: fresh.length, skipped: data.rows.length - fresh.length };
  });

export const disconnectBankAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => disconnectSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: account, error: accountError } = await supabase
      .from("bank_accounts")
      .select("provider, provider_account_ref")
      .eq("id", data.accountId)
      .eq("user_id", userId)
      .maybeSingle();
    if (accountError) throw accountError;
    if (!account) throw new Error("Account not found.");

    const ref = account.provider_account_ref;
    if (account.provider === "setu" && ref) {
      const { decodeSetuAccountReference, readSetuCredentials, createSetuApi } =
        await import("./bank.server");
      const reference = decodeSetuAccountReference(ref);
      if (reference.consentId) {
        const credentials = readSetuCredentials();
        if (!credentials)
          throw new Error(
            "Setu credentials are not configured, so the bank consent cannot be revoked yet.",
          );
        const api = createSetuApi(credentials);
        try {
          await api.revokeConsent(reference.consentId);
        } catch (err) {
          console.error("Setu consent revoke failed", err);
          throw new Error("Setu could not confirm disconnection. Please try again.");
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { error: consentUpdateError } = await supabaseAdmin
          .from("bank_consents")
          .update({ status: "revoked" })
          .eq("user_id", userId)
          .eq("provider", "setu")
          .eq("consent_handle", reference.consentId);
        if (consentUpdateError) throw consentUpdateError;

        const { error: disconnectError } = await supabase
          .from("bank_accounts")
          .update({ status: "disconnected", provider_account_ref: null })
          .eq("user_id", userId)
          .eq("provider", "setu")
          .like("provider_account_ref", `%${reference.consentId}%`);
        if (disconnectError) throw disconnectError;

        if (data.keepTransactions) return { ok: true, removed: false };

        const { error: deleteError } = await supabase
          .from("bank_accounts")
          .delete()
          .eq("id", data.accountId)
          .eq("user_id", userId);
        if (deleteError) throw deleteError;
        return { ok: true, removed: true };
      }
    }

    if (data.keepTransactions) {
      // Keep the history: mark the account disconnected so syncing stops but
      // past transactions stay in Activity.
      const { error: stopErr } = await supabase
        .from("bank_accounts")
        .update({ status: "disconnected", provider_account_ref: null })
        .eq("id", data.accountId)
        .eq("user_id", userId);
      if (stopErr) throw stopErr;
      return { ok: true, removed: false };
    }

    // Deleting the account cascades its transactions away.
    const { error } = await supabase
      .from("bank_accounts")
      .delete()
      .eq("id", data.accountId)
      .eq("user_id", userId);
    if (error) throw error;
    return { ok: true, removed: true };
  });
