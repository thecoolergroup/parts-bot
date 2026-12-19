import { beforeEach, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { CreateMessage } from "../src/agent.js";
import { type DB, openDb } from "../src/db.js";
import { handleInbound } from "../src/inbound.js";
import { upsertCoverage } from "../src/quickbooks/sync.js";
import { approvalToken, sendReminders, verifyApprovalToken } from "../src/requests.js";
import { saveMedia, type Messenger } from "../src/sms.js";
import { createApp } from "../src/web/app.js";

const TECH = "+19545550101";
const DAN = "+19545550100";
const SAM = "+19545550102";

let db: DB;
let sent: Array<{ to: string; body: string }>;
let messenger: Messenger;

function textsTo(phone: string): string[] {
  return sent.filter((m) => m.to === phone).map((m) => m.body);
}

/** Plays back canned Claude responses in order and records what was sent. */
function scripted(responses: Array<Anthropic.Beta.BetaContentBlock[]>) {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (params) => {
    calls.push(structuredClone(params));
    const content = responses.shift();
    if (!content) throw new Error("No more scripted responses");
    const stop = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
    return { id: "msg", type: "message", role: "assistant", model: "test", content, stop_reason: stop, stop_sequence: null, usage: {} } as unknown as Anthropic.Beta.BetaMessage;
  };
  return { createMessage, calls };
}

const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.Beta.BetaContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.Beta.BetaContentBlock;

const submission = (recordId: string) => ({
  customer_record_id: recordId,
  job_label: "Sample, 1 Palm Ave",
  equipment_brand: "Trane",
  equipment_model: "4TTR4042",
  equipment_serial: "1430356R2F",
  equipment_type: "condenser",
  part_description: "45/5 MFD 440V dual run capacitor",
  part_number: "",
  part_category: "capacitor",
  quantity: 1,
  urgency: "today",
  notes_for_office: "",
});

beforeEach(() => {
  db = openDb(":memory:");
  sent = [];
  messenger = { send: async (to, body) => void sent.push({ to, body }) };
  db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Mike', ?, 1)").run(TECH);
  db.prepare("INSERT INTO people (name, phone, is_admin, is_approver) VALUES ('Dan', ?, 1, 1)").run(DAN);
  db.prepare("INSERT INTO people (name, phone, is_admin, is_approver) VALUES ('Sam', ?, 1, 0)").run(SAM);
  const today = new Date();
  const installDate = new Date(today.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);
  upsertCoverage(db, {
    qb_txn_id: "20520", qb_txn_type: "Invoice", doc_number: "67522", kind: "system", line_no: 0, customer_qb_id: "4925",
    customer_name: "Sample, Pat", address: "1 Palm Ave, Plantation, FL 33317", install_date: installDate, brand: "Trane",
    description: "Trane 3.5 Ton 15.2 SEER2 Air Conditioning System", models: "", ahri: "218353107", parts_years: 10, labor_years: 1,
    warranty_text: "10-yr parts, 1-yr labor",
  });
});

describe("technician request with approval", () => {
  it("looks up the job, submits, and sends it to the approvers who are on", async () => {
    const recordId = String((db.prepare("SELECT id FROM coverage").get() as { id: number }).id);
    const { createMessage, calls } = scripted([
      [toolUse("t1", "find_job_records", { query: "Sample Palm" })],
      [toolUse("t2", "submit_parts_request", submission(recordId))],
    ]);
    const photo = saveMedia(Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg");

    await handleInbound({ db, messenger, createMessage }, { from: TECH, body: "Need a 45/5 cap at the Sample job on Palm", media: [photo] });

    // The photo reached Claude and the lookup result came back to it.
    const firstUser = calls[0].messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(firstUser.some((b) => b.type === "image")).toBe(true);
    const toolResult = (calls[1].messages.at(-1)!.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
    expect(String(toolResult.content)).toContain("Sample, Pat");

    const req = db.prepare("SELECT * FROM requests").get() as { id: number; status: string };
    expect(req.status).toBe("pending");
    expect(textsTo(TECH)[0]).toContain("sent to the office for approval");
    expect(textsTo(TECH)[0]).toContain("Parts: COVERED");
    expect(textsTo(TECH)[0]).toContain("Labor: COVERED");
    expect(textsTo(TECH)[0]).toContain("Trane Supply");
    expect(textsTo(DAN)[0]).toContain(`Reply YES ${req.id}`);
    expect(textsTo(SAM)).toHaveLength(0); // Sam's approver toggle is off

    // The serial number is remembered and linked to the install.
    const unit = db.prepare("SELECT * FROM units WHERE serial = '1430356R2F'").get() as { coverage_id: number };
    expect(unit.coverage_id).toBe(Number(recordId));

    // Dan approves by text.
    await handleInbound({ db, messenger }, { from: DAN, body: `yes ${req.id} grab two`, media: [] });
    expect((db.prepare("SELECT status, decision_note FROM requests").get() as { status: string; decision_note: string })).toEqual({ status: "approved", decision_note: "grab two" });
    expect(textsTo(TECH).at(-1)).toContain("APPROVED by Dan");
    expect(textsTo(TECH).at(-1)).toContain("grab two");

    // A second answer doesn't change it.
    await handleInbound({ db, messenger }, { from: DAN, body: `no ${req.id}`, media: [] });
    expect(textsTo(DAN).at(-1)).toContain("already handled");
  });

  it("asks a follow-up question and keeps the conversation going", async () => {
    const first = scripted([[text("Which job is this for, and can you send a photo of the data plate?")]]);
    await handleInbound({ db, messenger, createMessage: first.createMessage }, { from: TECH, body: "need a contactor", media: [] });
    expect(textsTo(TECH)[0]).toContain("Which job");

    const second = scripted([[toolUse("t2", "submit_parts_request", { ...submission(""), part_description: "2-pole 30A contactor 24V coil", part_category: "contactor" })]]);
    await handleInbound({ db, messenger, createMessage: second.createMessage }, { from: TECH, body: "the Sample job", media: [] });
    // The earlier exchange was sent again with the new message.
    expect(second.calls[0].messages).toHaveLength(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 1 });
  });
});

describe("approval toggles", () => {
  it("with every approver off, the technician gets the recommendation directly", async () => {
    db.prepare("UPDATE people SET is_approver = 0").run();
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", { ...submission(""), equipment_serial: "W101415064", equipment_brand: "Rheem" })]]);
    await handleInbound({ db, messenger, createMessage }, { from: TECH, body: "cap for the Jones job", media: [] });
    const req = db.prepare("SELECT status FROM requests").get() as { status: string };
    expect(req.status).toBe("direct");
    expect(textsTo(TECH)[0]).toContain("Parts: NOT COVERED");
    expect(textsTo(TECH)[0]).toContain("Buy from:");
    expect(textsTo(DAN)).toHaveLength(0);
  });

  it("reminds approvers who haven't answered", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await handleInbound({ db, messenger, createMessage }, { from: TECH, body: "cap", media: [] });
    sent = [];
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await sendReminders({ db, messenger, now: later })).toBe(1);
    expect(textsTo(DAN)[0]).toContain("REMINDER");
    expect(textsTo(TECH)[0]).toContain("still waiting");
    expect(await sendReminders({ db, messenger, now: later })).toBe(0); // not again right away
  });
});

