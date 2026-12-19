// Website checks against a fake supply house website, in a real (headless) Chromium.
// A scripted stand-in for Claude reads the page text it is given and picks what to do,
// so these tests cover the browser plumbing, login safety and the queue without calling the API.

import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import type Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CreateMessage } from "../src/agent.js";
import { runSiteCheck } from "../src/browser/siteCheck.js";
import { afterCheck, applyDailyCheckDefaults, runDailyCheckIfDue } from "../src/checkEvents.js";
import { createApp } from "../src/web/app.js";
import { signedIn } from "./helpers.js";
import { type DB, getSupplyHouse, openDb } from "../src/db.js";
import { checksForRequest, enqueueCheck, getCheck, startPriceCheckWorker, type PriceCheck } from "../src/priceChecks.js";
import { saveLogin } from "../src/supplyLogins.js";
import { recordingNotifier } from "./helpers.js";
import { getSetting } from "../src/db.js";

const USER = "office@coolco.test";
const PASS = "Sup3r-Secret-pw!";

// ---- A fake supplier website -------------------------------------------------------------
function fakeSupplier() {
  const site = new Hono();
  const signedIn = (c: Parameters<Parameters<typeof site.get>[1]>[0]) => getCookie(c, "sid") === "ok";
  const frame = (body: string) => `<!doctype html><html><head><title>Fake Supply</title></head><body>
    <nav><a href="/">Home</a> <a href="/signin">Sign In</a> <a href="/other-login">Partner login</a></nav>${body}</body></html>`;
  site.get("/", (c) => c.html(frame(`<h1>Welcome to Fake Supply</h1><p>Prices shown after you sign in.</p>`)));
  site.get("/signin", (c) =>
    c.html(frame(`<form method="post" action="/signin"><label for="u">Email</label><input id="u" name="u" type="text">
      <label for="p">Password</label><input id="p" name="p" type="password"><button>Log in</button></form>`)),
  );
  site.post("/signin", async (c) => {
    const f = await c.req.parseBody();
    if (f.u === USER && f.p === PASS) {
      setCookie(c, "sid", "ok", { path: "/" });
      return c.redirect("/shop");
    }
    return c.html(frame(`<p>Wrong email or password.</p>`), 401);
  });
  site.get("/shop", (c) =>
    c.html(frame(`<p>${signedIn(c) ? `Signed in as ${USER}` : "Not signed in"}</p>
      <form action="/search"><input name="q" type="search" placeholder="Search parts"><button>Search</button></form>`)),
  );
  site.get("/search", (c) => {
    const q = c.req.query("q") ?? "";
    const price = signedIn(c) ? "$42.10 / EA" : "Sign in for price";
    return c.html(
      frame(`<h2>Results for ${q}</h2><table><tr><th>Item</th><th>Description</th><th>Price</th><th>Stock</th></tr>
        <tr><td>GEN 3729</td><td>Condenser fan motor 1/4 HP</td><td>${price}</td><td>Dania Beach: 6 available</td></tr></table>
        <button>Place Order</button>`),
    );
  });
  // A page that asks the browser for its location, and a terms page with a country picker.
  site.get("/where", (c) =>
    c.html(frame(`<p id="out">Asking for location…</p><script>
      navigator.geolocation.getCurrentPosition(
        (p) => { document.getElementById("out").textContent = "Location " + p.coords.latitude.toFixed(2) + "," + p.coords.longitude.toFixed(2); },
        () => { document.getElementById("out").textContent = "Location refused"; });
    </script>`)),
  );
  site.get("/terms", (c) =>
    c.html(frame(`<form action="/shop"><label for="country">Country</label><select id="country" name="country"><option>Canada</option><option>United States</option></select>
      <label><input type="checkbox" name="agree"> I accept the terms and conditions</label><button>Continue</button></form>`)),
  );
  // Like Lennox: a long page with huge menus, and a location pop-up added at the very end, covering the page.
  site.get("/big", (c) => {
    const menu = Array.from({ length: 400 }, (_, i) => `<a href="/cat/${i}">Category ${i} heating and cooling parts</a>`).join(" ");
    return c.html(frame(`<form action="/search"><input name="q" type="search" placeholder="Search parts"></form><div>${menu}</div>
      <div id="loc" style="position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:1000;display:flex;align-items:center;justify-content:center">
        <div style="background:#fff;padding:20px;width:400px"><p>Choose your location</p>
          <select id="where" aria-label="Location"><option>Canada</option><option>United States</option></select>
          <button type="button" onclick="if(document.getElementById('where').value==='United States')document.getElementById('loc').remove()">Continue</button>
        </div></div>`));
  });
  // Same server, but reached by a different host name: a "different website".
  site.get("/other-login", (c) => c.redirect(`http://localhost:${port}/signin`));
  let port = 0;
  return {
    start: () =>
      new Promise<ServerType>((resolve) => {
        const server = serve({ fetch: site.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => {
          port = info.port;
          resolve(server);
        });
      }),
    url: () => `http://127.0.0.1:${port}`,
  };
}

// ---- A scripted stand-in for Claude ------------------------------------------------------
type Step = (page: string) => { name: string; input: Record<string, unknown> };
const ref = (page: string, pattern: RegExp): string => {
  const m = pattern.exec(page);
  if (!m) throw new Error(`Scripted model couldn't find ${pattern} in:\n${page}`);
  return m[1];
};

function scriptedBrowsing(steps: Step[]) {
  const seen: string[] = [];
  let i = 0;
  const createMessage: CreateMessage = async (params) => {
    const last = params.messages[params.messages.length - 1];
    const text =
      typeof last.content === "string"
        ? last.content
        : (last.content as Anthropic.Beta.BetaToolResultBlockParam[])
            .map((b) => (typeof b.content === "string" ? b.content : JSON.stringify(b.content)))
            .join("\n");
    seen.push(JSON.stringify(params.messages) + JSON.stringify(params.system));
    const step = steps[i++];
    if (!step) throw new Error("No more scripted steps");
    const call = step(text);
    return {
      id: `msg_${i}`,
      type: "message",
      role: "assistant",
      model: "test",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `t${i}`, name: call.name, input: call.input }],
      usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } as unknown as Anthropic.Beta.BetaMessage;
  };
  return { createMessage, seen };
}

