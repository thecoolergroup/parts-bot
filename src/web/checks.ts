import { firstCheckHouses } from "../requests.js";
// Admin pages for supply house website checks: test one site or all of them, see each step
// with screenshots, and set up the daily check that catches a site that stopped working.

import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { html } from "hono/html";
import { type DB, audit, getSetting, getSupplyHouse, listSupplyHouses, requestCode, setSetting } from "../db.js";
import {
  type PriceCheck,
  checkResult,
  checkSteps,
  checksInBatch,
  enqueueAll,
  enqueueCheck,
  getCheck,
  lastSuccessfulCheck,
  lastWebsiteCheck,
  shotsDir,
} from "../priceChecks.js";
import { DEFAULT_DAILY_HOUR } from "../checkEvents.js";
import { hasLogin } from "../supplyLogins.js";
import { type Body, flash, localTime, page } from "./layout.js";
import type { AppEnv } from "./tech.js";

const STATUS_WORDS: Record<PriceCheck["status"], [string, string]> = {
  queued: ["Waiting", "pending"],
  running: ["Checking…", "pending"],
  done: ["Worked", "covered"],
  failed: ["Didn't work", "cancelled"],
};

export function checkPill(c: PriceCheck | undefined): Body {
  if (!c) return html`<span class="pill not_covered">Not tested</span>`;
  const [label, cls] = STATUS_WORDS[c.status];
  return html`<span class="pill ${cls}">${label}</span>`;
}

function priceLine(c: PriceCheck): Body {
  if (c.status === "failed") return html`<span class="muted">${c.error}</span>`;
  if (c.status !== "done") return html`<span class="muted">${c.status === "running" ? "Working on it…" : "In line"}</span>`;
  const r = checkResult(c);
  const item = r && r.best !== null ? r.items[r.best] : undefined;
  if (!r?.found || !item) return html`<span class="muted">Website worked, but the part wasn't found${r?.notes ? `: ${r.notes}` : ""}</span>`;
  return html`<strong>${item.price !== null ? `$${item.price.toFixed(2)}` : item.price_text || "No price"}</strong>
    · ${item.in_stock === null ? item.stock_text || "stock not shown" : item.in_stock ? "In stock" : "Out of stock"}
    ${item.part_number ? html`· ${item.part_number}` : ""}`;
}

const cost = (cents: number) => (cents > 0 ? `about ${cents < 1 ? "<1" : Math.round(cents)}¢` : "");

const unfinished = (checks: PriceCheck[]) => checks.some((c) => c.status === "queued" || c.status === "running");
const autoRefresh = (on: boolean) => (on ? html`<script>setTimeout(function () { if (!document.hidden) location.reload(); else setInterval(function () { if (!document.hidden) location.reload(); }, 3000); }, 5000);</script>` : "");

/** "Last successful check: Dec 19, 9:04 PM" (or "Never" when no check has worked yet). */
export function lastSuccessLine(ok: PriceCheck | undefined): Body {
  return ok
    ? html`<div class="muted">✓ Last successful check: ${localTime(ok.finished_at ?? ok.created_at)}</div>`
    : html`<div class="muted">✓ Last successful check: never</div>`;
}

