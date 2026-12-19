import { config } from "./config.js";
import { requestCode,
  type Coverage,
  type DB,
  type PartsRequest,
  type Person,
  activeApprovers,
  getSupplyHouse,
  audit,
  getCoverage,
  getPerson,
  getRequest,
  getSetting,
  listSupplyHouses,
  type SupplyHouse,
} from "./db.js";
import type { PartAlternative, PartsSubmission } from "./agent.js";
import type { Notifier } from "./notify.js";
import { enqueueCheck } from "./priceChecks.js";
import { computeRequestDriveTimes } from "./driveTimes.js";
import { upsertUnit } from "./quickbooks/sync.js";
import {
  type WarrantyResult,
  evaluateWarranty,
  formatDate,
  detectBrand,
  houseLabel,
  normalizeBrand,
  suggestSupplyHouses,
  todayIn,
  warrantyHouseFor,
} from "./warranty.js";

// ---------- Building a request ----------

function findInstall(db: DB, submission: PartsSubmission): { install?: Coverage; picked?: Coverage } {
  const picked = /^\d+$/.test(submission.customer_record_id) ? getCoverage(db, Number(submission.customer_record_id)) : undefined;
  if (picked?.kind === "system") return { install: picked, picked };

  // A unit we've seen before, linked to an install.
  if (submission.equipment_serial) {
    const unit = db.prepare("SELECT coverage_id FROM units WHERE serial = ?").get(submission.equipment_serial.toUpperCase()) as
      | { coverage_id: number | null }
      | undefined;
    const linked = unit?.coverage_id ? getCoverage(db, unit.coverage_id) : undefined;
    if (linked?.kind === "system") return { install: linked, picked: picked ?? linked };
  }

  // The picked record was a repair: look for a system install for the same customer.
  if (picked) {
    const brand = normalizeBrand(submission.equipment_brand);
    const installs = db
      .prepare("SELECT * FROM coverage WHERE kind = 'system' AND customer_qb_id = ? ORDER BY install_date DESC")
      .all(picked.customer_qb_id) as Coverage[];
    const sameBrand = installs.filter((c) => !brand || !c.brand || c.brand === brand);
    if (sameBrand.length === 1) return { install: sameBrand[0], picked };
  }
  return { picked };
}

function repairsFor(db: DB, customer?: Coverage): Coverage[] {
  if (!customer) return [];
  return db
    .prepare("SELECT * FROM coverage WHERE kind = 'repair' AND customer_qb_id = ? ORDER BY install_date DESC")
    .all(customer.customer_qb_id) as Coverage[];
}

const STATUS_WORDS: Record<string, string> = {
  covered: "COVERED",
  not_covered: "NOT COVERED",
  check: "CHECK",
  unknown: "UNKNOWN",
};

// Where the technician could get the part, best first. Price, stock and drive time are
// filled in by a later step (supplier websites and calls); until then they are null.
export interface SupplyOption {
  house_id: number;
  name: string;
  branch?: string; // missing on requests saved before branches were added
  role: "warranty_claim" | "if_covered" | "buy";
  reason: string;
  confirm_by_call: boolean;
  phone: string;
  price: number | null;
  in_stock: boolean | null;
  drive_minutes: number | null;
}

const OEM_CATEGORY_WORDS: Record<string, string> = {
  compressor: "compressor",
  coil: "coil",
  control_board: "control board",
  motor_blower: "blower motor",
  txv_valve: "TXV",
};

function option(house: SupplyHouse, role: SupplyOption["role"], reason: string): SupplyOption {
  return {
    house_id: house.id,
    name: house.name,
    branch: house.branch,
    role,
    reason,
    confirm_by_call: !!house.confirm_by_call,
    phone: house.phone,
    price: null,
    in_stock: null,
    drive_minutes: null,
  };
}

function buyReason(house: SupplyHouse, brand: string, category: string): string {
  const b = brand.toLowerCase();
  const carries = b !== "" && house.carries_brands.toLowerCase().split(",").some((x) => x.trim() === b);
  if (carries && OEM_CATEGORY_WORDS[category]) return `${brand} distributor: brand ${OEM_CATEGORY_WORDS[category]}s are usually here`;
  if (carries) return `Carries ${brand} parts`;
  const specialties = house.specialties.toLowerCase();
  if (specialties.includes(category.split("_")[0])) return `Good for ${category.replace(/_/g, " ")}s`;
  return "Universal parts";
}

