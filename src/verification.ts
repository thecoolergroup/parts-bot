// One-time sign-in codes for supply house websites.
//
// Codes can arrive two ways:
//   1. By text to the bot's own phone number (put that number on the supply house account).
//   2. By email to a mailbox the bot can read: Gmail (app password over IMAP) or Outlook / Microsoft 365 (Microsoft sign-in).
//
// To limit what the bot can see, it only reads messages from the last few minutes, only from supply house
// website domains, and only keeps the code itself. Use a dedicated mailbox (e.g. a new Gmail account) as the
// login email for supplier websites, rather than anyone's personal or main business inbox.
//
// The website crawler (a later step) calls waitForCode() after it submits a login form.

import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { config } from "./config.js";
import { type DB, type VerificationCode, getSetting, listSupplyHouses, setSetting } from "./db.js";
import { decrypt, encrypt } from "./secrets.js";

// ---------- Finding a code in a message ----------

const KEYWORDS = /(code|passcode|pass code|pin|otp|one[- ]time|verification|verify|security|sign[- ]in|log[- ]?in)/i;

/** Pull a 4-8 digit one-time code out of a text or email. Returns "" if there isn't one. */
export function extractCode(text: string): string {
  const flat = text.replace(/\s+/g, " ");
  if (!KEYWORDS.test(flat)) return "";
  const near = /(?:code|passcode|pass code|pin|otp|one[- ]time password)\b[^0-9]{0,40}?\b(\d{4,8})\b/i.exec(flat);
  if (near) return near[1];
  const before = /\b(\d{4,8})\b[^0-9]{0,30}(?:is your|is the)\b[^.]{0,40}(?:code|passcode|pin|password)/i.exec(flat);
  if (before) return before[1];
  const sixDigit = flat.match(/\b\d{6}\b/g);
  return sixDigit && sixDigit.length === 1 ? sixDigit[0] : "";
}

export function recordCode(db: DB, source: "sms" | "email", sender: string, subject: string, code: string, receivedAt = new Date()): void {
  db.prepare("INSERT OR IGNORE INTO verification_codes (source, sender, subject, code, received_at) VALUES (?, ?, ?, ?, ?)").run(
    source,
    sender,
    subject.slice(0, 200),
    code,
    receivedAt.toISOString().replace("T", " ").slice(0, 19),
  );
  // Codes are only useful for minutes: keep a day at most.
  db.prepare("DELETE FROM verification_codes WHERE received_at < datetime('now', '-1 day')").run();
}

/** Domains of the supply house websites (e.g. johnstonesupply.com). Email from other senders is ignored. */
export function supplierDomains(db: DB): string[] {
  const domains = new Set<string>();
  for (const h of listSupplyHouses(db)) {
    try {
      const host = new URL(h.website_url).hostname.toLowerCase().replace(/^www\./, "");
      const parts = host.split(".");
      domains.add(parts.slice(-2).join("."));
    } catch {
      /* no website set */
    }
  }
  return [...domains];
}

function fromSupplier(address: string, domains: string[]): boolean {
  const domain = address.toLowerCase().split("@")[1] ?? "";
  return domains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

// ---------- Mailbox settings ----------

export type MailboxConfig =
  | { provider: "gmail"; address: string; passwordEnc: string }
  | { provider: "outlook"; address: string; refreshTokenEnc: string };

export function loadMailbox(db: DB): MailboxConfig | undefined {
  const raw = getSetting(db, "mailbox");
  return raw ? (JSON.parse(raw) as MailboxConfig) : undefined;
}

export function saveGmailMailbox(db: DB, address: string, appPassword: string): void {
  setSetting(db, "mailbox", JSON.stringify({ provider: "gmail", address, passwordEnc: encrypt(appPassword.replace(/\s+/g, "")) }));
}

export function saveOutlookMailbox(db: DB, address: string, refreshToken: string): void {
  setSetting(db, "mailbox", JSON.stringify({ provider: "outlook", address, refreshTokenEnc: encrypt(refreshToken) }));
}

export function removeMailbox(db: DB): void {
  db.prepare("DELETE FROM settings WHERE key = 'mailbox'").run();
}

export interface MailMessage {
  from: string;
  subject: string;
  text: string;
  receivedAt: Date;
}

// ---------- Gmail (IMAP with an app password) ----------

async function gmailMessages(box: Extract<MailboxConfig, { provider: "gmail" }>, since: Date, domains: string[]): Promise<MailMessage[]> {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: box.address, pass: decrypt(box.passwordEnc) },
    logger: false,
  });
  await client.connect();
  const out: MailMessage[] = [];
  const lock = await client.getMailboxLock("INBOX");
  try {
    const uids = (await client.search({ since }, { uid: true })) || [];
    for (const uid of uids.slice(-30)) {
      const msg = await client.fetchOne(String(uid), { envelope: true, internalDate: true }, { uid: true });
      if (!msg) continue;
      const from = msg.envelope?.from?.[0]?.address ?? "";
      const receivedAt = new Date(msg.internalDate ?? 0);
      if (receivedAt < since || !fromSupplier(from, domains)) continue;
      const full = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!full || !full.source) continue;
      const parsed = await simpleParser(full.source);
      out.push({ from, subject: parsed.subject ?? "", text: `${parsed.subject ?? ""}\n${parsed.text ?? ""}`, receivedAt });
    }
  } finally {
    lock.release();
    await client.logout();
  }
  return out;
}