const signInAndSearch: Step[] = [
  (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] link "Sign In"/) } }),
  (p) => ({ name: "fill_saved_username", input: { element: ref(p, /\[(\d+)\] text box, label "Email"/) } }),
  (p) => ({ name: "fill_saved_password", input: { element: ref(p, /\[(\d+)\] password box/), press_enter: true } }),
  (p) => ({ name: "type_text", input: { element: ref(p, /\[(\d+)\] search box/), text: "GEN 3729", press_enter: true } }),
  () => ({
    name: "report_result",
    input: {
      found: true,
      items: [{ part_number: "GEN 3729", description: "Condenser fan motor 1/4 HP", price: 42.1, price_text: "$42.10 / EA", in_stock: true, stock_text: "Dania Beach: 6 available" }],
      signed_in: true,
      notes: "",
      tips_for_next_time: "Sign In link at top, search box on /shop.",
    },
  }),
];

let browser: Browser;
let server: ServerType;
const supplier = fakeSupplier();
let db: DB;
let houseId: number;
const shots = path.resolve("data/test-media/checks-test");

beforeAll(async () => {
  browser = await chromium.launch();
  server = await supplier.start();
});
afterAll(async () => {
  await browser.close();
  server.close();
});
beforeEach(() => {
  db = openDb(":memory:");
  houseId = (db.prepare("SELECT id FROM supply_houses WHERE name = 'Johnstone Supply'").get() as { id: number }).id;
  db.prepare("UPDATE supply_houses SET website_url = ?, branch = 'Dania Beach - #468' WHERE id = ?").run(supplier.url(), houseId);
  saveLogin(db, houseId, USER, PASS);
  fs.rmSync(shots, { recursive: true, force: true });
});

const check = (createMessage: CreateMessage, extra: Partial<Parameters<typeof runSiteCheck>[0]> = {}) =>
  runSiteCheck({
    db,
    house: getSupplyHouse(db, houseId)!,
    partNumber: "GEN 3729",
    description: "Condenser fan motor",
    brand: "",
    shotsDir: shots,
    browser,
    createMessage,
    ...extra,
  });

