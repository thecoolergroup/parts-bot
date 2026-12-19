import { requestCode } from "../db.js";
import type { FoundItem } from "../browser/siteCheck.js";
import { type PriceCheck, checkResult } from "../priceChecks.js";
import { requestDriveTimes } from "../driveTimes.js";
// Shared page frame, styles and the request view used by both the technician app and the office pages.

import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { appName, config } from "../config.js";
import type { PartsRequest, Person } from "../db.js";
import { requestAlternatives, requestOptions, type SupplyOption } from "../requests.js";
import { type WarrantyResult, formatDate } from "../warranty.js";

export type Body = HtmlEscapedString | Promise<HtmlEscapedString>;

const STYLE = `
*{box-sizing:border-box}
body{font-family:-apple-system,system-ui,Segoe UI,Roboto,sans-serif;margin:0;color:#1d2330;background:#f5f6f8;-webkit-text-size-adjust:100%}
header{background:#123b5c;color:#fff;padding:10px 16px;display:flex;gap:16px;align-items:center;flex-wrap:wrap;position:sticky;top:0;z-index:5}
header a{color:#fff;text-decoration:none;font-weight:600}header .who{margin-left:auto;font-weight:400;opacity:.85;font-size:14px}
main{max-width:960px;margin:0 auto;padding:16px}
main.narrow{max-width:640px}
.card{background:#fff;border-radius:12px;padding:16px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.card h2{margin-top:0}
table{width:100%;border-collapse:collapse}th,td{padding:8px 6px;border-bottom:1px solid #e3e6ea;text-align:left;vertical-align:top;font-size:14px}
th{font-size:12px;text-transform:uppercase;color:#5b6575}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.pending{background:#fff3cd;color:#7a5600}.approved,.direct{background:#d8f3e3;color:#11633a}.denied,.cancelled{background:#f8d7da;color:#842029}
.covered{background:#d8f3e3;color:#11633a}.not_covered{background:#eceef1;color:#3b4350}.check,.unknown{background:#fff3cd;color:#7a5600}
pre{white-space:pre-wrap;font-family:inherit;margin:0}
input,select,textarea{font-family:inherit;font-size:16px;padding:8px;border:1px solid #c5cbd3;border-radius:8px}
input[type=text],input[type=tel],input[type=password],textarea{width:100%}
button,.button{display:inline-block;font-size:16px;padding:10px 16px;border:0;border-radius:8px;background:#123b5c;color:#fff;cursor:pointer;text-decoration:none;font-family:inherit}
button.green{background:#1d7a46}button.red{background:#b02a37}button.small,.button.small{padding:6px 10px;font-size:14px}
button.light,.button.light{background:#e7edf3;color:#123b5c}
.big{display:block;width:100%;text-align:center;padding:16px;font-size:18px;font-weight:600}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:#5b6575;font-size:14px}
.filters{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px;align-items:end}.filters label{margin:0}.filters select,.filters input{width:100%;box-sizing:border-box}@media(min-width:760px){.filters{grid-template-columns:repeat(5,1fr) auto}}
.photos img{max-width:160px;max-height:160px;border-radius:8px;margin:4px;object-fit:cover}
.note{overflow-wrap:anywhere;background:#eef4fa;border-left:4px solid #123b5c;padding:8px 12px;margin:8px 0;border-radius:4px}
.warn{overflow-wrap:anywhere;background:#fff3cd;border-left:4px solid #b88700;padding:8px 12px;margin:8px 0;border-radius:4px}
.timeline{list-style:none;padding:0;margin:0}
.timeline li{position:relative;padding:0 0 14px 28px}
.timeline li:before{content:"";position:absolute;left:6px;top:4px;width:12px;height:12px;border-radius:50%;background:#c5cbd3}
.timeline li:after{content:"";position:absolute;left:11px;top:18px;bottom:0;width:2px;background:#e3e6ea}
.timeline li:last-child:after{display:none}
.timeline li.done:before{background:#1d7a46}.timeline li.now:before{background:#e0a800;box-shadow:0 0 0 4px #fff3cd}.timeline li.bad:before{background:#b02a37}
.timeline .when{color:#5b6575;font-size:13px}
.option{border:1px solid #e3e6ea;border-radius:10px;padding:12px;margin-bottom:8px}
.option.best{border-color:#1d7a46;box-shadow:0 0 0 1px #1d7a46}
.option .facts{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}
.option .fact{background:#f5f6f8;border-radius:6px;padding:6px;text-align:center;font-size:13px}
.option .fact b{display:block;font-size:15px}
.reqcard{display:block;color:inherit;text-decoration:none}
.reqcard .cardlink{display:block;color:inherit;text-decoration:none}.reqcard .cardlinks{margin-top:10px}
.list{display:flex;flex-direction:column;gap:8px;margin:8px 0}
.item{border:1px solid #e3e6ea;border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px}
.item.inactive{opacity:.6}
.linkitem{color:inherit;text-decoration:none;gap:4px}.linkitem:active{background:#f5f6f8}
.item-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.name-input{flex:1;min-width:160px;font-weight:600;width:auto}
.toggles{display:flex;flex-wrap:wrap;gap:6px}
.toggle{display:inline-flex;align-items:center;gap:6px;background:#f5f6f8;border-radius:999px;padding:6px 12px;font-size:15px;cursor:pointer}
.toggle input{width:18px;height:18px;margin:0}
.nowrap{white-space:nowrap}
.pull{position:fixed;top:env(safe-area-inset-top);left:50%;transform:translateX(-50%);margin-top:56px;background:#123b5c;color:#fff;padding:6px 14px;border-radius:999px;font-size:14px;z-index:20;box-shadow:0 2px 6px rgba(0,0,0,.2)}
.stack-title{display:none}
.tablewrap{overflow-x:auto}
@media (max-width:700px){
  main{padding:12px}
  header{gap:12px;padding:10px 12px}
  header .who .name{display:none}
  table.stack,table.stack tbody,table.stack tr,table.stack td{display:block;width:100%}
  table.stack tr:first-child{display:none}
  table.stack tr{border-bottom:1px solid #e3e6ea;padding:10px 0}
  table.stack td{border:0;padding:2px 0}
  table.stack td.wide-only{display:none}
  table.stack td.stack-title{display:block;font-weight:600;margin-bottom:4px}
  table.stack td[data-label]:before{content:attr(data-label) ": ";color:#5b6575;font-size:13px}
}
.reqcard .top{display:flex;justify-content:space-between;gap:8px;align-items:flex-start}
`;

