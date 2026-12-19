import { beforeEach, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { CreateMessage } from "../src/agent.js";
import { chatMessages, currentConversation, finishSentChat, nextParts, sendChatMessage } from "../src/chat.js";
import { type DB, type Person, getPerson, openDb } from "../src/db.js";
import { saveMedia } from "../src/media.js";
import { upsertCoverage } from "../src/quickbooks/sync.js";
import { decide, requestOptions, sendReminders } from "../src/requests.js";
import { createApp } from "../src/web/app.js";
import { createSigninLink } from "../src/web/auth.js";
import { form, recordingNotifier, signedIn } from "./helpers.js";

let db: DB;
let notes: ReturnType<typeof recordingNotifier>;
let mike: Person;
let dan: Person;
let sam: Person;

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
  alternatives: [{ kind: "universal", description: "Titan Pro universal 45/5 440V", part_number: "TRCFD455" }],
});

const statusTexts = () => (db.prepare("SELECT text FROM chat_messages WHERE role = 'status' ORDER BY id").all() as Array<{ text: string }>).map((r) => r.text);

beforeEach(() => {
  db = openDb(":memory:");
  notes = recordingNotifier();
  db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Mike', '+19545550101', 1)").run();
  db.prepare("INSERT INTO people (name, phone, is_admin, is_approver) VALUES ('Dan', '+19545550100', 1, 1)").run();
  db.prepare("INSERT INTO people (name, phone, is_admin, is_approver) VALUES ('Sam', '+19545550102', 1, 0)").run();
  [mike, dan, sam] = [1, 2, 3].map((id) => getPerson(db, id)!);
  const installDate = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
  upsertCoverage(db, {
    qb_txn_id: "20520", qb_txn_type: "Invoice", doc_number: "67522", kind: "system", line_no: 0, customer_qb_id: "4925",
    customer_name: "Sample, Pat", address: "1 Palm Ave, Plantation, FL 33317", install_date: installDate, brand: "Trane",
    description: "Trane 3.5 Ton 15.2 SEER2 Air Conditioning System", models: "", ahri: "218353107", parts_years: 10, labor_years: 1,
    warranty_text: "10-yr parts, 1-yr labor",
  });
});

