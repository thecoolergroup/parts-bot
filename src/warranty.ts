import type { Coverage, SupplyHouse } from "./db.js";
import { splitList } from "./db.js";

// ---------- Brands ----------

const BRAND_ALIASES: Array<[RegExp, string]> = [
  [/american\s*standard|amstd/i, "American Standard"],
  [/\btrane\b/i, "Trane"],
  [/\bcarrier\b/i, "Carrier"],
  [/\bbryant\b/i, "Bryant"],
  [/\bpayne\b/i, "Payne"],
  [/\blennox\b/i, "Lennox"],
  [/\bgoodman\b/i, "Goodman"],
  [/\bamana\b/i, "Amana"],
  [/\bdaikin\b/i, "Daikin"],
  [/\brheem\b/i, "Rheem"],
  [/\bruud\b/i, "Ruud"],
  [/\byork\b/i, "York"],
  [/\bmitsubishi\b/i, "Mitsubishi"],
  [/\bfujitsu\b/i, "Fujitsu"],
];

/** Find a known brand name in free text ("Trane 3.5 Ton ..." -> "Trane"). */
export function detectBrand(text: string): string {
  for (const [pattern, brand] of BRAND_ALIASES) if (pattern.test(text)) return brand;
  return "";
}

export function normalizeBrand(brand: string): string {
  return detectBrand(brand) || brand.trim();
}

// ---------- Serial numbers ----------

export interface SerialDate {
  year: number;
  month: number; // 1-12, estimated from week when needed
  rule: string; // human readable: which format was assumed
}

const MAX_YEAR = new Date().getFullYear() + 1;

function weekToMonth(week: number): number {
  return Math.min(12, Math.max(1, Math.ceil((week / 52) * 12)));
}

function plausible(year: number, period: number, maxPeriod: number): boolean {
  return year >= 1990 && year <= MAX_YEAR && period >= 1 && period <= maxPeriod;
}

/**
 * Estimate the manufacture date from a serial number using the usual format for each brand family.
 * These are estimates: formats have changed over the years and there are exceptions.
 */
export function decodeSerial(brandInput: string, serialInput: string): SerialDate | null {
  const brand = normalizeBrand(brandInput);
  const serial = serialInput.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (serial.length < 6) return null;

  switch (brand) {
    case "Carrier":
    case "Bryant":
    case "Payne": {
      // WWYY + plant letter, e.g. 2419E12345 = week 24 of 2019.
      const m = /^(\d{2})(\d{2})[A-Z]/.exec(serial);
      if (!m) return null;
      const week = Number(m[1]);
      const year = 2000 + Number(m[2]);
      return plausible(year, week, 53) ? { year, month: weekToMonth(week), rule: "Carrier WWYY" } : null;
    }
    case "Trane":
    case "American Standard": {
      // Since 2010: YYWW..., e.g. 1430356R2F = week 30 of 2014.
      let m = /^(\d{2})(\d{2})/.exec(serial);
      if (m) {
        const year = 2000 + Number(m[1]);
        const week = Number(m[2]);
        if (plausible(year, week, 53)) return { year, month: weekToMonth(week), rule: "Trane YYWW" };
      }
      // 2002-2009: YWW..., e.g. 91216EE2V = week 12 of 2009.
      m = /^(\d)(\d{2})/.exec(serial);
      if (m) {
        const year = 2000 + Number(m[1]);
        const week = Number(m[2]);
        if (plausible(year, week, 53)) return { year, month: weekToMonth(week), rule: "Trane YWW (2002-2009)" };
      }
      return null;
    }
    case "Rheem":
    case "Ruud": {
      // Plant letter + WWYY, e.g. W321915548 = week 32 of 2019.
      const m = /^[A-Z](\d{2})(\d{2})/.exec(serial);
      if (!m) return null;
      const week = Number(m[1]);
      const year = 2000 + Number(m[2]);
      return plausible(year, week, 53) ? { year, month: weekToMonth(week), rule: "Rheem/Ruud letter+WWYY" } : null;
    }
    case "Goodman":
    case "Amana":
    case "Daikin": {
      // YYMM..., e.g. 1104123456 = April 2011.
      const m = /^(\d{2})(\d{2})\d{4,}/.exec(serial);
      if (!m) return null;
      const year = 2000 + Number(m[1]);
      const month = Number(m[2]);
      return plausible(year, month, 12) ? { year, month, rule: "Goodman YYMM" } : null;
    }
    case "Lennox": {
      // Plant digits, then YY, then a month letter, e.g. 5819C12345 = 2019 (month C).
      const m = /^\d{2}(\d{2})([A-Z])/.exec(serial);
      if (!m) return null;
      const year = 2000 + Number(m[1]);
      const month = Math.min(12, Math.max(1, m[2].charCodeAt(0) - 64));
      return plausible(year, month, 12) ? { year, month, rule: "Lennox plant+YY+month letter" } : null;
    }
    default:
      return null;
  }
}

// ---------- Dates ----------

export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(now); // YYYY-MM-DD
}

export function addYears(date: string, years: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const result = new Date(Date.UTC(y + years, m - 1, d));
  if (result.getUTCMonth() !== m - 1) result.setUTCDate(0); // Feb 29 -> Feb 28
  return result.toISOString().slice(0, 10);
}

export function formatDate(date: string): string {
  const [y, m, d] = date.split("-");
  return `${m}/${d}/${y}`;
}

function ageInYears(year: number, month: number, today: string): number {
  const [ty, tm] = today.split("-").map(Number);
  return ty - year + (tm - month) / 12;
}

