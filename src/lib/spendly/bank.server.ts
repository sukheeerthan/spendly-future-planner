import { categoriseDescription, normaliseDate } from "./bank-shared";

export interface SetuCredentials {
  clientId: string;
  clientSecret: string;
  productId: string;
}

export interface SetuLinkedAccount {
  linkRefNumber: string;
  bankName: string;
  maskedNumber: string;
  accountType: string;
}

export interface SetuTransaction {
  providerTxnId: string;
  linkRefNumber: string | null;
  amount: number;
  direction: "debit" | "credit";
  description: string;
  postedAt: string;
  category: string;
}

export interface SetuAccountReference {
  consentId: string | null;
  linkRefNumber: string;
}

export type SetuConsentState = "approved" | "pending" | "rejected" | "expired";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstText(record: JsonRecord, keys: string[]): string | null {
  for (const key of keys) {
    const value = text(record[key]);
    if (value) return value;
  }
  return null;
}

export function readSetuCredentials(): SetuCredentials | null {
  const clientId = process.env["SETU_CLIENT_ID"];
  const clientSecret = process.env["SETU_CLIENT_SECRET"];
  const productId = process.env["SETU_PRODUCT_ID"];
  if (!clientId || !clientSecret || !productId) return null;
  return { clientId, clientSecret, productId };
}

export function createSetuApi(credentials: SetuCredentials) {
  let token: string | null = null;
  let tokenExpiresAt = 0;

  async function getToken(): Promise<string> {
    if (token && tokenExpiresAt > Date.now() + 60_000) return token;
    const response = await fetch("https://prod.setu.co/api/v2/auth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientID: credentials.clientId, secret: credentials.clientSecret }),
    });
    if (!response.ok) throw new Error(`Setu authentication failed (${response.status}).`);
    const payload = (await response.json()) as JsonRecord;
    const data = asRecord(payload["data"]);
    const accessToken = text(data?.["token"] ?? payload["token"]);
    const expiry = Number(data?.["expiresIn"] ?? payload["expiresIn"] ?? 1800);
    if (!accessToken) throw new Error("Setu did not return an access token.");
    token = accessToken;
    tokenExpiresAt = Date.now() + (Number.isFinite(expiry) ? expiry : 1800) * 1000;
    return accessToken;
  }

  async function call(path: string, init?: RequestInit): Promise<JsonRecord> {
    const accessToken = await getToken();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${accessToken}`);
    headers.set("Content-Type", "application/json");
    headers.set("x-product-instance-id", credentials.productId);
    const response = await fetch(`https://fiu.setu.co${path}`, { ...init, headers });
    if (!response.ok) throw new Error(`Setu could not complete the request (${response.status}).`);
    if (response.status === 204) return {};
    return (await response.json()) as JsonRecord;
  }

  return {
    createConsent: (input: { mobileNumber: string; redirectUrl: string }) => {
      const end = new Date();
      const start = new Date(end.getTime() - 90 * 86_400_000);
      return call("/v2/consents", {
        method: "POST",
        body: JSON.stringify({
          consentDuration: { unit: "MONTH", value: "12" },
          consentMode: "STORE",
          fetchType: "PERIODIC",
          consentTypes: ["TRANSACTIONS"],
          fiTypes: ["DEPOSIT"],
          vua: input.mobileNumber,
          purpose: {
            code: "102",
            refUri: "https://api.rebit.org.in/aa/purpose/102.xml",
            text: "Customer spending patterns, budget or other reportings",
          },
          dataRange: { from: start.toISOString(), to: end.toISOString() },
          dataLife: { unit: "MONTH", value: 1 },
          frequency: { unit: "DAILY", value: 1 },
          redirectUrl: input.redirectUrl,
        }),
      });
    },
    getConsent: (consentId: string) =>
      call(`/v2/consents/${encodeURIComponent(consentId)}?expanded=true`),
    createDataSession: (consentId: string) => {
      const end = new Date();
      const start = new Date(end.getTime() - 90 * 86_400_000);
      return call("/v2/sessions", {
        method: "POST",
        body: JSON.stringify({
          consentId,
          dataRange: { from: start.toISOString(), to: end.toISOString() },
          format: "json",
        }),
      });
    },
    getDataSession: (sessionId: string) => call(`/v2/sessions/${encodeURIComponent(sessionId)}`),
    revokeConsent: (consentId: string) =>
      call(`/v2/consents/${encodeURIComponent(consentId)}/revoke`, { method: "POST" }),
  };
}

export function extractSetuConsentStart(value: unknown): {
  consentId: string | null;
  approvalUrl: string | null;
} {
  const root = asRecord(value);
  const data = asRecord(root?.["data"]);
  const nestedConsent = asRecord(data?.["consent"]) ?? asRecord(root?.["consent"]);
  const records = [root, data, nestedConsent].filter(
    (record): record is JsonRecord => record !== null,
  );
  const consentId =
    records
      .map((record) => firstText(record, ["consentId", "consentHandle", "consent_handle"]))
      .find((item) => item !== null) ??
    records.map((record) => firstText(record, ["id"])).find((item) => item !== null) ??
    null;
  const rawUrl =
    records
      .map((record) => firstText(record, ["url", "consentUrl", "consentLink", "link"]))
      .find((item) => item !== null) ?? null;

  if (!rawUrl) return { consentId, approvalUrl: null };
  try {
    const url = new URL(rawUrl);
    return { consentId, approvalUrl: url.protocol === "https:" ? url.toString() : null };
  } catch {
    return { consentId, approvalUrl: null };
  }
}