describe("other texts", () => {
  it("never replies to numbers that aren't on the list", async () => {
    const { createMessage, calls } = scripted([]);
    await handleInbound({ db, messenger, createMessage }, { from: "+13055559999", body: "Need a capacitor", media: [] });
    expect(sent).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("stops replying to someone who is switched off", async () => {
    db.prepare("UPDATE people SET active = 0 WHERE phone = ?").run(TECH);
    await handleInbound({ db, messenger }, { from: TECH, body: "hello", media: [] });
    expect(sent).toHaveLength(0);
  });

  it("keeps sign-in codes texted to the bot's number without replying", async () => {
    await handleInbound({ db, messenger }, { from: "22395", body: "Your Johnstone Supply verification code is 482913. It expires in 10 minutes.", media: [] });
    expect(sent).toHaveLength(0);
    expect(db.prepare("SELECT source, sender, code FROM verification_codes").get()).toEqual({ source: "sms", sender: "22395", code: "482913" });
  });

  it("only admins can approve", async () => {
    await handleInbound({ db, messenger }, { from: TECH, body: "yes 1", media: [] }).catch(() => undefined);
    expect(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'approved'").get()).toEqual({ n: 0 });
  });

  it("tells technicians how to dictate when voice notes aren't set up", async () => {
    const audio = saveMedia(Buffer.from("fake"), "audio/amr");
    const { createMessage } = scripted([]);
    await handleInbound({ db, messenger, createMessage }, { from: TECH, body: "", media: [audio] });
    expect(textsTo(TECH)[0]).toContain("microphone on your keyboard");
  });

  it("passes voice note transcripts to Claude", async () => {
    const audio = saveMedia(Buffer.from("fake"), "audio/amr");
    const { createMessage, calls } = scripted([[text("Got it. Which job?")]]);
    await handleInbound(
      { db, messenger, createMessage, transcribeFn: async () => "need a forty five five cap" },
      { from: TECH, body: "", media: [audio] },
    );
    const content = calls[0].messages[0].content as Anthropic.Beta.BetaTextBlockParam[];
    expect(content[0].text).toBe("[Voice note]: need a forty five five cap");
  });
});

describe("approval links", () => {
  it("signs links per request and admin", () => {
    const token = approvalToken(5, 2);
    expect(verifyApprovalToken(5, token)).toBe(2);
    expect(verifyApprovalToken(6, token)).toBeNull();
    expect(verifyApprovalToken(5, token.replace(/.$/, "x"))).toBeNull();
  });

  it("lets an approver approve from the link without logging in", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await handleInbound({ db, messenger, createMessage }, { from: TECH, body: "cap", media: [] });
    const dan = db.prepare("SELECT id FROM people WHERE phone = ?").get(DAN) as { id: number };
    const app = createApp({ db, messenger });
    const token = approvalToken(1, dan.id);

    const pageRes = await app.request(`/r/1?t=${token}`);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("45/5 MFD");

    const post = await app.request(`/r/1?t=${token}`, {
      method: "POST",
      body: new URLSearchParams({ decision: "denied", note: "use stock from the truck" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(post.status).toBe(302);
    expect(textsTo(TECH).at(-1)).toContain("NOT APPROVED by Dan");

    expect((await app.request("/r/1?t=bad.token.here")).status).toBe(403);
    expect((await app.request("/admin/settings")).headers.get("location")).toBe("/login");
  });

  it("admin login by texted code, then toggles an approver", async () => {
    const app = createApp({ db, messenger });
    await app.request("/login", { method: "POST", body: new URLSearchParams({ phone: "(954) 555-0100" }), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    const code = /code is (\d{6})/.exec(textsTo(DAN)[0])![1];
    const login = await app.request("/login/verify", { method: "POST", body: new URLSearchParams({ phone: DAN, code }), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];

    const settings = await app.request("/admin/settings", { headers: { cookie } });
    expect(await settings.text()).toContain("1 approver on");

    const sam = db.prepare("SELECT id FROM people WHERE phone = ?").get(SAM) as { id: number };
    await app.request(`/admin/people/${sam.id}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Sam", is_admin: "1", is_approver: "1", active: "1" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded", cookie },
    });
    expect((db.prepare("SELECT is_approver FROM people WHERE id = ?").get(sam.id) as { is_approver: number }).is_approver).toBe(1);

    // Technicians can't log in to the admin site.
    await app.request("/login", { method: "POST", body: new URLSearchParams({ phone: TECH }), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(textsTo(TECH)).toHaveLength(0);
  });
});
