import crypto from "node:crypto";
import { config } from "./config.js";
import {
  type Coverage,
  type DB,
  type PartsRequest,
  type Person,
  activeApprovers,
  audit,
  getCoverage,
  getPerson,
  getRequest,
  listSupplyHouses,
} from "./db.js";
import type { PartsSubmission } from "./agent.js";
import type { Messenger } from "./sms.js";
import { upsertUnit } from "./quickbooks/sync.js";
import {
  type WarrantyResult,
  evaluateWarranty,
  formatDate,
  houseLabel,
  normalizeBrand,
  suggestSupplyHouses,
  todayIn,
  warrantyHouseFor,
} from "./warranty.js";

// ---------- Signed approval links (no login needed from the approval text) ----------

const LINK_DAYS = 7;

export function approvalToken(requestId: number, personId: number, issuedAt = Date.now()): string {
  const payload = `${requestId}.${personId}.${issuedAt}`;
  const sig = crypto.createHmac("sha256", config.sessionSecret).update(payload).digest("base64url");
  return `${personId}.${issuedAt}.${sig}`;
}

export function verifyApprovalToken(requestId: number, token: string): number | null {
  const [personId, issuedAt, sig] = token.split(".");
  if (!personId || !issuedAt || !sig) return null;
  if (Date.now() - Number(issuedAt) > LINK_DAYS * 86_400_000) return null;
  const expected = approvalToken(requestId, Number(personId), Number(issuedAt)).split(".")[2];
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Number(personId) : null;
}

export function approvalLink(requestId: number, personId: number): string {
  return `${config.publicBaseUrl}/r/${requestId}?t=${approvalToken(requestId, personId)}`;
}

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

export function buildRecommendation(db: DB, submission: PartsSubmission, warranty: WarrantyResult): string {
  const houses = listSupplyHouses(db);
  const brand = normalizeBrand(submission.equipment_brand);
  const lines: string[] = [];

  if (warranty.parts.status === "covered") {
    const claimHouse = warrantyHouseFor(brand, houses);
    lines.push(
      claimHouse
        ? `Get it: ${houseLabel(claimHouse)}. Warranty claim, bring model & serial.`
        : `Get it: the ${brand || "brand"} distributor. Warranty claim, bring model & serial.`,
    );
  } else {
    const suggested = suggestSupplyHouses(brand, submission.part_category, houses);
    if (warranty.parts.status === "check") {
      const claimHouse = warrantyHouseFor(brand, houses);
      lines.push(`If covered: ${claimHouse ? houseLabel(claimHouse) : "the brand distributor"}. Warranty claim.`);
    }
    lines.push(`Buy from: ${suggested.length ? suggested.map(houseLabel).join(", ") : "any supply house"}`);
  }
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
  messenger: Messenger;
  now?: Date;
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

  const warranty = evaluateWarranty({
    today,
    brand,
    serial: submission.equipment_serial,
    install,
    repairs: repairsFor(db, customer),
    supplyHouses: listSupplyHouses(db),
  });
  const recommendation = buildRecommendation(db, { ...submission, equipment_brand: brand }, warranty);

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
         quantity, urgency, tech_notes, warranty_json, recommendation, photos_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    );
  const req = getRequest(db, Number(info.lastInsertRowid))!;
  audit(db, tech.name, "request_created", `#${req.id} ${status}`);

  if (status === "direct") {
    await ctx.messenger.send(tech.phone, `Request #${req.id}\n${summary(req)}`);
  } else {
    await ctx.messenger.send(
      tech.phone,
      `Request #${req.id} sent to the office for approval. I'll text you when it's approved.\n\n${summary(req)}`,
    );
    for (const approver of approvers) {
      await ctx.messenger.send(approver.phone, approverText(req, tech, approver));
    }
  }
  return req;
}

function approverText(req: PartsRequest, tech: Person, approver: Person, prefix = "Parts request"): string {
  return `${prefix} #${req.id} from ${tech.name}${req.urgency === "today" ? " (needed today)" : ""}\n${summary(req)}\n\nReply YES ${req.id} to approve or NO ${req.id} with a reason. Details: ${approvalLink(req.id, approver.id)}`;
}

