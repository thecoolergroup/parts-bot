import { type DB, listSupplyHouses } from "../src/db.js";
import { evaluateWarranty as evaluate, todayIn } from "../src/warranty.js";

export const listHouses = (db: DB) => listSupplyHouses(db);

export function evaluateWarranty(db: DB, opts: { brand: string; serial: string }) {
  return evaluate({ today: todayIn("America/New_York"), brand: opts.brand, serial: opts.serial, repairs: [], supplyHouses: listSupplyHouses(db) });
}