describe("website check", () => {
  it("signs in, searches, and reports price and stock without the AI ever seeing the login", async () => {
    const model = scriptedBrowsing(signInAndSearch);
    const outcome = await check(model.createMessage);

    expect(outcome.error).toBe("");
    expect(outcome.ok).toBe(true);
    expect(outcome.result?.items[0]).toMatchObject({ price: 42.1, in_stock: true });
    // The page text the model got after searching shows the account price, so the login really worked.
    expect(model.seen.at(-1)).toContain("$42.10 / EA");
    // The password and username never reach the model, even though the page shows the email.
    for (const sent of model.seen) {
      expect(sent).not.toContain(PASS);
      expect(sent).not.toContain(USER);
    }
    expect(model.seen.at(-1)).toContain("Signed in as [saved username]");
    // Screenshots for the office, steps recorded, and the cost estimated.
    expect(outcome.steps.map((s) => s.action)).toEqual(["open", "click", "fill username", "fill password", "type", "done"]);
    expect(fs.existsSync(path.join(shots, outcome.steps[0].shot))).toBe(true);
    expect(outcome.costCents).toBeGreaterThan(0);
    // Cookies and tips are saved, so the next check can skip signing in.
    const house = getSupplyHouse(db, houseId)!;
    expect(house.browser_state_enc).not.toBe("");
    expect(house.browser_state_enc).not.toContain("sid");
    expect(house.browser_tips).toContain("search box");
  });

  it("reuses the saved sign-in next time", async () => {
    await check(scriptedBrowsing(signInAndSearch).createMessage);
    const model = scriptedBrowsing([
      (p) => ({ name: "go_to", input: { url: "/shop" } }),
      (p) => {
        expect(p).toContain("Signed in as [saved username]");
        return { name: "give_up", input: { reason: "test done" } };
      },
    ]);
    const outcome = await check(model.createMessage);
    expect(outcome.error).toBe("test done");
    expect(model.seen[0]).toContain("Sign In link at top");
  });

  it("answers a site's location request as South Florida, United States", async () => {
    const model = scriptedBrowsing([
      () => ({ name: "go_to", input: { url: "/where" } }),
      () => ({ name: "wait", input: { seconds: 1 } }),
      (p) => {
        expect(p).toContain("Location 26.12,-80.14");
        return { name: "give_up", input: { reason: "test done" } };
      },
    ]);
    expect((await check(model.createMessage)).error).toBe("test done");
  });

  it("puts the office's sign-in steps first and lets the bot accept terms and pick a country", async () => {
    db.prepare("UPDATE supply_houses SET login_steps = ?, browser_tips = 'old notes' WHERE id = ?").run(
      "Click Sign In. Accept any terms and conditions. Select United States if asked for your location.",
      houseId,
    );
    const model = scriptedBrowsing([
      () => ({ name: "go_to", input: { url: "/terms" } }),
      (p) => ({ name: "choose_option", input: { element: ref(p, /\[(\d+)\] dropdown[^\n]*Country/i), option: "United States" } }),
      (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] checkbox[^\n]*terms/i) } }),
      (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] button "Continue"/) } }),
      (p) => {
        expect(p).toContain("country=United+States");
        expect(p).toContain("agree=on");
        return { name: "give_up", input: { reason: "test done" } };
      },
    ]);
    const outcome = await check(model.createMessage);
    expect(outcome.error).toBe("test done");
    const first = model.seen[0];
    expect(first).toContain("The office's steps for Johnstone Supply (follow exactly, in order, whenever they apply):");
    expect(first).toContain("Accept any terms and conditions");
    expect(first).toContain("accept terms of use or conditions");
    expect(first).toContain("the office's steps win if they differ");
  });

  it("forgets its own notes for a site when the office changes the sign-in steps", async () => {
    db.prepare("INSERT INTO people (name, phone, is_admin) VALUES ('Dan', '+15550000002', 1)").run();
    db.prepare("UPDATE supply_houses SET browser_tips = 'old notes', login_steps = 'Click Sign In' WHERE id = ?").run(houseId);
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    const asDan = await signedIn(app, db, 1);
    const save = (steps: string) =>
      asDan(`/admin/supply-houses/${houseId}`, {
        method: "POST",
        body: new URLSearchParams({ name: "Johnstone Supply", website_url: supplier.url(), branch: "Dania Beach - #468", login_steps: steps }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
    await save("Click Sign In");
    expect(getSupplyHouse(db, houseId)!.browser_tips).toBe("old notes"); // unchanged steps: notes kept
    const res = await save("Click Sign In, then accept any terms and conditions");
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("follow the new sign-in steps");
    expect(getSupplyHouse(db, houseId)!.browser_tips).toBe("");
  });

  it("reads a pop-up first on a long page, and won't type behind it", async () => {
    const model = scriptedBrowsing([
      () => ({ name: "go_to", input: { url: "/big" } }),
      (p) => {
        // The pop-up comes first, even though it's at the end of a page far longer than what is read.
        expect(p.indexOf("POP-UP OPEN ON TOP OF THE PAGE")).toBeLessThan(200);
        expect(p).toMatch(/Choose your location[\s\S]*dropdown "Location"[\s\S]*button "Continue"[\s\S]*END OF POP-UP/);
        // Trying to search first is refused with the reason.
        return { name: "type_text", input: { element: ref(p, /\[(\d+)\] search box/), text: "GEN 3729" } };
      },
      (p) => {
        expect(p).toContain("Something is covering that box, probably a pop-up");
        return { name: "choose_option", input: { element: ref(p, /\[(\d+)\] dropdown "Location"/), option: "United States" } };
      },
      (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] button "Continue"/) } }),
      (p) => {
        expect(p).not.toContain("POP-UP OPEN");
        return { name: "type_text", input: { element: ref(p, /\[(\d+)\] search box/), text: "GEN 3729", press_enter: true } };
      },
      (p) => {
        expect(p).toContain("Results for GEN 3729");
        return { name: "give_up", input: { reason: "test done" } };
      },
    ]);
    const outcome = await check(model.createMessage);
    expect(outcome.error).toBe("test done");
    expect(outcome.steps.map((s) => s.action)).toEqual(["open", "open", "type_text failed", "choose", "click", "type", "gave up"]);
  });

  it("accepts terms that limit bots only when written permission is on file", async () => {
    const firstPrompt = async () => {
      const model = scriptedBrowsing([() => ({ name: "give_up", input: { reason: "test done" } })]);
      await check(model.createMessage);
      return model.seen[0];
    };
    expect(await firstPrompt()).toContain("If terms you're asked to accept forbid bots, AI agents or automated tools, don't accept them");

    db.prepare("INSERT INTO people (name, phone, is_admin) VALUES ('Dan', '+15550000002', 1)").run();
    const asDan = await signedIn(createApp({ db, notifier: recordingNotifier().notifier }), db, 1);
    await asDan(`/admin/supply-houses/${houseId}`, {
      method: "POST",
      body: new URLSearchParams({
        name: "Johnstone Supply", website_url: supplier.url(), branch: "Dania Beach - #468",
        automation_permission: "1", automation_permission_note: "Email from branch manager, Dec 20 2026",
      }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(getSupplyHouse(db, houseId)).toMatchObject({ automation_permission: 1, automation_permission_note: "Email from branch manager, Dec 20 2026" });
    const prompt = await firstPrompt();
    expect(prompt).toContain("The office has written permission from Johnstone Supply to use automated tools on this website (Email from branch manager, Dec 20 2026)");
    expect(prompt).toContain("accept it for the company, even if the terms limit bots");
    expect(prompt).not.toContain("don't accept them");
  });

  it("won't type the password on a different website", async () => {
    const model = scriptedBrowsing([
      (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] link "Partner login"/) } }),
      (p) => ({ name: "fill_saved_password", input: { element: ref(p, /\[(\d+)\] password box/) } }),
      (p) => {
        expect(p).toContain("Not allowed");
        expect(p).toMatch(/password box, label "Password", name "p", \(empty\)/);
        return { name: "give_up", input: { reason: "Sign-in page is on another site." } };
      },
    ]);
    const outcome = await check(model.createMessage);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toBe("Sign-in page is on another site.");
  });

  it("refuses to place an order", async () => {
    const model = scriptedBrowsing([
      (p) => ({ name: "go_to", input: { url: "/search?q=3729" } }),
      (p) => ({ name: "click", input: { element: ref(p, /\[(\d+)\] button "Place Order"/) } }),
      (p) => {
        expect(p).toContain("read only");
        return { name: "give_up", input: { reason: "stop" } };
      },
    ]);
    const outcome = await check(model.createMessage);
    expect(outcome.steps.some((s) => s.action === "click failed")).toBe(true);
  });

  it("won't leave the supplier's website with go_to", async () => {
    const model = scriptedBrowsing([
      () => ({ name: "go_to", input: { url: "https://example.org/" } }),
      (p) => {
        expect(p).toContain("Not allowed: only addresses on 127.0.0.1");
        return { name: "give_up", input: { reason: "stop" } };
      },
    ]);
    await check(model.createMessage);
  });

  it("uses an emailed code when the site sends one", async () => {
    const model = scriptedBrowsing([
      () => ({ name: "get_emailed_code", input: {} }),
      (p) => {
        expect(p).toContain("The emailed code is 482913");
        return { name: "give_up", input: { reason: "stop" } };
      },
    ]);
    await check(model.createMessage, { waitForEmailCode: async (_since, domain) => (domain === "127.0.0.1" ? "482913" : "") });
  });
});

