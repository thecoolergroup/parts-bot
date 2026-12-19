// Nightly read of QuickBooks invoices into the bot's own coverage and units tables.

import { config } from "../config.js";
import { type DB, audit, getSetting, setSetting } from "../db.js";
import type { QboClient } from "./client.js";
import { type CoverageRow, type QboTxn, type UnitRow, parseTransaction } from "./parse.js";

const TXN_TYPES = ["Invoice", "SalesReceipt"] as const;
const FULL_SYNC_EVERY_DAYS = 7;

export interface SyncResult {
  mode: "full" | "incremental";
  transactionsRead: number;
  systemInstalls: number;
  repairWarranties: number;
  unitsFound: number;
}

function escapeQbo(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function upsertCoverage(db: DB, row: CoverageRow): void {
  db.prepare(
    `INSERT INTO coverage (qb_txn_id, qb_txn_type, doc_number, kind, line_no, customer_qb_id, customer_name, address,
       install_date, brand, description, models, ahri, parts_years, labor_years, warranty_text, updated_at)
     VALUES (@qb_txn_id, @qb_txn_type, @doc_number, @kind, @line_no, @customer_qb_id, @customer_name, @address,
       @install_date, @brand, @description, @models, @ahri, @parts_years, @labor_years, @warranty_text, datetime('now'))
     ON CONFLICT (qb_txn_type, qb_txn_id, kind, line_no) DO UPDATE SET
       doc_number = excluded.doc_number, customer_qb_id = excluded.customer_qb_id, customer_name = excluded.customer_name,
       address = excluded.address, install_date = excluded.install_date, brand = excluded.brand,
       description = excluded.description, models = excluded.models, ahri = excluded.ahri,
       parts_years = excluded.parts_years, labor_years = excluded.labor_years,
       warranty_text = excluded.warranty_text, updated_at = datetime('now')`,
  ).run(row);
}

export function upsertUnit(db: DB, unit: UnitRow, source: string): void {
  db.prepare(
    `INSERT INTO units (serial, brand, model, customer_name, address, source)
     VALUES (@serial, @brand, @model, @customer_name, @address, @source)
     ON CONFLICT (serial) DO UPDATE SET
       brand = CASE WHEN excluded.brand != '' THEN excluded.brand ELSE units.brand END,
       model = CASE WHEN excluded.model != '' THEN excluded.model ELSE units.model END,
       customer_name = CASE WHEN excluded.customer_name != '' THEN excluded.customer_name ELSE units.customer_name END,
       address = CASE WHEN excluded.address != '' THEN excluded.address ELSE units.address END,
       last_seen = datetime('now')`,
  ).run({ ...unit, source });
}

/** Apply one transaction's parsed rows, removing rows that no longer appear on it. */
export function applyTransaction(db: DB, txn: QboTxn, txnType: string, installItemIds: Set<string>): { coverage: CoverageRow[]; units: UnitRow[] } {
  const parsed = parseTransaction(txn, txnType, {
    installItemIds,
    defaultPartsYears: config.quickbooks.defaultPartsYears,
    defaultLaborYears: config.quickbooks.defaultLaborYears,
  });
  const keep = new Set(parsed.coverage.map((c) => `${c.kind}:${c.line_no}`));
  const existing = db
    .prepare("SELECT id, kind, line_no FROM coverage WHERE qb_txn_type = ? AND qb_txn_id = ?")
    .all(txnType, txn.Id) as Array<{ id: number; kind: string; line_no: number }>;
  for (const row of existing) {
    if (!keep.has(`${row.kind}:${row.line_no}`)) db.prepare("DELETE FROM coverage WHERE id = ?").run(row.id);
  }
  for (const row of parsed.coverage) upsertCoverage(db, row);
  for (const unit of parsed.units) upsertUnit(db, unit, `quickbooks ${txnType} ${txn.DocNumber ?? txn.Id}`);
  return parsed;
}

export async function syncQuickBooks(db: DB, client: QboClient, now = new Date()): Promise<SyncResult> {
  const itemName = config.quickbooks.installItemName;
  const items = await client.query<{ Id: string; Name: string }>(
    `SELECT * FROM Item WHERE Name = '${escapeQbo(itemName)}'`,
    "Item",
  );
  if (items.length === 0) throw new Error(`No QuickBooks product/service named "${itemName}" was found.`);
  const installItemIds = new Set(items.map((i) => i.Id));

  const lastSync = getSetting(db, "qbo_last_sync");
  const lastFull = getSetting(db, "qbo_last_full_sync");
  const full = !lastSync || !lastFull || now.getTime() - Date.parse(lastFull) > FULL_SYNC_EVERY_DAYS * 86_400_000;
  const startedAt = now.toISOString();

  const result: SyncResult = { mode: full ? "full" : "incremental", transactionsRead: 0, systemInstalls: 0, repairWarranties: 0, unitsFound: 0 };
  const seen = new Set<string>();

  for (const type of TXN_TYPES) {
    const where = full ? "" : ` WHERE MetaData.LastUpdatedTime >= '${lastSync}'`;
    const txns = await client.queryAll<QboTxn>(`SELECT * FROM ${type}${where}`, type);
    const apply = db.transaction((batch: QboTxn[]) => {
      for (const txn of batch) {
        seen.add(`${type}:${txn.Id}`);
        const parsed = applyTransaction(db, txn, type, installItemIds);
        result.systemInstalls += parsed.coverage.filter((c) => c.kind === "system").length;
        result.repairWarranties += parsed.coverage.filter((c) => c.kind === "repair").length;
        result.unitsFound += parsed.units.length;
      }
    });
    apply(txns);
    result.transactionsRead += txns.length;
  }

  if (full) {
    // Transactions deleted in QuickBooks no longer come back: drop their coverage rows.
    const rows = db.prepare("SELECT id, qb_txn_type, qb_txn_id FROM coverage WHERE source = 'quickbooks'").all() as Array<{
      id: number;
      qb_txn_type: string;
      qb_txn_id: string;
    }>;
    const remove = db.prepare("DELETE FROM coverage WHERE id = ?");
    for (const row of rows) if (!seen.has(`${row.qb_txn_type}:${row.qb_txn_id}`)) remove.run(row.id);
    setSetting(db, "qbo_last_full_sync", startedAt);
  }

  setSetting(db, "qbo_last_sync", startedAt);
  setSetting(db, "qbo_last_result", JSON.stringify({ ...result, at: startedAt }));
  audit(db, "system", "quickbooks_sync", JSON.stringify(result));
  return result;
}