/** Card on the Settings page. */
export function websiteChecksCard(db: DB): Body {
  const houses = listSupplyHouses(db).filter((h) => h.website_url);
  const part = getSetting(db, "daily_check_part") ?? "";
  const description = getSetting(db, "daily_check_description") ?? "";
  const hour = Number(getSetting(db, "daily_check_hour") ?? DEFAULT_DAILY_HOUR);
  const firstIds = new Set(firstCheckHouses(db).map((h) => h.id));
  return html`<div class="card" id="website-checks">
    <h2>Website price checks</h2>
    <p class="muted">When a technician submits a request, the bot signs in to each suggested supplier's website and reads your price and stock. Up to 3 sites are checked at once; more wait in line.</p>
    <form method="post" action="/admin/checks/test-all" style="margin-bottom:12px">
      <p><label>Part # to test<br /><input type="text" name="part_number" placeholder="e.g. Genteq 3729" required /></label></p>
      <p><label>Description (optional)<br /><input type="text" name="part_description" placeholder="e.g. 1/4 HP condenser fan motor" /></label></p>
      <button>Test all websites</button>
    </form>
    <div class="list">
      ${houses.length === 0 ? html`<p class="muted">No supply house has a website address yet.</p>` : ""}
      ${houses.map((h) => {
        const last = lastWebsiteCheck(db, h.id);
        const ok = lastSuccessfulCheck(db, h.id);
        return html`<a class="item linkitem" href="${last ? `/admin/checks/${last.id}` : `/admin/supply-houses/${h.id}#test`}">
          <div class="item-head"><strong>${h.name}</strong> ${checkPill(last)}</div>
          ${last ? html`<div>${priceLine(last)}</div><div class="muted">${last.part_number || last.part_description} · ${localTime(last.finished_at ?? last.created_at)}</div>` : ""}
          ${lastSuccessLine(ok)}
          ${!hasLogin(h) ? html`<div class="muted">No login saved</div>` : ""}
        </a>`;
      })}
    </div>
    <h3 style="margin-top:16px">Always check first</h3>
    <p class="muted">On every request, the top 3 supply houses are checked first: the ones ticked here, plus the supply house for the maker of the original part (for example Trane Supply for a Trane part). If a spot is left, the best match for the brand and part type fills it.</p>
    <form method="post" action="/admin/checks/first">
      <div class="list">
        ${listSupplyHouses(db).map(
          (h) => html`<label class="row" style="gap:8px"><input type="checkbox" name="house" value="${h.id}" ${firstIds.has(h.id) ? "checked" : ""} style="width:auto" />${h.name}${h.website_url ? "" : html` <span class="muted">(no website saved)</span>`}</label>`,
        )}
      </div>
      <p><button>Save</button></p>
    </form>
    <h3 style="margin-top:16px">Daily check</h3>
    <p class="muted">Every day at this time the bot checks every website with this part and notifies admins if a site stopped working, so it's fixed before a tech needs it. Leave the part empty to turn it off.</p>
    <form method="post" action="/admin/checks/daily">
      <p><label>Test part #<br /><input type="text" name="part_number" value="${part}" placeholder="e.g. Genteq 3729" /></label></p>
      <p><label>Description (optional)<br /><input type="text" name="part_description" value="${description}" placeholder="e.g. 1/4 HP condenser fan motor" /></label></p>
      <p><label>Time<br /><select name="hour">
        ${Array.from({ length: 24 }, (_, h) => html`<option value="${h}" ${h === hour ? "selected" : ""}>${h === 0 ? "12" : h > 12 ? h - 12 : h}:00 ${h < 12 ? "AM" : "PM"}</option>`)}
      </select></label></p>
      <p><button>Save daily check</button> <a href="/admin/checks">See all checks</a></p>
    </form>
  </div>`;
}

/** Card on a supply house's page. */
export function houseTestCard(db: DB, houseId: number): Body {
  const house = getSupplyHouse(db, houseId)!;
  const last = lastWebsiteCheck(db, houseId);
  return html`<div class="card" id="test">
    <h2>Test this website</h2>
    ${!house.website_url
      ? html`<p class="muted">Save a website address first.</p>`
      : html`<p class="muted">Signs in, searches for the part, and reads your price and stock. Takes a minute or two. You'll see each step with a screenshot.</p>
          <form method="post" action="/admin/supply-houses/${house.id}/test" class="row">
            <input type="text" name="part_number" placeholder="e.g. Genteq 3729" required style="flex:1;min-width:0" />
            <button>Test</button>
          </form>
          ${last ? html`<p>Last check: ${checkPill(last)} <a href="/admin/checks/${last.id}">${localTime(last.finished_at ?? last.created_at)}</a></p>` : ""}
          <p>${lastSuccessLine(lastSuccessfulCheck(db, houseId))}</p>`}
    ${house.browser_tips
      ? html`<details><summary class="muted">What the bot learned about this site</summary><p class="muted" style="white-space:pre-wrap">${house.browser_tips}</p></details>`
      : ""}
    ${house.browser_state_enc || house.browser_tips
      ? html`<form method="post" action="/admin/supply-houses/${house.id}/forget-website" onsubmit="return confirm('Sign the bot out of this website and forget what it learned?')">
          <button class="light small">Start fresh on this website</button>
        </form>`
      : ""}
  </div>`;
}