// ---------- Decisions ----------

export type DecisionResult = "ok" | "not_found" | "already_decided" | "not_allowed";

export async function decide(
  ctx: RequestContext,
  requestId: number,
  admin: Person,
  decision: "approved" | "denied",
  note = "",
): Promise<DecisionResult> {
  const { db } = ctx;
  if (!admin.is_admin || !admin.active) return "not_allowed";
  const req = getRequest(db, requestId);
  if (!req) return "not_found";

  // Only the first decision counts.
  const changed = db
    .prepare("UPDATE requests SET status = ?, decided_by = ?, decision_note = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending'")
    .run(decision, admin.id, note.trim(), requestId).changes;
  if (changed === 0) return "already_decided";
  audit(db, admin.name, `request_${decision}`, `#${requestId}${note ? `: ${note}` : ""}`);

  const tech = getPerson(db, req.tech_id);
  const updated = getRequest(db, requestId)!;
  if (tech) {
    const noteLine = note.trim() ? `\nNote from ${admin.name}: ${note.trim()}` : "";
    await ctx.messenger.send(
      tech.phone,
      decision === "approved"
        ? `APPROVED by ${admin.name}: request #${requestId}. Go ahead.${noteLine}\n\n${summary(updated)}`
        : `NOT APPROVED by ${admin.name}: request #${requestId} (${updated.part_description}).${noteLine}\nCall the office if you have questions.`,
    );
  }
  for (const other of activeApprovers(db)) {
    if (other.id === admin.id) continue;
    await ctx.messenger.send(other.phone, `#${requestId} was ${decision} by ${admin.name}. No action needed.`);
  }
  return "ok";
}

export async function cancelRequest(ctx: RequestContext, requestId: number, tech: Person): Promise<boolean> {
  const changed = ctx.db
    .prepare("UPDATE requests SET status = 'cancelled', decided_at = datetime('now') WHERE id = ? AND tech_id = ? AND status = 'pending'")
    .run(requestId, tech.id).changes;
  if (changed === 0) return false;
  audit(ctx.db, tech.name, "request_cancelled", `#${requestId}`);
  for (const approver of activeApprovers(ctx.db)) {
    await ctx.messenger.send(approver.phone, `#${requestId} was cancelled by ${tech.name}. No action needed.`);
  }
  return true;
}

// ---------- Reminders ----------

/** Re-send pending requests to approvers who haven't answered. Run every minute. */
export async function sendReminders(ctx: RequestContext): Promise<number> {
  const { db } = ctx;
  const now = (ctx.now ?? new Date()).getTime();
  const waitMs = config.approvals.reminderMinutes * 60_000;
  const pending = db.prepare("SELECT * FROM requests WHERE status = 'pending' AND reminders_sent < ?").all(config.approvals.maxReminders) as PartsRequest[];
  let sent = 0;
  for (const req of pending) {
    const last = Date.parse(`${(req.last_reminder_at ?? req.created_at).replace(" ", "T")}Z`);
    if (now - last < waitMs) continue;
    const tech = getPerson(db, req.tech_id);
    const approvers = activeApprovers(db);
    if (!tech) continue;
    if (approvers.length === 0) {
      // Every approver was switched off while this was waiting: release it to the technician.
      db.prepare("UPDATE requests SET status = 'direct', decided_at = datetime('now') WHERE id = ? AND status = 'pending'").run(req.id);
      await ctx.messenger.send(tech.phone, `Approval is no longer required. Request #${req.id}:\n${summary(req)}`);
      continue;
    }
    for (const approver of approvers) {
      await ctx.messenger.send(approver.phone, approverText(req, tech, approver, "REMINDER: parts request"));
    }
    if (req.reminders_sent === 0) {
      await ctx.messenger.send(tech.phone, `Request #${req.id} is still waiting for approval. I've reminded the office.`);
    }
    db.prepare("UPDATE requests SET reminders_sent = reminders_sent + 1, last_reminder_at = ? WHERE id = ?").run(
      new Date(now).toISOString().replace("T", " ").slice(0, 19),
      req.id,
    );
    sent++;
  }
  return sent;
}