export function buildOptions(db: DB, submission: PartsSubmission, warranty: WarrantyResult): SupplyOption[] {
  const houses = listSupplyHouses(db);
  const brand = normalizeBrand(submission.equipment_brand);
  const options: SupplyOption[] = [];
  const claimHouse = warrantyHouseFor(brand, houses);
  if (warranty.parts.status === "covered" && claimHouse) {
    options.push(option(claimHouse, "warranty_claim", "Warranty claim: bring model and serial"));
    return options;
  }
  if (warranty.parts.status === "check" && claimHouse) {
    options.push(option(claimHouse, "if_covered", "If the office confirms warranty: claim it here"));
  }
  // Top 3 to buy from, checked first: the office's picks (Johnstone and Gemaire by default) and the supply house
  // for the maker of the original part; any spot left goes to the best match for the brand and part type.
  const maker = partMaker(submission);
  const makerHouse = maker ? houses.find((h) => carriesBrand(h, maker)) : undefined;
  const buy: Array<{ house: SupplyHouse; reason: string }> = [];
  const add = (house: SupplyHouse | undefined, reason: string) => {
    if (house && buy.length < 3 && !buy.some((b) => b.house.id === house.id)) buy.push({ house, reason });
  };
  const firsts = firstCheckHouses(db, houses);
  const makerReason = `${maker} distributor: maker of the original part`;
  for (const house of firsts.slice(0, makerHouse ? 2 : 3)) add(house, house === makerHouse ? `Always checked first · ${makerReason}` : firstReason(house, brand, submission.part_category));
  add(makerHouse, makerReason);
  for (const house of firsts) add(house, firstReason(house, brand, submission.part_category));
  for (const house of suggestSupplyHouses(brand, submission.part_category, houses, 9)) add(house, buyReason(house, brand, submission.part_category));
  for (const b of buy) options.push(option(b.house, "buy", b.reason));
  return options;
}

const carriesBrand = (h: SupplyHouse, brand: string) =>
  h.carries_brands.toLowerCase().split(",").some((x) => x.trim() === brand.toLowerCase());

/** Who made the original part: a brand named in the part itself, else the unit's brand (OEM parts match the unit). */
export function partMaker(submission: Pick<PartsSubmission, "part_description" | "part_number" | "equipment_brand" | "alternatives">): string {
  const oem = (submission.alternatives ?? []).filter((a) => a.kind === "oem").map((a) => `${a.description} ${a.part_number}`);
  for (const text of [`${submission.part_description} ${submission.part_number}`, ...oem]) {
    const found = detectBrand(text);
    if (found) return found;
  }
  return normalizeBrand(submission.equipment_brand);
}

export const DEFAULT_FIRST_CHECK = ["Johnstone Supply", "Gemaire Distributors"];

/** Supply houses the office wants checked on every request (Settings → Website price checks). */
export function firstCheckHouses(db: DB, houses = listSupplyHouses(db)): SupplyHouse[] {
  const saved = getSetting(db, "first_check_house_ids");
  if (saved !== undefined) {
    const ids = saved.split(",").map(Number).filter(Boolean);
    return ids.map((id) => houses.find((h) => h.id === id)).filter((h): h is SupplyHouse => !!h);
  }
  return DEFAULT_FIRST_CHECK.map((name) => houses.find((h) => h.name.toLowerCase().startsWith(name.toLowerCase().split(" ")[0]))).filter(
    (h): h is SupplyHouse => !!h,
  );
}

function firstReason(house: SupplyHouse, brand: string, category: string): string {
  const why = buyReason(house, brand, category);
  return why === "Universal parts" ? "Always checked first" : `Always checked first · ${why}`;
}

export function buildRecommendation(db: DB, submission: PartsSubmission, warranty: WarrantyResult): string {
  const houses = listSupplyHouses(db);
  const brand = normalizeBrand(submission.equipment_brand);
  const options = buildOptions(db, submission, warranty);
  const byId = new Map(houses.map((h) => [h.id, h]));
  const label = (o: SupplyOption) => houseLabel(byId.get(o.house_id)!);
  const lines: string[] = [];
  const claim = options.find((o) => o.role === "warranty_claim");
  if (claim) return `Get it: ${label(claim)}. Warranty claim, bring model & serial.`;
  if (warranty.parts.status === "covered") return `Get it: the ${brand || "brand"} distributor. Warranty claim, bring model & serial.`;
  const ifCovered = options.find((o) => o.role === "if_covered");
  if (warranty.parts.status === "check") lines.push(`If covered: ${ifCovered ? label(ifCovered) : "the brand distributor"}. Warranty claim.`);
  const buy = options.filter((o) => o.role === "buy");
  lines.push(`Buy from: ${buy.length ? buy.map(label).join(", ") : "any supply house"}`);
  return lines.join("\n");
}

