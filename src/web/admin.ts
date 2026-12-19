import { config } from "../config.js";
import { locateHouse } from "../driveTimes.js";
import { houseTestCard, lastSuccessLine, websiteChecksCard } from "./checks.js";
import { checksForRequest, lastSuccessfulCheck } from "../priceChecks.js";
// Office pages: approve requests, search QuickBooks records, and settings (people, supply houses, QuickBooks, mailbox).

import type { Hono } from "hono";
import { html, raw } from "hono/html";
import QRCode from "qrcode";
import { requestCode, requestIdFromCode,
  type Coverage,
  type DB,
  type PartsRequest,
  type Person,
  type SupplyHouse,
  type VerificationCode,
  activeApprovers,
  audit,
  getPerson,
  getRequest,
  getSetting,
  getSupplyHouse,
  listSupplyHouses,
  normalizePhone,
  setSetting,
} from "../db.js";
import type { Notifier } from "../notify.js";
import { subscriptionCount } from "../push.js";
import { QboClient, authorizeUrl, redirectUri, exchangeCode, loadTokens, newOAuthState, qboConfigured } from "../quickbooks/client.js";
import { syncQuickBooks } from "../quickbooks/sync.js";
import { decide, requestOptions } from "../requests.js";
import { credentialsEnabled } from "../secrets.js";
import { clearLogin, hasLogin, loginUsername, saveLogin } from "../supplyLogins.js";
import {
  connectOutlook,
  loadMailbox,
  outlookAuthorizeUrl,
  outlookConfigured,
  removeMailbox,
  saveGmailMailbox,
  testMailbox,
} from "../verification.js";
import { type WarrantyResult, formatDate } from "../warranty.js";
import { createSigninLink, endAllSessions, signedInDevices } from "./auth.js";
import { type Body, checkbox, decisionBanner, flash, liveUpdateScript, localTime, optionsBlock, page, partBlock, statusPill, timelineBlock, warrantyBlock } from "./layout.js";
import type { AppEnv } from "./tech.js";

export interface AdminDeps {
  db: DB;
  notifier: Notifier;
  qboFetch?: typeof fetch;
  testMailboxFn?: (db: DB) => Promise<string>;
}

/** "+19545551234" -> "(954) 555-1234" */
export function formatPhone(phone: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : phone;
}

/** "capacitor, filter_drier" -> "capacitor, filter drier" */
const prettyList = (value: string) => value.replace(/_/g, " ").replace(/\s*,\s*/g, ", ");

const mediaUrl = (file: string) => `/media/${encodeURIComponent(file)}`;

function decisionForm(req: PartsRequest, houses: SupplyHouse[]): Body {
  const options = requestOptions(req);
  // Suggestions for "go to": the request's suppliers first, then every other supply house.
  const names = [...new Set([...options.map((o) => (o.branch ? `${o.name} (${o.branch})` : o.name)), ...houses.map((h) => (h.branch ? `${h.name} (${h.branch})` : h.name))])];
  return html`<div class="card">
    <h2>Approve?</h2>
    <form method="post" action="/admin/requests/${req.id}/decide">
      <label>Note for the technician (optional)<br /><textarea name="note" rows="2" placeholder="e.g. Use the account under the job name"></textarea></label>
      <div class="row" style="margin-top:8px">
        <button class="green" name="decision" value="approved">Approve</button>
      </div>
      <h3 style="margin:18px 0 6px">Not approving?</h3>
      <p class="muted" style="margin-top:0">Tell the technician where to go instead. This is required to deny.</p>
      <label>Go to instead (supply house or address)<br /><input style="display:block;width:100%;box-sizing:border-box;margin-bottom:10px" name="go_to" list="go-to-${req.id}" placeholder="e.g. Johnstone Supply (Dania Beach)" autocomplete="off" /></label>
      <datalist id="go-to-${req.id}">${names.map((n) => html`<option value="${n}"></option>`)}</datalist>
      <label>Part to get instead (leave blank for the same part)<br /><input style="display:block;width:100%;box-sizing:border-box" name="deny_part" placeholder="e.g. Titan Pro 45/5 MFD 440V" autocomplete="off" /></label>
      <div class="row" style="margin-top:8px">
        <button class="red" name="decision" value="denied">Deny and send the tech there</button>
      </div>
    </form>
  </div>`;
}

/** "every 5 minutes 3 times, then every 10 minutes 3 times" */
export function describeSchedule(schedule: number[]): string {
  const runs: Array<[number, number]> = [];
  for (const m of schedule) {
    const last = runs.at(-1);
    if (last && last[0] === m) last[1]++;
    else runs.push([m, 1]);
  }
  return runs.map(([m, n]) => `every ${m} minute${m === 1 ? "" : "s"} ${n === 1 ? "once" : `${n} times`}`).join(", then ");
}

function remindersCard(req: PartsRequest): Body {
  const schedule = config.approvals.reminderSchedule;
  const left = Math.max(0, schedule.length - req.reminders_sent);
  const nextIn = schedule[req.reminders_sent];
  return html`<div class="card">
    <div class="item-head">
      <h2 style="margin:0">Reminders</h2>
      <span class="pill ${req.reminders_off || left === 0 ? "not_covered" : "covered"}">${req.reminders_off ? "Off" : left === 0 ? "Done" : "On"}</span>
    </div>
    <p class="muted">${req.reminders_off
      ? "Approvers won't be reminded about this request."
      : left > 0
        ? `Approvers are reminded ${describeSchedule(schedule)}, then reminders stop. ${req.reminders_sent} of ${schedule.length} sent; next one ${nextIn} minutes after the ${req.reminders_sent ? "last reminder" : "request came in"}.`
        : `All ${schedule.length} reminders have been sent. No more will go out.`}</p>
    <form method="post" action="/admin/requests/${req.id}/reminders">
      <input type="hidden" name="off" value="${req.reminders_off ? "0" : "1"}" />
      <button class="light small">${req.reminders_off ? "Turn reminders on" : "Turn reminders off"}</button>
    </form>
  </div>`;
}

