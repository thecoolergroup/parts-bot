// The technician's chat with the bot in the web app. Each message (text, photos, a voice note)
// goes to Claude with the conversation so far; when Claude has everything, it submits the request
// and the code takes over (warranty, where to buy, approval).

import fs from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { type CreateMessage, runAgent } from "./agent.js";
import { config } from "./config.js";
import type { ChatMessage, Conversation, DB, Person } from "./db.js";
import { type SavedMedia, mediaPath } from "./media.js";
import type { Notifier } from "./notify.js";
import { createRequest } from "./requests.js";
import { transcribe, transcriptionEnabled } from "./transcribe.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlockParam;

export interface ChatDeps {
  db: DB;
  notifier: Notifier;
  createMessage?: CreateMessage;
  transcribeFn?: (media: SavedMedia) => Promise<string>;
}

export interface ChatInput {
  text: string;
  media: SavedMedia[];
}

export interface ChatResult {
  messages: ChatMessage[]; // the new messages to show, in order
  requestId?: number;
  closed?: boolean; // the chat on screen already ended in a request: nothing was sent, start a new request instead
}

const CLAUDE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const GREETING =
  "What part do you need? Give me the specs (for example 45/5 MFD 440V capacitor) or send a photo of the old part's label. The job name or a data plate photo is optional, but it lets me check the warranty.";

// ---------- Conversations ----------

function idleCutoff(): string {
  return `-${config.conversationIdleMinutes} minutes`;
}

