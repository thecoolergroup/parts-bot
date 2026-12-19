// The queue of website checks. Several techs can submit at once: checks wait in the database and
// run up to BROWSER_CONCURRENCY at a time (default 3), never two at once on the same supply house
// (they share one login). The queue survives restarts.

import fs from "node:fs";
import path from "node:path";
import type { Browser } from "playwright";
import { runSiteCheck, type CheckResult, type CheckStep } from "./browser/siteCheck.js";
import { config } from "./config.js";
import { type DB, getSupplyHouse } from "./db.js";

export type CheckKind = "request" | "test" | "daily";
export type CheckStatus = "queued" | "running" | "done" | "failed";

export interface PriceCheck {
  id: number;
  kind: CheckKind;
  batch: string;
  request_id: number | null;
  house_id: number;
  part_number: string;
  part_description: string;
  brand: string;
  status: CheckStatus;
  result_json: string;
  error: string;
  steps_json: string;
  cost_cents: number;
  created_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export function checkResult(c: PriceCheck): CheckResult | null {
  if (!c.result_json) return null;
  try {
    return JSON.parse(c.result_json) as CheckResult;
  } catch {
    return null;
  }
}

export function checkSteps(c: PriceCheck): CheckStep[] {
  try {
    return JSON.parse(c.steps_json) as CheckStep[];
  } catch {
    return [];
  }
}

export function getCheck(db: DB, id: number): PriceCheck | undefined {
  return db.prepare("SELECT * FROM price_checks WHERE id = ?").get(id) as PriceCheck | undefined;
}

export function checksForRequest(db: DB, requestId: number): PriceCheck[] {
  return db.prepare("SELECT * FROM price_checks WHERE request_id = ? ORDER BY id").all(requestId) as PriceCheck[];
}

export function checksInBatch(db: DB, batch: string): PriceCheck[] {
  return db.prepare("SELECT * FROM price_checks WHERE batch = ? ORDER BY id").all(batch) as PriceCheck[];
}

/** The most recent finished test or daily check per supply house: is its website check working? */
export function lastWebsiteCheck(db: DB, houseId: number): PriceCheck | undefined {
  return db
    .prepare("SELECT * FROM price_checks WHERE house_id = ? AND status IN ('done','failed') ORDER BY id DESC LIMIT 1")
    .get(houseId) as PriceCheck | undefined;
}

/** The last check on this supply house's website that worked (signed in and read the page). */
export function lastSuccessfulCheck(db: DB, houseId: number): PriceCheck | undefined {
  return db.prepare("SELECT * FROM price_checks WHERE house_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(houseId) as
    | PriceCheck
    | undefined;
}

export function shotsDir(checkId: number): string {
  return path.join(config.mediaDir, "checks", String(checkId));
}

let kick: () => void = () => {};

export function enqueueCheck(
  db: DB,
  c: { kind: CheckKind; batch?: string; request_id?: number | null; house_id: number; part_number: string; part_description: string; brand: string; created_by: string },
): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO price_checks (kind, batch, request_id, house_id, part_number, part_description, brand, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.kind, c.batch ?? "", c.request_id ?? null, c.house_id, c.part_number.trim(), c.part_description.trim(), c.brand.trim(), c.created_by)
      .lastInsertRowid,
  );
  kick();
  return id;
}

/** Houses whose website can be checked: those with a website address. */
export function checkableHouseIds(db: DB): number[] {
  return (db.prepare("SELECT id FROM supply_houses WHERE website_url != '' ORDER BY sort_order, name").all() as Array<{ id: number }>).map((r) => r.id);
}

/** Check every website for one part ("Test all websites", and the daily check). Returns the batch id. */
export function enqueueAll(db: DB, kind: "test" | "daily", part: { part_number: string; part_description: string; brand: string }, createdBy: string): string {
  const batch = `${kind}-${Date.now().toString(36)}`;
  for (const houseId of checkableHouseIds(db)) enqueueCheck(db, { kind, batch, house_id: houseId, ...part, created_by: createdBy });
  return batch;
}

export interface WorkerOptions {
  db: DB;
  concurrency?: number;
  launch?: () => Promise<Browser>;
  run?: typeof runSiteCheck;
  onFinished?: (check: PriceCheck) => Promise<void> | void;
  idleCloseMs?: number;
}

async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright");
  return chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
}