// Pull down at the top of the page to reload. Phones turn this off for Home Screen apps, so the app adds it back.
const PULL_SCRIPT = `
// A message shown once (?msg=...) shouldn't come back on refresh.
(function(){
  var u = new URL(location.href);
  if (u.searchParams.has('msg')) { u.searchParams.delete('msg'); history.replaceState(null, '', u.pathname + (u.search || '') + u.hash); }
})();
(function(){
  var startY = null, pulled = 0, bar = null;
  function busy(){
    var t = document.getElementById('chat-text');
    var a = document.activeElement;
    return (t && t.value.trim()) || (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA'));
  }
  window.addEventListener('touchstart', function(e){
    startY = (window.scrollY <= 0 && !busy()) ? e.touches[0].clientY : null; pulled = 0;
  }, {passive:true});
  window.addEventListener('touchmove', function(e){
    if (startY === null) return;
    pulled = e.touches[0].clientY - startY;
    if (pulled <= 0) return;
    if (!bar) { bar = document.createElement('div'); bar.className = 'pull'; document.body.appendChild(bar); }
    bar.textContent = pulled > 80 ? 'Release to refresh' : 'Pull to refresh';
    bar.style.opacity = Math.min(1, pulled / 80);
  }, {passive:true});
  window.addEventListener('touchend', function(){
    if (startY !== null && pulled > 80) { if (bar) bar.textContent = 'Refreshing…'; location.reload(); return; }
    if (bar) { bar.remove(); bar = null; }
    startY = null;
  });
})();
`;

