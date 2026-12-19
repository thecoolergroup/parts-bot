// QuickBooks Online connection: OAuth (connect once from the admin page) and read-only queries.
// This module only sends GET requests to QuickBooks data. It never creates or changes anything there.

import crypto from "node:crypto";
import { config } from "../config.js";
import { type DB, getSetting, setSetting } from "../db.js";

// Intuit's discovery document lists the current OAuth addresses. The fixed ones are only a fallback
// if it can't be read.
const DISCOVERY_URL = {
  production: "https://developer.api.intuit.com/.well-known/openid_configuration",
  sandbox: "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration",
};
const FALLBACK_ENDPOINTS = {
  authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2",
  token_endpoint: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
};
const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;

type Endpoints = typeof FALLBACK_ENDPOINTS;
let discovered: { endpoints: Endpoints; at: number } | undefined;
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR_VERSION = "75";

export interface QboTokens {
  realmId: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number; // ms epoch
  refreshExpiresAt: number;
}

type FetchFn = typeof fetch;

export function qboConfigured(): boolean {
  return Boolean(config.quickbooks.clientId && config.quickbooks.clientSecret);
}

export function redirectUri(): string {
  return `${config.publicBaseUrl}/admin/quickbooks/callback`;
}

/** The OAuth addresses from Intuit's discovery document, read at most once a day. */
export async function oauthEndpoints(fetchFn: FetchFn = fetch): Promise<Endpoints> {
  if (discovered && Date.now() - discovered.at < DISCOVERY_TTL_MS) return discovered.endpoints;
  const url = config.quickbooks.environment === "sandbox" ? DISCOVERY_URL.sandbox : DISCOVERY_URL.production;
  try {
    const res = await fetchFn(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const doc = (await res.json()) as Partial<Endpoints>;
    const valid = (u: unknown) => typeof u === "string" && /^https:\/\/[a-z0-9.-]+\.intuit\.com\//i.test(u);
    if (!valid(doc.authorization_endpoint) || !valid(doc.token_endpoint)) throw new Error("missing endpoints");
    discovered = {
      endpoints: { authorization_endpoint: doc.authorization_endpoint!, token_endpoint: doc.token_endpoint! },
      at: Date.now(),
    };
    return discovered.endpoints;
  } catch (err) {
    console.warn(`Couldn't read Intuit's discovery document (${(err as Error).message}); using the standard addresses.`);
    return FALLBACK_ENDPOINTS;
  }
}

/** For tests. */
export function resetOAuthEndpoints(): void {
  discovered = undefined;
}

export async function authorizeUrl(state: string, fetchFn: FetchFn = fetch): Promise<string> {
  const params = new URLSearchParams({
    client_id: config.quickbooks.clientId,
    response_type: "code",
    scope: SCOPE,
    redirect_uri: redirectUri(),
    state,
  });
  return `${(await oauthEndpoints(fetchFn)).authorization_endpoint}?${params}`;
}

export function loadTokens(db: DB): QboTokens | undefined {
  const raw = getSetting(db, "qbo_tokens");
  return raw ? (JSON.parse(raw) as QboTokens) : undefined;
}

function saveTokens(db: DB, tokens: QboTokens): void {
  setSetting(db, "qbo_tokens", JSON.stringify(tokens));
}

async function tokenRequest(body: URLSearchParams, fetchFn: FetchFn) {
  const basic = Buffer.from(`${config.quickbooks.clientId}:${config.quickbooks.clientSecret}`).toString("base64");
  const res = await fetchFn((await oauthEndpoints(fetchFn)).token_endpoint, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  if (!res.ok) throw new Error(`QuickBooks token request failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    x_refresh_token_expires_in: number;
  };
}

export async function exchangeCode(db: DB, code: string, realmId: string, fetchFn: FetchFn = fetch): Promise<void> {
  const t = await tokenRequest(
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri() }),
    fetchFn,
  );
  saveTokens(db, {
    realmId,
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    accessExpiresAt: Date.now() + t.expires_in * 1000,
    refreshExpiresAt: Date.now() + t.x_refresh_token_expires_in * 1000,
  });
}

export function newOAuthState(): string {
  return crypto.randomBytes(16).toString("hex");
}

export class QboClient {
  constructor(
    private db: DB,
    private fetchFn: FetchFn = fetch,
  ) {}

  private async accessToken(): Promise<QboTokens> {
    const tokens = loadTokens(this.db);
    if (!tokens) throw new Error("QuickBooks is not connected. Connect it from the admin Settings page.");
    if (Date.now() < tokens.accessExpiresAt - 60_000) return tokens;
    // Refresh tokens rotate: always store the new one.
    const t = await tokenRequest(
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refreshToken }),
      this.fetchFn,
    );
    const updated: QboTokens = {
      realmId: tokens.realmId,
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      accessExpiresAt: Date.now() + t.expires_in * 1000,
      refreshExpiresAt: Date.now() + t.x_refresh_token_expires_in * 1000,
    };
    saveTokens(this.db, updated);
    return updated;
  }

  private baseUrl(): string {
    return config.quickbooks.environment === "sandbox"
      ? "https://sandbox-quickbooks.api.intuit.com"
      : "https://quickbooks.api.intuit.com";
  }

  /** Run one read-only QuickBooks query and return the rows for `entity`. */
  async query<T>(sql: string, entity: string): Promise<T[]> {
    const tokens = await this.accessToken();
    const url = `${this.baseUrl()}/v3/company/${tokens.realmId}/query?${new URLSearchParams({ query: sql, minorversion: MINOR_VERSION })}`;
    const res = await this.fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`QuickBooks query failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { QueryResponse?: Record<string, unknown> };
    return ((json.QueryResponse?.[entity] as T[] | undefined) ?? []) as T[];
  }

  /** Page through a query 1000 rows at a time. `sql` must not include STARTPOSITION/MAXRESULTS. */
  async queryAll<T>(sql: string, entity: string): Promise<T[]> {
    const pageSize = 1000;
    const all: T[] = [];
    for (let start = 1; ; start += pageSize) {
      const page = await this.query<T>(`${sql} STARTPOSITION ${start} MAXRESULTS ${pageSize}`, entity);
      all.push(...page);
      if (page.length < pageSize) return all;
    }
  }
}
