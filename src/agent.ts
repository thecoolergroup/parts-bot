// Claude reads the technician's chat messages, photos and voice notes, finds the job in our records,
// asks short follow-up questions, and finally calls submit_parts_request.
// Claude never decides warranty status or approves anything: code does that after submission.

import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import type { Coverage, DB, Person } from "./db.js";
import { formatDate, todayIn } from "./warranty.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type Message = Anthropic.Beta.BetaMessage;
type CreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;
type Tool = Anthropic.Beta.BetaTool;

export type CreateMessage = (params: CreateParams) => Promise<Message>;

let client: Anthropic | undefined;
export const defaultCreateMessage: CreateMessage = (params) => {
  client ??= new Anthropic();
  return client.beta.messages.create(params);
};

export const PART_CATEGORIES = [
  "capacitor",
  "contactor",
  "motor_condenser_fan",
  "motor_blower",
  "compressor",
  "coil",
  "control_board",
  "txv_valve",
  "refrigerant",
  "thermostat",
  "filter_drier",
  "switch_sensor",
  "other",
] as const;

export const EQUIPMENT_TYPES = ["condenser", "air_handler", "package_unit", "furnace", "heat_pump", "mini_split", "other", "unknown"] as const;

export interface PartsSubmission {
  customer_record_id: string; // coverage id from find_job_records, or ""
  job_label: string;
  equipment_brand: string;
  equipment_model: string;
  equipment_serial: string;
  equipment_type: (typeof EQUIPMENT_TYPES)[number];
  part_description: string;
  part_number: string;
  part_category: (typeof PART_CATEGORIES)[number];
  quantity: number;
  urgency: "today" | "this_week";
  notes_for_office: string;
  alternatives: PartAlternative[];
  other_parts?: string[]; // other parts the technician asked for in the same chat: each becomes its own new request
}

export interface PartAlternative {
  kind: "oem" | "universal";
  description: string;
  part_number: string;
}

const str = (description: string) => ({ type: "string" as const, description });

export const TOOLS: Tool[] = [
  {
    name: "find_job_records",
    description:
      "Search our QuickBooks-based records for a customer or job by last name, full name or street address. Returns system installs we did (with install date, brand, models, warranty terms) and repair warranties we gave, plus equipment serial numbers we have on file. Use it whenever the technician names a customer or address.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { query: str("Customer name, last name, or street address as the technician gave it") },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "my_recent_requests",
    description: "List this technician's five most recent parts requests and their approval status. Use when they ask about a request they already sent.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "submit_parts_request",
    description:
      "Submit the finished parts request. Call it once you know the job, the equipment (brand, and model/serial if available) and exactly which part is needed. The system then works out warranty coverage, picks where to get the part, and sends it for approval or straight to the technician.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        customer_record_id: str("The id of the matching record from find_job_records, or empty string if none matched"),
        job_label: str("Short job name as the technician would say it, e.g. 'Rivera, 123 Palm Ave'"),
        equipment_brand: str("Brand of the unit the part goes in, e.g. Trane. Empty if unknown"),
        equipment_model: str("Model number exactly as on the data plate. Empty if unknown"),
        equipment_serial: str("Serial number exactly as on the data plate. Empty if unknown"),
        equipment_type: { type: "string", enum: [...EQUIPMENT_TYPES] },
        part_description: str("Plain description with specs, e.g. '45/5 MFD 440V dual run capacitor'"),
        part_number: str("Manufacturer part number if known from a photo or the technician; never guess. Empty if unknown"),
        part_category: { type: "string", enum: [...PART_CATEGORIES] },
        quantity: { type: "integer", description: "How many" },
        urgency: { type: "string", enum: ["today", "this_week"] },
        notes_for_office: str("Anything the office should know (customer waiting, unit down, unsure about part). Empty if nothing"),
        other_parts: {
          type: "array",
          description:
            "Other, different parts the technician also asked for in this chat (not alternatives for this one), each as a short description with any specs given, e.g. '40A 2-pole contactor 24V coil'. They become separate requests. Empty list if none.",
          items: { type: "string" },
        },
        alternatives: {
          type: "array",
          description:
            "Other parts that would also work, for comparison: the brand's own (OEM) part and/or a universal replacement. Only include ones you're confident fit; empty list if none.",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["oem", "universal"] },
              description: str("e.g. 'Universal 1/4 HP 825 RPM 208-230V condenser fan motor'"),
              part_number: str("Part number if known; never guess. Empty if unknown"),
            },
            required: ["kind", "description", "part_number"],
            additionalProperties: false,
          },
        },
      },
      required: [
        "customer_record_id",
        "job_label",
        "equipment_brand",
        "equipment_model",
        "equipment_serial",
        "equipment_type",
        "part_description",
        "part_number",
        "part_category",
        "quantity",
        "urgency",
        "notes_for_office",
        "alternatives",
        "other_parts",
      ],
      additionalProperties: false,
    },
  },
];

