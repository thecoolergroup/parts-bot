// The web app: technicians chat with the bot and follow their requests; admins approve and manage settings.

import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { html } from "hono/html";
import type { ChatDeps } from "../chat.js";
import { appName, config } from "../config.js";
import { MEDIA_TYPES, mediaPath } from "../media.js";
import { removeSubscription, saveSubscription, vapidKeys } from "../push.js";
import { type AdminDeps, registerAdmin } from "./admin.js";
import { registerChecks } from "./checks.js";
import { SESSION_COOKIE, SESSION_DAYS, endSession, renewSession, sessionPerson, signinLinkPerson, useSigninLink } from "./auth.js";
import { page } from "./layout.js";
import { type AppEnv, registerTech } from "./tech.js";

export type AppDeps = ChatDeps & AdminDeps;

const PUBLIC_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../public");

const SERVICE_WORKER = `
self.addEventListener('install', function(){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function(e){
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'Parts', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Parts', { body: d.body || '', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', function(e){
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list){
    for (var i = 0; i < list.length; i++) { if ('focus' in list[i]) { list[i].navigate(url); return list[i].focus(); } }
    return self.clients.openWindow(url);
  }));
});
`;

export function createApp(deps: AppDeps) {
  const { db } = deps;
  const app = new Hono<AppEnv>();
  const secureCookies = config.publicBaseUrl.startsWith("https://");

  // Forms and uploads must come from this site's own pages.
  app.use("*", async (c, next) => {
    if (c.req.method === "POST") {
      const origin = c.req.header("Origin");
      if (origin && origin !== "null") {
        const own = new URL(c.req.url).origin;
        const configured = new URL(config.publicBaseUrl).origin;
        if (origin !== own && origin !== configured) return c.text("Forbidden", 403);
      }
    }
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true }));

  app.get("/sw.js", (c) => c.body(SERVICE_WORKER, 200, { "Content-Type": "text/javascript", "Cache-Control": "no-cache" }));

  app.get("/manifest.webmanifest", (c) =>
    c.json({
      name: appName(),
      short_name: "Parts",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#f5f6f8",
      theme_color: "#123b5c",
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
      ],
    }),
  );

  app.get("/icons/:file{icon-(180|192|512)\\.png}", (c) => {
    const file = path.join(PUBLIC_DIR, "icons", c.req.param("file"));
    if (!fs.existsSync(file)) return c.text("Not found", 404);
    return c.body(fs.readFileSync(file), 200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" });
  });

  // ---------- Signing in ----------
  // The GET only shows a button: chat apps open links to preview them, and that must not use the link up.
  app.get("/signin/:token", (c) => {
    const person = signinLinkPerson(db, c.req.param("token"));
    if (!person) {
      return c.html(
        page("Link expired", html`<div class="card"><h2>This sign-in link doesn't work anymore</h2><p>It was already used or has expired. Ask the office for a new one.</p></div>`, { narrow: true }),
        410,
      );
    }
    return c.html(
      page(
        "Sign in",
        html`<div class="card">
          <h2>Hi ${person.name}</h2>
          <p>Sign in to ${appName()} on this phone. You'll stay signed in.</p>
          <form method="post"><button class="big green">Sign in</button></form>
        </div>`,
        { narrow: true },
      ),
    );
  });

  app.post("/signin/:token", (c) => {
    const result = useSigninLink(db, c.req.param("token"));
    if (!result) return c.redirect(`/signin/${c.req.param("token")}`);
    setCookie(c, SESSION_COOKIE, result.session, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_DAYS * 86400,
    });
    return c.redirect(result.person.is_tech ? "/app" : "/admin/");
  });

  // ---------- Public pages Intuit asks for (privacy policy, terms, disconnect) ----------
  const company = () => config.companyName || "our company";
  app.get("/privacy", (c) =>
    c.html(
      page(
        "Privacy policy",
        html`<div class="card">
          <h2>Privacy policy</h2>
          <p>${appName()} is an internal tool used only by employees of ${company()} to request replacement parts for customer equipment. It is not offered to the public.</p>
          <h3>QuickBooks data</h3>
          <p>With an administrator's permission, the app reads invoices and sales receipts from ${company()}'s own QuickBooks company to find equipment installs and warranty terms. It only reads; it never creates, changes or deletes anything in QuickBooks. The details it keeps (customer name, job address, install date, equipment and warranty terms) are stored on the company's own server and used only to answer employees' parts requests.</p>
          <h3>Employee data</h3>
          <p>The app keeps employees' names and phone numbers, the messages and photos they send in the app, and their parts requests and approvals.</p>
          <h3>Sharing</h3>
          <p>Data is not sold or shared, except with the service providers that run the app: the hosting provider, Anthropic (Claude, to understand parts requests) and, if voice notes are turned on, Deepgram (speech to text).</p>
          <h3>Removing access</h3>
          <p>An administrator can disconnect QuickBooks at any time from QuickBooks (Settings → Apps) and ask for the stored copy to be deleted. Questions: contact ${company()}'s office.</p>
        </div>`,
        { narrow: true },
      ),
    ),
  );
  app.get("/terms", (c) =>
    c.html(
      page(
        "Terms of use",
        html`<div class="card">
          <h2>Terms of use</h2>
          <p>${appName()} is for use only by employees of ${company()}, signed in with a link from an administrator. Recommendations about warranty coverage and where to buy parts are a guide; the office decides. The app does not place orders. ${company()} may change or stop the app at any time.</p>
        </div>`,
        { narrow: true },
      ),
    ),
  );
  app.get("/quickbooks/disconnected", (c) =>
    c.html(
      page(
        "QuickBooks disconnected",
        html`<div class="card"><h2>QuickBooks is disconnected</h2><p>The parts app no longer reads from QuickBooks. An admin can reconnect it under Settings.</p></div>`,
        { narrow: true },
      ),
    ),
  );

  app.get("/logout", (c) => {
    endSession(db, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.html(page("Signed out", html`<div class="card"><h2>Signed out</h2><p>Ask the office for a sign-in link to sign in again.</p></div>`, { narrow: true }));
  });

  // ---------- Everything below needs a signed-in person ----------
  const requireSignIn = createMiddleware<AppEnv>(async (c, next) => {
    const person = sessionPerson(db, getCookie(c, SESSION_COOKIE));
    if (!person) {
      if (c.req.method !== "GET" || c.req.path.startsWith("/push") || c.req.path.endsWith(".json")) return c.json({ error: "Sign in first" }, 401);
      return c.html(
        page("Sign in", html`<div class="card"><h2>Sign in</h2><p>Ask the office for a sign-in link or QR code for this phone.</p></div>`, { narrow: true }),
        401,
      );
    }
    c.set("person", person);
    const token = getCookie(c, SESSION_COOKIE)!;
    if (renewSession(db, token)) {
      setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: secureCookies, sameSite: "Lax", path: "/", maxAge: SESSION_DAYS * 86400 });
    }
    await next();
  });
  for (const prefix of ["/", "/app", "/app/*", "/admin", "/admin/*", "/media/*", "/push/*"]) app.use(prefix, requireSignIn);

  app.use("/admin/*", async (c, next) => {
    if (!c.get("person").is_admin) return c.redirect("/app");
    await next();
  });
  app.use("/admin", async (c, next) => {
    if (!c.get("person").is_admin) return c.redirect("/app");
    await next();
  });

  app.get("/", (c) => {
    const person = c.get("person");
    return c.redirect(person.is_tech ? "/app" : "/admin/");
  });

  // ---------- Notifications ----------
  app.get("/push/key", (c) => c.text(vapidKeys(db).publicKey));

  app.post("/push/subscribe", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
    if (!body || typeof body.endpoint !== "string" || !/^https:\/\//.test(body.endpoint) || typeof body.keys?.p256dh !== "string" || typeof body.keys?.auth !== "string") {
      return c.json({ error: "Bad subscription" }, 400);
    }
    saveSubscription(db, c.get("person").id, { endpoint: body.endpoint, keys: { p256dh: body.keys.p256dh, auth: body.keys.auth } }, c.req.header("User-Agent") ?? "");
    return c.json({ ok: true });
  });

  app.post("/push/unsubscribe", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { endpoint?: unknown } | null;
    if (typeof body?.endpoint === "string") removeSubscription(db, body.endpoint);
    return c.json({ ok: true });
  });

  // ---------- Photos and voice notes ----------
  app.get("/media/:file", (c) => {
    const person = c.get("person");
    const file = path.basename(c.req.param("file"));
    if (!person.is_admin) {
      // Technicians see only what they sent.
      const own = db
        .prepare("SELECT 1 FROM chat_messages WHERE person_id = ? AND photos_json LIKE ? UNION SELECT 1 FROM requests WHERE tech_id = ? AND photos_json LIKE ? LIMIT 1")
        .get(person.id, `%"${file}"%`, person.id, `%"${file}"%`);
      if (!own) return c.text("Not found", 404);
    }
    const filePath = mediaPath(file);
    if (!fs.existsSync(filePath)) return c.text("Not found", 404);
    const type = MEDIA_TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream";
    return c.body(fs.readFileSync(filePath), 200, { "Content-Type": type, "Cache-Control": "private, max-age=86400" });
  });

  registerTech(app, deps);
  registerAdmin(app, deps);
  registerChecks(app, db);
  return app;
}
