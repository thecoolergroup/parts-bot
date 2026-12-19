import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import twilio from "twilio";
import { config, smsEnabled } from "./config.js";
import type { DB } from "./db.js";

export interface Messenger {
  send(to: string, body: string): Promise<void>;
}

const MAX_SMS_CHARS = 1500; // Twilio joins long texts; keep well under its 1600 limit.

export function clip(body: string): string {
  return body.length <= MAX_SMS_CHARS ? body : `${body.slice(0, MAX_SMS_CHARS - 1)}…`;
}

class TwilioMessenger implements Messenger {
  private client = twilio(config.twilio.accountSid, config.twilio.authToken);
  async send(to: string, body: string): Promise<void> {
    await this.client.messages.create({ from: config.twilio.phoneNumber, to, body: clip(body) });
  }
}

/** Used when Twilio isn't configured: prints texts instead of sending them. */
class ConsoleMessenger implements Messenger {
  async send(to: string, body: string): Promise<void> {
    console.log(`\n--- SMS to ${to} ---\n${clip(body)}\n---`);
  }
}

/** Wraps a messenger so every outgoing text is logged. Send failures are logged, never thrown. */
export function loggedMessenger(db: DB, inner: Messenger): Messenger {
  return {
    async send(to, body) {
      db.prepare("INSERT INTO sms_log (direction, phone, body) VALUES ('out', ?, ?)").run(to, clip(body));
      try {
        await inner.send(to, body);
      } catch (err) {
        console.error(`Failed to text ${to}:`, err);
      }
    },
  };
}

export function createMessenger(db: DB): Messenger {
  return loggedMessenger(db, smsEnabled() ? new TwilioMessenger() : new ConsoleMessenger());
}

export function validTwilioSignature(signature: string, url: string, params: Record<string, string>): boolean {
  if (!config.twilio.validateSignature) return true;
  if (!config.twilio.authToken) return false;
  return twilio.validateRequest(config.twilio.authToken, signature, url, params);
}

// ---------- Media (photos and voice notes) ----------

export interface SavedMedia {
  file: string; // file name inside the media directory
  contentType: string;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "audio/amr": "amr",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/3gpp": "3gp",
  "video/3gpp": "3gp",
};

export async function downloadMedia(url: string, contentType: string, fetchFn: typeof fetch = fetch): Promise<SavedMedia> {
  const headers: Record<string, string> = {};
  if (config.twilio.accountSid && url.includes("twilio.com")) {
    headers.Authorization = `Basic ${Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString("base64")}`;
  }
  const res = await fetchFn(url, { headers });
  if (!res.ok) throw new Error(`Could not download media (${res.status})`);
  const data = Buffer.from(await res.arrayBuffer());
  return saveMedia(data, contentType);
}

export function saveMedia(data: Buffer, contentType: string): SavedMedia {
  fs.mkdirSync(config.mediaDir, { recursive: true });
  const ext = EXTENSIONS[contentType] ?? "bin";
  const file = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(config.mediaDir, file), data);
  return { file, contentType };
}

export function mediaPath(file: string): string {
  const safe = path.basename(file);
  return path.join(config.mediaDir, safe);
}