export function setuConsentState(value: unknown): SetuConsentState {
  const root = asRecord(value);
  const data = asRecord(root?.["data"]);
  const detail = asRecord(root?.["detail"]);
  const status =
    firstText(root ?? {}, ["consentStatus", "status"]) ??
    firstText(data ?? {}, ["consentStatus", "status"]) ??
    firstText(detail ?? {}, ["consentStatus", "status"]) ??
    "";
  const normalised = status.toUpperCase();
  if (["ACTIVE", "APPROVED", "ACCEPTED", "COMPLETED", "SUCCESS"].includes(normalised)) {
    return "approved";
  }
  if (["REJECTED", "DENIED", "FAILED"].includes(normalised)) return "rejected";
  if (["EXPIRED", "REVOKED"].includes(normalised)) return "expired";
  return "pending";
}

export function extractSetuSessionId(value: unknown): string | null {
  const root = asRecord(value);
  const data = asRecord(root?.["data"]);
  const nestedSession = asRecord(data?.["session"]) ?? asRecord(root?.["session"]);
  const records = [root, data, nestedSession].filter(
    (record): record is JsonRecord => record !== null,
  );
  return (
    records
      .map((record) => firstText(record, ["sessionId", "session_id", "id"]))
      .find((item) => item !== null) ?? null
  );
}

export function encodeSetuAccountReference(reference: SetuAccountReference): string {
  return JSON.stringify(reference);
}

export function decodeSetuAccountReference(value: string): SetuAccountReference {
  try {
    const parsed = asRecord(JSON.parse(value) as unknown);
    const linkRefNumber = text(parsed?.["linkRefNumber"]);
    if (linkRefNumber) {
      return {
        consentId: text(parsed?.["consentId"]),
        linkRefNumber,
      };
    }
  } catch {
    // Older account rows stored only the provider's account reference.
  }
  return { consentId: null, linkRefNumber: value };
}

export function linkedAccountsFromConsent(consent: JsonRecord): SetuLinkedAccount[] {
  const detail = asRecord(consent["detail"]);
  const data = asRecord(consent["data"]);
  const dataDetail = asRecord(data?.["detail"]);
  const values =
    consent["accountsLinked"] ??
    data?.["accountsLinked"] ??
    detail?.["accounts"] ??
    dataDetail?.["accounts"];
  if (!Array.isArray(values)) return [];
  return values.flatMap((item) => {
    const account = asRecord(item);
    if (!account) return [];
    const linkRefNumber = firstText(account, ["linkRefNumber", "accountRef", "accountReference"]);
    if (!linkRefNumber) return [];
    return [
      {
        linkRefNumber,
        bankName: firstText(account, ["fipName", "bankName", "fipId"]) ?? "Bank account",
        maskedNumber:
          firstText(account, ["maskedAccNumber", "maskedAccountNumber", "maskedNumber"]) ??
          "Linked account",
        accountType: firstText(account, ["accType", "accountType"]) ?? "deposit",
      },
    ];
  });
}

export function transactionsFromDataSession(session: JsonRecord): SetuTransaction[] {
  const results: SetuTransaction[] = [];
  const seen = new Set<string>();

  function visit(value: unknown, accountRef: string | null, inTransactions: boolean): void {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, accountRef, inTransactions));
      return;
    }
    const record = asRecord(value);
    if (!record) return;

    const currentAccountRef =
      firstText(record, ["linkRefNumber", "linkReferenceNumber"]) ?? accountRef;
    const amountValue = record["amount"] ?? record["txnAmount"] ?? record["transactionAmount"];
    const amountRecord = asRecord(amountValue);
    const amount = Number(amountRecord?.["amount"] ?? amountValue);
    const rawDirection = firstText(record, [
      "type",
      "txnType",
      "transactionType",
      "creditDebitIndicator",
    ])?.toUpperCase();
    const direction = rawDirection?.includes("CREDIT")
      ? "credit"
      : rawDirection?.includes("DEBIT")
        ? "debit"
        : null;
    const dateValue = firstText(record, [
      "transactionTimestamp",
      "transactionDate",
      "txnDate",
      "valueDate",
      "postedAt",
      "date",
    ]);
    const postedAt = dateValue ? normaliseDate(dateValue) : null;
    const description = firstText(record, [
      "narration",
      "transactionNarration",
      "particulars",
      "description",
      "remarks",
      "note",
    ]);

    if (
      inTransactions &&
      Number.isFinite(amount) &&
      amount > 0 &&
      direction &&
      postedAt &&
      description
    ) {
      const providerTxnId =
        firstText(record, [
          "txnId",
          "transactionId",
          "txnRef",
          "reference",
          "transactionReference",
        ]) ?? `${postedAt}-${direction}-${amount}-${description.toLowerCase()}`;
      if (!seen.has(providerTxnId)) {
        seen.add(providerTxnId);
        results.push({
          providerTxnId,
          linkRefNumber: currentAccountRef,
          amount,
          direction,
          description: description.slice(0, 200),
          postedAt,
          category: direction === "credit" ? "Other" : categoriseDescription(description),
        });
      }
      return;
    }

    for (const [key, child] of Object.entries(record)) {
      const transactionBranch = inTransactions || /transactions?|txns?/i.test(key);
      visit(child, currentAccountRef, transactionBranch);
    }
  }

  visit(session["data"] ?? session["Payload"] ?? session["payload"] ?? session, null, false);
  return results;
}
