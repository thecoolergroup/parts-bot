import { beforeEach, describe, expect, it } from "vitest";
import { type DB, listSupplyHouses, openDb, setSetting } from "../src/db.js";
import { buildOptions, createRequest, partMaker } from "../src/requests.js";
import { getPerson } from "../src/db.js";
import { recordingNotifier } from "./helpers.js";
import type { PartsSubmission } from "../src/agent.js";
import type { WarrantyResult } from "../src/warranty.js";

let db: DB;
beforeEach(() => {
  db = openDb(":memory:");
});

const notCovered: WarrantyResult = { parts: { status: "not_covered", basis: "" }, labor: { status: "not_covered", basis: "" }, repairNotes: [] };
const part = (over: Partial<PartsSubmission>): PartsSubmission => ({
  customer_record_id: "", job_label: "Jones", equipment_brand: "", equipment_model: "", equipment_serial: "", equipment_type: "condenser",
  part_description: "45/5 MFD 440V capacitor", part_number: "", part_category: "capacitor", quantity: 1, urgency: "today",
  notes_for_office: "", alternatives: [], ...over,
});
const names = (s: PartsSubmission, w = notCovered) => buildOptions(db, s, w).map((o) => `${o.role}:${o.name}`);

describe("top 3 supply houses", () => {
  it("Johnstone, Gemaire and the part maker's supply house", () => {
    expect(names(part({ equipment_brand: "Trane", part_category: "motor_condenser_fan" }))).toEqual([
      "buy:Johnstone Supply", "buy:Gemaire Distributors", "buy:Trane Supply",
    ]);
    const opts = buildOptions(db, part({ equipment_brand: "Carrier" }), notCovered);
    expect(opts.map((o) => o.name)).toEqual(["Johnstone Supply", "Gemaire Distributors", "Carrier"]);
    expect(opts[2].reason).toBe("Carrier distributor: maker of the original part");
    expect(opts[0].reason).toContain("Always checked first");
  });

  it("the maker named on the part wins over the unit's brand", () => {
    expect(partMaker(part({ equipment_brand: "Rheem", part_description: "Lennox OEM blower motor" }))).toBe("Lennox");
    expect(names(part({ equipment_brand: "Rheem", part_description: "Lennox OEM blower motor" })).at(-1)).toBe("buy:Lennox");
    // A component brand with no supply house of its own (Genteq) falls back to the unit's brand.
    expect(names(part({ equipment_brand: "Goodman", part_description: "Genteq 3729 motor" })).at(-1)).toBe("buy:Goodman Distributor");
  });

  it("when Gemaire is also the maker's house, the best match takes the third spot", () => {
    const opts = buildOptions(db, part({ equipment_brand: "Rheem", part_category: "contactor" }), notCovered);
    expect(opts.map((o) => o.name)).toEqual(["Johnstone Supply", "Gemaire Distributors", "Tropic Supply"]);
    expect(opts[1].reason).toContain("Rheem distributor");
  });

  it("with no brand known, the best match for the part type takes the third spot", () => {
    expect(names(part({ part_category: "motor_condenser_fan" }))).toEqual(["buy:Johnstone Supply", "buy:Gemaire Distributors", "buy:Economic Electric Motors"]);
  });

  it("follows the office's own picks from Settings", () => {
    const tropic = listSupplyHouses(db).find((h) => h.name === "Tropic Supply")!;
    setSetting(db, "first_check_house_ids", String(tropic.id));
    expect(names(part({ equipment_brand: "Trane" })).slice(0, 2)).toEqual(["buy:Tropic Supply", "buy:Trane Supply"]);
  });

  it("a warranty claim still goes only to the brand's house", () => {
    const covered: WarrantyResult = { ...notCovered, parts: { status: "covered", basis: "" } };
    expect(names(part({ equipment_brand: "Trane" }), covered)).toEqual(["warranty_claim:Trane Supply"]);
  });

  it("checks the top 3 websites first, each supply house once", async () => {
    db.prepare("UPDATE supply_houses SET website_url = 'https://example.com/' || id").run();
    db.prepare("INSERT INTO people (name, phone, is_tech) VALUES ('Mike', '+15550000001', 1)").run();
    const conv = Number(db.prepare("INSERT INTO conversations (person_id) VALUES (1)").run().lastInsertRowid);
    // Rheem unit with unknown install date: Gemaire is both the warranty house and one of the top 3.
    await createRequest({ db, notifier: recordingNotifier().notifier }, getPerson(db, 1)!, conv, part({ equipment_brand: "Rheem" }), []);
    const order = (db.prepare("SELECT s.name FROM price_checks c JOIN supply_houses s ON s.id = c.house_id ORDER BY c.id").all() as Array<{ name: string }>).map((r) => r.name);
    expect(order.slice(0, 3)).toEqual(["Johnstone Supply", "Gemaire Distributors", "Tropic Supply"]);
    expect(new Set(order).size).toBe(order.length);
  });
});