export function systemPrompt(person: Person, today: string): string {
  return `You are the parts assistant for an air conditioning service company in South Florida. Technicians chat with you in the parts app on their phone when they need a replacement part. You are chatting with ${person.name}, a technician.

Your job: work out exactly which part is needed, then call submit_parts_request.

The only thing you must have is the part, specific enough to buy: for example capacitor MFD and voltage, motor HP/RPM/voltage/rotation/shaft, contactor poles and coil voltage, or a part number. Only fill part_number from a photo of the part label or from the technician. If the specs are missing something a supply house would need, ask for just that.

Everything else is optional. Use it when the technician gives it, but don't ask for it, except when a brand-specific part can't be identified without the unit's model number:
- The job (customer name or address): look it up with find_job_records and pass the matching record id. If several records match, pick the one that fits the unit described. If nothing matches, leave customer_record_id empty. Without a job, the warranty can't be checked against our install records.
- The unit's brand, model and serial from the data plate. Read photos carefully and copy model and serial numbers character by character; never guess an unreadable character.
- Alternatives: if the part could be the brand's own (OEM) part or a universal replacement, list both in alternatives so the office can compare.

Technicians often send several short messages in a row. Treat them as one request. As soon as you know the part, submit; don't ask "anything else?".

One chat is one request for one part (any quantity). If the technician asks for two or more different parts, work on the first one only and put the others in other_parts when you submit; the app then offers a new request for each. Say so in one short sentence if you need to ask a question first, e.g. "One part per request: let's do the capacitor first, then I'll start a new request for the contactor."

Rules:
- Keep every reply short: one to three plain sentences, no markdown, no bullet symbols, no emojis. Technicians read on a phone, often on a roof.
- Ask only for what is missing to buy the part, all in one message.
- Don't tell the technician whether something is under warranty or where to buy it. The system decides that after you submit, using our install records.
- Never approve, order or promise anything. Office approval happens separately.
- Messages starting with "[Voice note]" are speech-to-text transcripts and can contain transcription mistakes; if a number looks wrong for the part, confirm it.
- If the message isn't about a part (e.g. "thanks"), reply briefly.

Today is ${formatDate(today)}.`;
}

// ---------- Tool implementations ----------

function describeCoverage(c: Coverage): Record<string, unknown> {
  return {
    record_id: String(c.id),
    type: c.kind === "system" ? "system install by us" : "repair with our warranty",
    customer: c.customer_name,
    address: c.address,
    date: formatDate(c.install_date),
    invoice: c.doc_number,
    brand: c.brand,
    description: c.description,
    models: c.models,
    warranty: c.warranty_text,
  };
}

