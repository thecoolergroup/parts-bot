import fs from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { type CreateMessage, runAgent } from "./agent.js";
import { config } from "./config.js";
import { type Conversation, type DB, type Person, findPersonByPhone } from "./db.js";
import { cancelRequest, createRequest, decide } from "./requests.js";
import { type Messenger, type SavedMedia, mediaPath } from "./sms.js";
import { transcribe, transcriptionEnabled } from "./transcribe.js";
import { extractCode, recordCode } from "./verification.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlockParam;

export interface InboundMessage {
  from: string;
  body: string;
  media: SavedMedia[];
}

export interface InboundDeps {
  db: DB;
  messenger: Messenger;
  createMessage?: CreateMessage;
  transcribeFn?: (media: SavedMedia) => Promise<string>;
}

const CLAUDE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const TECH_HELP =
  "Text me what part you need: the job (customer name or address), a photo of the unit's data plate, and the part. Voice notes work too. Text CANCEL to start over, or CANCEL 12 to cancel request #12.";
const ADMIN_HELP =
  "Reply YES 12 to approve request #12, or NO 12 with a reason to deny it. Settings and history are on the admin website.";

// One message at a time per phone, so a burst of texts and photos is handled in order.
const queues = new Map<string, Promise<void>>();

export function handleInboundQueued(deps: InboundDeps, msg: InboundMessage): Promise<void> {
  const previous = queues.get(msg.from) ?? Promise.resolve();
  const next = previous
    .then(() => handleInbound(deps, msg))
    .catch((err) => console.error(`Error handling text from ${msg.from}:`, err));
  queues.set(msg.from, next);
  void next.finally(() => {
    if (queues.get(msg.from) === next) queues.delete(msg.from);
  });
  return next;
}

export async function handleInbound(deps: InboundDeps, msg: InboundMessage): Promise<void> {
  const { db, messenger } = deps;
  db.prepare("INSERT INTO sms_log (direction, phone, body, media_json) VALUES ('in', ?, ?, ?)").run(
    msg.from,
    msg.body,
    JSON.stringify(msg.media),
  );

  const person = findPersonByPhone(db, msg.from);
  if (!person) {
    // Only numbers an admin has added get any reply. Anything else is logged and ignored,
    // except sign-in codes that supply house websites text to the bot's number.
    const code = extractCode(msg.body);
    if (code) recordCode(db, "sms", msg.from, "", code);
    return;
  }

  const body = msg.body.trim();

  // Approvals by text: "YES 12", "no 12 wrong part", "approve #12".
  const decision = /^(yes|y|approve|approved|ok|no|n|deny|denied)\s*#?\s*(\d+)\b[\s,.:-]*(.*)$/is.exec(body);
  if (decision && person.is_admin) {
    const approved = /^(yes|y|approve|approved|ok)$/i.test(decision[1]);
    const id = Number(decision[2]);
    const result = await decide({ db, messenger }, id, person, approved ? "approved" : "denied", decision[3] ?? "");
    if (result === "not_found") await messenger.send(person.phone, `There's no request #${id}.`);
    if (result === "already_decided") await messenger.send(person.phone, `Request #${id} was already handled.`);
    if (result === "ok") await messenger.send(person.phone, `Done: #${id} ${approved ? "approved" : "denied"}. The technician has been told.`);
    return;
  }

  if (/^(help|\?)$/i.test(body)) {
    await messenger.send(person.phone, person.is_tech ? TECH_HELP : ADMIN_HELP);
    return;
  }

  if (!person.is_tech) {
    await messenger.send(person.phone, ADMIN_HELP);
    return;
  }

  const cancel = /^(cancel|start over|never ?mind)\s*#?\s*(\d+)?\s*$/i.exec(body);
  if (cancel) {
    if (cancel[2]) {
      const ok = await cancelRequest({ db, messenger }, Number(cancel[2]), person);
      await messenger.send(person.phone, ok ? `Request #${cancel[2]} cancelled.` : `Couldn't cancel #${cancel[2]}: it isn't your pending request.`);
    } else {
      db.prepare("UPDATE conversations SET status = 'cancelled' WHERE person_id = ? AND status = 'open'").run(person.id);
      await messenger.send(person.phone, "OK, starting over. What part do you need?");
    }
    return;
  }

  await handleTechMessage(deps, person, body, msg.media);
}

