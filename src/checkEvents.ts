// What happens when website checks finish: the tech's chat gets the prices for their request,
// and admins hear about any supply house website that failed the daily check.

import { config } from "./config.js";
import { type DB, type Person, getRequest, getSetting, getSupplyHouse, requestCode, setSetting } from "./db.js";
import type { Notifier } from "./notify.js";
import { type PriceCheck, checkResult, checksForRequest, checksInBatch, enqueueAll, pruneCheckShots } from "./priceChecks.js";
import { addStatusMessage } from "./requests.js";
import { todayIn } from "./warranty.js";
import { type DriveTimes, requestDriveTimes } from "./driveTimes.js";

const finished = (c: PriceCheck) => c.status === "done" || c.status === "failed";

export function priceSummary(db: DB, checks: PriceCheck[], drive: DriveTimes | null = null): string[] {
  return checks.map((c) => {
    const time = drive?.houses[String(c.house_id)];
    const name = `${getSupplyHouse(db, c.house_id)?.name ?? "Supply house"}${time ? ` (${time.minutes} min away)` : ""}`;
    if (c.status === "failed") return `${name}: couldn't check (${c.error || "unknown problem"})`;
    const result = checkResult(c);
    const item = result && result.best !== null ? result.items[result.best] : undefined;
    if (!result?.found || !item) return `${name}: not found on their website`;
    const price = item.price !== null ? `$${item.price.toFixed(2)}` : item.price_text || "no price shown";
    const stock = item.in_stock === null ? item.stock_text || "stock not shown" : item.in_stock ? `in stock${item.stock_text ? ` (${item.stock_text})` : ""}` : "out of stock";
    return `${name}: ${price}, ${stock}${item.part_number ? ` · ${item.part_number}` : ""}`;
  });
}

function admins(db: DB): Person[] {
  return db.prepare("SELECT * FROM people WHERE is_admin = 1 AND active = 1").all() as Person[];
}

export async function afterCheck(ctx: { db: DB; notifier: Notifier }, check: PriceCheck): Promise<void> {
  const { db } = ctx;
  if (check.kind === "request" && check.request_id) {
    const all = checksForRequest(db, check.request_id);
    if (!all.every(finished)) return;
    const req = getRequest(db, check.request_id);
    if (!req || req.status === "cancelled") return;
    addStatusMessage(db, req, `Website prices for #${requestCode(req.id)}: ${priceSummary(db, all, requestDriveTimes(req)).join(" · ")}`);
    // A supplier site that didn't work during a tech's request: tell the office right away, once per request.
    const failed = all.filter((c) => c.status === "failed");
    if (failed.length) {
      const names = failed.map((c) => getSupplyHouse(db, c.house_id)?.name ?? "?").join(", ");
      const reason = failed[0].error ? ` (${failed[0].error.slice(0, 120)})` : "";
      for (const admin of admins(db)) {
        await ctx.notifier.notify(admin, {
          title: `Website check failed on request #${requestCode(req.id)}`,
          body: `${names} didn't work${reason}. Prices from ${failed.length === 1 ? "that site" : "those sites"} are missing for this request.`,
          url: failed.length === 1 ? `/admin/checks/${failed[0].id}` : `/admin/requests/${req.id}`,
        });
      }
    }
    return;
  }
  if (check.kind === "daily" && check.batch) {
    const all = checksInBatch(db, check.batch);
    if (!all.every(finished)) return;
    const failed = all.filter((c) => c.status === "failed");
    setSetting(db, "daily_check_last", JSON.stringify({ batch: check.batch, total: all.length, failed: failed.length }));
    if (failed.length === 0) return;
    const names = failed.map((c) => getSupplyHouse(db, c.house_id)?.name ?? "?").join(", ");
    for (const admin of admins(db)) {
      await ctx.notifier.notify(admin, {
        title: `Website check: ${failed.length} of ${all.length} supply house sites failed`,
        body: `${names}. Open to see what went wrong.`,
        url: `/admin/checks?batch=${encodeURIComponent(check.batch)}`,
      });
    }
  }
}

function localHour(now: Date): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", hourCycle: "h23" }).format(now));
}

export const DEFAULT_DAILY_HOUR = 21; // 9 PM
export const DEFAULT_DAILY_PART = "Genteq 3729";

/** The daily check runs at 9 PM with a common motor unless an admin changes it in Settings. Applied once. */
export function applyDailyCheckDefaults(db: DB): void {
  if (getSetting(db, "daily_check_defaults_v1")) return;
  setSetting(db, "daily_check_hour", String(DEFAULT_DAILY_HOUR));
  if (!getSetting(db, "daily_check_part")?.trim()) setSetting(db, "daily_check_part", DEFAULT_DAILY_PART);
  setSetting(db, "daily_check_defaults_v1", "1");
}

/** Once a day at the chosen hour, check every website with the test part. Called every minute. */
export function runDailyCheckIfDue(db: DB, now = new Date()): string | undefined {
  const part = getSetting(db, "daily_check_part")?.trim();
  if (!part) return undefined;
  const hour = Number(getSetting(db, "daily_check_hour") ?? DEFAULT_DAILY_HOUR);
  const today = todayIn(config.timezone, now);
  if (localHour(now) !== hour || getSetting(db, "daily_check_date") === today) return undefined;
  setSetting(db, "daily_check_date", today);
  pruneCheckShots(db);
  return enqueueAll(db, "daily", { part_number: part, part_description: getSetting(db, "daily_check_description") ?? "", brand: "" }, "daily check");
}