describe("technician chat with approval", () => {
  it("looks up the job, submits, compares suppliers, and notifies only the approvers who are on", async () => {
    const recordId = String((db.prepare("SELECT id FROM coverage").get() as { id: number }).id);
    const { createMessage, calls } = scripted([
      [toolUse("t1", "find_job_records", { query: "Sample Palm" })],
      [toolUse("t2", "submit_parts_request", submission(recordId))],
    ]);
    const photo = saveMedia(Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg");

    const result = await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "Need a 45/5 cap at the Sample job on Palm", media: [photo] });

    // The photo reached Claude and the lookup result came back to it.
    const firstUser = calls[0].messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(firstUser.some((b) => b.type === "image")).toBe(true);
    const toolResult = (calls[1].messages.at(-1)!.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
    expect(String(toolResult.content)).toContain("Sample, Pat");

    // The chat shows what Mike sent and the status line, with a link to the request.
    expect(result.requestId).toBe(1);
    expect(result.messages.map((m) => m.role)).toEqual(["tech", "status"]);
    expect(result.messages[1].text).toContain("sent to the office for approval");
    expect(result.messages[1].request_id).toBe(1);

    const req = db.prepare("SELECT * FROM requests").get() as { id: number; status: string; warranty_json: string; alternatives_json: string; options_json: string };
    expect(req.status).toBe("pending");
    const w = JSON.parse(req.warranty_json);
    expect([w.parts.status, w.labor.status]).toEqual(["covered", "covered"]);
    const options = requestOptions(req as never);
    expect(options[0]).toMatchObject({ name: "Trane Supply", role: "warranty_claim", price: null });
    expect(JSON.parse(req.alternatives_json)[0].part_number).toBe("TRCFD455");

    // Dan gets a notification that opens the request; Sam's approver toggle is off.
    expect(notes.to("Dan")).toEqual([expect.objectContaining({ url: "/admin/requests/1", body: expect.stringContaining("Mike") })]);
    expect(notes.to("Sam")).toHaveLength(0);

    // The serial number is remembered and linked to the install.
    const unit = db.prepare("SELECT * FROM units WHERE serial = '1430356R2F'").get() as { coverage_id: number };
    expect(unit.coverage_id).toBe(Number(recordId));
  });

  it("asks a follow-up question and keeps the conversation going", async () => {
    const first = scripted([[text("Which job is this for, and can you send a photo of the data plate?")]]);
    const r1 = await sendChatMessage({ db, notifier: notes.notifier, createMessage: first.createMessage }, mike, { text: "need a contactor", media: [] });
    expect(r1.messages.at(-1)!.text).toContain("Which job");

    const second = scripted([[toolUse("t2", "submit_parts_request", { ...submission(""), part_description: "2-pole 30A contactor 24V coil", part_category: "contactor" })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: second.createMessage }, mike, { text: "the Sample job", media: [] });
    // The earlier exchange was sent again with the new message.
    expect(second.calls[0].messages).toHaveLength(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 1 });

    // One chat, one request: a message into the sent chat isn't passed on; the tech is sent to a new request.
    const third = scripted([[text("Sure, what part?")]]);
    const closed = await sendChatMessage({ db, notifier: notes.notifier, createMessage: third.createMessage }, mike, { text: "another one", media: [] });
    expect(closed).toEqual({ messages: [], closed: true });
    expect(third.calls).toHaveLength(0);

    // "New request" closes the sent chat and starts a fresh conversation.
    finishSentChat(db, mike);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: third.createMessage }, mike, { text: "another one", media: [] });
    expect(third.calls[0].messages).toHaveLength(1);
  });

  it("asking for two parts sends the first and offers a new request for the other", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", { ...submission(""), other_parts: ["40A 2-pole contactor 24V coil"] })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "need a 45/5 cap and a 40A contactor", media: [] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 1 });
    const convo = currentConversation(db, mike)!;
    expect(nextParts(convo)).toEqual(["40A 2-pole contactor 24V coil"]);
    expect(chatMessages(db, convo.id).at(-1)!.text).toContain("One part per request. You also asked for: 40A 2-pole contactor 24V coil");
  });

  it("tells technicians how to dictate when voice notes aren't set up", async () => {
    const audio = saveMedia(Buffer.from("fake"), "audio/webm");
    const { createMessage, calls } = scripted([]);
    const r = await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "", media: [audio] });
    expect(r.messages.at(-1)!.text).toContain("microphone on your keyboard");
    expect(calls).toHaveLength(0);
  });

  it("passes voice note transcripts to Claude and shows what was heard", async () => {
    const audio = saveMedia(Buffer.from("fake"), "audio/webm");
    const { createMessage, calls } = scripted([[text("Got it. Which job?")]]);
    const r = await sendChatMessage(
      { db, notifier: notes.notifier, createMessage, transcribeFn: async () => "need a forty five five cap" },
      mike,
      { text: "", media: [audio] },
    );
    const content = calls[0].messages[0].content as Anthropic.Beta.BetaTextBlockParam[];
    expect(content[0].text).toBe("[Voice note]: need a forty five five cap");
    expect(r.messages[0].text).toContain("need a forty five five cap");
  });
});

describe("approval toggles and reminders", () => {
  it("with every approver off, the technician gets the recommendation directly", async () => {
    db.prepare("UPDATE people SET is_approver = 0").run();
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", { ...submission(""), equipment_serial: "W101415064", equipment_brand: "Rheem" })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap for the Jones job", media: [] });
    const req = db.prepare("SELECT status, warranty_json FROM requests").get() as { status: string; warranty_json: string };
    expect(req.status).toBe("direct");
    expect(JSON.parse(req.warranty_json).parts.status).toBe("not_covered");
    expect(statusTexts()[0]).toContain("No approval needed");
    expect(statusTexts()[0]).toContain("Buy from:");
    expect(notes.sent).toHaveLength(0);
  });

  it("reminds approvers who haven't answered", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap", media: [] });
    notes.sent.length = 0;
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await sendReminders({ db, notifier: notes.notifier, now: later })).toBe(1);
    expect(notes.to("Dan")[0].title).toContain("Reminder");
    expect(statusTexts().at(-1)).toContain("Still waiting");
    expect(await sendReminders({ db, notifier: notes.notifier, now: later })).toBe(0); // not again right away
  });

  it("reminds 3 times 5 minutes apart, then 3 times 10 minutes apart, then stops", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap", media: [] });
    const start = Date.parse(`${(db.prepare("SELECT created_at FROM requests").get() as { created_at: string }).created_at.replace(" ", "T")}Z`);
    const at = (min: number) => new Date(start + min * 60_000);
    const sentAt: number[] = [];
    for (let min = 0; min <= 90; min++) if ((await sendReminders({ db, notifier: notes.notifier, now: at(min) })) > 0) sentAt.push(min);
    expect(sentAt).toEqual([5, 10, 15, 25, 35, 45]);
  });

  it("stops reminding when turned off for that request, or once decided", async () => {
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap", media: [] });
    const later = new Date(Date.now() + 60 * 60_000);
    db.prepare("UPDATE requests SET reminders_off = 1").run();
    expect(await sendReminders({ db, notifier: notes.notifier, now: later })).toBe(0);
    db.prepare("UPDATE requests SET reminders_off = 0").run();
    expect(await decide({ db, notifier: notes.notifier }, 1, dan, "denied", "", { goTo: "Gemaire Distributors" })).toBe("ok");
    expect(await sendReminders({ db, notifier: notes.notifier, now: later })).toBe(0);
  });
});