const NOTIFY_SCRIPT = `
(function(){
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function(){});
  var box = document.getElementById('notify-box');
  if (!box) return;
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  var standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  function show(html){ box.innerHTML = html; box.style.display = 'block'; }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    if (ios && !standalone) show('<div class="warn"><strong>Get notified when parts are approved:</strong> tap the Share button, then <strong>Add to Home Screen</strong>. Open the app from your Home Screen and turn on notifications here.</div>');
    return;
  }
  navigator.serviceWorker.ready.then(function(reg){
    return reg.pushManager.getSubscription().then(function(sub){
      if (sub && Notification.permission === 'granted') {
        fetch('/push/subscribe', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(sub)});
        return;
      }
      if (Notification.permission === 'denied') { show('<div class="warn">Notifications are blocked for this app. Turn them on in your phone settings to hear about approvals.</div>'); return; }
      show('<div class="warn"><strong>Turn on notifications</strong> so you know when a request is approved. <button id="notify-on" class="small">Turn on</button></div>');
      document.getElementById('notify-on').onclick = function(){
        Notification.requestPermission().then(function(p){
          if (p !== 'granted') { show('<div class="warn">Notifications were not allowed.</div>'); return; }
          return fetch('/push/key').then(function(r){return r.text();}).then(function(key){
            var pad = '='.repeat((4 - key.length % 4) % 4);
            var raw = atob((key + pad).replace(/-/g,'+').replace(/_/g,'/'));
            var arr = new Uint8Array(raw.length); for (var i=0;i<raw.length;i++) arr[i] = raw.charCodeAt(i);
            return reg.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:arr});
          }).then(function(sub){
            return fetch('/push/subscribe', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(sub)});
          }).then(function(){ show('<div class="note">Notifications are on for this phone.</div>'); });
        }).catch(function(){ show('<div class="warn">Couldn\\'t turn on notifications on this device.</div>'); });
      };
    });
  });
})();
`;

export interface PageOptions {
  person?: Person;
  area?: "tech" | "admin";
  narrow?: boolean;
  head?: Body | string;
}

