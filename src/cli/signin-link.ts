// Make a sign-in link from the server's command line, e.g. when no admin can sign in:
//   npm run signin-link -- 954-555-0100
import { config } from "../config.js";
import { findPersonByPhone, normalizePhone, openDb } from "../db.js";
import { createSigninLink } from "../web/auth.js";

const phone = normalizePhone(process.argv[2] ?? "");
const db = openDb(config.databasePath);
const person = phone ? findPersonByPhone(db, phone) : undefined;
if (!person) {
  console.error("Usage: npm run signin-link -- <mobile number of an active person>");
  process.exit(1);
}
console.log(`Sign-in link for ${person.name} (works once, for 7 days):\n${createSigninLink(db, person.id, null)}`);