function openConversation(db: DB, person: Person): Conversation {
  const idle = `-${config.conversationIdleMinutes} minutes`;
  db.prepare("UPDATE conversations SET status = 'expired' WHERE person_id = ? AND status = 'open' AND updated_at < datetime('now', ?)").run(
    person.id,
    idle,
  );
  const existing = db.prepare("SELECT * FROM conversations WHERE person_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(person.id) as
    | Conversation
    | undefined;
  if (existing) return existing;
  const info = db.prepare("INSERT INTO conversations (person_id) VALUES (?)").run(person.id);
  return db.prepare("SELECT * FROM conversations WHERE id = ?").get(info.lastInsertRowid) as Conversation;
}

async function buildUserContent(deps: InboundDeps, person: Person, body: string, media: SavedMedia[]): Promise<{ content: ContentBlock[]; photos: string[] }> {
  const content: ContentBlock[] = [];
  const photos: string[] = [];
  for (const item of media) {
    if (item.contentType.startsWith("image/")) {
      const bytes = fs.readFileSync(mediaPath(item.file));
      if (CLAUDE_IMAGE_TYPES.has(item.contentType) && bytes.length <= MAX_IMAGE_BYTES) {
        photos.push(item.file);
        content.push({
          type: "image",
          source: {
            type: "base64",
            media_type: item.contentType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
            data: bytes.toString("base64"),
          },
        });
      } else {
        content.push({ type: "text", text: "[The technician sent a photo that couldn't be read (unsupported format or too large).]" });
      }
    } else if (item.contentType.startsWith("audio/") || item.contentType === "video/3gpp") {
      if (!transcriptionEnabled() && !deps.transcribeFn) {
        await deps.messenger.send(person.phone, "Voice notes aren't switched on yet. Use the microphone on your keyboard to dictate a text instead.");
        continue;
      }
      try {
        const text = await (deps.transcribeFn ?? transcribe)(item);
        content.push({ type: "text", text: text ? `[Voice note]: ${text}` : "[Voice note with no audible speech]" });
      } catch (err) {
        console.error("Transcription failed:", err);
        content.push({ type: "text", text: "[A voice note was sent but couldn't be transcribed.]" });
      }
    }
  }
  if (body) content.push({ type: "text", text: body });
  return { content, photos };
}

async function handleTechMessage(deps: InboundDeps, person: Person, body: string, media: SavedMedia[]): Promise<void> {
  const { db, messenger } = deps;
  const { content, photos } = await buildUserContent(deps, person, body, media);
  if (content.length === 0) return;

  const conversation = openConversation(db, person);
  const history = JSON.parse(conversation.messages_json) as MessageParam[];
  const allPhotos = [...(JSON.parse(conversation.photos_json) as string[]), ...photos];
  history.push({ role: "user", content });

  const outcome = await runAgent({ db, person, messages: history, createMessage: deps.createMessage });

  if (outcome.kind === "reply") {
    db.prepare("UPDATE conversations SET messages_json = ?, photos_json = ?, updated_at = datetime('now') WHERE id = ?").run(
      JSON.stringify(outcome.messages),
      JSON.stringify(allPhotos),
      conversation.id,
    );
    await messenger.send(person.phone, outcome.text);
    return;
  }

  db.prepare("UPDATE conversations SET messages_json = ?, photos_json = ?, status = 'submitted', updated_at = datetime('now') WHERE id = ?").run(
    JSON.stringify(outcome.messages),
    JSON.stringify(allPhotos),
    conversation.id,
  );
  await createRequest({ db, messenger }, person, conversation.id, outcome.submission, allPhotos);
}