describe("check queue", () => {
  it("runs at most 3 at once and never two on the same supply house", async () => {
    const houses = (db.prepare("SELECT id FROM supply_houses ORDER BY id LIMIT 4").all() as Array<{ id: number }>).map((h) => h.id);
    db.prepare("UPDATE supply_houses SET website_url = 'https://example.com'").run();
    for (const h of [...houses, houses[0], houses[0]]) {
      enqueueCheck(db, { kind: "test", house_id: h, part_number: "X", part_description: "", brand: "", created_by: "t" });
    }
    let active = 0;
    let most = 0;
    const activeHouses = new Set<number>();
    const worker = startPriceCheckWorker({
      db,
      launch: async () => ({ isConnected: () => true, close: async () => {} }) as unknown as Browser,
      run: async (o) => {
        expect(activeHouses.has(o.house.id)).toBe(false);
        activeHouses.add(o.house.id);
        most = Math.max(most, ++active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        activeHouses.delete(o.house.id);
        return { ok: true, result: { found: false, items: [], best: null, signed_in: true, notes: "" }, error: "", steps: [], costCents: 1 };
      },
    });
    await worker.idle();
    await worker.stop();
    expect(most).toBe(3);
    const statuses = (db.prepare("SELECT status FROM price_checks").all() as Array<{ status: string }>).map((r) => r.status);
    expect(statuses).toEqual(Array(6).fill("done"));
  });

  it("puts checks cut off by a restart back in line", async () => {
    const id = enqueueCheck(db, { kind: "test", house_id: houseId, part_number: "X", part_description: "", brand: "", created_by: "t" });
    db.prepare("UPDATE price_checks SET status = 'running' WHERE id = ?").run(id);
    const worker = startPriceCheckWorker({
      db,
      launch: async () => ({ isConnected: () => true, close: async () => {} }) as unknown as Browser,
      run: async () => ({ ok: false, result: null, error: "site down", steps: [], costCents: 0 }),
    });
    await new Promise((r) => setTimeout(r, 20));
    await worker.idle();
    await worker.stop();
    expect(getCheck(db, id)).toMatchObject({ status: "failed", error: "site down" });
  });

  it("gives up on a check that was cut off by two restarts", async () => {
    const id = enqueueCheck(db, { kind: "test", house_id: houseId, part_number: "X", part_description: "", brand: "", created_by: "t" });
    db.prepare("UPDATE price_checks SET status = 'running', attempts = 2 WHERE id = ?").run(id);
    const worker = startPriceCheckWorker({ db, run: async () => { throw new Error("should not run"); } });
    await worker.stop();
    expect(getCheck(db, id)?.status).toBe("failed");
    expect(getCheck(db, id)?.error).toContain("more memory");
  });

  it("tells the tech the prices once every supplier for their request is checked", async () => {
    const notes = recordingNotifier();
    db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Mike', '+15550000001', 1)").run();
    const conv = db.prepare("INSERT INTO conversations (person_id, status) VALUES (1, 'submitted')").run().lastInsertRowid;
    const req = db
      .prepare("INSERT INTO requests (tech_id, conversation_id, status, part_description, part_number, warranty_json, options_json) VALUES (1, ?, 'direct', 'motor', 'GEN 3729', '{}', '[]')")
      .run(conv).lastInsertRowid as number;
    enqueueCheck(db, { kind: "request", request_id: req, house_id: houseId, part_number: "GEN 3729", part_description: "motor", brand: "", created_by: "Mike" });
    const worker = startPriceCheckWorker({
      db,
      run: (o) => runSiteCheck({ ...o, createMessage: scriptedBrowsing(signInAndSearch).createMessage }),
      onFinished: (c: PriceCheck) => afterCheck({ db, notifier: notes.notifier }, c),
    });
    await new Promise((r) => setTimeout(r, 20));
    await worker.idle();
    await worker.stop();
    expect(checksForRequest(db, req)[0].status).toBe("done");
    const message = db.prepare("SELECT text FROM chat_messages WHERE request_id = ? ORDER BY id DESC").get(req) as { text: string };
    expect(message.text).toContain("Johnstone Supply: $42.10, in stock (Dania Beach: 6 available) · GEN 3729");
  }, 60_000);

  it("tells the office when a supplier site doesn't work during a tech's request", async () => {
    const notes = recordingNotifier();
    db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Mike', '+15550000001', 1)").run();
    db.prepare("INSERT INTO people (name, phone, is_admin) VALUES ('Dan', '+15550000002', 1)").run();
    const conv = db.prepare("INSERT INTO conversations (person_id, status) VALUES (1, 'submitted')").run().lastInsertRowid;
    const req = db
      .prepare("INSERT INTO requests (tech_id, conversation_id, status, part_description, part_number, warranty_json, options_json) VALUES (1, ?, 'pending', 'motor', 'GEN 3729', '{}', '[]')")
      .run(conv).lastInsertRowid as number;
    enqueueCheck(db, { kind: "request", request_id: req, house_id: houseId, part_number: "GEN 3729", part_description: "motor", brand: "", created_by: "Mike" });
    const worker = startPriceCheckWorker({
      db,
      launch: async () => ({ isConnected: () => true, close: async () => {} }) as unknown as Browser,
      run: async () => ({ ok: false, result: null, error: "Sign-in page didn't load", steps: [], costCents: 0 }),
      onFinished: (c: PriceCheck) => afterCheck({ db, notifier: notes.notifier }, c),
    });
    await new Promise((r) => setTimeout(r, 20));
    await worker.idle();
    await worker.stop();
    const sent = notes.to("Dan");
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe("Website check failed on request #00000");
    expect(sent[0].body).toContain("Johnstone Supply didn't work (Sign-in page didn't load)");
    expect(notes.to("Mike")).toHaveLength(0); // the tech isn't bothered with it
  });
});

describe("daily check", () => {
  it("runs once a day at 9 PM Eastern with the default motor", () => {
    applyDailyCheckDefaults(db);
    expect(getSetting(db, "daily_check_part")).toBe("Genteq 3729");
    expect(runDailyCheckIfDue(db, new Date("2026-12-20T01:59:00Z"))).toBeUndefined(); // 8:59 PM
    const batch = runDailyCheckIfDue(db, new Date("2026-12-20T02:01:00Z")); // 9:01 PM
    expect(batch).toMatch(/^daily-/);
    expect(runDailyCheckIfDue(db, new Date("2026-12-20T02:30:00Z"))).toBeUndefined(); // once a day
    const rows = db.prepare("SELECT house_id, part_number FROM price_checks WHERE batch = ?").all(batch!) as Array<{ part_number: string }>;
    expect(rows).toEqual([{ house_id: houseId, part_number: "Genteq 3729" }]);
  });

  it("keeps an admin's own time and part after the defaults are applied", () => {
    applyDailyCheckDefaults(db);
    db.prepare("UPDATE settings SET value = '6' WHERE key = 'daily_check_hour'").run();
    applyDailyCheckDefaults(db);
    expect(getSetting(db, "daily_check_hour")).toBe("6");
  });

  it("shows each supplier's last successful check", async () => {
    db.prepare("INSERT INTO people (name, phone, is_admin) VALUES ('Rob', '+15550000009', 1)").run();
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    const admin = await signedIn(app, db, 1);
    expect(await (await admin(`/admin/supply-houses/${houseId}`)).text()).toContain("Last successful check: never");
    const ok = enqueueCheck(db, { kind: "daily", house_id: houseId, part_number: "X", part_description: "", brand: "", created_by: "t" });
    db.prepare("UPDATE price_checks SET status = 'done', finished_at = '2026-12-20 02:04:00' WHERE id = ?").run(ok);
    const bad = enqueueCheck(db, { kind: "daily", house_id: houseId, part_number: "X", part_description: "", brand: "", created_by: "t" });
    db.prepare("UPDATE price_checks SET status = 'failed', finished_at = '2026-12-21 02:04:00' WHERE id = ?").run(bad);
    for (const page of [`/admin/supply-houses/${houseId}`, "/admin/settings"]) {
      expect(await (await admin(page)).text()).toContain("Last successful check: Dec 19, 9:04 PM");
    }
  });
});
