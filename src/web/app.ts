import fs from "node:fs";
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { config } from "../config.js";
import {
  type Coverage,
  type DB,
  type PartsRequest,
  type Person,
  type SupplyHouse,
  audit,
  getPerson,
  getRequest,
  getSetting,
  listSupplyHouses,
  normalizePhone,
  setSetting,
} from "../db.js";
import { type InboundDeps, handleInboundQueued } from "../inbound.js";
import { QboClient, authorizeUrl, exchangeCode, loadTokens, newOAuthState, qboConfigured } from "../quickbooks/client.js";
import { syncQuickBooks } from "../quickbooks/sync.js";
import { decide, summary, verifyApprovalToken } from "../requests.js";
import { type SavedMedia, downloadMedia, mediaPath, validTwilioSignature } from "../sms.js";
import type { WarrantyResult } from "../warranty.js";
import { formatDate } from "../warranty.js";
import { SESSION_COOKIE, endSession, sendLoginCode, sessionPerson, verifyLoginCode } from "./auth.js";

type Env = { Variables: { admin: Person } };
type Body = HtmlEscapedString | Promise<HtmlEscapedString>;

const STYLE = `
body{font-family:-apple-system,system-ui,Segoe UI,Roboto,sans-serif;margin:0;color:#1d2330;background:#f5f6f8}
header{background:#123b5c;color:#fff;padding:12px 16px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header a{color:#fff;text-decoration:none;font-weight:600}header .who{margin-left:auto;font-weight:400;opacity:.85}
main{max-width:960px;margin:0 auto;padding:16px}
.card{background:#fff;border-radius:10px;padding:16px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
table{width:100%;border-collapse:collapse}th,td{padding:8px 6px;border-bottom:1px solid #e3e6ea;text-align:left;vertical-align:top;font-size:14px}
th{font-size:12px;text-transform:uppercase;color:#5b6575}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
.pending{background:#fff3cd;color:#7a5600}.approved,.direct{background:#d8f3e3;color:#11633a}.denied,.cancelled{background:#f8d7da;color:#842029}
pre{white-space:pre-wrap;font-family:inherit;margin:0}
input,select,textarea{font-family:inherit;font-size:16px;padding:8px;border:1px solid #c5cbd3;border-radius:6px;box-sizing:border-box}
input[type=text],input[type=tel],textarea{width:100%}
button{font-size:16px;padding:10px 16px;border:0;border-radius:6px;background:#123b5c;color:#fff;cursor:pointer}
button.green{background:#1d7a46}button.red{background:#b02a37}button.small{padding:6px 10px;font-size:14px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:#5b6575;font-size:14px}
.photos img{max-width:240px;max-height:240px;border-radius:6px;margin:4px}
.note{background:#eef4fa;border-left:4px solid #123b5c;padding:8px 12px;margin:8px 0}
`;