export interface Worker {
  kick(): void;
  /** Resolves when nothing is queued or running (tests). */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

export function startPriceCheckWorker(opts: WorkerOptions): Worker {
  const { db } = opts;
  const concurrency = Math.max(1, opts.concurrency ?? Number(process.env.BROWSER_CONCURRENCY ?? 3));
  const run = opts.run ?? runSiteCheck;
  const running = new Map<number, Promise<void>>(); // check id -> job
  const busyHouses = new Set<number>();
  let browser: Promise<Browser> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  let idleWaiters: Array<() => void> = [];

  // Checks cut off by a restart go back in the queue, unless they were cut off twice already
  // (for example the server ran out of memory), so one bad check can't crash it over and over.
  db.prepare(
    `UPDATE price_checks SET status = 'failed', finished_at = datetime('now'),
       error = 'The server restarted during this check twice. It may need more memory (Render Standard plan).'
     WHERE status = 'running' AND attempts >= 2`,
  ).run();
  db.prepare("UPDATE price_checks SET status = 'queued', started_at = NULL WHERE status = 'running'").run();

  const getBrowser = async (): Promise<Browser> => {
    if (idleTimer) clearTimeout(idleTimer);
    browser ??= (opts.launch ?? launchChromium)().catch((err) => {
      browser = undefined;
      throw err;
    });
    const b = await browser;
    if (!b.isConnected()) {
      browser = undefined;
      return getBrowser();
    }
    return b;
  };

  const closeWhenIdle = () => {
    if (running.size > 0 || !browser) return;
    idleTimer = setTimeout(async () => {
      if (running.size > 0 || !browser) return;
      const b = browser;
      browser = undefined;
      await (await b).close().catch(() => {});
    }, opts.idleCloseMs ?? 3 * 60_000);
    idleTimer.unref?.();
  };

  const next = (): PriceCheck | undefined => {
    const rows = db
      .prepare(
        `SELECT c.* FROM price_checks c LEFT JOIN requests r ON r.id = c.request_id
         WHERE c.status = 'queued'
         ORDER BY CASE c.kind WHEN 'request' THEN 0 WHEN 'test' THEN 1 ELSE 2 END, c.id LIMIT 50`,
      )
      .all() as PriceCheck[];
    return rows.find((r) => !busyHouses.has(r.house_id));
  };

  const pump = () => {
    if (stopped) return;
    while (running.size < concurrency) {
      const check = next();
      if (!check) break;
      busyHouses.add(check.house_id);
      db.prepare("UPDATE price_checks SET status = 'running', attempts = attempts + 1, started_at = datetime('now') WHERE id = ?").run(check.id);
      const job = runOne(check).finally(() => {
        running.delete(check.id);
        busyHouses.delete(check.house_id);
        if (running.size === 0 && !next()) {
          closeWhenIdle();
          const waiters = idleWaiters;
          idleWaiters = [];
          waiters.forEach((w) => w());
        }
        pump();
      });
      running.set(check.id, job);
    }
  };

  const finish = (id: number, status: CheckStatus, fields: { result?: CheckResult | null; error?: string; steps?: CheckStep[]; costCents?: number }) => {
    db.prepare(
      `UPDATE price_checks SET status = ?, result_json = ?, error = ?, steps_json = COALESCE(?, steps_json), cost_cents = cost_cents + ?,
         finished_at = datetime('now') WHERE id = ?`,
    ).run(status, fields.result ? JSON.stringify(fields.result) : "", fields.error ?? "", fields.steps ? JSON.stringify(fields.steps) : null, fields.costCents ?? 0, id);
  };

  const runOne = async (check: PriceCheck): Promise<void> => {
    try {
      const house = getSupplyHouse(db, check.house_id);
      const request = check.request_id
        ? (db.prepare("SELECT status FROM requests WHERE id = ?").get(check.request_id) as { status: string } | undefined)
        : undefined;
      if (!house || !house.website_url) {
        finish(check.id, "failed", { error: "No website address is saved for this supply house." });
      } else if (request?.status === "cancelled") {
        finish(check.id, "failed", { error: "The request was cancelled." });
      } else {
        const outcome = await run({
          db,
          house,
          partNumber: check.part_number,
          description: check.part_description,
          brand: check.brand,
          shotsDir: shotsDir(check.id),
          browser: await getBrowser(),
          onProgress: (steps) => db.prepare("UPDATE price_checks SET steps_json = ? WHERE id = ?").run(JSON.stringify(steps), check.id),
        });
        finish(check.id, outcome.ok ? "done" : "failed", {
          result: outcome.result,
          error: outcome.error,
          steps: outcome.steps,
          costCents: outcome.costCents,
        });
      }
    } catch (err) {
      console.error("Website check crashed:", err);
      finish(check.id, "failed", { error: `The check couldn't run: ${(err as Error).message.split("\n")[0].slice(0, 200)}` });
    }
    try {
      await opts.onFinished?.(getCheck(db, check.id)!);
    } catch (err) {
      console.error("After-check step failed:", err);
    }
  };

  kick = pump;
  setImmediate(pump);

  return {
    kick: pump,
    idle: () =>
      new Promise<void>((resolve) => {
        if (running.size === 0 && !next()) resolve();
        else idleWaiters.push(resolve);
      }),
    stop: async () => {
      stopped = true;
      kick = () => {};
      await Promise.allSettled(running.values());
      if (idleTimer) clearTimeout(idleTimer);
      if (browser) await (await browser).close().catch(() => {});
      browser = undefined;
    },
  };
}

/** Delete screenshots of checks older than `days`. */
export function pruneCheckShots(db: DB, days = 14): void {
  const old = db.prepare("SELECT id FROM price_checks WHERE created_at < datetime('now', ?)").all(`-${days} days`) as Array<{ id: number }>;
  for (const { id } of old) fs.rmSync(shotsDir(id), { recursive: true, force: true });
}