export function page(title: string, content: Body, opts: PageOptions = {}): Body {
  const { person, area } = opts;
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" content="#123b5c" />
        <link rel="manifest" href="/manifest.webmanifest" />
        <link rel="apple-touch-icon" href="/icons/icon-180.png" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content="Parts" />
        <title>${title} · ${appName()}</title>
        <style>
          ${raw(STYLE)}
        </style>
        ${opts.head ?? ""}
      </head>
      <body>
        <header>
          <a href="${area === "admin" ? "/admin/" : "/app"}">Parts</a>
          ${person && area === "tech" ? html`<a href="/app/chat/new">+ New request</a>${person.is_admin ? html`<a href="/admin/">Office</a>` : ""}` : ""}
          ${person && area === "admin"
            ? html`<a href="/admin/">Requests</a><a href="/admin/records">Records</a><a href="/admin/settings">Settings</a>${person.is_tech
                  ? html`<a href="/app">My requests</a>`
                  : ""}`
            : ""}
          ${person ? html`<span class="who"><span class="name">${person.name} · </span><a href="/logout">Sign out</a></span>` : ""}
        </header>
        <main class="${opts.narrow ? "narrow" : ""}">${content}</main>
        ${person ? html`<script>${raw(NOTIFY_SCRIPT)}</script>` : ""}
        <script>${raw(PULL_SCRIPT)}</script>
      </body>
    </html>`;
}

export const checkbox = (name: string, on: number | boolean, disabled = false, form = "") =>
  html`<input type="checkbox" name="${name}" value="1" ${form ? raw(`form="${form}"`) : ""} ${on ? "checked" : ""} ${disabled ? "disabled" : ""} />`;

export const flash = (msg: string | undefined) => (msg ? html`<div class="note">${msg}</div>` : "");

const STATUS_LABELS: Record<string, string> = {
  pending: "Waiting for approval",
  approved: "Approved",
  denied: "Not approved",
  direct: "Ready (no approval needed)",
  cancelled: "Cancelled",
};

export function statusPill(status: string): Body {
  return html`<span class="pill ${status}">${STATUS_LABELS[status] ?? status}</span>`;
}

/** "2026-12-19 19:05:00" (UTC, from SQLite) -> "Dec 19, 2:05 PM" in the shop's time zone. */
export function localTime(utc: string | null | undefined): string {
  if (!utc) return "";
  const d = new Date(`${utc.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return utc;
  return new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

const WARRANTY_WORDS: Record<string, string> = { covered: "Covered", not_covered: "Not covered", check: "Office to check", unknown: "Unknown" };

export function warrantyBlock(req: PartsRequest): Body {
  const w = JSON.parse(req.warranty_json) as WarrantyResult;
  if (!w.parts) return html``;
  return html`<div class="card">
    <h2>Warranty</h2>
    <p><span class="pill ${w.parts.status}">Parts: ${WARRANTY_WORDS[w.parts.status]}</span> ${w.parts.basis}</p>
    <p>
      <span class="pill ${w.labor.status}">Labor: ${WARRANTY_WORDS[w.labor.status]}</span>
      ${w.labor.status === "covered" ? html`Our labor warranty runs until ${formatDate(w.labor.until!)}. Don't bill labor.` : w.labor.basis}
    </p>
    ${w.repairNotes.map((n) => html`<p class="muted">Also: ${n}</p>`)}
    ${w.serialDate ? html`<p class="muted">Serial date rule used: ${w.serialDate.rule}</p>` : ""}
  </div>`;
}

const ROLE_WORDS: Record<SupplyOption["role"], string> = { warranty_claim: "Warranty claim", if_covered: "If under warranty", buy: "Buy" };

function fact(label: string, value: string | null): Body {
  return html`<div class="fact"><b>${value ?? "—"}</b>${label}</div>`;
}

/** What a supplier's website said about the part, from the latest check for that house. */
export interface WebsiteFinding {
  status: "queued" | "running" | "done" | "failed";
  item: FoundItem | null;
  error: string;
  found: boolean;
}

export function websiteFindings(checks: PriceCheck[]): Map<number, WebsiteFinding> {
  const map = new Map<number, WebsiteFinding>();
  for (const c of checks) {
    const result = checkResult(c);
    const item = result && result.best !== null ? (result.items[result.best] ?? null) : null;
    map.set(c.house_id, { status: c.status, item, error: c.error, found: !!result?.found });
  }
  return map;
}

/** The house with the lowest price among those that have the part in stock (or unknown stock). */
function lowestPriceHouse(findings: Map<number, WebsiteFinding>): number | undefined {
  let best: { house: number; price: number } | undefined;
  for (const [house, f] of findings) {
    const price = f.item?.price;
    if (f.status !== "done" || price == null || f.item?.in_stock === false) continue;
    if (!best || price < best.price) best = { house, price };
  }
  return best?.house;
}

export function optionsBlock(req: PartsRequest, checks: PriceCheck[] = []): Body {
  const options = requestOptions(req);
  const alternatives = requestAlternatives(req);
  const findings = websiteFindings(checks);
  const cheapest = lowestPriceHouse(findings);
  const checking = [...findings.values()].some((f) => f.status === "queued" || f.status === "running");
  const drive = requestDriveTimes(req);
  const driveFor = (houseId: number) => drive?.houses[String(houseId)] ?? null;
  const closest = drive
    ? Object.entries(drive.houses)
        .filter((e): e is [string, NonNullable<(typeof e)[1]>] => !!e[1])
        .sort((a, b) => a[1].minutes - b[1].minutes)[0]?.[0]
    : undefined;
  const driveWaiting = !drive && req.tech_lat != null && config.driveTimes !== "off";
  return html`<div class="card">
    <h2>Where to get it</h2>
    ${options.length === 0 ? html`<p>Any supply house. No supplier matched this brand and part type.</p>` : ""}
    ${options.map((o, i) => {
      const f = findings.get(o.house_id);
      const item = f?.item ?? null;
      return html`<div class="option ${i === 0 ? "best" : ""}">
        <div class="row" style="justify-content:space-between">
          <strong>${i === 0 ? "★ " : ""}${o.name}</strong>
          <span class="row" style="gap:4px">
            ${cheapest === o.house_id ? html`<span class="pill covered">Lowest price</span>` : ""}
            ${closest === String(o.house_id) && options.length > 1 ? html`<span class="pill covered">Closest</span>` : ""}
            <span class="pill ${o.role === "warranty_claim" ? "covered" : o.role === "if_covered" ? "check" : "not_covered"}">${ROLE_WORDS[o.role]}</span>
          </span>
        </div>
        ${o.branch
          ? html`<div><a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${o.name} ${o.branch}`)}" target="_blank" rel="noopener">📍 ${o.branch}</a></div>`
          : ""}
        <div class="muted">${o.reason}</div>
        ${o.confirm_by_call
          ? html`<div class="warn" style="margin:8px 0 0">Call to confirm stock before driving there${o.phone
                ? html`: <a href="tel:${o.phone}">${o.phone}</a>`
                : ""}</div>`
          : ""}
        ${f && (f.status === "queued" || f.status === "running")
          ? html`<div class="muted" style="margin-top:6px">⏳ Checking their website for price and stock…</div>`
          : ""}
        ${f?.status === "failed" ? html`<div class="muted" style="margin-top:6px">Website check didn't work: ${f.error}</div>` : ""}
        ${f?.status === "done" && !f.found ? html`<div class="muted" style="margin-top:6px">Not found on their website.</div>` : ""}
        ${item
          ? html`<div class="muted" style="margin-top:6px">Website: ${item.part_number ? html`<strong>${item.part_number}</strong> ` : ""}${item.description}</div>`
          : ""}
        <div class="facts">
          ${fact("Price", item ? (item.price !== null ? `$${item.price.toFixed(2)}` : item.price_text || null) : o.price === null ? null : `$${o.price.toFixed(2)}`)}
          ${fact("In stock", item ? (item.in_stock === null ? item.stock_text || null : item.in_stock ? "Yes" : "No") : o.in_stock === null ? null : o.in_stock ? "Yes" : "No")}
          ${item?.stock_text && item.in_stock !== null && !/^\s*(in stock|out of stock|yes|no)\s*$/i.test(item.stock_text) ? fact("Stock", item.stock_text) : ""}
          ${fact(driveFor(o.house_id) ? `Drive · ${driveFor(o.house_id)!.miles} mi` : "Drive", driveFor(o.house_id) ? `${driveFor(o.house_id)!.minutes} min` : null)}
        </div>
      </div>`;
    })}
    ${checking ? html`<p class="muted">Website checks take a minute or two each. This page updates by itself.</p>` : ""}
    ${driveWaiting ? html`<p class="muted">Working out drive times…</p>` : ""}
    ${drive?.error ? html`<p class="muted">Drive times didn't work this time: ${drive.error}</p>` : ""}
    ${drive && !drive.error ? html`<p class="muted">Drive times from where the tech was when asking${drive.traffic ? ", with current traffic" : " (without traffic)"}.${Object.values(drive.houses).some((d) => !d) ? " A branch without a time isn't on the map yet: check its address on the supply house page." : ""}</p>` : ""}
    ${req.tech_lat == null && options.length && config.driveTimes !== "off" ? html`<p class="muted">No drive times: the tech's phone didn't share its location.</p>` : ""}
    ${checks.length === 0 && options.length
      ? html`<p class="muted">Ranked by warranty, brand and part type. Add website addresses on the supply house pages to check live price and stock.</p>`
      : ""}
    ${alternatives.length
      ? html`<h3>Parts being compared</h3>
          <table>
            <tr><th>Option</th><th>Part</th><th>Part #</th></tr>
            <tr><td>Requested</td><td>${req.part_description}</td><td>${req.part_number || "—"}</td></tr>
            ${alternatives.map(
              (a) => html`<tr><td>${a.kind === "oem" ? "Brand (OEM)" : "Universal"}</td><td>${a.description}</td><td>${a.part_number || "—"}</td></tr>`,
            )}
          </table>`
      : ""}
  </div>`;
}

export function updateSignature(req: PartsRequest, checks: PriceCheck[]): string {
  return `${req.status}|${checks.map((c) => c.status).join(",")}|${req.drive_json ? "drive" : ""}`;
}

/** Reloads the page when a website check finishes (or the request is decided). */
export function liveUpdateScript(req: PartsRequest, checks: PriceCheck[]): Body {
  const unfinished =
    checks.some((c) => c.status === "queued" || c.status === "running") || (!req.drive_json && req.tech_lat != null && config.driveTimes !== "off");
  if (req.status !== "pending" && !unfinished) return html``;
  const signature = updateSignature(req, checks);
  return html`<script>
    (function () {
      var seen = ${raw(JSON.stringify(signature))};
      setInterval(function () {
        if (document.hidden) return;
        fetch("/app/requests/${req.id}/status.json")
          .then(function (r) { return r.json(); })
          .then(function (d) { if (d.signature !== seen) location.reload(); });
      }, ${unfinished ? 6000 : 15000});
    })();
  </script>`;
}

/** Big line at the top of a request: who approved it (or who it's waiting on). */
/** "Go to X instead · get Y" for a request that wasn't approved. */
export function insteadBlock(req: PartsRequest): Body {
  if (!req.deny_go_to) return html``;
  const map = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(req.deny_go_to)}`;
  return html`<div style="margin-top:8px;font-size:16px;color:#1f2430">
    <div>👉 <strong>Go to:</strong> ${req.deny_go_to} · <a href="${map}" target="_blank" rel="noopener">📍 Map</a></div>
    <div><strong>Get:</strong> ${req.deny_part || html`the same part (${req.part_description})`}</div>
  </div>`;
}

export function decisionBanner(req: PartsRequest, decidedBy: Person | undefined, approvers: Person[]): Body {
  const when = localTime(req.decided_at);
  const note = req.decision_note ? html`<div style="margin-top:6px">Note: ${req.decision_note}</div>` : "";
  const box = (bg: string, fg: string, body: Body) =>
    html`<div class="card" style="background:${bg};color:${fg};border:2px solid ${fg}33"><div style="font-size:18px">${body}</div>${note}</div>`;
  switch (req.status) {
    case "approved":
      return box("#e7f3ec", "#11633a", html`✓ <strong>Approved by ${decidedBy?.name ?? "the office"}</strong> <span style="font-size:14px">· ${when}</span>`);
    case "denied":
      return box(
        "#fbe9eb",
        "#842029",
        html`✗ <strong>Not approved by ${decidedBy?.name ?? "the office"}</strong> <span style="font-size:14px">· ${when}</span>${insteadBlock(req)}`,
      );
    case "pending":
      return box(
        "#fff8e1",
        "#7a5600",
        html`⏳ <strong>Waiting for approval</strong> <span style="font-size:14px">from ${approvers.length ? approvers.map((a) => a.name).join(" or ") : "the office"}</span>`,
      );
    case "direct":
      return box("#e7f3ec", "#11633a", html`✓ <strong>No approval needed</strong> <span style="font-size:14px">· go ahead</span>`);
    case "cancelled":
      return box("#eceef1", "#3b4350", html`<strong>Cancelled</strong> <span style="font-size:14px">· ${when}</span>`);
    default:
      return html``;
  }
}

export function timelineBlock(req: PartsRequest, tech: Person | undefined, decidedBy: Person | undefined, approvers: Person[]): Body {
  const w = JSON.parse(req.warranty_json) as WarrantyResult;
  const options = requestOptions(req);
  const steps: Body[] = [
    html`<li class="done"><strong>Requested</strong> by ${tech?.name ?? "technician"}<br /><span class="when">${localTime(req.created_at)}</span></li>`,
    html`<li class="done"><strong>Warranty checked</strong><br /><span class="when">Parts: ${WARRANTY_WORDS[w.parts?.status ?? "unknown"]}${w.labor?.status === "covered" ? " · labor covered" : ""}</span></li>`,
    html`<li class="done"><strong>Suppliers compared</strong><br /><span class="when">${options.length ? `Best: ${options[0].name}` : "Any supply house"}</span></li>`,
  ];
  if (req.status === "pending") {
    steps.push(
      html`<li class="now"><strong>Waiting for approval</strong><br /><span class="when">${approvers.length ? `Sent to ${approvers.map((a) => a.name).join(", ")}. One approval is enough.` : "Sent to the office."}</span></li>`,
    );
    steps.push(html`<li><strong>Pick up the part</strong></li>`);
  } else if (req.status === "approved") {
    steps.push(
      html`<li class="done"><strong>Approved by ${decidedBy?.name ?? "the office"}</strong><br /><span class="when">${localTime(req.decided_at)}</span>${req.decision_note
          ? html`<div class="note">${req.decision_note}</div>`
          : ""}</li>`,
    );
    steps.push(html`<li class="now"><strong>Pick up the part</strong><br /><span class="when">${options[0] ? `At ${options[0].name}` : ""}</span></li>`);
  } else if (req.status === "direct") {
    steps.push(html`<li class="done"><strong>No approval needed</strong></li>`);
    steps.push(html`<li class="now"><strong>Pick up the part</strong><br /><span class="when">${options[0] ? `At ${options[0].name}` : ""}</span></li>`);
  } else if (req.status === "denied") {
    steps.push(
      html`<li class="bad"><strong>Not approved by ${decidedBy?.name ?? "the office"}</strong><br /><span class="when">${localTime(req.decided_at)}</span>${req.decision_note
          ? html`<div class="note">${req.decision_note}</div>`
          : ""}</li>`,
    );
    if (req.deny_go_to)
      steps.push(html`<li class="now"><strong>Pick up instead</strong><br /><span class="when">${req.deny_part || "Same part"} at ${req.deny_go_to}</span></li>`);
  } else if (req.status === "cancelled") {
    steps.push(html`<li class="bad"><strong>Cancelled</strong><br /><span class="when">${localTime(req.decided_at)}</span></li>`);
  }
  return html`<div class="card"><h2>Progress</h2><ul class="timeline">${steps}</ul></div>`;
}

function techLocation(req: PartsRequest): Body {
  if (req.tech_lat == null || req.tech_lng == null) return html`<p class="muted">Tech's location: not shared</p>`;
  const accuracy = req.tech_location_accuracy ? ` (within ${req.tech_location_accuracy < 1000 ? `${req.tech_location_accuracy} m` : `${(req.tech_location_accuracy / 1609).toFixed(1)} mi`})` : "";
  return html`<p>Tech's location: <a href="https://www.google.com/maps/search/?api=1&query=${req.tech_lat},${req.tech_lng}" target="_blank" rel="noopener">📍 Open map</a>
    <span class="muted">${accuracy} · ${localTime(req.tech_location_at)}</span></p>`;
}

export function partBlock(req: PartsRequest, photoUrl: (file: string) => string): Body {
  const photos = JSON.parse(req.photos_json) as string[];
  const unit = [req.equipment_brand, req.equipment_model && `model ${req.equipment_model}`, req.equipment_serial && `SN ${req.equipment_serial}`]
    .filter(Boolean)
    .join(" · ");
  const addressShown = req.address && !req.job_label.toLowerCase().includes(req.address.split(",")[0].toLowerCase());
  return html`<div class="card">
    <h2>Request #${requestCode(req.id)} ${statusPill(req.status)}</h2>
    <p><strong>${req.part_description}</strong>${req.quantity > 1 ? ` (x${req.quantity})` : ""}${req.part_number ? html`<br /><span class="muted">Part # ${req.part_number}</span>` : ""}</p>
    <p>Job: ${req.job_label || "not given"}${addressShown ? html`<br /><span class="muted">${req.address}</span>` : ""}</p>
    <p>Unit: ${unit || "not identified"}${req.equipment_type ? html` <span class="muted">(${req.equipment_type.replace(/_/g, " ")})</span>` : ""}</p>
    ${techLocation(req)}
    ${req.urgency === "today" ? html`<p><span class="pill pending">Needed today</span></p>` : ""}
    ${req.tech_notes ? html`<div class="note">Tech note: ${req.tech_notes}</div>` : ""}
    ${photos.length ? html`<div class="photos">${photos.map((f) => html`<a href="${photoUrl(f)}"><img src="${photoUrl(f)}" alt="photo" /></a>`)}</div>` : ""}
  </div>`;
}