function page(title: string, content: Body, admin?: Person): Body {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Parts Bot</title>
        <style>
          ${raw(STYLE)}
        </style>
      </head>
      <body>
        <header>
          <a href="/admin">Parts Bot</a>
          ${admin
            ? html`<a href="/admin">Requests</a><a href="/admin/records">Records</a><a href="/admin/settings">Settings</a>
                <span class="who">${admin.name} · <a href="/logout">Log out</a></span>`
            : ""}
        </header>
        <main>${content}</main>
      </body>
    </html>`;
}

function statusPill(status: string): Body {
  const label: Record<string, string> = {
    pending: "Waiting for approval",
    approved: "Approved",
    denied: "Not approved",
    direct: "Sent (no approval needed)",
    cancelled: "Cancelled",
  };
  return html`<span class="pill ${status}">${label[status] ?? status}</span>`;
}

function requestDetail(req: PartsRequest, tech: Person | undefined, decidedBy: Person | undefined, photoUrl: (file: string) => string): Body {
  const w = JSON.parse(req.warranty_json) as WarrantyResult;
  const photos = JSON.parse(req.photos_json) as string[];
  return html`<div class="card">
    <h2>Request #${req.id} ${statusPill(req.status)}</h2>
    <p class="muted">From ${tech?.name ?? "unknown"} · ${req.created_at} UTC${req.urgency === "today" ? " · needed today" : ""}</p>
    <pre>${summary(req)}</pre>
    ${w.serialDate ? html`<p class="muted">Serial date rule used: ${w.serialDate.rule}</p>` : ""}
    ${req.decided_at && decidedBy
      ? html`<div class="note">${req.status === "approved" ? "Approved" : "Decided"} by ${decidedBy.name} at ${req.decided_at} UTC${req.decision_note
          ? html`: ${req.decision_note}`
          : ""}</div>`
      : ""}
    ${photos.length ? html`<div class="photos">${photos.map((f) => html`<a href="${photoUrl(f)}"><img src="${photoUrl(f)}" alt="photo" /></a>`)}</div>` : ""}
  </div>`;
}

function decisionForm(action: string): Body {
  return html`<div class="card">
    <form method="post" action="${action}">
      <label>Note for the technician (optional)<br /><textarea name="note" rows="2" placeholder="e.g. Get the Titan Pro instead"></textarea></label>
      <div class="row" style="margin-top:8px">
        <button class="green" name="decision" value="approved">Approve</button>
        <button class="red" name="decision" value="denied">Deny</button>
      </div>
    </form>
  </div>`;
}

function serveMedia(c: Context, file: string): Response {
  const filePath = mediaPath(file);
  if (!fs.existsSync(filePath)) return c.text("Not found", 404);
  const ext = filePath.split(".").pop() ?? "";
  const types: Record<string, string> = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic" };
  return new Response(fs.readFileSync(filePath), { headers: { "Content-Type": types[ext] ?? "application/octet-stream", "Cache-Control": "private, max-age=86400" } });
}

const checkbox = (name: string, on: number | boolean, disabled = false, form = "") =>
  html`<input type="checkbox" name="${name}" value="1" ${form ? raw(`form="${form}"`) : ""} ${on ? "checked" : ""} ${disabled ? "disabled" : ""} />`;

export function createApp(deps: InboundDeps & { qboFetch?: typeof fetch }) {
  const { db, messenger } = deps;
  const app = new Hono<Env>();
  const secureCookies = config.publicBaseUrl.startsWith("https://");

  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/", (c) => c.redirect("/admin"));

  // ---------- Twilio webhook for incoming texts ----------
  app.post("/twilio/sms", async (c) => {
    const form = await c.req.parseBody();
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(form)) if (typeof v === "string") params[k] = v;
    const url = `${config.publicBaseUrl}/twilio/sms`;
    if (!validTwilioSignature(c.req.header("X-Twilio-Signature") ?? "", url, params)) {
      return c.text("Invalid signature", 403);
    }
    const from = params.From ?? "";
    const count = Number(params.NumMedia ?? "0");
    const mediaItems = Array.from({ length: count }, (_, i) => ({ url: params[`MediaUrl${i}`], type: params[`MediaContentType${i}`] ?? "" }));

    // Answer Twilio right away; the reply goes out as a separate text when it's ready.
    void (async () => {
      const media: SavedMedia[] = [];
      for (const item of mediaItems) {
        try {
          if (item.url) media.push(await downloadMedia(item.url, item.type));
        } catch (err) {
          console.error("Media download failed:", err);
        }
      }
      await handleInboundQueued(deps, { from, body: params.Body ?? "", media });
    })();
    return c.body("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>", 200, { "Content-Type": "text/xml" });
  });

  // ---------- Login ----------
  app.get("/login", (c) =>
    c.html(
      page(
        "Log in",
        html`<div class="card">
          <h2>Admin log in</h2>
          <form method="post" action="/login">
            <label>Your mobile number<br /><input type="tel" name="phone" required autocomplete="tel" /></label>
            <p><button>Text me a code</button></p>
          </form>
        </div>`,
      ),
    ),
  );

  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const phone = String(form.phone ?? "");
    await sendLoginCode(db, messenger, phone);
    return c.html(
      page(
        "Enter code",
        html`<div class="card">
          <h2>Enter the code</h2>
          <p class="muted">If ${phone} belongs to an admin, a 6-digit code was just texted to it.</p>
          <form method="post" action="/login/verify">
            <input type="hidden" name="phone" value="${phone}" />
            <label>Code<br /><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required /></label>
            <p><button>Log in</button></p>
          </form>
        </div>`,
      ),
    );
  });

  app.post("/login/verify", async (c) => {
    const form = await c.req.parseBody();
    const token = verifyLoginCode(db, String(form.phone ?? ""), String(form.code ?? ""));
    if (!token) return c.html(page("Log in", html`<div class="card"><p>That code didn't work. <a href="/login">Try again</a>.</p></div>`), 401);
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: secureCookies, sameSite: "Strict", path: "/", maxAge: 30 * 86400 });
    return c.redirect("/admin");
  });

  app.get("/logout", (c) => {
    endSession(db, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/login");
  });

  // ---------- Approval link from the text message (no login needed) ----------
  app.get("/r/:id", (c) => {
    const id = Number(c.req.param("id"));
    const token = c.req.query("t") ?? "";
    const adminId = verifyApprovalToken(id, token);
    const admin = adminId ? getPerson(db, adminId) : undefined;
    const req = getRequest(db, id);
    if (!admin?.is_admin || !admin.active || !req) return c.html(page("Link expired", html`<div class="card"><p>This link has expired. <a href="/login">Log in</a> to see the request.</p></div>`), 403);
    const photoUrl = (f: string) => `/r/${id}/photo/${encodeURIComponent(f)}?t=${encodeURIComponent(token)}`;
    return c.html(
      page(
        `Request #${id}`,
        html`${requestDetail(req, getPerson(db, req.tech_id), req.decided_by ? getPerson(db, req.decided_by) : undefined, photoUrl)}
        ${req.status === "pending" ? decisionForm(`/r/${id}?t=${encodeURIComponent(token)}`) : ""}`,
      ),
    );
  });

  app.post("/r/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const token = c.req.query("t") ?? "";
    const adminId = verifyApprovalToken(id, token);
    const admin = adminId ? getPerson(db, adminId) : undefined;
    if (!admin) return c.text("Link expired", 403);
    const form = await c.req.parseBody();
    const result = await decide({ db, messenger }, id, admin, form.decision === "approved" ? "approved" : "denied", String(form.note ?? ""));
    if (result === "already_decided") return c.html(page("Already handled", html`<div class="card"><p>Request #${id} was already handled by someone else.</p></div>`));
    return c.redirect(`/r/${id}?t=${encodeURIComponent(token)}`);
  });

  app.get("/r/:id/photo/:file", (c) => {
    const id = Number(c.req.param("id"));
    const req = getRequest(db, id);
    const file = c.req.param("file");
    if (!req || !verifyApprovalToken(id, c.req.query("t") ?? "") || !(JSON.parse(req.photos_json) as string[]).includes(file)) return c.text("Not found", 404);
    return serveMedia(c, file);
  });

  // ---------- Admin pages (login required) ----------
  app.use("/admin/*", async (c, next) => {
    const admin = sessionPerson(db, getCookie(c, SESSION_COOKIE));
    if (!admin) return c.redirect("/login");
    c.set("admin", admin);
    await next();
  });
  app.get("/admin", (c) => c.redirect("/admin/"));

  app.get("/admin/", (c) => {
    const admin = c.get("admin");
    const status = c.req.query("status") ?? "";
    const rows = db
      .prepare(
        `SELECT r.*, p.name AS tech_name FROM requests r JOIN people p ON p.id = r.tech_id
         ${status ? "WHERE r.status = ?" : ""} ORDER BY r.id DESC LIMIT 200`,
      )
      .all(...(status ? [status] : [])) as Array<PartsRequest & { tech_name: string }>;
    const filters = ["", "pending", "approved", "denied", "direct", "cancelled"];
    return c.html(
      page(
        "Requests",
        html`<div class="card">
          <div class="row">
            ${filters.map((f) => html`<a href="/admin/?status=${f}">${f ? html`${statusPill(f)}` : "All"}</a>`)}
          </div>
          <table>
            <tr><th>#</th><th>When (UTC)</th><th>Tech</th><th>Job</th><th>Part</th><th>Warranty</th><th>Status</th></tr>
            ${rows.map((r) => {
              const w = JSON.parse(r.warranty_json) as WarrantyResult;
              return html`<tr>
                <td><a href="/admin/requests/${r.id}">${r.id}</a></td>
                <td>${r.created_at}</td>
                <td>${r.tech_name}</td>
                <td>${r.job_label}</td>
                <td>${r.part_description}</td>
                <td>Parts: ${w.parts?.status ?? ""}<br />Labor: ${w.labor?.status ?? ""}</td>
                <td>${statusPill(r.status)}</td>
              </tr>`;
            })}
          </table>
          ${rows.length === 0 ? html`<p class="muted">No requests yet.</p>` : ""}
        </div>`,
        admin,
      ),
    );
  });

  app.get("/admin/requests/:id", (c) => {
    const admin = c.get("admin");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req) return c.text("Not found", 404);
    return c.html(
      page(
        `Request #${req.id}`,
        html`${requestDetail(req, getPerson(db, req.tech_id), req.decided_by ? getPerson(db, req.decided_by) : undefined, (f) => `/admin/media/${encodeURIComponent(f)}`)}
        ${req.status === "pending" ? decisionForm(`/admin/requests/${req.id}/decide`) : ""}`,
        admin,
      ),
    );
  });

  app.post("/admin/requests/:id/decide", async (c) => {
    const id = Number(c.req.param("id"));
    const form = await c.req.parseBody();
    await decide({ db, messenger }, id, c.get("admin"), form.decision === "approved" ? "approved" : "denied", String(form.note ?? ""));
    return c.redirect(`/admin/requests/${id}`);
  });

  app.get("/admin/media/:file", (c) => serveMedia(c, c.req.param("file")));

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
        "Records",
        html`<div class="card">
          <p class="muted">${counts.map((r) => `${r.n} ${r.kind === "system" ? "system installs" : "repair warranties"}`).join(" · ")} · ${units} serial numbers on file</p>
          <form class="row" method="get"><input type="text" name="q" value="${q}" placeholder="Customer, address or invoice #" style="flex:1" /><button>Search</button></form>
          <table>
            <tr><th>Date</th><th>Customer</th><th>Type</th><th>Equipment</th><th>Warranty</th><th>Invoice</th></tr>
            ${rows.map(
              (r) => html`<tr>
                <td>${formatDate(r.install_date)}</td>
                <td>${r.customer_name}<br /><span class="muted">${r.address}</span></td>
                <td>${r.kind === "system" ? "Install" : "Repair"}</td>
                <td>${r.description}${r.models ? html`<br /><span class="muted">${r.models}${r.ahri ? ` · AHRI ${r.ahri}` : ""}</span>` : ""}</td>
                <td>${r.warranty_text}</td>
                <td>${r.doc_number}</td>
              </tr>`,
            )}
          </table>
        </div>`,
        c.get("admin"),
      ),
    );
  });

  // ---------- Settings ----------
  app.get("/admin/settings", (c) => {
    const admin = c.get("admin");
    const people = db.prepare("SELECT * FROM people ORDER BY active DESC, is_admin DESC, name").all() as Person[];
    const houses = listSupplyHouses(db);
    const approverCount = people.filter((p) => p.active && p.is_admin && p.is_approver).length;
    const tokens = loadTokens(db);
    const lastResult = getSetting(db, "qbo_last_result");
    const flash = c.req.query("msg");
    return c.html(
      page(
        "Settings",
        html`${flash ? html`<div class="note">${flash}</div>` : ""}
          <div class="card">
            <h2>Approvals</h2>
            <p>
              ${approverCount > 0
                ? html`<strong>${approverCount} approver${approverCount > 1 ? "s" : ""} on.</strong> Each request goes to them; the first approval counts.`
                : html`<strong>No approvers on.</strong> Technicians get the recommendation directly, without approval.`}
            </p>
            <h3>People</h3>
            <table>
              <tr><th>Name</th><th>Phone</th><th>Technician</th><th>Admin</th><th>Approver</th><th>Active</th><th></th></tr>
              ${people.map((p) => {
                const f = `person-${p.id}`;
                return html`<tr>
                  <td><form id="${f}" method="post" action="/admin/people/${p.id}"></form><input form="${f}" type="text" name="name" value="${p.name}" /></td>
                  <td>${p.phone}</td>
                  <td>${checkbox("is_tech", p.is_tech, false, f)}</td>
                  <td>${checkbox("is_admin", p.is_admin, p.id === admin.id, f)}</td>
                  <td>${checkbox("is_approver", p.is_approver, !p.is_admin, f)}</td>
                  <td>${checkbox("active", p.active, p.id === admin.id, f)}</td>
                  <td><button form="${f}" class="small">Save</button></td>
                </tr>`;
              })}
            </table>
            <h3>Add a person</h3>
            <form method="post" action="/admin/people" class="row">
              <input type="text" name="name" placeholder="Name" required style="flex:1;min-width:140px" />
              <input type="tel" name="phone" placeholder="Mobile number" required style="flex:1;min-width:140px" />
              <label>${checkbox("is_tech", true)} Technician</label>
              <label>${checkbox("is_admin", false)} Admin</label>
              <button>Add</button>
            </form>
          </div>

          <div class="card">
            <h2>QuickBooks</h2>
            <p class="muted">The bot reads install and repair-warranty invoices every night. It only reads; it never changes anything in QuickBooks.</p>
            ${!qboConfigured()
              ? html`<p>QuickBooks app keys are not set (QBO_CLIENT_ID / QBO_CLIENT_SECRET). See the setup guide.</p>`
              : tokens
                ? html`<p>Connected (company ${tokens.realmId}).</p>
                    ${lastResult ? html`<p class="muted">Last sync: ${lastResult}</p>` : ""}
                    <div class="row">
                      <form method="post" action="/admin/quickbooks/sync"><button>Sync now</button></form>
                      <a href="/admin/quickbooks/connect">Reconnect</a>
                    </div>`
                : html`<a href="/admin/quickbooks/connect"><button>Connect QuickBooks</button></a>`}
          </div>

          <div class="card">
            <h2>Supply houses</h2>
            <p class="muted">
              "Warranty claims for" decides where warranty parts go. "Carries brands" and "Good for" (part types such as capacitor,
              contactor, motor, compressor, coil, control_board, refrigerant, or universal) decide the suggestions for parts that aren't
              under warranty.
            </p>
            <table>
              <tr><th>Name</th><th>Phone</th><th>Warranty claims for</th><th>Carries brands</th><th>Good for</th><th>Order</th><th></th></tr>
              ${houses.map((h: SupplyHouse) => {
                const f = `house-${h.id}`;
                return html`<tr>
                  <td><form id="${f}" method="post" action="/admin/supply-houses/${h.id}"></form><input form="${f}" type="text" name="name" value="${h.name}" /></td>
                  <td><input form="${f}" type="text" name="phone" value="${h.phone}" /></td>
                  <td><input form="${f}" type="text" name="warranty_brands" value="${h.warranty_brands}" /></td>
                  <td><input form="${f}" type="text" name="carries_brands" value="${h.carries_brands}" /></td>
                  <td><input form="${f}" type="text" name="specialties" value="${h.specialties}" /></td>
                  <td><input form="${f}" type="number" name="sort_order" value="${h.sort_order}" style="width:70px" /></td>
                  <td><button form="${f}" class="small">Save</button></td>
                </tr>`;
              })}
            </table>
            <form method="post" action="/admin/supply-houses" class="row" style="margin-top:8px">
              <input type="text" name="name" placeholder="Add a supply house" required style="flex:1" />
              <button>Add</button>
            </form>
          </div>`,
        admin,
      ),
    );
  });

  app.post("/admin/people", async (c) => {
    const admin = c.get("admin");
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

  app.post("/admin/people/:id", async (c) => {
    const admin = c.get("admin");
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
    audit(db, admin.name, "person_updated", `${person.name}: ${JSON.stringify(next)}`);
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Saved ${next.name}.`)}`);
  });

  app.post("/admin/supply-houses", async (c) => {
    const form = await c.req.parseBody();
    const name = String(form.name ?? "").trim();
    if (name) {
      try {
        db.prepare("INSERT INTO supply_houses (name) VALUES (?)").run(name);
        audit(db, c.get("admin").name, "supply_house_added", name);
      } catch {
        /* duplicate name */
      }
    }
    return c.redirect("/admin/settings");
  });

  app.post("/admin/supply-houses/:id", async (c) => {
    const form = await c.req.parseBody();
    const values = {
      id: Number(c.req.param("id")),
      name: String(form.name ?? "").trim(),
      phone: String(form.phone ?? "").trim(),
      warranty_brands: String(form.warranty_brands ?? "").trim(),
      carries_brands: String(form.carries_brands ?? "").trim(),
      specialties: String(form.specialties ?? "").trim().toLowerCase(),
      sort_order: Number(form.sort_order ?? 100) || 100,
    };
    if (values.name) {
      db.prepare(
        "UPDATE supply_houses SET name = @name, phone = @phone, warranty_brands = @warranty_brands, carries_brands = @carries_brands, specialties = @specialties, sort_order = @sort_order WHERE id = @id",
      ).run(values);
      audit(db, c.get("admin").name, "supply_house_updated", JSON.stringify(values));
    }
    return c.redirect(`/admin/settings?msg=${encodeURIComponent(`Saved ${values.name}.`)}`);
  });

  // ---------- QuickBooks connection ----------
  app.get("/admin/quickbooks/connect", (c) => {
    if (!qboConfigured()) return c.redirect("/admin/settings");
    const state = newOAuthState();
    setSetting(db, "qbo_oauth_state", state);
    return c.redirect(authorizeUrl(state));
  });

  app.get("/admin/quickbooks/callback", async (c) => {
    const { code, realmId, state } = c.req.query();
    if (!code || !realmId || !state || state !== getSetting(db, "qbo_oauth_state")) {
      return c.redirect(`/admin/settings?msg=${encodeURIComponent("QuickBooks connection failed. Try again.")}`);
    }
    await exchangeCode(db, code, realmId, deps.qboFetch);
    audit(db, c.get("admin").name, "quickbooks_connected", realmId);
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

  return app;
}
