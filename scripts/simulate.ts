// Try the bot from your computer without Twilio. Texts are printed instead of sent.
// It uses the real Claude API (needs ANTHROPIC_API_KEY) and a separate test database.
//
//   npm run simulate -- "+19545550101" "Need a 45/5 cap for the Rivera job"
//   npm run simulate -- "+19545550101" "here's the data plate" ./plate.jpg
//   npm run simulate -- "+19545550100" "YES 1"            (as the admin)
//
// The first run adds a test technician (+19545550101) and a test admin/approver (+19545550100).

import fs from "node:fs";
import path from "node:path";
import { openDb } from "../src/db.js";
import { handleInbound } from "../src/inbound.js";
import { loggedMessenger, saveMedia } from "../src/sms.js";

process.env.DATABASE_PATH ??= "./data/simulate.db";
const db = openDb(process.env.DATABASE_PATH);
db.prepare("INSERT OR IGNORE INTO people (name, phone, is_tech) VALUES ('Test Tech', '+19545550101', 1)").run();
db.prepare("INSERT OR IGNORE INTO people (name, phone, is_admin, is_approver) VALUES ('Test Admin', '+19545550100', 1, 1)").run();

const [from, body = "", ...files] = process.argv.slice(2);
if (!from) {
  console.log('Usage: npm run simulate -- "+19545550101" "message" [photo.jpg ...]');
  process.exit(1);
}
const types: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".amr": "audio/amr" };
const media = files.map((f) => saveMedia(fs.readFileSync(f), types[path.extname(f).toLowerCase()] ?? "application/octet-stream"));

const messenger = loggedMessenger(db, {
  async send(to, text) {
    console.log(`\n--- text to ${to} ---\n${text}\n`);
  },
});
await handleInbound({ db, messenger }, { from, body, media });
