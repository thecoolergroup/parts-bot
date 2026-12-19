import { beforeEach, describe, expect, it } from "vitest";
import { type DB, type Person, getSupplyHouse, openDb } from "../src/db.js";
import { buildRecommendation } from "../src/requests.js";
import { decrypt, encrypt } from "../src/secrets.js";
import type { Messenger } from "../src/sms.js";
import { getLogin } from "../src/supplyLogins.js";
import { checkMailbox, extractCode, recordCode, saveGmailMailbox, loadMailbox, waitForCode } from "../src/verification.js";
import { evaluateWarranty, listHouses } from "./helpers.js";
import { createApp } from "../src/web/app.js";
import { verifyLoginCode } from "../src/web/auth.js";

let db: DB;
let sent: Array<{ to: string; body: string }>;
let messenger: Messenger;
const DAN = "+19545550100";
const form = (data: Record<string, string>) => ({
  method: "POST",
  body: new URLSearchParams(data),
  headers: { "Content-Type": "application/x-www-form-urlencoded" } as Record<string, string>,
});

async function loggedIn() {
  const app = createApp({ db, messenger, testMailboxFn: async () => "partsbot@gmail.com" });
  await app.request("/login", form({ phone: DAN }));
  const code = /code is (\d{6})/.exec(sent.at(-1)!.body)![1];
  const token = verifyLoginCode(db, DAN, code)!;
  const cookie = `pb_session=${token}`;
  const req = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { ...((init.headers as Record<string, string>) ?? {}), cookie } });
  return req;
}

beforeEach(() => {
  db = openDb(":memory:");
  sent = [];
  messenger = { send: async (to, body) => void sent.push({ to, body }) };
  db.prepare("INSERT INTO people (name, phone, is_admin, is_approver) VALUES ('Dan', ?, 1, 1)").run(DAN);
});

describe("encryption", () => {
  it("round-trips and doesn't store plain text", () => {
    const stored = encrypt("hunter2");
    expect(stored).not.toContain("hunter2");
    expect(decrypt(stored)).toBe("hunter2");
    expect(encrypt("hunter2")).not.toBe(stored); // random IV each time
  });
});

describe("supply house settings", () => {
  it("saves call-to-confirm, website and an encrypted login that is never shown again", async () => {
    const req = await loggedIn();
    const johnstone = db.prepare("SELECT id FROM supply_houses WHERE name = 'Johnstone Supply'").get() as { id: number };
    const res = await req(
      `/admin/supply-houses/${johnstone.id}`,
      form({
        name: "Johnstone Supply",
        phone: "954-555-0199",
        confirm_by_call: "1",
        website_url: "https://www.johnstonesupply.com",
        specialties: "universal, capacitor",
        login_username: "orders@coolco.example",
        login_password: "S3cret-pass!",
      }),
    );
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Login saved");

    const row = getSupplyHouse(db, johnstone.id)!;
    expect(row.confirm_by_call).toBe(1);
    expect(row.website_url).toBe("https://www.johnstonesupply.com");
    expect(row.login_password_enc).not.toContain("S3cret");
    expect(getLogin(db, johnstone.id)).toEqual({ username: "orders@coolco.example", password: "S3cret-pass!" });

    const pageHtml = await (await req(`/admin/supply-houses/${johnstone.id}`)).text();
    expect(pageHtml).toContain("orders@coolco.example");
    expect(pageHtml).not.toContain("S3cret-pass!");
    const audit = JSON.stringify(db.prepare("SELECT * FROM audit_log").all());
    expect(audit).not.toContain("S3cret-pass!");

    // Saving again with empty login fields keeps the login.
    await req(`/admin/supply-houses/${johnstone.id}`, form({ name: "Johnstone Supply", website_url: "https://www.johnstonesupply.com" }));
    expect(getLogin(db, johnstone.id)?.username).toBe("orders@coolco.example");
    // And it can be removed.
    await req(`/admin/supply-houses/${johnstone.id}`, form({ name: "Johnstone Supply", clear_login: "1" }));
    expect(getLogin(db, johnstone.id)).toBeUndefined();
  });

  it("tells technicians to call ahead for houses that need it", () => {
    db.prepare("UPDATE supply_houses SET confirm_by_call = 1, phone = '954-555-0199' WHERE name = 'Johnstone Supply'").run();
    const w = evaluateWarranty(db, { brand: "Trane", serial: "" });
    const text = buildRecommendation(
      db,
      { customer_record_id: "", job_label: "", equipment_brand: "Trane", equipment_model: "", equipment_serial: "", equipment_type: "condenser", part_description: "cap", part_number: "", part_category: "capacitor", quantity: 1, urgency: "today", notes_for_office: "" },
      w,
    );
    expect(text).toContain("Johnstone Supply (call to confirm stock: 954-555-0199)");
    expect(listHouses(db).length).toBeGreaterThan(0);
  });
});

