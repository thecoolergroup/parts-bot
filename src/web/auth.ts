// Admin login: enter your phone number, get a 6-digit code by text. No passwords to manage.

import crypto from "node:crypto";
import { config } from "../config.js";
import { type DB, type Person, findPersonByPhone, getPerson, normalizePhone } from "../db.js";
import type { Messenger } from "../sms.js";

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const SESSION_DAYS = 30;
export const SESSION_COOKIE = "pb_session";

function hash(value: string): string {
  return crypto.createHmac("sha256", config.sessionSecret).update(value).digest("hex");
}

export async function sendLoginCode(db: DB, messenger: Messenger, phoneInput: string): Promise<void> {
  const phone = normalizePhone(phoneInput);
  const person = phone ? findPersonByPhone(db, phone) : undefined;
  if (!person?.is_admin) return; // Say nothing either way, so the form doesn't reveal who is an admin.
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  db.prepare(
    `INSERT INTO login_codes (phone, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
     ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
  ).run(phone, hash(`${phone}:${code}`), Date.now() + CODE_MINUTES * 60_000);
  await messenger.send(phone, `Your parts bot login code is ${code}. It expires in ${CODE_MINUTES} minutes.`);
}

/** Returns a session token if the code is right. */
export function verifyLoginCode(db: DB, phoneInput: string, code: string): string | null {
  const phone = normalizePhone(phoneInput);
  const row = db.prepare("SELECT * FROM login_codes WHERE phone = ?").get(phone) as
    | { code_hash: string; expires_at: number; attempts: number }
    | undefined;
  if (!row || row.expires_at < Date.now() || row.attempts >= MAX_ATTEMPTS) return null;
  const expected = Buffer.from(row.code_hash);
  const given = Buffer.from(hash(`${phone}:${code.trim()}`));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    db.prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE phone = ?").run(phone);
    return null;
  }
  db.prepare("DELETE FROM login_codes WHERE phone = ?").run(phone);
  const person = findPersonByPhone(db, phone);
  if (!person?.is_admin) return null;
  const token = crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions (token_hash, person_id, expires_at) VALUES (?, ?, ?)").run(
    hash(token),
    person.id,
    Date.now() + SESSION_DAYS * 86_400_000,
  );
  return token;
}

export function sessionPerson(db: DB, token: string | undefined): Person | undefined {
  if (!token) return undefined;
  const row = db.prepare("SELECT person_id, expires_at FROM sessions WHERE token_hash = ?").get(hash(token)) as
    | { person_id: number; expires_at: number }
    | undefined;
  if (!row || row.expires_at < Date.now()) return undefined;
  const person = getPerson(db, row.person_id);
  return person?.active && person.is_admin ? person : undefined;
}

export function endSession(db: DB, token: string | undefined): void {
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(token));
}