export function registerChecks(app: Hono<AppEnv>, db: DB): void {
  app.post("/admin/supply-houses/:id{[0-9]+}/test", async (c) => {
    const house = getSupplyHouse(db, Number(c.req.param("id")));
    if (!house) return c.text("Not found", 404);
    const form = await c.req.parseBody();
    const part = String(form.part_number ?? "").trim();
    if (!part || !house.website_url) return c.redirect(`/admin/supply-houses/${house.id}?msg=${encodeURIComponent("Enter a part number, and save a website address first.")}`);
    const id = enqueueCheck(db, { kind: "test", house_id: house.id, part_number: part, part_description: "", brand: "", created_by: c.get("person").name });
    audit(db, c.get("person").name, "website_test", `${house.name}: ${part}`);
    return c.redirect(`/admin/checks/${id}`);
  });

  app.post("/admin/supply-houses/:id{[0-9]+}/forget-website", (c) => {
    const id = Number(c.req.param("id"));
    db.prepare("UPDATE supply_houses SET browser_state_enc = '', browser_tips = '' WHERE id = ?").run(id);
    audit(db, c.get("person").name, "website_forgotten", String(id));
    return c.redirect(`/admin/supply-houses/${id}?msg=${encodeURIComponent("The bot will sign in fresh next time.")}`);
  });

  app.post("/admin/checks/test-all", async (c) => {
    const form = await c.req.parseBody();
    const part = String(form.part_number ?? "").trim();
    if (!part) return c.redirect("/admin/settings#website-checks");
    const batch = enqueueAll(db, "test", { part_number: part, part_description: String(form.part_description ?? ""), brand: "" }, c.get("person").name);
    audit(db, c.get("person").name, "website_test_all", part);
    return c.redirect(`/admin/checks?batch=${encodeURIComponent(batch)}`);
  });

  app.post("/admin/checks/first", async (c) => {
    const form = await c.req.parseBody({ all: true });
    const ids = ([] as unknown[]).concat(form.house ?? []).map(Number).filter((n) => listSupplyHouses(db).some((h) => h.id === n));
    setSetting(db, "first_check_house_ids", ids.join(","));
    const names = firstCheckHouses(db).map((h) => h.name);
    audit(db, c.get("person").name, "first_check_saved", names.join(", ") || "none");
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(names.length ? `Always checked first: ${names.join(", ")}.` : "No supply house is always checked first now.")}#website-checks`);
  });

  app.post("/admin/checks/daily", async (c) => {
    const form = await c.req.parseBody();
    setSetting(db, "daily_check_part", String(form.part_number ?? "").trim());
    setSetting(db, "daily_check_description", String(form.part_description ?? "").trim());
    const hour = Math.min(23, Math.max(0, Number(form.hour ?? 5) || 0));
    setSetting(db, "daily_check_hour", String(hour));
    audit(db, c.get("person").name, "daily_check_saved", `${form.part_number} at ${hour}:00`);
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(String(form.part_number ?? "").trim() ? "Daily website check saved." : "Daily website check turned off.")}#website-checks`);
  });

  app.get("/admin/checks", (c) => {
    const batch = c.req.query("batch");
    const checks = batch
      ? checksInBatch(db, batch)
      : (db.prepare("SELECT * FROM price_checks ORDER BY id DESC LIMIT 100").all() as PriceCheck[]);
    const houses = new Map(listSupplyHouses(db).map((h) => [h.id, h.name]));
    const total = checks.reduce((sum, ch) => sum + ch.cost_cents, 0);
    return c.html(
      page(
        "Website checks",
        html`<div class="card">
            <h2>${batch ? `Checking every website for ${checks[0]?.part_number ?? "a part"}` : "Recent website checks"}</h2>
            ${batch && unfinished(checks) ? html`<p class="muted">Up to 3 sites run at once. This page updates by itself.</p>` : ""}
            <div class="list">
              ${checks.length === 0 ? html`<p class="muted">No checks yet.</p>` : ""}
              ${checks.map(
                (ch) => html`<a class="item linkitem" href="/admin/checks/${ch.id}">
                  <div class="item-head"><strong>${houses.get(ch.house_id) ?? "?"}</strong> ${checkPill(ch)}</div>
                  <div>${priceLine(ch)}</div>
                  <div class="muted">${ch.kind === "request" && ch.request_id ? `Request #${requestCode(ch.request_id)}` : ch.kind === "daily" ? "Daily check" : "Test"}
                    · ${ch.part_number || ch.part_description} · ${localTime(ch.created_at)} ${cost(ch.cost_cents) ? `· ${cost(ch.cost_cents)}` : ""}</div>
                </a>`,
              )}
            </div>
            ${total > 0 ? html`<p class="muted">AI cost for these checks: ${cost(total)}.</p>` : ""}
          </div>
          ${autoRefresh(unfinished(checks))}`,
        { person: c.get("person"), area: "admin" },
      ),
    );
  });

  app.get("/admin/checks/:id{[0-9]+}", (c) => {
    const check = getCheck(db, Number(c.req.param("id")));
    if (!check) return c.text("Not found", 404);
    const house = getSupplyHouse(db, check.house_id);
    const result = checkResult(check);
    const steps = checkSteps(check);
    return c.html(
      page(
        `${house?.name ?? "Website"} check`,
        html`${flash(c.req.query("msg"))}
          <div class="card">
            <div class="item-head"><h2 style="margin:0">${house?.name ?? "Supply house"}</h2> ${checkPill(check)}</div>
            <p>Part: <strong>${check.part_number || check.part_description}</strong>${check.part_number && check.part_description ? html` · ${check.part_description}` : ""}</p>
            <p class="muted">
              ${check.kind === "request" && check.request_id ? html`For <a href="/admin/requests/${check.request_id}">request #${requestCode(check.request_id)}</a> · ` : ""}
              Started ${localTime(check.started_at ?? check.created_at)}${check.finished_at ? ` · finished ${localTime(check.finished_at)}` : ""}
              ${cost(check.cost_cents) ? ` · AI cost ${cost(check.cost_cents)}` : ""}
            </p>
            ${check.status === "queued" ? html`<p>Waiting for a free slot (up to 3 websites are checked at once).</p>` : ""}
            ${check.status === "failed" ? html`<div class="warn">${check.error}</div>` : ""}
            ${result
              ? html`<p>${result.signed_in ? "Signed in to your account." : html`<strong>Not signed in</strong>: prices may not be your account prices.`}</p>
                  ${result.items.length
                    ? html`<table class="stack">
                        <tr><th>Part #</th><th>Description</th><th>Price</th><th>Stock</th></tr>
                        ${result.items.map(
                          (i) => html`<tr>
                            <td data-label="Part #">${i.part_number}</td>
                            <td data-label="Description">${i.description}</td>
                            <td data-label="Price">${i.price !== null ? `$${i.price.toFixed(2)}` : html`<span class="muted">${i.price_text || "Not shown"}</span>`}</td>
                            <td data-label="Stock">${i.in_stock === null ? "" : i.in_stock ? "In stock" : "Out of stock"} <span class="muted">${i.stock_text}</span></td>
                          </tr>`,
                        )}
                      </table>`
                    : html`<p>The part wasn't found on this website.</p>`}
                  ${result.notes ? html`<p class="muted">${result.notes}</p>` : ""}`
              : ""}
            ${house ? html`<p><a href="/admin/supply-houses/${house.id}#test">Test again or change this supply house</a></p>` : ""}
          </div>
          <div class="card">
            <h2>Steps</h2>
            ${steps.length === 0 ? html`<p class="muted">No steps yet.</p>` : ""}
            <ol class="steps">
              ${steps.map(
                (s) => html`<li>
                  <strong>${s.action}</strong> ${s.detail}
                  <div class="muted" style="overflow-wrap:anywhere">${s.url}</div>
                  ${s.shot
                    ? html`<a href="/admin/checks/${check.id}/shots/${s.shot}" target="_blank"><img src="/admin/checks/${check.id}/shots/${s.shot}" alt="Screenshot" loading="lazy" style="max-width:100%;border:1px solid #ddd;border-radius:6px;margin:4px 0 10px" /></a>`
                    : ""}
                </li>`,
              )}
            </ol>
          </div>
          ${autoRefresh(check.status === "queued" || check.status === "running")}`,
        { person: c.get("person"), area: "admin", narrow: true },
      ),
    );
  });

  app.get("/admin/checks/:id{[0-9]+}/shots/:file", (c) => {
    const file = path.basename(c.req.param("file"));
    if (!/^\d+\.jpg$/.test(file)) return c.text("Not found", 404);
    const filePath = path.join(shotsDir(Number(c.req.param("id"))), file);
    if (!fs.existsSync(filePath)) return c.text("Not found", 404);
    return c.body(fs.readFileSync(filePath), 200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" });
  });
}
