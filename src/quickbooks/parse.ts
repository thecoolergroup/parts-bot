// Turns QuickBooks Online invoices / sales receipts into warranty coverage rows and known units.
// Pure functions: no network or database access, so they are easy to test.

import { detectBrand } from "../warranty.js";

export interface QboRef {
  value: string;
  name?: string;
}

export interface QboAddress {
  Line1?: string;
  Line2?: string;
  City?: string;
  CountrySubDivisionCode?: string;
  PostalCode?: string;
}

export interface QboLine {
  Id?: string;
  LineNum?: number;
  Description?: string;
  Amount?: number;
  DetailType?: string;
  SalesItemLineDetail?: { ItemRef?: QboRef };
}

export interface QboTxn {
  Id: string;
  DocNumber?: string;
  TxnDate: string;
  PrivateNote?: string;
  TotalAmt?: number;
  CustomerRef?: QboRef;
  BillAddr?: QboAddress;
  ShipAddr?: QboAddress;
  Line?: QboLine[];
}

export interface CoverageRow {
  qb_txn_id: string;
  qb_txn_type: string;
  doc_number: string;
  kind: "system" | "repair";
  line_no: number;
  customer_qb_id: string;
  customer_name: string;
  address: string;
  install_date: string;
  brand: string;
  description: string;
  models: string;
  ahri: string;
  parts_years: number;
  labor_years: number;
  warranty_text: string;
}

export interface UnitRow {
  serial: string;
  brand: string;
  model: string;
  customer_name: string;
  address: string;
}

export interface ParseOptions {
  installItemIds: Set<string>;
  defaultPartsYears: number;
  defaultLaborYears: number;
}

export function formatAddress(a?: QboAddress): string {
  if (!a?.Line1) return "";
  const cityLine = [a.City, [a.CountrySubDivisionCode, a.PostalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [a.Line1, a.Line2, cityLine].filter(Boolean).join(", ");
}

export function isVoided(txn: QboTxn): boolean {
  return (txn.TotalAmt ?? 0) === 0 && /voided/i.test(txn.PrivateNote ?? "");
}

const SYSTEM_WORDS = /\b(system|ton|condenser|air\s*handler|package\s+unit|heat\s*pump|mini\s*split)\b/i;
const MODEL_TOKEN = /^(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)[A-Z0-9-]{6,}$/;

/** Model numbers and the AHRI certificate number written in an invoice memo. */
export function extractModels(memo: string): { models: string[]; ahri: string } {
  const ahriMatch = /AHRI\s*#?\s*:?\s*(\d{6,})/i.exec(memo);
  const ahri = ahriMatch?.[1] ?? "";
  const models = memo
    .toUpperCase()
    .split(/[\s,;/]+/)
    .map((t) => t.replace(/^[#:]+|[#:.]+$/g, ""))
    .filter((t) => MODEL_TOKEN.test(t) && t !== ahri);
  return { models: [...new Set(models)], ahri };
}

/** "Model #4TEH3F48B1000AB serial #91216EE2V" written anywhere in the invoice. */
export function extractUnitIds(text: string): { model: string; serial: string } {
  const label = (word: string) =>
    new RegExp(`${word}\\s*(?:number|no\\.?|#)?\\s*[:#]?\\s*([A-Z0-9][A-Z0-9-]{4,})`, "i");
  const model = label("model").exec(text)?.[1] ?? label("product").exec(text)?.[1] ?? "";
  const serial = label("serial").exec(text)?.[1] ?? "";
  return { model: model.toUpperCase(), serial: serial.toUpperCase() };
}

function yearsFrom(text: string, kind: "parts" | "labor"): number | null {
  const m = new RegExp(`(\\d+)\\s*-?\\s*year\\s+${kind}`, "i").exec(text);
  return m ? Number(m[1]) : null;
}

export function parseTransaction(txn: QboTxn, txnType: string, opts: ParseOptions): { coverage: CoverageRow[]; units: UnitRow[] } {
  if (isVoided(txn)) return { coverage: [], units: [] };

  const lines = (txn.Line ?? []).filter((l) => l.DetailType === "SalesItemLineDetail");
  const memo = txn.PrivateNote ?? "";
  const allText = [memo, ...lines.map((l) => l.Description ?? "")].join("\n");
  const base = {
    qb_txn_id: txn.Id,
    qb_txn_type: txnType,
    doc_number: txn.DocNumber ?? "",
    customer_qb_id: txn.CustomerRef?.value ?? "",
    customer_name: txn.CustomerRef?.name ?? "",
    address: formatAddress(txn.ShipAddr) || formatAddress(txn.BillAddr),
    install_date: txn.TxnDate,
  };
  const coverage: CoverageRow[] = [];

  // System installs: an "Installation" line that describes equipment, or a stated parts warranty.
  const installLines = lines.filter((l) => l.SalesItemLineDetail?.ItemRef && opts.installItemIds.has(l.SalesItemLineDetail.ItemRef.value));
  const partsYears = yearsFrom(allText, "parts");
  const laborYears = yearsFrom(allText, "labor");
  const mainLine = installLines.find((l) => SYSTEM_WORDS.test(l.Description ?? ""));
  if (installLines.length > 0 && (mainLine || partsYears !== null)) {
    const description = (mainLine ?? installLines[0]).Description ?? "";
    const { models, ahri } = extractModels(memo);
    coverage.push({
      ...base,
      kind: "system",
      line_no: 0,
      brand: detectBrand(description) || detectBrand(allText),
      description: description.split("\n")[0].trim(),
      models: models.join(", "),
      ahri,
      parts_years: partsYears ?? opts.defaultPartsYears,
      labor_years: laborYears ?? opts.defaultLaborYears,
      warranty_text: `${partsYears ?? opts.defaultPartsYears}-yr parts, ${laborYears ?? opts.defaultLaborYears}-yr labor`,
    });
  }

  // Repair warranties written on the invoice, e.g. "*1 Year Warranty on the freon lines".
  lines.forEach((line, index) => {
    const text = line.Description ?? "";
    const m = /(\d+)\s*-?\s*year\s+warranty\s+on\s+(?:the\s+)?([^\n*]+)/i.exec(text);
    if (!m) return;
    const years = Number(m[1]);
    const scope = m[2].trim().replace(/[.\s]+$/, "");
    coverage.push({
      ...base,
      kind: "repair",
      line_no: index + 1,
      brand: detectBrand(allText),
      description: text.split("\n")[0].trim(),
      models: "",
      ahri: "",
      parts_years: years,
      labor_years: years,
      warranty_text: `${years}-yr warranty on ${scope}`,
    });
  });

  // Units whose model / serial number was written down.
  const units: UnitRow[] = [];
  const ids = extractUnitIds(allText);
  if (ids.serial) {
    units.push({ serial: ids.serial, model: ids.model, brand: detectBrand(allText), customer_name: base.customer_name, address: base.address });
  }

  return { coverage, units };
}