export function findJobRecords(db: DB, query: string): Record<string, unknown> {
  const tokens = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !["job", "the", "house", "street", "road", "ave", "avenue", "drive"].includes(t));
  if (tokens.length === 0) return { records: [], units: [], note: "Search needs a name or address." };

  const rows = db.prepare("SELECT * FROM coverage ORDER BY install_date DESC").all() as Coverage[];
  const scored = rows
    .map((c) => {
      const hay = `${c.customer_name} ${c.address}`.toLowerCase();
      return { c, score: tokens.filter((t) => hay.includes(t)).length };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.c.install_date.localeCompare(a.c.install_date))
    .slice(0, 8);

  const units = db.prepare("SELECT serial, brand, model, customer_name, address FROM units").all() as Array<Record<string, string>>;
  const matchedUnits = units
    .filter((u) => tokens.some((t) => `${u.customer_name} ${u.address}`.toLowerCase().includes(t)))
    .slice(0, 8);

  return {
    records: scored.map((s) => describeCoverage(s.c)),
    units_on_file: matchedUnits,
    note: scored.length === 0 ? "No install or repair warranty records match. The job may still be a customer we never installed for." : undefined,
  };
}

function myRecentRequests(db: DB, personId: number): Record<string, unknown> {
  const rows = db
    .prepare("SELECT id, status, job_label, part_description, created_at, decision_note FROM requests WHERE tech_id = ? ORDER BY id DESC LIMIT 5")
    .all(personId);
  return { requests: rows };
}

// ---------- Loop ----------

export type AgentOutcome =
  | { kind: "reply"; text: string; messages: MessageParam[] }
  | { kind: "submit"; submission: PartsSubmission; messages: MessageParam[] };

const MAX_STEPS = 8;
const FALLBACK_REPLY = "Sorry, I couldn't work that out. Please try again, or call the office.";

export function isValidSubmission(input: unknown): input is PartsSubmission {
  const s = input as Record<string, unknown>;
  if (s && !Array.isArray(s.alternatives)) s.alternatives = [];
  return (
    !!s &&
    typeof s.part_description === "string" &&
    s.part_description.trim() !== "" &&
    typeof s.quantity === "number" &&
    (PART_CATEGORIES as readonly string[]).includes(String(s.part_category)) &&
    (EQUIPMENT_TYPES as readonly string[]).includes(String(s.equipment_type)) &&
    ["today", "this_week"].includes(String(s.urgency))
  );
}

export async function runAgent(opts: {
  db: DB;
  person: Person;
  messages: MessageParam[];
  createMessage?: CreateMessage;
}): Promise<AgentOutcome> {
  const createMessage = opts.createMessage ?? defaultCreateMessage;
  const messages = [...opts.messages];
  const system = systemPrompt(opts.person, todayIn(config.timezone));

  for (let step = 0; step < MAX_STEPS; step++) {
    const response = await createMessage({
      model: config.anthropic.model,
      max_tokens: 16000,
      system,
      tools: TOOLS,
      messages,
      output_config: { effort: config.anthropic.effort },
      // If the model declines a request, the API retries it on a fallback model in the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
      return { kind: "reply", text: FALLBACK_REPLY, messages };
    }

    // Keep the whole assistant turn (thinking blocks included) so later turns stay valid.
    messages.push({ role: "assistant", content: response.content });

    const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (toolUses.length === 0) {
      const text = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return { kind: "reply", text: text || FALLBACK_REPLY, messages };
    }

    const submit = toolUses.find((t) => t.name === "submit_parts_request");
    if (submit && isValidSubmission(submit.input)) {
      // The conversation ends here; the submission is handled by code.
      return { kind: "submit", submission: submit.input, messages };
    }

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = toolUses.map((tool) => {
      let content: string;
      let isError = false;
      if (tool.name === "find_job_records") {
        content = JSON.stringify(findJobRecords(opts.db, String((tool.input as { query?: unknown }).query ?? "")));
      } else if (tool.name === "my_recent_requests") {
        content = JSON.stringify(myRecentRequests(opts.db, opts.person.id));
      } else if (tool.name === "submit_parts_request") {
        content = "Invalid submission: part_description, quantity, part_category, equipment_type and urgency are required.";
        isError = true;
      } else {
        content = `Unknown tool ${tool.name}`;
        isError = true;
      }
      return { type: "tool_result", tool_use_id: tool.id, content, is_error: isError };
    });
    messages.push({ role: "user", content: results });
  }

  return { kind: "reply", text: FALLBACK_REPLY, messages };
}
