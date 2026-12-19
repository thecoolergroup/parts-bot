import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { type DB, audit, getSetting, normalizePhone, openDb, setSetting } from "./db.js";
import { QboClient, loadTokens, qboConfigured } from "./quickbooks/client.js";
import { syncQuickBooks } from "./quickbooks/sync.js";
import { sendReminders } from "./requests.js";
import { afterCheck, applyDailyCheckDefaults, runDailyCheckIfDue } from "./checkEvents.js";
import { startPriceCheckWorker } from "./priceChecks.js";
import { type Notifier, pushNotifier } from "./notify.js";
import { todayIn } from "./warranty.js";
import { createSigninLink } from "./web/auth.js";
import { createApp } from "./web/app.js";

function bootstrapAdmin(db: DB): void {
  const admins = db.prepare("SELECT COUNT(*) AS n FROM people WHERE is_admin = 1").get() as { n: number };
  if (admins.n > 0) return;
  const phone = normalizePhone(config.bootstrapAdminPhone);
  if (!phone) {
    console.warn("No admins yet. Set BOOTSTRAP_ADMIN_PHONE to create the first admin.");
    return;
  }
  db.prepare(
    `INSERT INTO people (name, phone, is_admin, is_approver) VALUES (?, ?, 1, 1)
     ON CONFLICT(phone) DO UPDATE SET is_admin = 1, is_approver = 1, active = 1`,
  ).run(config.bootstrapAdminName, phone);
  audit(db, "system", "bootstrap_admin", phone);
  console.log(`Created first admin ${config.bootstrapAdminName} (${phone}).`);
}

/** Until any admin has signed in, print a sign-in link for the first admin so someone can get in. */
function printFirstSigninLink(db: DB): void {
  const signedIn = db.prepare("SELECT COUNT(*) AS n FROM sessions s JOIN people p ON p.id = s.person_id WHERE p.is_admin = 1 AND p.active = 1").get() as { n: number };
  if (signedIn.n > 0) return;
  const admin = db.prepare("SELECT id, name FROM people WHERE is_admin = 1 AND active = 1 ORDER BY id LIMIT 1").get() as { id: number; name: string } | undefined;
  if (!admin) return;
  console.log(`\nNo admin has signed in yet. Sign-in link for ${admin.name} (works once, for 7 days):\n  ${createSigninLink(db, admin.id, null)}\n`);
}

function localHour(now: Date): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(now));
}

/** Runs every minute: approval reminders, and the nightly QuickBooks read. */
function startScheduler(db: DB, notifier: Notifier): void {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sendReminders({ db, notifier });
      const batch = runDailyCheckIfDue(db);
      if (batch) console.log("Started the daily website check:", batch);
      const now = new Date();
      const today = todayIn(config.timezone, now);
      if (qboConfigured() && loadTokens(db) && localHour(now) === config.quickbooks.syncHour && getSetting(db, "qbo_nightly_date") !== today) {
        setSetting(db, "qbo_nightly_date", today);
        const result = await syncQuickBooks(db, new QboClient(db));
        console.log("Nightly QuickBooks sync:", result);
      }
    } catch (err) {
      console.error("Scheduled job failed:", err);
    } finally {
      running = false;
    }
  }, 60_000);
}

const db = openDb(config.databasePath);
bootstrapAdmin(db);
applyDailyCheckDefaults(db);
printFirstSigninLink(db);
const notifier = pushNotifier(db);
const app = createApp({ db, notifier });
startPriceCheckWorker({ db, onFinished: (check) => afterCheck({ db, notifier }, check) });
startScheduler(db, notifier);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Parts bot listening on port ${info.port}`);
  if (!process.env.ANTHROPIC_API_KEY) console.log("ANTHROPIC_API_KEY is not set: the bot can't answer technicians yet.");
});