// ---------- Outlook / Microsoft 365 (Microsoft Graph, Mail.Read) ----------

const MS_SCOPES = "offline_access User.Read Mail.Read";

export function outlookConfigured(): boolean {
  return Boolean(config.microsoft.clientId && config.microsoft.clientSecret);
}

export function outlookRedirectUri(): string {
  return `${config.publicBaseUrl}/admin/mailbox/outlook/callback`;
}

export function outlookAuthorizeUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config.microsoft.clientId,
    response_type: "code",
    redirect_uri: outlookRedirectUri(),
    response_mode: "query",
    scope: MS_SCOPES,
    state,
    prompt: "select_account",
  });
  return `https://login.microsoftonline.com/${config.microsoft.tenant}/oauth2/v2.0/authorize?${params}`;
}

async function msToken(body: Record<string, string>, fetchFn: typeof fetch): Promise<{ access_token: string; refresh_token?: string }> {
  const res = await fetchFn(`https://login.microsoftonline.com/${config.microsoft.tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.microsoft.clientId, client_secret: config.microsoft.clientSecret, scope: MS_SCOPES, ...body }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`Microsoft sign-in failed: ${res.status} ${text}`);
    throw new Error(microsoftErrorMessage(text));
  }
  return (await res.json()) as { access_token: string; refresh_token?: string };
}

/** Plain-English messages for the Microsoft setup mistakes people usually make. The full error goes to the server log. */
export function microsoftErrorMessage(body: string): string {
  let codes: number[] = [];
  try {
    codes = (JSON.parse(body) as { error_codes?: number[] }).error_codes ?? [];
  } catch {
    /* not JSON */
  }
  const has = (code: number) => codes.includes(code);
  if (has(7000215)) return "Microsoft rejected the client secret. In Render, MS_CLIENT_SECRET must be the secret's Value, not its Secret ID. Create a new secret in Entra and copy the Value right away.";
  if (has(7000222)) return "The client secret has expired. Create a new one in Entra and put its Value in MS_CLIENT_SECRET in Render.";
  if (has(700016)) return "Microsoft doesn't recognize MS_CLIENT_ID. Copy the Application (client) ID from the app's Overview page in Entra.";
  if (has(50011) || has(500113)) return "The redirect URI doesn't match. In Entra, add the exact address shown on this page under Authentication → Web.";
  if (has(65001)) return "The app hasn't been given permission yet. In Entra, add Mail.Read, User.Read and offline_access and grant consent.";
  return "Microsoft sign-in failed. The details are in the server log.";
}

export async function connectOutlook(db: DB, code: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const t = await msToken({ grant_type: "authorization_code", code, redirect_uri: outlookRedirectUri() }, fetchFn);
  const me = await fetchFn("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", { headers: { Authorization: `Bearer ${t.access_token}` } });
  const profile = (await me.json()) as { mail?: string; userPrincipalName?: string };
  const address = profile.mail ?? profile.userPrincipalName ?? "";
  if (!t.refresh_token) throw new Error("Microsoft didn't return a refresh token.");
  saveOutlookMailbox(db, address, t.refresh_token);
  return address;
}

async function outlookMessages(db: DB, box: Extract<MailboxConfig, { provider: "outlook" }>, since: Date, domains: string[], fetchFn: typeof fetch): Promise<MailMessage[]> {
  const t = await msToken({ grant_type: "refresh_token", refresh_token: decrypt(box.refreshTokenEnc) }, fetchFn);
  if (t.refresh_token) saveOutlookMailbox(db, box.address, t.refresh_token); // Microsoft rotates refresh tokens
  const params = new URLSearchParams({
    $filter: `receivedDateTime ge ${since.toISOString()}`,
    $select: "subject,from,body,receivedDateTime",
    $orderby: "receivedDateTime desc",
    $top: "30",
  });
  const res = await fetchFn(`https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?${params}`, {
    headers: { Authorization: `Bearer ${t.access_token}`, Prefer: 'outlook.body-content-type="text"' },
  });
  if (!res.ok) throw new Error(`Reading Outlook mail failed: ${res.status}`);
  const json = (await res.json()) as {
    value: Array<{ subject?: string; from?: { emailAddress?: { address?: string } }; body?: { content?: string }; receivedDateTime: string }>;
  };
  return json.value
    .map((m) => ({
      from: m.from?.emailAddress?.address ?? "",
      subject: m.subject ?? "",
      text: `${m.subject ?? ""}\n${m.body?.content ?? ""}`,
      receivedAt: new Date(m.receivedDateTime),
    }))
    .filter((m) => fromSupplier(m.from, domains));
}

// ---------- Reading codes ----------

export interface CodeSources {
  fetchFn?: typeof fetch;
  /** Replaces the real mailbox read (tests). */
  readMail?: (since: Date, domains: string[]) => Promise<MailMessage[]>;
}

/** Read the mailbox for new codes from supply house senders since `since`, and store them. */
export async function checkMailbox(db: DB, since: Date, sources: CodeSources = {}): Promise<number> {
  const domains = supplierDomains(db);
  const box = loadMailbox(db);
  if (domains.length === 0 || (!box && !sources.readMail)) return 0;
  const messages = sources.readMail
    ? await sources.readMail(since, domains)
    : box!.provider === "gmail"
      ? await gmailMessages(box!, since, domains)
      : await outlookMessages(db, box!, since, domains, sources.fetchFn ?? fetch);
  let found = 0;
  for (const m of messages) {
    const code = extractCode(m.text);
    if (code) {
      recordCode(db, "email", m.from, m.subject, code, m.receivedAt);
      found++;
    }
  }
  return found;
}

/** Test that the mailbox can be opened (reads no messages). */
export async function testMailbox(db: DB, fetchFn: typeof fetch = fetch): Promise<string> {
  const box = loadMailbox(db);
  if (!box) throw new Error("No mailbox connected.");
  if (box.provider === "gmail") {
    const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: box.address, pass: decrypt(box.passwordEnc) }, logger: false });
    await client.connect();
    await client.logout();
  } else {
    await msToken({ grant_type: "refresh_token", refresh_token: decrypt(box.refreshTokenEnc) }, fetchFn).then((t) => {
      if (t.refresh_token) saveOutlookMailbox(db, box.address, t.refresh_token);
    });
  }
  return box.address;
}

/**
 * Wait for a sign-in code that arrived after `since` (by text to the bot's number or by email from `senderDomain`).
 * Checks every few seconds until `timeoutMs`. Returns "" if none came.
 */
export async function waitForCode(
  db: DB,
  opts: { since: Date; senderDomain?: string; timeoutMs?: number; pollMs?: number } & CodeSources,
): Promise<string> {
  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  const sinceSql = opts.since.toISOString().replace("T", " ").slice(0, 19);
  for (;;) {
    await checkMailbox(db, opts.since, opts).catch((err) => console.error("Mailbox check failed:", err));
    const rows = db.prepare("SELECT * FROM verification_codes WHERE received_at >= ? ORDER BY received_at DESC").all(sinceSql) as VerificationCode[];
    const match = rows.find((r) => r.source === "sms" || !opts.senderDomain || fromSupplier(r.sender, [opts.senderDomain]));
    if (match) return match.code;
    if (Date.now() >= deadline) return "";
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 5_000));
  }
}
