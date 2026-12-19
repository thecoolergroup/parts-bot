import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;

export interface Person {
  id: number;
  name: string;
  phone: string; // E.164, e.g. +19545551234
  is_tech: number;
  is_admin: number;
  is_approver: number;
  active: number;
  last_lat?: number | null;
  last_lng?: number | null;
  last_location_accuracy?: number | null; // meters
  last_location_at?: string | null;
}

/** Save where a technician's phone is. Ignores anything that isn't a real position. */
export function saveLocation(db: DB, personId: number, lat: number, lng: number, accuracy: number): boolean {
  if (![lat, lng, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0) return false;
  db.prepare("UPDATE people SET last_lat = ?, last_lng = ?, last_location_accuracy = ?, last_location_at = datetime('now') WHERE id = ?").run(
    Math.round(lat * 1e6) / 1e6,
    Math.round(lng * 1e6) / 1e6,
    Math.round(accuracy),
    personId,
  );
  return true;
}

export interface SupplyHouse {
  id: number;
  name: string;
  phone: string;
  carries_brands: string; // comma separated: parts they sell for these brands
  warranty_brands: string; // comma separated: warranty claims for these brands go here
  specialties: string; // comma separated part categories they are a first choice for
  notes: string;
  sort_order: number;
  website_url: string;
  branch: string; // the branch we use, e.g. "Dania Beach - #468 - 3224 SW 30th Ave."
  login_steps: string; // how to get to the sign-in form on their website
  automation_permission?: number; // 1 = the office has the supplier's written permission to use automated tools on the site
  automation_permission_note?: string; // who gave it and when, as the office recorded it
  browser_state_enc: string; // encrypted cookies from the last sign-in, so the next check can skip signing in
  browser_tips: string; // what the website checker learned about this site last time (no secrets)
  map_address: string; // street address for drive times, when the branch text isn't one
  geo_query: string; // the address geo_lat/geo_lng were found for
  geo_lat: number | null;
  geo_lng: number | null;
  geo_label: string; // what the map service called the place it found
  confirm_by_call: number; // 1 = stock must be confirmed by phone before sending a tech
  login_username_enc: string; // encrypted, see secrets.ts
  login_password_enc: string; // encrypted, never shown or sent to Claude
  login_updated_at: string | null;
}

export interface VerificationCode {
  id: number;
  source: "sms" | "email";
  sender: string;
  subject: string;
  code: string;
  received_at: string;
}

export interface Coverage {
  id: number;
  source: string;
  qb_txn_id: string;
  qb_txn_type: string;
  doc_number: string;
  kind: "system" | "repair";
  line_no: number;
  customer_qb_id: string;
  customer_name: string;
  address: string;
  install_date: string; // YYYY-MM-DD
  brand: string;
  description: string;
  models: string;
  ahri: string;
  parts_years: number;
  labor_years: number;
  warranty_text: string;
}

export interface Unit {
  id: number;
  serial: string;
  brand: string;
  model: string;
  customer_name: string;
  address: string;
  coverage_id: number | null;
  source: string;
  first_seen: string;
  last_seen: string;
}

/** The 5-digit number people see for a request: the first one is 00000, then 00001, and so on. */
export function requestCode(id: number): string {
  return String(id - 1).padStart(5, "0");
}

/** The request id for a typed number such as "00012", "#12" or "12"; undefined if it isn't one. */
export function requestIdFromCode(code: string): number | undefined {
  const digits = code.trim().replace(/^#/, "");
  return /^\d{1,9}$/.test(digits) ? Number(digits) + 1 : undefined;
}

export interface PartsRequest {
  id: number;
  tech_id: number;
  conversation_id: number;
  status: "pending" | "approved" | "denied" | "direct" | "cancelled";
  job_label: string;
  coverage_id: number | null;
  customer_name: string;
  address: string;
  equipment_brand: string;
  equipment_model: string;
  equipment_serial: string;
  equipment_type: string;
  part_description: string;
  part_number: string;
  part_category: string;
  quantity: number;
  urgency: string;
  tech_notes: string;
  warranty_json: string;
  recommendation: string;
  photos_json: string;
  decided_by: number | null;
  decision_note: string;
  decided_at: string | null;
  reminders_sent: number;
  last_reminder_at: string | null;
  reminders_off?: number; // 1 = an admin turned approval reminders off for this request
  deny_go_to?: string; // when not approved: where the tech should go instead
  deny_part?: string; // when not approved: the part to get instead ('' = the same part)
  created_at: string;
  options_json: string; // SupplyOption[]
  alternatives_json: string; // PartAlternative[]
  tech_lat?: number | null;
  tech_lng?: number | null;
  tech_location_accuracy?: number | null;
  tech_location_at?: string | null;
  drive_json?: string; // DriveTimes, see driveTimes.ts
}

export interface ChatMessage {
  id: number;
  conversation_id: number;
  person_id: number;
  role: "tech" | "bot" | "status";
  text: string;
  photos_json: string;
  request_id: number | null;
  created_at: string;
}

export interface Conversation {
  id: number;
  person_id: number;
  status: "open" | "submitted" | "done" | "cancelled" | "expired";
  messages_json: string;
  photos_json: string;
  next_parts_json?: string; // other parts asked for in this chat, offered as new requests after it's sent
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  is_tech INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  is_approver INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS supply_houses (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL DEFAULT '',
  carries_brands TEXT NOT NULL DEFAULT '',
  warranty_brands TEXT NOT NULL DEFAULT '',
  specialties TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 100
);

-- Warranty coverage read from QuickBooks invoices (system installs and repairs with a stated warranty).
CREATE TABLE IF NOT EXISTS coverage (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'quickbooks',
  qb_txn_id TEXT NOT NULL,
  qb_txn_type TEXT NOT NULL,
  doc_number TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  line_no INTEGER NOT NULL DEFAULT 0,
  customer_qb_id TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  install_date TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  models TEXT NOT NULL DEFAULT '',
  ahri TEXT NOT NULL DEFAULT '',
  parts_years INTEGER NOT NULL DEFAULT 0,
  labor_years INTEGER NOT NULL DEFAULT 0,
  warranty_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (qb_txn_type, qb_txn_id, kind, line_no)
);
CREATE INDEX IF NOT EXISTS coverage_customer ON coverage (customer_name);

-- Equipment seen in the field (serial numbers from data plate photos or QuickBooks notes).
CREATE TABLE IF NOT EXISTS units (
  id INTEGER PRIMARY KEY,
  serial TEXT NOT NULL UNIQUE,
  brand TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  coverage_id INTEGER,
  source TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  messages_json TEXT NOT NULL DEFAULT '[]',
  photos_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Website price and stock checks: one supply house and one part per row.
CREATE TABLE IF NOT EXISTS price_checks (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                -- request | test | daily
  batch TEXT NOT NULL DEFAULT '',    -- groups "test all" and daily runs
  request_id INTEGER,
  house_id INTEGER NOT NULL,
  part_number TEXT NOT NULL DEFAULT '',
  part_description TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed
  result_json TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  steps_json TEXT NOT NULL DEFAULT '[]',
  cost_cents REAL NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS price_checks_request ON price_checks(request_id);
CREATE INDEX IF NOT EXISTS price_checks_status ON price_checks(status);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  tech_id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  job_label TEXT NOT NULL DEFAULT '',
  coverage_id INTEGER,
  customer_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  equipment_brand TEXT NOT NULL DEFAULT '',
  equipment_model TEXT NOT NULL DEFAULT '',
  equipment_serial TEXT NOT NULL DEFAULT '',
  equipment_type TEXT NOT NULL DEFAULT '',
  part_description TEXT NOT NULL DEFAULT '',
  part_number TEXT NOT NULL DEFAULT '',
  part_category TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 1,
  urgency TEXT NOT NULL DEFAULT '',
  tech_notes TEXT NOT NULL DEFAULT '',
  warranty_json TEXT NOT NULL DEFAULT '{}',
  recommendation TEXT NOT NULL DEFAULT '',
  photos_json TEXT NOT NULL DEFAULT '[]',
  decided_by INTEGER,
  decision_note TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  reminders_sent INTEGER NOT NULL DEFAULT 0,
  last_reminder_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One-time sign-in codes sent by supply house websites (by text to the bot's number, or by email).
CREATE TABLE IF NOT EXISTS verification_codes (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, sender, code, received_at)
);

-- What technicians and the bot said, for showing the chat in the app.
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL,
  person_id INTEGER NOT NULL,
  role TEXT NOT NULL, -- 'tech', 'bot' or 'status'
  text TEXT NOT NULL DEFAULT '',
  photos_json TEXT NOT NULL DEFAULT '[]',
  request_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS chat_messages_conversation ON chat_messages (conversation_id, id);

-- Phones and computers that turned on notifications.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One-time sign-in links an admin creates for a person's phone.
CREATE TABLE IF NOT EXISTS signin_links (
  token_hash TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL,
  created_by INTEGER,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

// Supply houses as given by the owner. Brand mappings are a starting point; admins can edit them.
type SupplyHouseSeed = Pick<SupplyHouse, "name" | "phone" | "carries_brands" | "warranty_brands" | "specialties" | "notes" | "sort_order">;
const DEFAULT_SUPPLY_HOUSES: SupplyHouseSeed[] = [
  { name: "Trane Supply", phone: "", carries_brands: "Trane, American Standard", warranty_brands: "Trane, American Standard", specialties: "", notes: "", sort_order: 10 },
  { name: "Carrier", phone: "", carries_brands: "Carrier, Bryant, Payne", warranty_brands: "Carrier, Bryant, Payne", specialties: "", notes: "", sort_order: 20 },
  { name: "Lennox", phone: "", carries_brands: "Lennox", warranty_brands: "Lennox", specialties: "", notes: "", sort_order: 30 },
  { name: "Goodman Distributor", phone: "", carries_brands: "Goodman, Amana, Daikin", warranty_brands: "Goodman, Amana, Daikin", specialties: "", notes: "", sort_order: 40 },
  { name: "Gemaire Distributors", phone: "", carries_brands: "Rheem, Ruud", warranty_brands: "Rheem, Ruud", specialties: "universal", notes: "Confirm Rheem/Ruud warranty claims go here.", sort_order: 50 },
  { name: "Johnstone Supply", phone: "", carries_brands: "", warranty_brands: "", specialties: "universal, capacitor, contactor, motor, refrigerant, thermostat, filter_drier, other", notes: "", sort_order: 60 },
  { name: "Tropic Supply", phone: "", carries_brands: "", warranty_brands: "", specialties: "universal, capacitor, contactor, refrigerant, filter_drier, other", notes: "", sort_order: 70 },
  { name: "Economic Electric Motors", phone: "", carries_brands: "", warranty_brands: "", specialties: "motor, capacitor", notes: "", sort_order: 80 },
  { name: "Air Engineers", phone: "", carries_brands: "", warranty_brands: "", specialties: "universal, other", notes: "", sort_order: 90 },
];

export function openDb(file: string): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  const count = db.prepare("SELECT COUNT(*) AS n FROM supply_houses").get() as { n: number };
  if (count.n === 0) {
    const insert = db.prepare(
      `INSERT INTO supply_houses (name, phone, carries_brands, warranty_brands, specialties, notes, sort_order)
       VALUES (@name, @phone, @carries_brands, @warranty_brands, @specialties, @notes, @sort_order)`,
    );
    for (const house of DEFAULT_SUPPLY_HOUSES) insert.run(house);
  }
  return db;
}

/** Columns added after the first release. */
function migrate(db: DB): void {
  const addColumn = (table: string, column: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  addColumn("supply_houses", "website_url", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "branch", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "login_steps", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "automation_permission", "INTEGER NOT NULL DEFAULT 0");
  addColumn("supply_houses", "automation_permission_note", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "browser_state_enc", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "browser_tips", "TEXT NOT NULL DEFAULT ''");
  addColumn("price_checks", "attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumn("supply_houses", "confirm_by_call", "INTEGER NOT NULL DEFAULT 0");
  addColumn("supply_houses", "login_username_enc", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "login_password_enc", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "login_updated_at", "TEXT");
  addColumn("requests", "options_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumn("requests", "alternatives_json", "TEXT NOT NULL DEFAULT '[]'");
  // Where the technician's phone was (for drive times to supply houses).
  // Drive times: where each branch is on the map, and the times worked out for each request.
  addColumn("supply_houses", "map_address", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "geo_query", "TEXT NOT NULL DEFAULT ''");
  addColumn("supply_houses", "geo_lat", "REAL");
  addColumn("supply_houses", "geo_lng", "REAL");
  addColumn("supply_houses", "geo_label", "TEXT NOT NULL DEFAULT ''");
  addColumn("requests", "drive_json", "TEXT NOT NULL DEFAULT ''");
  addColumn("requests", "reminders_off", "INTEGER NOT NULL DEFAULT 0");
  addColumn("conversations", "next_parts_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumn("requests", "deny_go_to", "TEXT NOT NULL DEFAULT ''");
  addColumn("requests", "deny_part", "TEXT NOT NULL DEFAULT ''");
  addColumn("people", "last_lat", "REAL");
  addColumn("people", "last_lng", "REAL");
  addColumn("people", "last_location_accuracy", "REAL");
  addColumn("people", "last_location_at", "TEXT");
  addColumn("requests", "tech_lat", "REAL");
  addColumn("requests", "tech_lng", "REAL");
  addColumn("requests", "tech_location_accuracy", "REAL");
  addColumn("requests", "tech_location_at", "TEXT");
}

export function getSetting(db: DB, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function audit(db: DB, actor: string, action: string, details = ""): void {
  db.prepare("INSERT INTO audit_log (actor, action, details) VALUES (?, ?, ?)").run(actor, action, details);
}

export function findPersonByPhone(db: DB, phone: string): Person | undefined {
  return db.prepare("SELECT * FROM people WHERE phone = ? AND active = 1").get(phone) as Person | undefined;
}

export function getPerson(db: DB, id: number): Person | undefined {
  return db.prepare("SELECT * FROM people WHERE id = ?").get(id) as Person | undefined;
}

export function activeApprovers(db: DB): Person[] {
  return db
    .prepare("SELECT * FROM people WHERE active = 1 AND is_admin = 1 AND is_approver = 1 ORDER BY name")
    .all() as Person[];
}

export function listSupplyHouses(db: DB): SupplyHouse[] {
  return db.prepare("SELECT * FROM supply_houses ORDER BY sort_order, name").all() as SupplyHouse[];
}

export function getSupplyHouse(db: DB, id: number): SupplyHouse | undefined {
  return db.prepare("SELECT * FROM supply_houses WHERE id = ?").get(id) as SupplyHouse | undefined;
}

export function getRequest(db: DB, id: number): PartsRequest | undefined {
  return db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as PartsRequest | undefined;
}

export function getCoverage(db: DB, id: number): Coverage | undefined {
  return db.prepare("SELECT * FROM coverage WHERE id = ?").get(id) as Coverage | undefined;
}

/** Normalize a US phone number to E.164 (+1XXXXXXXXXX). Returns "" if it isn't one. */
export function normalizePhone(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (input.trim().startsWith("+") && digits.length >= 10) return `+${digits}`;
  return "";
}

export function splitList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