export function openConversation(db: DB, person: Person): Conversation | undefined {
  db.prepare("UPDATE conversations SET status = 'expired' WHERE person_id = ? AND status = 'open' AND updated_at < datetime('now', ?)").run(
    person.id,
    idleCutoff(),
  );
  return db.prepare("SELECT * FROM conversations WHERE person_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(person.id) as
    | Conversation
    | undefined;
}

function startConversation(db: DB, person: Person): Conversation {
  const info = db.prepare("INSERT INTO conversations (person_id) VALUES (?)").run(person.id);
  return db.prepare("SELECT * FROM conversations WHERE id = ?").get(info.lastInsertRowid) as Conversation;
}

/** The conversation the chat screen shows: the open one, or the one that just ended in a request. */
export function currentConversation(db: DB, person: Person): Conversation | undefined {
  const open = openConversation(db, person);
  if (open) return open;
  return db
    .prepare(
      "SELECT * FROM conversations WHERE person_id = ? AND status = 'submitted' AND updated_at >= datetime('now', ?) ORDER BY id DESC LIMIT 1",
    )
    .get(person.id, idleCutoff()) as Conversation | undefined;
}

export function chatMessages(db: DB, conversationId: number, afterId = 0): ChatMessage[] {
  return db.prepare("SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? ORDER BY id").all(conversationId, afterId) as ChatMessage[];
}

/** Other parts the technician asked for in a chat that has been sent: each is offered as a new request. */
export function nextParts(conversation: Conversation | undefined): string[] {
  try {
    return (JSON.parse(conversation?.next_parts_json || "[]") as unknown[]).filter((p): p is string => typeof p === "string" && !!p.trim());
  } catch {
    return [];
  }
}

/** The request a finished chat created. */
export function chatRequestId(db: DB, conversationId: number): number | undefined {
  return (db.prepare("SELECT id FROM requests WHERE conversation_id = ? ORDER BY id DESC LIMIT 1").get(conversationId) as { id: number } | undefined)?.id;
}

/** "New request" link: close a chat that was already sent, but keep one that is still in progress. */
export function finishSentChat(db: DB, person: Person): void {
  db.prepare("UPDATE conversations SET status = 'done' WHERE person_id = ? AND status = 'submitted'").run(person.id);
}

/** "New request" button: drop the conversation in progress and start fresh. */
export function resetChat(db: DB, person: Person): void {
  db.prepare("UPDATE conversations SET status = 'cancelled' WHERE person_id = ? AND status = 'open'").run(person.id);
  db.prepare("UPDATE conversations SET status = 'done' WHERE person_id = ? AND status = 'submitted'").run(person.id);
}

function addMessage(db: DB, conversation: Conversation, person: Person, role: ChatMessage["role"], text: string, photos: string[] = [], requestId: number | null = null): number {
  const info = db
    .prepare("INSERT INTO chat_messages (conversation_id, person_id, role, text, photos_json, request_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(conversation.id, person.id, role, text, JSON.stringify(photos), requestId);
  return Number(info.lastInsertRowid);
}

// ---------- Sending ----------

// One message at a time per person, so photos sent in a burst are handled in order.
const queues = new Map<number, Promise<unknown>>();

export function sendChatMessage(deps: ChatDeps, person: Person, input: ChatInput): Promise<ChatResult> {
  const previous = queues.get(person.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => handleChatMessage(deps, person, input));
  queues.set(person.id, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (queues.get(person.id) === next) queues.delete(person.id);
    });
  return next;
}

async function buildUserContent(deps: ChatDeps, input: ChatInput): Promise<{ content: ContentBlock[]; photos: string[]; heard: string[]; problems: string[] }> {
  const content: ContentBlock[] = [];
  const photos: string[] = [];
  const heard: string[] = [];
  const problems: string[] = [];
  for (const item of input.media) {
    if (item.contentType.startsWith("image/")) {
      const bytes = fs.readFileSync(mediaPath(item.file));
      if (CLAUDE_IMAGE_TYPES.has(item.contentType) && bytes.length <= MAX_IMAGE_BYTES) {
        photos.push(item.file);
        content.push({
          type: "image",
          source: { type: "base64", media_type: item.contentType as "image/jpeg", data: bytes.toString("base64") },
        });
      } else {
        problems.push("A photo couldn't be read (unsupported format or too large). Try taking it again.");
      }
    } else if (item.contentType.startsWith("audio/")) {
      if (!transcriptionEnabled() && !deps.transcribeFn) {
        problems.push("Voice notes aren't switched on. Use the microphone on your keyboard to dictate instead.");
        continue;
      }
      try {
        const text = await (deps.transcribeFn ?? transcribe)(item);
        if (text) heard.push(text);
        content.push({ type: "text", text: text ? `[Voice note]: ${text}` : "[Voice note with no audible speech]" });
      } catch (err) {
        console.error("Transcription failed:", err);
        problems.push("The voice note couldn't be turned into text. Try again or type it.");
      }
    }
  }
  if (input.text.trim()) content.push({ type: "text", text: input.text.trim() });
  return { content, photos, heard, problems };
}

async function handleChatMessage(deps: ChatDeps, person: Person, input: ChatInput): Promise<ChatResult> {
  const { db } = deps;
  // One chat, one request: once a chat has been sent, the technician starts a new one for anything else.
  if (currentConversation(db, person)?.status === "submitted") return { messages: [], closed: true };
  const conversation = openConversation(db, person) ?? (resetChat(db, person), startConversation(db, person));
  const firstNew = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM chat_messages").get() as { n: number }).n;

  const { content, photos, heard, problems } = await buildUserContent(deps, input);
  const shownText = [input.text.trim(), ...heard.map((h) => `🎤 ${h}`)].filter(Boolean).join("\n");
  if (shownText || photos.length) addMessage(db, conversation, person, "tech", shownText, photos);
  for (const problem of problems) addMessage(db, conversation, person, "bot", problem);

  if (content.length === 0) return { messages: chatMessages(db, conversation.id, firstNew) };

  const history = JSON.parse(conversation.messages_json) as MessageParam[];
  const allPhotos = [...(JSON.parse(conversation.photos_json) as string[]), ...photos];
  history.push({ role: "user", content });

  let outcome;
  try {
    outcome = await runAgent({ db, person, messages: history, createMessage: deps.createMessage });
  } catch (err) {
    console.error("Claude call failed:", err);
    addMessage(db, conversation, person, "bot", "Sorry, I couldn't reach the assistant. Try again in a minute, or call the office.");
    return { messages: chatMessages(db, conversation.id, firstNew) };
  }

  if (outcome.kind === "reply") {
    db.prepare("UPDATE conversations SET messages_json = ?, photos_json = ?, updated_at = datetime('now') WHERE id = ?").run(
      JSON.stringify(outcome.messages),
      JSON.stringify(allPhotos),
      conversation.id,
    );
    addMessage(db, conversation, person, "bot", outcome.text);
    return { messages: chatMessages(db, conversation.id, firstNew) };
  }

  db.prepare("UPDATE conversations SET messages_json = ?, photos_json = ?, status = 'submitted', updated_at = datetime('now') WHERE id = ?").run(
    JSON.stringify(outcome.messages),
    JSON.stringify(allPhotos),
    conversation.id,
  );
  const req = await createRequest({ db, notifier: deps.notifier }, person, conversation.id, outcome.submission, allPhotos);
  const others = (outcome.submission.other_parts ?? []).map((p) => p.trim()).filter(Boolean).slice(0, 5);
  if (others.length) {
    db.prepare("UPDATE conversations SET next_parts_json = ? WHERE id = ?").run(JSON.stringify(others), conversation.id);
    addMessage(
      db,
      conversation,
      person,
      "bot",
      `One part per request. You also asked for: ${others.join("; ")}. Tap "New request" below for ${others.length === 1 ? "it" : "each one"}.`,
    );
  }
  return { messages: chatMessages(db, conversation.id, firstNew), requestId: req.id };
}
