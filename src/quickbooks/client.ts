// QuickBooks Online connection: OAuth (connect once from the admin page) and read-only queries.
// This module only sends GET requests to QuickBooks data. It never creates or changes anything there.

import crypto from "node:crypto";
import { config } from "../config.js";
import { type DB, getSetting, setSetting } from "../db.js";

const AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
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

export function authorizeUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.quickbooks.clientId,
    response_type: "code",
    scope: SCOPE,
    redirect_uri: redirectUri(),
    state,
  });
  return `${AUTHORIZE_URL}?${params}`;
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
  const res = await fetchFn(TOKEN_URL, {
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