// ---------- Warranty ----------

export type PartsStatus = "covered" | "not_covered" | "check" | "unknown";
export type LaborStatus = "covered" | "not_covered" | "unknown";

export interface WarrantyResult {
  parts: { status: PartsStatus; basis: string; until?: string };
  labor: { status: LaborStatus; basis: string; until?: string };
  /** Other warranties we gave this customer that may apply (e.g. 1 year on freon lines). */
  repairNotes: string[];
  /** Where a warranty claim goes, if parts are covered or need checking. */
  claimThrough?: string;
  serialDate?: SerialDate;
}

export interface WarrantyInput {
  today: string;
  brand: string;
  serial: string;
  install?: Coverage; // our system install for this job, if found
  repairs: Coverage[]; // repair warranties for this customer
  supplyHouses: SupplyHouse[];
}

function invoiceRef(c: Coverage): string {
  return c.doc_number ? `invoice ${c.doc_number}` : "our records";
}

export function warrantyHouseFor(brand: string, houses: SupplyHouse[]): SupplyHouse | undefined {
  const b = normalizeBrand(brand).toLowerCase();
  if (!b) return undefined;
  return houses.find((h) => splitList(h.warranty_brands).some((x) => x.toLowerCase() === b));
}

export function evaluateWarranty(input: WarrantyInput): WarrantyResult {
  const { today, install } = input;
  const brand = normalizeBrand(input.brand || install?.brand || "");
  const serialDate = input.serial ? decodeSerial(brand, input.serial) ?? undefined : undefined;

  let parts: WarrantyResult["parts"];
  let labor: WarrantyResult["labor"];

  if (install) {
    const partsUntil = addYears(install.install_date, install.parts_years);
    const laborUntil = addYears(install.install_date, install.labor_years);
    const installed = `Installed by us ${formatDate(install.install_date)} (${invoiceRef(install)})`;
    parts =
      today <= partsUntil
        ? { status: "covered", basis: `${installed}, ${install.parts_years}-yr parts`, until: partsUntil }
        : { status: "not_covered", basis: `${installed}; ${install.parts_years}-yr parts ended ${formatDate(partsUntil)}` };
    labor =
      today <= laborUntil
        ? { status: "covered", basis: `${installed}, ${install.labor_years}-yr labor`, until: laborUntil }
        : { status: "not_covered", basis: `Our ${install.labor_years}-yr labor ended ${formatDate(laborUntil)}` };
  } else {
    labor = { status: "not_covered", basis: "No install by us found for this job" };
    if (serialDate) {
      const age = ageInYears(serialDate.year, serialDate.month, today);
      const built = `Built about ${serialDate.month}/${serialDate.year} (estimated from serial)`;
      if (age >= 10) {
        parts = { status: "not_covered", basis: `${built}; older than the 10-yr parts term` };
      } else if (age < 5) {
        parts = { status: "check", basis: `${built}; likely under the manufacturer's base parts warranty. Office to confirm.` };
      } else {
        parts = { status: "check", basis: `${built}; covered only if it was registered (10-yr). Office to check.` };
      }
    } else {
      parts = {
        status: "unknown",
        basis: input.serial ? "Couldn't date this serial number. Office to check." : "No install record and no serial number.",
      };
    }
  }

  const repairNotes = input.repairs
    .filter((r) => today <= addYears(r.install_date, r.labor_years))
    .map(
      (r) =>
        `${r.warranty_text || r.description} (${formatDate(r.install_date)}, ${invoiceRef(r)}): covered until ${formatDate(
          addYears(r.install_date, r.labor_years),
        )}`,
    );

  const claimHouse =
    parts.status === "covered" || parts.status === "check" ? warrantyHouseFor(brand, input.supplyHouses) : undefined;

  return { parts, labor, repairNotes, claimThrough: claimHouse?.name, serialDate };
}

// ---------- Where to buy ----------

/** Part categories that are usually brand-specific (buy from the brand's distributor first). */
const OEM_CATEGORIES = new Set(["compressor", "coil", "control_board", "motor_blower", "txv_valve"]);

function specialtyMatches(specialty: string, category: string): boolean {
  return specialty === category || category.startsWith(`${specialty}_`);
}

/** "Johnstone Supply, Dania Beach - #468 (call to confirm stock)" for houses where stock must be confirmed by phone. */
export function houseLabel(house: SupplyHouse): string {
  const name = house.branch ? `${house.name}, ${house.branch}` : house.name;
  return house.confirm_by_call ? `${name} (call to confirm stock${house.phone ? `: ${house.phone}` : ""})` : name;
}

/** Rank supply houses for an out-of-warranty part. Price and stock checks come in a later step. */
export function suggestSupplyHouses(brand: string, category: string, houses: SupplyHouse[], limit = 3): SupplyHouse[] {
  const b = normalizeBrand(brand).toLowerCase();
  const scored = houses.map((h) => {
    const carries = b !== "" && splitList(h.carries_brands).some((x) => x.toLowerCase() === b);
    const specialties = splitList(h.specialties).map((s) => s.toLowerCase());
    let score = 0;
    if (carries) score += OEM_CATEGORIES.has(category) ? 100 : 20;
    if (specialties.some((s) => specialtyMatches(s, category))) score += 50;
    if (specialties.includes("universal") && !OEM_CATEGORIES.has(category)) score += 10;
    return { h, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b2) => b2.score - a.score || a.h.sort_order - b2.h.sort_order)
    .slice(0, limit)
    .map((s) => s.h);
}