function warrantyLines(w: WarrantyResult): string[] {
  const lines = [`Parts: ${STATUS_WORDS[w.parts.status]}. ${w.parts.basis}`];
  if (w.labor.status === "covered") {
    lines.push(`Labor: COVERED until ${formatDate(w.labor.until!)}. Don't bill labor.`);
  } else {
    lines.push(`Labor: not covered. ${w.labor.basis}`);
  }
  for (const note of w.repairNotes) lines.push(`Also: ${note}`);
  return lines;
}

export function summary(req: PartsRequest): string {
  const w = JSON.parse(req.warranty_json) as WarrantyResult;
  const unit = [req.equipment_brand, req.equipment_model && `model ${req.equipment_model}`, req.equipment_serial && `SN ${req.equipment_serial}`]
    .filter(Boolean)
    .join(" ");
  return [
    `Part: ${req.part_description}${req.quantity > 1 ? ` (x${req.quantity})` : ""}${req.part_number ? `, PN ${req.part_number}` : ""}`,
    `Job: ${req.job_label}${req.address && !req.job_label.toLowerCase().includes(req.address.split(",")[0].toLowerCase()) ? ` (${req.address})` : ""}`,
    unit ? `Unit: ${unit}` : "Unit: not identified",
    ...warrantyLines(w),
    req.recommendation,
    req.tech_notes ? `Tech note: ${req.tech_notes}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface RequestContext {
  db: DB;
  notifier: Notifier;
  now?: Date;
}

/** A line in the technician's chat thread about their request (submitted, approved, ...). */
export function addStatusMessage(db: DB, req: PartsRequest, text: string): void {
  db.prepare("INSERT INTO chat_messages (conversation_id, person_id, role, text, request_id) VALUES (?, ?, 'status', ?, ?)").run(
    req.conversation_id,
    req.tech_id,
    text,
    req.id,
  );
}

const techUrl = (id: number) => `/app/requests/${id}`;
const adminUrl = (id: number) => `/admin/requests/${id}`;

export function requestOptions(req: PartsRequest): SupplyOption[] {
  return JSON.parse(req.options_json || "[]") as SupplyOption[];
}

export function requestAlternatives(req: PartsRequest): PartAlternative[] {
  return JSON.parse(req.alternatives_json || "[]") as PartAlternative[];
}

export async function createRequest(
  ctx: RequestContext,
  tech: Person,
  conversationId: number,
  submission: PartsSubmission,
  photos: string[],
): Promise<PartsRequest> {
  const { db } = ctx;
  const today = todayIn(config.timezone, ctx.now);
  const { install, picked } = findInstall(db, submission);
  const customer = install ?? picked;
  const brand = normalizeBrand(submission.equipment_brand) || install?.brand || "";
  const normalized = { ...submission, equipment_brand: brand };

  const warranty = evaluateWarranty({
    today,
    brand,
    serial: submission.equipment_serial,
    install,
    repairs: repairsFor(db, customer),
    supplyHouses: listSupplyHouses(db),
  });
  const recommendation = buildRecommendation(db, normalized, warranty);
  const options = buildOptions(db, normalized, warranty);
  const alternatives = (submission.alternatives ?? []).filter((a) => a.description.trim()).slice(0, 4);

  // Remember this unit's serial number for next time.
  if (submission.equipment_serial) {
    upsertUnit(
      db,
      {
        serial: submission.equipment_serial.toUpperCase(),
        brand,
        model: submission.equipment_model.toUpperCase(),
        customer_name: customer?.customer_name ?? "",
        address: customer?.address ?? "",
      },
      `photo from ${tech.name}`,
    );
    if (install) db.prepare("UPDATE units SET coverage_id = ? WHERE serial = ?").run(install.id, submission.equipment_serial.toUpperCase());
  }

  const approvers = activeApprovers(db);
  const status = approvers.length > 0 ? "pending" : "direct";
  const info = db
    .prepare(
      `INSERT INTO requests (tech_id, conversation_id, status, job_label, coverage_id, customer_name, address,
         equipment_brand, equipment_model, equipment_serial, equipment_type, part_description, part_number, part_category,
         quantity, urgency, tech_notes, warranty_json, recommendation, photos_json, options_json, alternatives_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      tech.id,
      conversationId,
      status,
      submission.job_label,
      customer?.id ?? null,
      customer?.customer_name ?? "",
      customer?.address ?? "",
      brand,
      submission.equipment_model.toUpperCase(),
      submission.equipment_serial.toUpperCase(),
      submission.equipment_type,
      submission.part_description,
      submission.part_number,
      submission.part_category,
      Math.max(1, Math.round(submission.quantity)),
      submission.urgency,
      submission.notes_for_office,
      JSON.stringify(warranty),
      recommendation,
      JSON.stringify(photos),
      JSON.stringify(options),
      JSON.stringify(alternatives),
    );
  const req0 = getRequest(db, Number(info.lastInsertRowid))!;
  // Where the tech was when asking (if their phone shared it in the last 2 hours), for drive times.
  db.prepare(
    `UPDATE requests SET tech_lat = p.last_lat, tech_lng = p.last_lng, tech_location_accuracy = p.last_location_accuracy,
       tech_location_at = p.last_location_at
     FROM people p WHERE p.id = requests.tech_id AND requests.id = ? AND p.last_lat IS NOT NULL
       AND p.last_location_at >= datetime('now', '-2 hours')`,
  ).run(req0.id);
  const req = getRequest(db, req0.id)!;
  // Drive times from there to each suggested branch (in the background; the page updates when ready).
  if (req.tech_lat != null) void computeRequestDriveTimes(db, req.id).catch((err) => console.error("Drive times failed:", (err as Error).message));
  // Check each suggested supplier's website for price and stock (runs in the background).
  // The top 3 to buy from go first in line; each supply house is checked once.
  const checked = new Set<number>();
  for (const o of [...options.filter((x) => x.role === "buy"), ...options.filter((x) => x.role !== "buy")]) {
    if (checked.has(o.house_id) || !getSupplyHouse(db, o.house_id)?.website_url) continue;
    checked.add(o.house_id);
    enqueueCheck(db, {
      kind: "request",
      request_id: req.id,
      house_id: o.house_id,
      part_number: req.part_number,
      part_description: req.part_description,
      brand: req.equipment_brand,
      created_by: tech.name,
    });
  }
  audit(db, tech.name, "request_created", `#${requestCode(req.id)} ${status}`);

  if (status === "direct") {
    addStatusMessage(db, req, `Request #${requestCode(req.id)} is ready. No approval needed. ${recommendation.split("\n").join(" ")}`);
  } else {
    addStatusMessage(db, req, `Request #${requestCode(req.id)} sent to the office for approval. You'll get a notification when it's decided.`);
    for (const approver of approvers) {
      await ctx.notifier.notify(approver, {
        title: `Parts request #${requestCode(req.id)}${req.urgency === "today" ? " (needed today)" : ""}`,
        body: `${tech.name}: ${req.part_description} for ${req.job_label}`,
        url: adminUrl(req.id),
      });
    }
  }
  return req;
}

// ---------- Decisions ----------

export type DecisionResult = "ok" | "not_found" | "already_decided" | "not_allowed" | "needs_go_to";

export async function decide(
  ctx: RequestContext,
  requestId: number,
  admin: Person,
  decision: "approved" | "denied",
  note = "",
  instead: { goTo?: string; part?: string } = {},
): Promise<DecisionResult> {
  const { db } = ctx;
  if (!admin.is_admin || !admin.active) return "not_allowed";
  const req = getRequest(db, requestId);
  if (!req) return "not_found";
  const goTo = decision === "denied" ? (instead.goTo ?? "").trim() : "";
  const part = decision === "denied" ? (instead.part ?? "").trim() : "";
  if (req.status !== "pending") return "already_decided";
  // Not approving means telling the technician where to go instead.
  if (decision === "denied" && !goTo) return "needs_go_to";

  // Only the first decision counts.
  const changed = db
    .prepare(
      "UPDATE requests SET status = ?, decided_by = ?, decision_note = ?, deny_go_to = ?, deny_part = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending'",
    )
    .run(decision, admin.id, note.trim(), goTo, part, requestId).changes;
  if (changed === 0) return "already_decided";
  audit(db, admin.name, `request_${decision}`, `#${requestCode(requestId)}${goTo ? ` go to ${goTo}` : ""}${part ? `, part ${part}` : ""}${note ? `: ${note}` : ""}`);

  const updated = getRequest(db, requestId)!;
  const noteText = note.trim() ? ` Note: ${note.trim()}` : "";
  const insteadText = goTo ? ` Go to ${goTo} instead and get ${part || "the same part"}.` : "";
  addStatusMessage(
    db,
    updated,
    decision === "approved"
      ? `Request #${requestCode(requestId)} APPROVED by ${admin.name}. Go ahead.${noteText}`
      : `Request #${requestCode(requestId)} NOT APPROVED by ${admin.name}.${insteadText}${noteText}`,
  );
  const tech = getPerson(db, req.tech_id);
  if (tech) {
    await ctx.notifier.notify(tech, {
      title: decision === "approved" ? `Approved: #${requestCode(requestId)}` : `Not approved: #${requestCode(requestId)}`,
      body: decision === "approved" ? `${updated.part_description} (${admin.name})${noteText}` : `${admin.name}:${insteadText}${noteText}`,
      url: techUrl(requestId),
    });
  }
  return "ok";
}

export async function cancelRequest(ctx: RequestContext, requestId: number, tech: Person): Promise<boolean> {
  const changed = ctx.db
    .prepare("UPDATE requests SET status = 'cancelled', decided_at = datetime('now') WHERE id = ? AND tech_id = ? AND status = 'pending'")
    .run(requestId, tech.id).changes;
  if (changed === 0) return false;
  audit(ctx.db, tech.name, "request_cancelled", `#${requestCode(requestId)}`);
  addStatusMessage(ctx.db, getRequest(ctx.db, requestId)!, `Request #${requestCode(requestId)} cancelled.`);
  return true;
}

// ---------- Reminders ----------

/** Nudge approvers about requests nobody has answered. Run every minute. */
export async function sendReminders(ctx: RequestContext): Promise<number> {
  const { db } = ctx;
  const now = (ctx.now ?? new Date()).getTime();
  const schedule = config.approvals.reminderSchedule;
  // Only requests still waiting: approving, not approving or cancelling stops them, and so does turning them off.
  const pending = db.prepare("SELECT * FROM requests WHERE status = 'pending' AND reminders_off = 0 AND reminders_sent < ?").all(schedule.length) as PartsRequest[];
  let sent = 0;
  for (const req of pending) {
    const last = Date.parse(`${(req.last_reminder_at ?? req.created_at).replace(" ", "T")}Z`);
    if (now - last < schedule[req.reminders_sent] * 60_000) continue;
    const tech = getPerson(db, req.tech_id);
    if (!tech) continue;
    const approvers = activeApprovers(db);
    if (approvers.length === 0) {
      // Every approver was switched off while this was waiting: release it to the technician.
      db.prepare("UPDATE requests SET status = 'direct', decided_at = datetime('now') WHERE id = ? AND status = 'pending'").run(req.id);
      addStatusMessage(db, req, `Approval is no longer required for request #${requestCode(req.id)}. ${req.recommendation.split("\n").join(" ")}`);
      await ctx.notifier.notify(tech, { title: `Request #${requestCode(req.id)}: go ahead`, body: "Approval is no longer required.", url: techUrl(req.id) });
      continue;
    }
    for (const approver of approvers) {
      await ctx.notifier.notify(approver, {
        title: `Reminder: parts request #${requestCode(req.id)}`,
        body: `${tech.name} is waiting: ${req.part_description} for ${req.job_label}`,
        url: adminUrl(req.id),
      });
    }
    if (req.reminders_sent === 0) addStatusMessage(db, req, `Still waiting for approval on #${requestCode(req.id)}. The office has been reminded.`);
    db.prepare("UPDATE requests SET reminders_sent = reminders_sent + 1, last_reminder_at = ? WHERE id = ?").run(
      new Date(now).toISOString().replace("T", " ").slice(0, 19),
      req.id,
    );
    sent++;
  }
  return sent;
}