describe("web app", () => {
  async function submitOne(app: ReturnType<typeof createApp>) {
    void app;
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap", media: [] });
  }

  it("signs in with a one-time link; the link preview doesn't use it up", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const link = new URL(createSigninLink(db, mike.id, dan.id)).pathname;

    expect((await app.request("/app")).status).toBe(401);
    const preview = await app.request(link);
    expect(await preview.text()).toContain("Hi Mike");
    const used = await app.request(link, { method: "POST" });
    expect(used.status).toBe(302);
    expect(used.headers.get("location")).toBe("/app");
    expect(used.headers.get("set-cookie")).toMatch(/pb_session=.*HttpOnly.*SameSite=Lax/i);
    // Only once.
    expect((await app.request(link, { method: "POST" })).headers.get("set-cookie")).toBeNull();
    expect((await app.request(link)).status).toBe(410);
  });

  it("serves page scripts that run (no syntax errors)", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    db.prepare("UPDATE people SET is_admin = 1 WHERE id = ?").run(mike.id);
    const as = await signedIn(app, db, mike.id);
    for (const path of ["/app", "/app/chat", "/admin/", "/admin/settings"]) {
      const page = await (await as(path)).text();
      for (const [, script] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
        expect(() => new Function(script), `${path}: ${script.slice(0, 80)}`).not.toThrow();
      }
    }
  });

  it("keeps people signed in while they use the app", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const as = await signedIn(app, db, mike.id);
    // Fresh sign-ins aren't touched on every page view.
    expect((await as("/app")).headers.get("set-cookie")).toBeNull();

    // Ten days before it would end, using the app pushes it back to a full year.
    const soon = Date.now() + 10 * 86_400_000;
    db.prepare("UPDATE sessions SET expires_at = ?").run(soon);
    const res = await as("/app");
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/pb_session=.*Max-Age=31536000/i);
    const { expires_at } = db.prepare("SELECT expires_at FROM sessions").get() as { expires_at: number };
    expect(expires_at).toBeGreaterThan(Date.now() + 364 * 86_400_000);

    // An ended sign-in stays ended.
    db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1000);
    expect((await as("/app")).status).toBe(401);
  });

  it("technician chats through the app, follows progress, and sees the approval", async () => {
    const recordId = String((db.prepare("SELECT id FROM coverage").get() as { id: number }).id);
    const { createMessage } = scripted([[text("Which unit? Send the data plate.")], [toolUse("t1", "submit_parts_request", submission(recordId))]]);
    const app = createApp({ db, notifier: notes.notifier, createMessage });
    const asMike = await signedIn(app, db, mike.id);

    const send = (fd: FormData) => asMike("/app/chat/send", { method: "POST", body: fd });
    const fd1 = new FormData();
    fd1.append("text", "need a cap at Sample");
    const r1 = await (await send(fd1)).json();
    expect(r1.messages.map((m: { role: string }) => m.role)).toEqual(["tech", "bot"]);

    const fd2 = new FormData();
    fd2.append("text", "here");
    fd2.append("files", new File([new Uint8Array([0xff, 0xd8, 0xff])], "photo.jpg", { type: "image/jpeg" }));
    const r2 = await (await send(fd2)).json();
    expect(r2.requestId).toBe(1);
    expect(r2.messages[0].photos[0]).toMatch(/^\/media\/.+\.jpg$/);

    // Mike can see his own photo; the chat page shows the thread.
    expect((await asMike(r2.messages[0].photos[0])).status).toBe(200);
    expect(await (await asMike("/app/chat")).text()).toContain("Open request #00000");

    const progress = await (await asMike("/app/requests/1")).text();
    expect(progress).toContain("Waiting for approval");
    expect(progress).toContain("Sent to Dan");
    expect(progress).toContain("Trane Supply");
    expect(progress).toContain("Titan Pro universal");
    expect(await (await asMike("/app/requests/1/status.json")).json()).toMatchObject({ status: "pending" });

    // Mike can't reach the office pages.
    expect((await asMike("/admin/settings")).headers.get("location")).toBe("/app");

    // Dan approves on the web.
    const asDan = await signedIn(app, db, dan.id);
    expect(await (await asDan("/admin/requests/1")).text()).toContain("Approve?");
    const decided = await asDan("/admin/requests/1/decide", form({ decision: "approved", note: "grab two" }));
    expect(decodeURIComponent(decided.headers.get("location")!)).toContain("technician has been notified");
    expect(notes.to("Mike").at(-1)).toMatchObject({ title: "Approved: #00000", url: "/app/requests/1" });

    const after = await (await asMike("/app/requests/1")).text();
    expect(after).toContain("Approved by Dan");
    expect(after).toContain("grab two");
    const news = await (await asMike("/app/chat/messages?after=0")).json();
    expect(news.messages.at(-1).text).toContain("Request #00000 APPROVED by Dan");

    // Admins can look a request up by its number.
    expect((await asDan("/admin/?find=00000")).headers.get("location")).toBe("/admin/requests/1");
    expect((await asDan("/admin/?find=00042")).headers.get("location")).toContain("msg=");

    // A second answer doesn't change it.
    const again = await asDan("/admin/requests/1/decide", form({ decision: "denied" }));
    expect(decodeURIComponent(again.headers.get("location")!)).toContain("already handled");
  });

  it("filters requests, toggles reminders, and shows who decided and where to go instead", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    await submitOne(app);
    const asDan = await signedIn(app, db, dan.id);
    const asMike = await signedIn(app, db, mike.id);

    // Reminders: off, then on again.
    const page = await (await asDan("/admin/requests/1")).text();
    expect(page).toContain("every 5 minutes 3 times, then every 10 minutes 3 times");
    await asDan("/admin/requests/1/reminders", form({ off: "1" }));
    expect((db.prepare("SELECT reminders_off FROM requests").get() as { reminders_off: number }).reminders_off).toBe(1);
    expect(await (await asDan("/admin/requests/1")).text()).toContain("Turn reminders on");
    await asDan("/admin/requests/1/reminders", form({ off: "0" }));
    expect((db.prepare("SELECT reminders_off FROM requests").get() as { reminders_off: number }).reminders_off).toBe(0);

    // Denying needs a place to go.
    const noPlace = await asDan("/admin/requests/1/decide", form({ decision: "denied" }));
    expect(decodeURIComponent(noPlace.headers.get("location")!)).toContain("where the technician should go");
    expect((db.prepare("SELECT status FROM requests").get() as { status: string }).status).toBe("pending");
    await asDan("/admin/requests/1/decide", form({ decision: "denied", go_to: "Gemaire Distributors", deny_part: "Genteq 3729" }));

    for (const text of [await (await asMike("/app/requests/1")).text(), await (await asDan("/admin/requests/1")).text()]) {
      expect(text).toContain("Not approved by Dan");
      expect(text).toContain("Gemaire Distributors");
      expect(text).toContain("Genteq 3729");
    }
    const news = await (await asMike("/app/chat/messages?after=0")).json();
    expect(news.messages.at(-1).text).toContain("Go to Gemaire Distributors instead and get Genteq 3729");
    expect(notes.to("Mike").at(-1)!.body).toContain("Gemaire Distributors");

    // Filters: status, tech, date, number.
    const list = async (q: string) => await (await asDan(`/admin/?${q}`)).text();
    expect(await list("status=denied")).toContain("/admin/requests/1");
    expect(await list("status=approved")).not.toContain("/admin/requests/1");
    expect(await list(`tech=${mike.id}`)).toContain("/admin/requests/1");
    expect(await list(`tech=${dan.id}`)).not.toContain("/admin/requests/1");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
    expect(await list(`from=${today}&to=${today}`)).toContain("/admin/requests/1");
    expect(await list("to=2020-01-01")).not.toContain("/admin/requests/1");
    expect(await list("number=00000")).toContain("/admin/requests/1");
    expect(await list("number=00007")).not.toContain("/admin/requests/1");
    expect(await list("")).toContain("Decided by");
  });

  it("a sent chat is finished: clear New request buttons, one per other part, and a fresh chat after", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asMike = await signedIn(app, db, mike.id);
    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", { ...submission(""), other_parts: ["40A contactor"] })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap and a 40A contactor", media: [] });

    const done = await (await asMike("/app/chat")).text();
    expect(done).toContain("Request #00000 sent. This chat is finished.");
    expect(done).toContain("+ New request: 40A contactor");
    expect(done).toContain("+ New request for another part");
    expect(done).not.toContain('id="chat-form"');
    // Typing into the finished chat is refused, so nothing gets mixed into request #00000.
    const fd = new FormData();
    fd.append("text", "also a filter");
    expect(await (await asMike("/app/chat/send", { method: "POST", body: fd })).json()).toMatchObject({ closed: true });

    // The button for the other part opens a new chat with it typed in.
    expect(done).toContain('value="40A contactor for Sample, 1 Palm Ave"'); // same job, so it isn't retyped
    const reset = await asMike("/app/chat/reset", form({ prefill: "40A contactor" }));
    expect(reset.headers.get("location")).toBe("/app/chat?text=40A%20contactor");
    const fresh = await (await asMike(reset.headers.get("location")!)).text();
    expect(fresh).toContain('id="chat-form"');
    expect(fresh).toContain(">40A contactor</textarea>");
    expect(fresh).toContain("One part per request.");
  });

  it("the New request link closes a sent chat but keeps one in progress", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asMike = await signedIn(app, db, mike.id);
    const ask = scripted([[text("What voltage?")]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: ask.createMessage }, mike, { text: "contactor", media: [] });
    expect((await asMike("/app/chat/new")).headers.get("location")).toBe("/app/chat");
    expect(await (await asMike("/app/chat")).text()).toContain("What voltage?");

    const sent = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: sent.createMessage }, mike, { text: "24V", media: [] });
    expect(await (await asMike("/app/chat")).text()).toContain("This chat is finished");
    await asMike("/app/chat/new");
    const fresh = await (await asMike("/app/chat")).text();
    expect(fresh).not.toContain("What voltage?");
    expect(fresh).toContain('id="chat-form"');
  });

  it("each part's chat can be opened again from the request list", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asMike = await signedIn(app, db, mike.id);
    const first = scripted([[toolUse("t1", "submit_parts_request", submission(""))]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: first.createMessage }, mike, { text: "45/5 cap for Sample", media: [] });
    finishSentChat(db, mike);
    const second = scripted([[toolUse("t2", "submit_parts_request", { ...submission(""), part_description: "40A contactor", part_category: "contactor" })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage: second.createMessage }, mike, { text: "40A contactor please", media: [] });

    const home = await (await asMike("/app")).text();
    expect(home).toContain('href="/app/requests/1/chat"');
    expect(home).toContain('href="/app/requests/2/chat"');
    expect(await (await asMike("/app/requests/1")).text()).toContain("View the chat for this part");

    const chat1 = await (await asMike("/app/requests/1/chat")).text();
    expect(chat1).toContain("45/5 cap for Sample");
    expect(chat1).not.toContain("40A contactor please");
    expect(chat1).toContain("This chat is finished.");
    expect(chat1).not.toContain('id="chat-form"');
    expect(await (await asMike("/app/requests/2/chat")).text()).toContain("40A contactor please");

    // Other techs can't see it; the office can.
    db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Carlos', '+19545550103', 1)").run();
    expect((await (await signedIn(app, db, 4))("/app/requests/1/chat")).status).toBe(404);
    const asDan = await signedIn(app, db, dan.id);
    expect(await (await asDan("/app/requests/1/chat")).text()).toContain("45/5 cap for Sample");
    expect(await (await asDan("/admin/requests/1")).text()).toContain('href="/app/requests/1/chat"');
  });

  it("keeps technicians to their own requests and photos", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    await submitOne(app);
    db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Carlos', '+19545550103', 1)").run();
    const asCarlos = await signedIn(app, db, 4);
    expect((await asCarlos("/app/requests/1")).status).toBe(404);
    const photo = saveMedia(Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg");
    db.prepare("UPDATE requests SET photos_json = ?").run(JSON.stringify([photo.file]));
    expect((await asCarlos(`/media/${photo.file}`)).status).toBe(404);
    const asSam = await signedIn(app, db, sam.id);
    expect((await asSam(`/media/${photo.file}`)).status).toBe(200);
  });

  it("technician can cancel a pending request", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    await submitOne(app);
    const asMike = await signedIn(app, db, mike.id);
    await asMike("/app/requests/1/cancel", { method: "POST" });
    expect(db.prepare("SELECT status FROM requests").get()).toEqual({ status: "cancelled" });
  });

  it("turning someone off signs them out", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asMike = await signedIn(app, db, mike.id);
    expect((await asMike("/app")).status).toBe(200);
    const asDan = await signedIn(app, db, dan.id);
    await asDan(`/admin/people/${mike.id}`, form({ name: "Mike", is_tech: "1" })); // "active" unchecked
    expect((await asMike("/app")).status).toBe(401);
  });

  it("admin saves a supply house's branch and sign-in steps; technicians see the branch", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const admin = await signedIn(app, db, dan.id);
    const { id } = db.prepare("SELECT id FROM supply_houses WHERE name = 'Johnstone Supply'").get() as { id: number };
    const res = await admin(`/admin/supply-houses/${id}`, {
      ...form({ name: "Johnstone Supply", branch: "Dania Beach - #468 - 3224 SW 30th Ave.", login_steps: "Click Sign In first", specialties: "capacitor" }),
    });
    expect(res.status).toBe(302);
    const page = await (await admin(`/admin/supply-houses/${id}`)).text();
    expect(page).toContain("Dania Beach - #468 - 3224 SW 30th Ave.");
    expect(page).toContain("Click Sign In first");

    const { createMessage } = scripted([[toolUse("t1", "submit_parts_request", { ...submission(""), equipment_brand: "Rheem", part_category: "capacitor" })]]);
    await sendChatMessage({ db, notifier: notes.notifier, createMessage }, mike, { text: "cap", media: [] });
    const reqId = (db.prepare("SELECT id FROM requests ORDER BY id DESC").get() as { id: number }).id;
    const tech = await signedIn(app, db, mike.id);
    expect(await (await tech(`/app/requests/${reqId}`)).text()).toContain("📍 Dania Beach - #468");
  });

  it("admin makes a sign-in link with a QR code and toggles an approver", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asDan = await signedIn(app, db, dan.id);
    const linkPage = await (await asDan(`/admin/people/${mike.id}/signin-link`, { method: "POST" })).text();
    expect(linkPage).toContain("data:image/png;base64");
    expect(linkPage).toMatch(/https:\/\/parts\.example\.com\/signin\/[\w-]+/);

    const settings = await (await asDan("/admin/settings")).text();
    expect(settings).toContain("1 approver on");
    expect(settings).toContain("Dan hasn&#39;t turned on");

    await asDan(`/admin/people/${sam.id}`, form({ name: "Sam", is_admin: "1", is_approver: "1", active: "1" }));
    expect(getPerson(db, sam.id)!.is_approver).toBe(1);
  });

  it("refuses form posts from other websites", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asDan = await signedIn(app, db, dan.id);
    const res = await asDan(`/admin/people/${sam.id}`, { ...form({ name: "Hacked" }), headers: { ...form({}).headers, Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(getPerson(db, sam.id)!.name).toBe("Sam");
  });

  it("saves a phone's notification subscription", async () => {
    const app = createApp({ db, notifier: notes.notifier });
    const asDan = await signedIn(app, db, dan.id);
    expect((await asDan("/push/key")).status).toBe(200);
    const sub = { endpoint: "https://push.example.com/abc", keys: { p256dh: "key", auth: "auth" } };
    const res = await asDan("/push/subscribe", { method: "POST", body: JSON.stringify(sub), headers: { "Content-Type": "application/json" } });
    expect(res.status).toBe(200);
    expect(db.prepare("SELECT person_id, endpoint FROM push_subscriptions").get()).toEqual({ person_id: dan.id, endpoint: sub.endpoint });
    expect((await app.request("/push/subscribe", { method: "POST", body: JSON.stringify(sub) })).status).toBe(401);
  });
});
