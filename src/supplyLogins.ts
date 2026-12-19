// Website logins for supply houses (for the price/stock lookups in a later step).
// Stored encrypted. Only the website crawler reads them back; they are never shown on the
// admin website after saving and never included in anything sent to Claude.

import { type DB, type SupplyHouse, getSupplyHouse } from "./db.js";
import { decrypt, encrypt } from "./secrets.js";

export function hasLogin(house: SupplyHouse): boolean {
  return Boolean(house.login_username_enc && house.login_password_enc);
}

/** Username shown on the admin page so admins can tell which account is saved. */
export function loginUsername(house: SupplyHouse): string {
  return house.login_username_enc ? decrypt(house.login_username_enc) : "";
}

export function saveLogin(db: DB, houseId: number, username: string, password: string): void {
  db.prepare("UPDATE supply_houses SET login_username_enc = ?, login_password_enc = ?, login_updated_at = datetime('now') WHERE id = ?").run(
    encrypt(username.trim()),
    encrypt(password),
    houseId,
  );
}

export function clearLogin(db: DB, houseId: number): void {
  db.prepare("UPDATE supply_houses SET login_username_enc = '', login_password_enc = '', login_updated_at = datetime('now') WHERE id = ?").run(houseId);
}

/** For the website crawler only. */
export function getLogin(db: DB, houseId: number): { username: string; password: string } | undefined {
  const house = getSupplyHouse(db, houseId);
  if (!house || !hasLogin(house)) return undefined;
  return { username: decrypt(house.login_username_enc), password: decrypt(house.login_password_enc) };
}