describe("bulk upload", () => {
  it("adds technicians and admins from pasted lines", async () => {
    const req = await loggedIn();
    const res = await req(
      "/admin/people/bulk",
      form({ lines: "Mike Rivera, 954-555-0101\nCarlos Tamayo\t(954) 555-0103\nPat Office, 954-555-0104, admin\nno number here\nDan again, 954-555-0100" }),
    );
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Added 3 people");
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("no number here");
    const people = db.prepare("SELECT name, phone, is_tech, is_admin FROM people ORDER BY phone").all() as Person[];
    expect(people.map((p) => [p.name, p.phone, p.is_tech, p.is_admin])).toEqual([
      ["Dan", "+19545550100", 0, 1],
      ["Mike Rivera", "+19545550101", 1, 0],
      ["Carlos Tamayo", "+19545550103", 1, 0],
      ["Pat Office", "+19545550104", 0, 1],
    ]);
  });
});

describe("sign-in codes", () => {
  it.each([
    ["Your verification code is 482913", "482913"],
    ["123456 is your Ferguson sign-in code.", "123456"],
    ["Use passcode: 7781 to log in", "7781"],
    ["Order 1234567 has shipped", ""],
    ["Your one-time password\n\n  904417\n\nexpires soon", "904417"],
  ])("%s -> %s", (text, code) => {
    expect(extractCode(text)).toBe(code);
  });

  it("only reads mail from supply house domains, and stores just the code", async () => {
    db.prepare("UPDATE supply_houses SET website_url = 'https://www.johnstonesupply.com' WHERE name = 'Johnstone Supply'").run();
    saveGmailMailbox(db, "partsbot@gmail.com", "abcd efgh ijkl mnop");
    expect(JSON.stringify(loadMailbox(db))).not.toContain("abcd");
    let askedDomains: string[] = [];
    const found = await checkMailbox(db, new Date(Date.now() - 60_000), {
      readMail: async (_since, domains) => {
        askedDomains = domains;
        return [
          { from: "noreply@johnstonesupply.com", subject: "Sign in", text: "Your verification code is 551234", receivedAt: new Date() },
          { from: "bank@example.com", subject: "Your code", text: "Your verification code is 999999", receivedAt: new Date() },
        ].filter((m) => domains.some((d) => m.from.endsWith(d)));
      },
    });
    expect(askedDomains).toEqual(["johnstonesupply.com"]);
    expect(found).toBe(1);
    expect(db.prepare("SELECT code FROM verification_codes").all()).toEqual([{ code: "551234" }]);
  });

  it("waits for a code that arrives after login was started", async () => {
    const since = new Date(Date.now() - 1000);
    setTimeout(() => recordCode(db, "sms", "22395", "", "777888"), 30);
    expect(await waitForCode(db, { since, timeoutMs: 2000, pollMs: 20 })).toBe("777888");
    expect(await waitForCode(db, { since: new Date(Date.now() + 5000), timeoutMs: 50, pollMs: 20 })).toBe("");
  });

  it("connects a Gmail mailbox from the settings page", async () => {
    const req = await loggedIn();
    const res = await req("/admin/mailbox/gmail", form({ address: "partsbot@gmail.com", app_password: "abcd efgh ijkl mnop" }));
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Connected partsbot@gmail.com");
    const settings = await (await req("/admin/settings")).text();
    expect(settings).toContain("partsbot@gmail.com");
    expect(settings).not.toContain("abcd");
  });
});
