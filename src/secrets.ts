// Encrypts stored passwords (supply house logins, mailbox access) with AES-256-GCM.
// The key comes from CREDENTIALS_KEY and is never stored in the database.
// Stored secrets are never shown on the website and never sent to Claude.

import crypto from "node:crypto";
import { config } from "./config.js";

function key(): Buffer {
  const raw = config.credentialsKey;
  if (!raw) throw new Error("CREDENTIALS_KEY is not set, so logins can't be stored. See the setup guide.");
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("CREDENTIALS_KEY must be 32 bytes (64 hex characters).");
  return buf;
}

export function credentialsEnabled(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

export function decrypt(stored: string): string {
  const [version, iv, tag, data] = stored.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Unrecognized encrypted value");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}