export function registerAdmin(app: Hono<AppEnv>, deps: AdminDeps): void {
  const { db } = deps;

  app.get("/admin", (c) => c.redirect("/admin/"));

  app.get("/admin/requests/:id{[0-9]+}", (c) => {
    const admin = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req) return c.text("Not found", 404);
    const checks = checksForRequest(db, req.id);
    const tech = getPerson(db, req.tech_id);
    const decidedBy = req.decided_by ? getPerson(db, req.decided_by) : undefined;
    return c.html(
      page(
        `Request #${requestCode(req.id)}`,
        html`${flash(c.req.query("msg"))}
          <div id="notify-box" style="display:none"></div>
          ${decisionBanner(req, decidedBy, activeApprovers(db))}
          <p><a class="button light small" href="/app/requests/${req.id}/chat">💬 View the tech's chat for this part</a></p>
          ${partBlock(req, mediaUrl)}
          ${req.status === "pending" ? decisionForm(req, listSupplyHouses(db)) : ""}
          ${req.status === "pending" ? remindersCard(req) : ""}
          ${warrantyBlock(req)}
          ${optionsBlock(req, checks)}
          ${timelineBlock(req, tech, decidedBy, activeApprovers(db))}
          ${liveUpdateScript(req, checks)}`,
        { person: admin, area: "admin", narrow: true },
      ),
    );
  });

  app.post("/admin/requests/:id{[0-9]+}/reminders", async (c) => {
    const id = Number(c.req.param("id"));
    const off = (await c.req.parseBody()).off === "1" ? 1 : 0;
    db.prepare("UPDATE requests SET reminders_off = ? WHERE id = ?").run(off, id);
    audit(db, c.get("person").name, off ? "reminders_off" : "reminders_on", `#${requestCode(id)}`);
    return c.redirect(`/admin/requests/${id}?msg=${encodeURIComponent(off ? "Reminders turned off for this request." : "Reminders turned on for this request.")}`);
  });

  app.post("/admin/requests/:id{[0-9]+}/decide", async (c) => {
    const id = Number(c.req.param("id"));
    const form = await c.req.parseBody();
    const result = await decide(deps, id, c.get("person"), form.decision === "approved" ? "approved" : "denied", String(form.note ?? ""), {
      goTo: String(form.go_to ?? ""),
      part: String(form.deny_part ?? ""),
    });
    const msg =
      result === "already_decided"
        ? "Someone else already handled this request."
        : result === "needs_go_to"
          ? "To deny, write where the technician should go instead."
        : result === "ok"
          ? `Request #${requestCode(id)} ${form.decision === "approved" ? "approved" : "denied"}. The technician has been notified.`
          : "";
    return c.redirect(`/admin/requests/${id}${msg ? `?msg=${encodeURIComponent(msg)}` : ""}`);
  });

  app.post("/admin/people/:id{[0-9]+}/signin-link", async (c) => {
    const admin = c.get("person");
    const person = getPerson(db, Number(c.req.param("id")));
    if (!person?.active) return c.redirect("/admin/settings");
    const link = createSigninLink(db, person.id, admin.id);
    audit(db, admin.name, "signin_link_created", person.name);
    const qr = await QRCode.toDataURL(link, { margin: 1, width: 280 });
    return c.html(
      page(
        `Sign in ${person.name}`,
        html`<div class="card" style="text-align:center">
            <h2>Sign in ${person.name}</h2>
            <p>Scan this with ${person.name}'s phone camera, or send them the link.</p>
            <img src="${qr}" alt="Sign-in QR code" width="280" height="280" />
            <p><input type="text" readonly value="${link}" onclick="this.select()" /></p>
            <p class="muted">Works once, for 7 days. Making a new link cancels this one.<br />
              On iPhone, after signing in: Share → Add to Home Screen, then open it from the Home Screen and turn on notifications.</p>
          </div>
          <div class="card">
            <p>${signedInDevices(db, person.id)} device(s) signed in now.</p>
            <form method="post" action="/admin/people/${person.id}/signout"><button class="red small">Sign ${person.name} out everywhere</button></form>
          </div>
          <p><a href="/admin/settings">Back to settings</a></p>`,
        { person: admin, area: "admin", narrow: true },
      ),
    );
  });

  app.post("/admin/people/:id{[0-9]+}/signout", (c) => {
    const admin = c.get("person");
    const person = getPerson(db, Number(c.req.param("id")));
    if (!person) return c.redirect("/admin/settings");
    const n = endAllSessions(db, person.id);
    audit(db, admin.name, "signed_out_everywhere", person.name);
    if (person.id === admin.id) return c.redirect("/");
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Signed ${person.name} out of ${n} device(s).`)}`);
  });

  app.get("/admin/", (c) => {
    const admin = c.get("person");
    const status = c.req.query("status") ?? "";
    const find = c.req.query("find");
    if (find !== undefined) {
      const id = requestIdFromCode(find);
      if (id && getRequest(db, id)) return c.redirect(`/admin/requests/${id}`);
      return c.redirect(`/admin/?msg=${encodeURIComponent(`No request numbered ${find.trim() || "(blank)"}.`)}`);
    }
    // Filters: status, technician, date range (shop time) and request number. They combine.
    const techId = Number(c.req.query("tech") ?? 0) || 0;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query("from") ?? "") ? c.req.query("from")! : "";
    const to = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query("to") ?? "") ? c.req.query("to")! : "";
    const number = (c.req.query("number") ?? "").trim();
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (status) (where.push("r.status = ?"), args.push(status));
    if (techId) (where.push("r.tech_id = ?"), args.push(techId));
    if (from) (where.push("r.created_at >= ?"), args.push(utcOfLocalMidnight(from, 0)));
    if (to) (where.push("r.created_at < ?"), args.push(utcOfLocalMidnight(to, 1)));
    if (number) (where.push("r.id = ?"), args.push(requestIdFromCode(number) ?? -1));
    const rows = db
      .prepare(
        `SELECT r.*, p.name AS tech_name, d.name AS decided_by_name FROM requests r JOIN people p ON p.id = r.tech_id
         LEFT JOIN people d ON d.id = r.decided_by
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.id DESC LIMIT 300`,
      )
      .all(...args) as Array<PartsRequest & { tech_name: string; decided_by_name: string | null }>;
    const techs = db
      .prepare("SELECT DISTINCT p.id, p.name FROM people p WHERE p.is_tech = 1 OR p.id IN (SELECT tech_id FROM requests) ORDER BY p.name")
      .all() as Array<{ id: number; name: string }>;
    const statuses: Array<[string, string]> = [
      ["", "All"],
      ["pending", "Waiting for approval"],
      ["approved", "Approved"],
      ["denied", "Not approved"],
      ["direct", "Ready (no approval needed)"],
      ["cancelled", "Cancelled"],
    ];
    const filtered = !!(status || techId || from || to || number);
    return c.html(
      page(
        "Requests",
        html`<div id="notify-box" style="display:none"></div>
          ${flash(c.req.query("msg"))}
          <div class="card">
          <form method="get" action="/admin/" class="filters">
            <label>Status<br /><select name="status">${statuses.map(([v, l]) => html`<option value="${v}" ${v === status ? "selected" : ""}>${l}</option>`)}</select></label>
            <label>Tech<br /><select name="tech"><option value="">All techs</option>${techs.map((t) => html`<option value="${t.id}" ${t.id === techId ? "selected" : ""}>${t.name}</option>`)}</select></label>
            <label>From<br /><input type="date" name="from" value="${from}" /></label>
            <label>To<br /><input type="date" name="to" value="${to}" /></label>
            <label>Request #<br /><input type="text" name="number" inputmode="numeric" value="${number}" placeholder="e.g. 00012" /></label>
            <div class="row" style="align-items:end"><button>Filter</button>${filtered ? html`<a href="/admin/">Clear</a>` : ""}</div>
          </form>
          <p class="muted">${rows.length === 300 ? "Showing the latest 300." : `${rows.length} request${rows.length === 1 ? "" : "s"}.`}</p>
          <table class="stack">
            <tr><th class="stack-title"></th><th>#</th><th>When</th><th>Tech</th><th>Job</th><th>Part</th><th>Warranty</th><th>Best supplier</th><th>Status</th><th>Decided by</th></tr>
            ${rows.map((r) => {
              const w = JSON.parse(r.warranty_json) as WarrantyResult;
              return html`<tr>
                <td class="stack-title"><a href="/admin/requests/${r.id}">#${requestCode(r.id)} ${r.part_description}</a> ${statusPill(r.status)}</td>
                <td class="wide-only"><a href="/admin/requests/${r.id}">${requestCode(r.id)}</a></td>
                <td data-label="When">${localTime(r.created_at)}</td>
                <td data-label="Tech">${r.tech_name}</td>
                <td data-label="Job">${r.job_label}</td>
                <td class="wide-only">${r.part_description}</td>
                <td data-label="Warranty">Parts: ${(w.parts?.status ?? "").replace("_", " ")} · Labor: ${(w.labor?.status ?? "").replace("_", " ")}</td>
                <td data-label="Best supplier">${requestOptions(r)[0]?.name ?? ""}</td>
                <td class="wide-only">${statusPill(r.status)}</td>
                <td data-label="Decided by">${r.decided_by_name ?? (r.status === "pending" ? "Waiting" : "—")}</td>
              </tr>`;
            })}
          </table>
          ${rows.length === 0 ? html`<p class="muted">No requests yet.</p>` : ""}
        </div>`,
        { person: admin, area: "admin" },
      ),
    );
  });

  // Search the records read from QuickBooks, to check what the bot will see.
  app.get("/admin/records", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const rows = q
      ? (db
          .prepare("SELECT * FROM coverage WHERE customer_name LIKE ? OR address LIKE ? OR doc_number = ? ORDER BY install_date DESC LIMIT 100")
          .all(`%${q}%`, `%${q}%`, q) as Coverage[])
      : (db.prepare("SELECT * FROM coverage ORDER BY install_date DESC LIMIT 50").all() as Coverage[]);
    const counts = db.prepare("SELECT kind, COUNT(*) AS n FROM coverage GROUP BY kind").all() as Array<{ kind: string; n: number }>;
    const units = (db.prepare("SELECT COUNT(*) AS n FROM units").get() as { n: number }).n;
    return c.html(
      page(
        "Warranty records",
        html`<p><a href="/admin/settings">← Settings</a></p>
          <div class="card">
          <h2>Warranty records from QuickBooks</h2>
          <p class="muted">${counts.map((r) => `${r.n} ${r.kind === "system" ? "system installs" : "repair warranties"}`).join(" · ")} · ${units} serial numbers on file</p>
          <form class="row" method="get"><input type="text" name="q" value="${q}" placeholder="Customer, address or invoice #" style="flex:1" /><button>Search</button></form>
          <table class="stack">
            <tr><th>Date</th><th>Customer</th><th>Type</th><th>Equipment</th><th>Warranty</th><th>Invoice</th></tr>
            ${rows.map(
              (r) => html`<tr>
                <td data-label="Date">${formatDate(r.install_date)}</td>
                <td data-label="Customer">${r.customer_name}<br /><span class="muted">${r.address}</span></td>
                <td data-label="Type">${r.kind === "system" ? "Install" : "Repair"}</td>
                <td data-label="Equipment">${r.description}${r.models ? html`<br /><span class="muted">${r.models}${r.ahri ? ` · AHRI ${r.ahri}` : ""}</span>` : ""}</td>
                <td data-label="Warranty">${r.warranty_text}</td>
                <td data-label="Invoice">${r.doc_number}</td>
              </tr>`,
            )}
          </table>
        </div>`,
        { person: c.get("person"), area: "admin" },
      ),
    );
  });

  // ---------- Settings ----------
  app.get("/admin/settings", (c) => {
    const admin = c.get("person");
    const people = db.prepare("SELECT * FROM people ORDER BY active DESC, is_admin DESC, name").all() as Person[];
    const houses = listSupplyHouses(db);
    const approverCount = people.filter((p) => p.active && p.is_admin && p.is_approver).length;
    const silentApprovers = people.filter((p) => p.active && p.is_admin && p.is_approver && subscriptionCount(db, p.id) === 0);
    const tokens = loadTokens(db);
    const lastResult = getSetting(db, "qbo_last_result");
    return c.html(
      page(
        "Settings",
        html`${flash(c.req.query("msg"))}
          <div class="card">
            <h2>Approvals</h2>
            <p>
              ${approverCount > 0
                ? html`<strong>${approverCount} approver${approverCount > 1 ? "s" : ""} on.</strong> Each request goes to them; the first approval counts.`
                : html`<strong>No approvers on.</strong> Technicians get the recommendation directly, without approval.`}
            </p>
            ${silentApprovers.length
              ? html`<div class="warn">${silentApprovers.map((p) => p.name).join(", ")} ${silentApprovers.length === 1 ? "hasn't" : "haven't"} turned on
                  notifications, so they won't hear about new requests. Sign in on their phone and tap "Turn on notifications".</div>`
              : ""}
            <h3>People</h3>
            <div class="list">
              ${people.map((p) => {
                const f = `person-${p.id}`;
                const devices = signedInDevices(db, p.id);
                const bells = subscriptionCount(db, p.id);
                return html`<div class="item ${p.active ? "" : "inactive"}">
                  <form id="${f}" method="post" action="/admin/people/${p.id}"></form>
                  <div class="item-head">
                    <input form="${f}" type="text" name="name" value="${p.name}" aria-label="Name" class="name-input" />
                    <a class="muted nowrap" href="tel:${p.phone}">${formatPhone(p.phone)}</a>
                  </div>
                  <div class="toggles">
                    <label class="toggle">${checkbox("is_tech", p.is_tech, false, f)} Technician</label>
                    <label class="toggle">${checkbox("is_admin", p.is_admin, p.id === admin.id, f)} Admin</label>
                    <label class="toggle">${checkbox("is_approver", p.is_approver, !p.is_admin, f)} Approver</label>
                    <label class="toggle">${checkbox("active", p.active, p.id === admin.id, f)} Active</label>
                  </div>
                  <div class="row">
                    <button form="${f}" class="small">Save</button>
                    <form method="post" action="/admin/people/${p.id}/signin-link"><button class="small light" ${p.active ? "" : "disabled"}>Sign-in link</button></form>
                    <span class="muted">${devices ? "Signed in" : "Not signed in"} · ${bells ? "🔔 Notifications on" : "🔕 Notifications off"}</span>
                  </div>
                </div>`;
              })}
            </div>
            <h3>Add a person</h3>
            <form method="post" action="/admin/people" class="row">
              <input type="text" name="name" placeholder="Name" required style="flex:1;min-width:140px" />
              <input type="tel" name="phone" placeholder="Mobile number" required style="flex:1;min-width:140px" />
              <label>${checkbox("is_tech", true)} Technician</label>
              <label>${checkbox("is_admin", false)} Admin</label>
              <button>Add</button>
            </form>
            <h3>Add several at once</h3>
            <form method="post" action="/admin/people/bulk">
              <p class="muted">One per line: name, mobile number, and optionally "admin". Lines without "admin" are added as technicians. Numbers already on the list are skipped.</p>
              <textarea name="lines" rows="5" placeholder="Mike Rivera, 954-555-0101&#10;Carlos Tamayo, (954) 555-0103&#10;Pat Office, 954-555-0104, admin"></textarea>
              <p><button>Add all</button></p>
            </form>
            <p class="muted">Only people on this list can sign in. To sign someone in, tap "Sign-in link" and scan the code with their phone (or send them the link). Turning someone off signs them out everywhere.</p>
          </div>

          <div class="card">
            <h2>QuickBooks</h2>
            <p class="muted">The bot reads install and repair-warranty invoices every night. It only reads; it never changes anything in QuickBooks.</p>
            ${tokens
              ? ""
              : html`<p class="muted">Redirect URI to enter in your Intuit app's <strong>Production</strong> settings (copy it exactly):</p>
                  <p><input type="text" readonly value="${redirectUri()}" onclick="this.select()" /></p>`}
            ${!qboConfigured()
              ? html`<p>Not set up yet. Add the QuickBooks keys in Render (QBO_CLIENT_ID and QBO_CLIENT_SECRET), then a "Connect QuickBooks" button appears here.</p>`
              : tokens
                ? html`<p>Connected (company ${tokens.realmId}).</p>
                    ${lastResult ? html`<p class="muted">Last sync: ${lastResult}</p>` : ""}
                    <div class="row">
                      <form method="post" action="/admin/quickbooks/sync"><button>Sync now</button></form>
                      <a href="/admin/quickbooks/connect">Reconnect</a>
                    </div>`
                : html`<a href="/admin/quickbooks/connect"><button>Connect QuickBooks</button></a>`}
            <p style="margin-top:12px"><a class="button light small" href="/admin/records">Warranty records read from QuickBooks →</a></p>
          </div>

          <div class="card">
            <h2>Supply houses</h2>
            <p class="muted">Click a supply house to edit its branch, brands, part types, phone, "call to confirm stock" setting and website login.</p>
            <div class="list">
              ${houses.map(
                (h: SupplyHouse) => html`<a class="item linkitem" href="/admin/supply-houses/${h.id}">
                  <div class="item-head">
                    <strong>${h.name}</strong>
                    <span class="row" style="gap:4px">
                      ${h.confirm_by_call ? html`<span class="pill check">Call to confirm</span>` : ""}
                      ${hasLogin(h) ? html`<span class="pill covered">Login saved</span>` : ""}
                    </span>
                  </div>
                  ${h.branch ? html`<div>📍 ${h.branch}</div>` : ""}
                  ${h.website_url ? lastSuccessLine(lastSuccessfulCheck(db, h.id)) : ""}
                  ${h.phone ? html`<div class="muted">${h.phone}</div>` : ""}
                  ${h.warranty_brands ? html`<div><span class="muted">Warranty claims:</span> ${h.warranty_brands}</div>` : ""}
                  ${h.specialties ? html`<div><span class="muted">Good for:</span> ${prettyList(h.specialties)}</div>` : ""}
                </a>`,
              )}
            </div>
            <form method="post" action="/admin/supply-houses" class="row" style="margin-top:8px">
              <input type="text" name="name" placeholder="Add a supply house" required style="flex:1" />
              <button>Add</button>
            </form>
          </div>

          ${websiteChecksCard(db)}

          ${mailboxCard()}
          </div>`,
        { person: admin, area: "admin" },
      ),
    );
  });

  app.post("/admin/people", async (c) => {
    const admin = c.get("person");
    const form = await c.req.parseBody();
    const phone = normalizePhone(String(form.phone ?? ""));
    const name = String(form.name ?? "").trim();
    if (!phone || !name) return c.redirect(`/admin/settings?msg=${encodeURIComponent("Enter a name and a 10-digit mobile number.")}`);
    try {
      db.prepare("INSERT INTO people (name, phone, is_tech, is_admin) VALUES (?, ?, ?, ?)").run(name, phone, form.is_tech ? 1 : 0, form.is_admin ? 1 : 0);
    } catch {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`${phone} is already on the list.`)}`);
    }
    audit(db, admin.name, "person_added", `${name} ${phone}`);
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Added ${name}.`)}`);
  });

  app.post("/admin/people/:id{[0-9]+}", async (c) => {
    const admin = c.get("person");
    const id = Number(c.req.param("id"));
    const person = getPerson(db, id);
    if (!person) return c.text("Not found", 404);
    const form = await c.req.parseBody();
    const self = id === admin.id;
    const isAdmin = self ? 1 : form.is_admin ? 1 : 0;
    const next = {
      name: String(form.name ?? person.name).trim() || person.name,
      is_tech: form.is_tech ? 1 : 0,
      is_admin: isAdmin,
      is_approver: isAdmin && form.is_approver ? 1 : 0,
      active: self ? 1 : form.active ? 1 : 0,
    };
    db.prepare("UPDATE people SET name = @name, is_tech = @is_tech, is_admin = @is_admin, is_approver = @is_approver, active = @active WHERE id = @id").run({ ...next, id });
    if (!next.active) endAllSessions(db, id);
    audit(db, admin.name, "person_updated", `${person.name}: ${JSON.stringify(next)}`);
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Saved ${next.name}.`)}`);
  });

  app.post("/admin/supply-houses", async (c) => {
    const form = await c.req.parseBody();
    const name = String(form.name ?? "").trim();
    if (name) {
      try {
        db.prepare("INSERT INTO supply_houses (name) VALUES (?)").run(name);
        audit(db, c.get("person").name, "supply_house_added", name);
      } catch {
        /* duplicate name */
      }
    }
    return c.redirect("/admin/settings");
  });

  app.get("/admin/supply-houses/:id{[0-9]+}", (c) => {
    const house = getSupplyHouse(db, Number(c.req.param("id")));
    if (!house) return c.text("Not found", 404);
    const canStore = credentialsEnabled();
    return c.html(
      page(
        house.name,
        html`${flash(c.req.query("msg"))}
          <form method="post" action="/admin/supply-houses/${house.id}">
            <div class="card">
              <h2>${house.name}</h2>
              <p><label>Name<br /><input type="text" name="name" value="${house.name}" required /></label></p>
              <p><label>Branch we use<br /><input type="text" name="branch" value="${house.branch}" placeholder="e.g. Dania Beach - #468 - 3224 SW 30th Ave." /></label><br />
                <span class="muted">Shown to technicians with a map link, so they know which location to go to.</span></p>
              <p><label>Street address for drive times (optional)<br /><input type="text" name="map_address" value="${house.map_address}" placeholder="e.g. 3224 SW 30th Ave, Dania Beach, FL 33312" /></label><br />
                <span class="muted">${house.geo_lat !== null
                  ? html`📍 On the map as: <a href="https://www.google.com/maps/search/?api=1&query=${house.geo_lat},${house.geo_lng}" target="_blank" rel="noopener">${house.geo_label || "this spot"}</a>. If that's the wrong place, enter the street address here.`
                  : house.geo_query
                    ? html`<strong>Not found on the map</strong> from "${house.geo_query}". Enter the street address, city and ZIP here.`
                    : "Drive times use the branch above. Enter the street address here if the branch text isn't one."}</span></p>
              <p><label>Phone (counter)<br /><input type="tel" name="phone" value="${house.phone}" /></label></p>
              <p><label>${checkbox("confirm_by_call", house.confirm_by_call)} <strong>Call to confirm stock</strong> before sending a technician</label><br />
                <span class="muted">Technicians are told to call ahead. When automatic calling is added, the bot will call this house to confirm stock.</span></p>
              <p><label>Warranty claims for these brands<br /><input type="text" name="warranty_brands" value="${house.warranty_brands}" placeholder="e.g. Trane, American Standard" /></label></p>
              <p><label>Carries parts for these brands<br /><input type="text" name="carries_brands" value="${house.carries_brands}" /></label></p>
              <p><label>Good for these part types<br /><input type="text" name="specialties" value="${house.specialties}" placeholder="e.g. universal, capacitor, contactor, motor, compressor, coil, control_board, refrigerant" /></label></p>
              <p><label>Order in lists (lower comes first)<br /><input type="number" name="sort_order" value="${house.sort_order}" style="width:100px" /></label></p>
            </div>
            <div class="card">
              <h2>Website login</h2>
              <p class="muted">For checking prices and stock on this supplier's website (a later step). The login is stored encrypted, never shown again here, and never sent to the AI. Check that the supplier's website terms allow automated access, or ask your rep.</p>
              <p><label>Website address<br /><input type="text" name="website_url" value="${house.website_url}" placeholder="https://www.example.com" /></label></p>
              <p><label>How to sign in<br /><textarea name="login_steps" rows="3" placeholder="e.g. Click Sign In at the top right, then choose the branch">${house.login_steps}</textarea></label><br />
                <span class="muted">Steps to reach the sign-in form and pick your branch. Don't put the password here.</span></p>
              ${!canStore
                ? html`<p><strong>Logins can't be saved yet:</strong> CREDENTIALS_KEY isn't set on the server. See the setup guide.</p>`
                : html`<p>${hasLogin(house)
                      ? html`Saved login: <strong>${loginUsername(house)}</strong> (updated ${localTime(house.login_updated_at)}). Leave the fields empty to keep it.`
                      : "No login saved."}</p>
                    <p><label>Username or email<br /><input type="text" name="login_username" autocomplete="off" /></label></p>
                    <p><label>Password<br /><input type="password" name="login_password" autocomplete="new-password" style="width:100%" /></label></p>
                    ${hasLogin(house) ? html`<p><label>${checkbox("clear_login", false)} Remove the saved login</label></p>` : ""}`}
              <p class="muted">If the website sends a sign-in code, set its login email to the verification mailbox on the Settings page.</p>
              <p style="margin-top:14px"><label>${checkbox("automation_permission", !!house.automation_permission)} <strong>Written permission on file</strong> from this supplier to use automated tools on its website</label><br />
                <span class="muted">Tick this only when you have it in writing. Then the bot accepts this site's terms pop-ups, even ones that limit bots, and carries on. Without it, the bot stops at terms that forbid bots and tells the office.</span></p>
              <p><label>Who gave it and when<br /><input type="text" name="automation_permission_note" value="${house.automation_permission_note ?? ""}" placeholder="e.g. Email from Jane Doe, branch manager, Dec 20 2026" /></label></p>
            </div>
            <p><button>Save</button> <a href="/admin/settings">Back to settings</a></p>
          </form>
          ${houseTestCard(db, house.id)}`,
        { person: c.get("person"), area: "admin" },
      ),
    );
  });

  app.post("/admin/supply-houses/:id{[0-9]+}", async (c) => {
    const admin = c.get("person");
    const id = Number(c.req.param("id"));
    const house = getSupplyHouse(db, id);
    if (!house) return c.text("Not found", 404);
    const form = await c.req.parseBody();
    const website = String(form.website_url ?? "").trim();
    if (website && !/^https?:\/\/[^\s]+$/i.test(website)) {
      return c.redirect(`/admin/supply-houses/${id}?msg=${encodeURIComponent("The website address should start with https://")}`);
    }
    const values = {
      id,
      name: String(form.name ?? "").trim() || house.name,
      phone: String(form.phone ?? "").trim(),
      warranty_brands: String(form.warranty_brands ?? "").trim(),
      carries_brands: String(form.carries_brands ?? "").trim(),
      specialties: String(form.specialties ?? "").trim().toLowerCase(),
      sort_order: Number(form.sort_order ?? 100) || 100,
      website_url: website,
      branch: String(form.branch ?? "").trim(),
      map_address: String(form.map_address ?? "").trim(),
      login_steps: String(form.login_steps ?? "").trim().slice(0, 2000),
      confirm_by_call: form.confirm_by_call ? 1 : 0,
      automation_permission: form.automation_permission ? 1 : 0,
      automation_permission_note: String(form.automation_permission_note ?? "").trim().slice(0, 300),
    };
    db.prepare(
      `UPDATE supply_houses SET name = @name, phone = @phone, warranty_brands = @warranty_brands, carries_brands = @carries_brands,
         specialties = @specialties, sort_order = @sort_order, website_url = @website_url, branch = @branch, map_address = @map_address,
         login_steps = @login_steps, confirm_by_call = @confirm_by_call, automation_permission = @automation_permission,
         automation_permission_note = @automation_permission_note WHERE id = @id`,
    ).run(values);
    audit(db, admin.name, "supply_house_updated", JSON.stringify(values));
    // New sign-in steps from the office: the bot's own notes from earlier visits may contradict them, so drop those.
    const stepsChanged = values.login_steps !== house.login_steps;
    if (stepsChanged) db.prepare("UPDATE supply_houses SET browser_tips = '' WHERE id = ?").run(id);

    const username = String(form.login_username ?? "").trim();
    const password = String(form.login_password ?? "");
    let msg = `Saved ${values.name}.${stepsChanged && values.website_url ? " The bot will follow the new sign-in steps on its next check." : ""}`;
    if ((values.branch || values.map_address) && config.driveTimes !== "off") {
      try {
        msg += (await locateHouse(db, id)) ? " Branch found on the map." : " The branch address wasn't found on the map; check it below.";
      } catch (err) {
        msg += ` Couldn't reach the map service to find the branch (${(err as Error).message}). It will try again on the next request.`;
      }
    }
    if (form.clear_login) {
      clearLogin(db, id);
      audit(db, admin.name, "supply_house_login_removed", values.name);
      msg += " Login removed.";
    } else if (username || password) {
      if (!username || !password) {
        msg += " Login not saved: enter both the username and the password.";
      } else if (!credentialsEnabled()) {
        msg += " Login not saved: CREDENTIALS_KEY isn't set.";
      } else {
        saveLogin(db, id, username, password);
        audit(db, admin.name, "supply_house_login_saved", `${values.name} (${username})`); // never the password
        msg += " Login saved.";
      }
    }
    return c.redirect(`/admin/supply-houses/${id}?msg=${encodeURIComponent(msg)}`);
  });

  app.post("/admin/people/bulk", async (c) => {
    const admin = c.get("person");
    const form = await c.req.parseBody();
    const lines = String(form.lines ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const added: string[] = [];
    const problems: string[] = [];
    const insert = db.prepare("INSERT OR IGNORE INTO people (name, phone, is_tech, is_admin) VALUES (?, ?, ?, ?)");
    for (const line of lines) {
      const parts = line.split(/[,\t]/).map((p) => p.trim()).filter(Boolean);
      const isAdmin = parts.some((p) => /^admin$/i.test(p));
      const phonePart = parts.find((p) => normalizePhone(p));
      const name = parts.find((p) => p !== phonePart && !/^(admin|tech|technician)$/i.test(p)) ?? "";
      const phone = phonePart ? normalizePhone(phonePart) : "";
      if (!name || !phone) {
        problems.push(line);
        continue;
      }
      if (insert.run(name, phone, isAdmin ? 0 : 1, isAdmin ? 1 : 0).changes) added.push(name);
    }
    if (added.length) audit(db, admin.name, "people_bulk_added", added.join(", "));
    const msg = `Added ${added.length} ${added.length === 1 ? "person" : "people"}.${problems.length ? ` Couldn't read: ${problems.join(" | ")}` : ""}`;
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(msg)}`);
  });

  // ---------- Verification mailbox (sign-in codes from supplier websites) ----------
  function mailboxCard(): Body {
    const box = loadMailbox(db);
    const codes = db.prepare("SELECT * FROM verification_codes ORDER BY received_at DESC LIMIT 10").all() as VerificationCode[];
    return html`<div class="card">
      <h2>Verification mailbox</h2>
      <p class="muted">
        Some supplier websites email a sign-in code. The bot can read those codes from one mailbox. It only looks at the last few minutes
        of mail, only from the supply house website addresses saved above, and keeps only the code. Use a mailbox made just for this
        (for example a new Gmail account used as the login email on supplier websites), not anyone's main inbox.
      </p>
      ${box
        ? html`<p>Connected: <strong>${box.address}</strong> (${box.provider === "gmail" ? "Gmail" : "Outlook"})</p>
            <div class="row">
              <form method="post" action="/admin/mailbox/test"><button>Test connection</button></form>
              <form method="post" action="/admin/mailbox/remove"><button class="red">Disconnect</button></form>
            </div>`
        : !credentialsEnabled()
          ? html`<p><strong>Can't connect yet:</strong> CREDENTIALS_KEY isn't set on the server.</p>`
          : html`<h3>Gmail</h3>
              <p class="muted">Turn on 2-Step Verification for the Gmail account, create an app password (Google Account → Security → App passwords), and enter it here.</p>
              <form method="post" action="/admin/mailbox/gmail" class="row">
                <input type="text" name="address" placeholder="partsbot@gmail.com" required style="flex:1;min-width:180px" />
                <input type="password" name="app_password" placeholder="16-character app password" required autocomplete="new-password" style="flex:1;min-width:180px" />
                <button>Connect Gmail</button>
              </form>
              <h3>Outlook / Microsoft 365</h3>
              ${outlookConfigured()
                ? html`<a href="/admin/mailbox/outlook/connect"><button>Connect Outlook</button></a>`
                : html`<p class="muted">Not set up. Only needed if the mailbox is Outlook; see the setup guide.</p>`}`}
      ${codes.length
        ? html`<h3>Recent sign-in codes</h3>
            <table class="stack">
              <tr><th>Received</th><th>From</th><th>Code</th></tr>
              ${codes.map((r) => html`<tr><td data-label="Received">${localTime(r.received_at)}</td><td data-label="From">${r.sender}</td><td data-label="Code">${r.code}</td></tr>`)}
            </table>`
        : ""}
    </div>`;
  }

  app.post("/admin/mailbox/gmail", async (c) => {
    const form = await c.req.parseBody();
    const address = String(form.address ?? "").trim();
    const password = String(form.app_password ?? "");
    if (!/^[^@\s]+@[^@\s]+$/.test(address) || !password) return c.redirect(`/admin/settings?msg=${encodeURIComponent("Enter the Gmail address and app password.")}`);
    saveGmailMailbox(db, address, password);
    audit(db, c.get("person").name, "mailbox_connected", `gmail ${address}`);
    try {
      await (deps.testMailboxFn ?? testMailbox)(db);
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Connected ${address}.`)}`);
    } catch (err) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Saved, but signing in to ${address} failed: ${(err as Error).message}`)}`);
    }
  });

  app.get("/admin/mailbox/outlook/connect", (c) => {
    if (!outlookConfigured()) return c.redirect("/admin/settings");
    const state = newOAuthState();
    setSetting(db, "ms_oauth_state", state);
    return c.redirect(outlookAuthorizeUrl(state));
  });

  app.get("/admin/mailbox/outlook/callback", async (c) => {
    const { code, state } = c.req.query();
    if (!code || !state || state !== getSetting(db, "ms_oauth_state")) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent("Outlook connection failed. Try again.")}`);
    }
    try {
      const address = await connectOutlook(db, code);
      audit(db, c.get("person").name, "mailbox_connected", `outlook ${address}`);
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Connected ${address}.`)}`);
    } catch (err) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Outlook connection failed: ${(err as Error).message}`)}`);
    }
  });

  app.post("/admin/mailbox/test", async (c) => {
    try {
      const address = await (deps.testMailboxFn ?? testMailbox)(db);
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Signed in to ${address} successfully.`)}`);
    } catch (err) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Mailbox test failed: ${(err as Error).message}`)}`);
    }
  });

  app.post("/admin/mailbox/remove", (c) => {
    removeMailbox(db);
    audit(db, c.get("person").name, "mailbox_disconnected");
    return c.redirect(`/admin/settings?msg=${encodeURIComponent("Mailbox disconnected.")}`);
  });

  // ---------- QuickBooks connection ----------
  app.get("/admin/quickbooks/connect", async (c) => {
    if (!qboConfigured()) return c.redirect("/admin/settings");
    const state = newOAuthState();
    setSetting(db, "qbo_oauth_state", state);
    return c.redirect(await authorizeUrl(state, deps.qboFetch));
  });

  app.get("/admin/quickbooks/callback", async (c) => {
    const { code, realmId, state } = c.req.query();
    if (!code || !realmId || !state || state !== getSetting(db, "qbo_oauth_state")) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent("QuickBooks connection failed. Try again.")}`);
    }
    await exchangeCode(db, code, realmId, deps.qboFetch);
    audit(db, c.get("person").name, "quickbooks_connected", realmId);
    void syncQuickBooks(db, new QboClient(db, deps.qboFetch)).catch((err) => console.error("QuickBooks sync failed:", err));
    return c.redirect(`/admin/settings?msg=${encodeURIComponent("QuickBooks connected. The first sync is running and takes a minute or two.")}`);
  });

  app.post("/admin/quickbooks/sync", async (c) => {
    try {
      const result = await syncQuickBooks(db, new QboClient(db, deps.qboFetch));
      return c.redirect(
        `/admin/settings?msg=${encodeURIComponent(`Synced: ${result.systemInstalls} installs and ${result.repairWarranties} repair warranties from ${result.transactionsRead} invoices.`)}`,
      );
    } catch (err) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Sync failed: ${(err as Error).message}`)}`);
    }
  });

}

/** UTC "YYYY-MM-DD HH:MM:SS" of local midnight (shop time zone) on `day` + `addDays`, to compare with created_at. */
export function utcOfLocalMidnight(day: string, addDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d + addDays);
  // Offset of the shop time zone at that moment (e.g. -4h or -5h for Florida).
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asLocal = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const utc = guess - (asLocal - guess);
  return new Date(utc).toISOString().slice(0, 19).replace("T", " ");
}
