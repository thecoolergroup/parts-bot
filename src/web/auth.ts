// Signing in without passwords: an admin makes a one-time sign-in link (or QR code) for a person,
// the person opens it once on their phone, and that phone stays signed in.

import crypto from "node:crypto";
import { config } from "../config.js";
import { type DB, type Person, getPerson } from "../db.js";

const LINK_DAYS = 7;
export const SESSION_DAYS = 365;
export const SESSION_COOKIE = "pb_session";

function hash(value: string): string {
  return crypto.createHmac("sha256", config.sessionSecret).update(value).digest("hex");
}

/** Make a sign-in link for a person. Any earlier unused link for them stops working. */
export function createSigninLink(db: DB, personId: number, createdBy: number | null): string {
  const token = crypto.randomBytes(24).toString("base64url");
  db.prepare("DELETE FROM signin_links WHERE person_id = ? AND used_at IS NULL").run(personId);
  db.prepare("INSERT INTO signin_links (token_hash, person_id, created_by, expires_at) VALUES (?, ?, ?, ?)").run(
    hash(token),
    personId,
    createdBy,
    Date.now() + LINK_DAYS * 86_400_000,
  );
  return `${config.publicBaseUrl}/signin/${token}`;
}

/** Who a link is for, without using it up (link previews in chat apps open links too). */
export function signinLinkPerson(db: DB, token: string): Person | undefined {
  const row = db.prepare("SELECT person_id, expires_at, used_at FROM signin_links WHERE token_hash = ?").get(hash(token)) as
    | { person_id: number; expires_at: number; used_at: number | null }
    | undefined;
  if (!row || row.used_at || row.expires_at < Date.now()) return undefined;
  const person = getPerson(db, row.person_id);
  return person?.active ? person : undefined;
}

/** Use the link up and start a session. Returns the session token. */
export function useSigninLink(db: DB, token: string): { session: string; person: Person } | null {
  const person = signinLinkPerson(db, token);
  if (!person) return null;
  const used = db.prepare("UPDATE signin_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(Date.now(), hash(token)).changes;
  if (!used) return null;
  const session = crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions (token_hash, person_id, expires_at) VALUES (?, ?, ?)").run(
    hash(session),
    person.id,
    Date.now() + SESSION_DAYS * 86_400_000,
  );
  return { session, person };
}

export function sessionPerson(db: DB, token: string | undefined): Person | undefined {
  if (!token) return undefined;
  const row = db.prepare("SELECT person_id, expires_at FROM sessions WHERE token_hash = ?").get(hash(token)) as
    | { person_id: number; expires_at: number }
    | undefined;
  if (!row || row.expires_at < Date.now()) return undefined;
  const person = getPerson(db, row.person_id);
  return person?.active ? person : undefined;
}

const RENEW_AFTER_MS = 7 * 86_400_000;

/**
 * Keep people signed in while they use the app: once a session is a week old, push its end date
 * back to a full year from now. Returns true when the browser's cookie should be renewed too.
 */
export function renewSession(db: DB, token: string, now = Date.now()): boolean {
  const fullEnd = now + SESSION_DAYS * 86_400_000;
  return (
    db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ? AND expires_at < ?").run(
      fullEnd,
      hash(token),
      now,
      fullEnd - RENEW_AFTER_MS,
    ).changes > 0
  );
}

export function endSession(db: DB, token: string | undefined): void {
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(token));
}

/** Sign a person out everywhere (e.g. a lost phone). */
export function endAllSessions(db: DB, personId: number): number {
  return db.prepare("DELETE FROM sessions WHERE person_id = ?").run(personId).changes;
}

export function signedInDevices(db: DB, personId: number): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE person_id = ? AND expires_at > ?").get(personId, Date.now()) as { n: number }).n;
}
