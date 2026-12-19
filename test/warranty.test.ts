import { describe, expect, it } from "vitest";
import type { Coverage, SupplyHouse } from "../src/db.js";
import { addYears, decodeSerial, evaluateWarranty, suggestSupplyHouses } from "../src/warranty.js";

const extra = { website_url: "", confirm_by_call: 0, login_username_enc: "", login_password_enc: "", login_updated_at: null };
const houses: SupplyHouse[] = [
  { id: 1, name: "Trane Supply", phone: "", carries_brands: "Trane, American Standard", warranty_brands: "Trane, American Standard", specialties: "", notes: "", sort_order: 10, ...extra },
  { id: 2, name: "Gemaire Distributors", phone: "", carries_brands: "Rheem, Ruud", warranty_brands: "Rheem, Ruud", specialties: "universal", notes: "", sort_order: 50, ...extra },
  { id: 3, name: "Johnstone Supply", phone: "", carries_brands: "", warranty_brands: "", specialties: "universal, capacitor, contactor, motor", notes: "", sort_order: 60, ...extra },
  { id: 4, name: "Economic Electric Motors", phone: "", carries_brands: "", warranty_brands: "", specialties: "motor, capacitor", notes: "", sort_order: 80, ...extra },
];

function coverage(partial: Partial<Coverage>): Coverage {
  return {
    id: 1, source: "quickbooks", qb_txn_id: "1", qb_txn_type: "Invoice", doc_number: "67522", kind: "system", line_no: 0,
    customer_qb_id: "10", customer_name: "Sample, Pat", address: "1 Palm Ave, Plantation, FL 33317", install_date: "2026-12-09",
    brand: "Trane", description: "Trane 3.5 Ton 15.2 SEER2 Air Conditioning System", models: "", ahri: "218353107",
    parts_years: 10, labor_years: 1, warranty_text: "10-yr parts, 1-yr labor", ...partial,
  };
}

describe("decodeSerial", () => {
  it.each([
    ["Trane", "1430356r2f", 2014],
    ["American Standard", "1430356R2F", 2014],
    ["Trane", "91216ee2v", 2009],
    ["Trane", "16255Y12V", 2016],
    ["Rheem", "W321915548", 2019],
    ["Ruud", "W101415064", 2014],
    ["Carrier", "2419E12345", 2019],
    ["Goodman", "1104123456", 2011],
  ])("%s %s -> %i", (brand, serial, year) => {
    expect(decodeSerial(brand, serial)?.year).toBe(year);
  });

  it("returns null for unknown brands and junk", () => {
    expect(decodeSerial("Acme", "1234567890")).toBeNull();
    expect(decodeSerial("Carrier", "ABC")).toBeNull();
  });
});

describe("evaluateWarranty", () => {
  it("covers parts and labor on a recent install of ours", () => {
    const w = evaluateWarranty({ today: "2027-03-01", brand: "Trane", serial: "", install: coverage({}), repairs: [], supplyHouses: houses });
    expect(w.parts.status).toBe("covered");
    expect(w.labor.status).toBe("covered");
    expect(w.labor.until).toBe("2027-12-09");
    expect(w.claimThrough).toBe("Trane Supply");
  });

  it("labor ends after one year, parts continue", () => {
    const w = evaluateWarranty({ today: "2028-01-15", brand: "Trane", serial: "", install: coverage({}), repairs: [], supplyHouses: houses });
    expect(w.parts.status).toBe("covered");
    expect(w.labor.status).toBe("not_covered");
  });

  it("parts end after ten years", () => {
    const w = evaluateWarranty({ today: "2026-12-19", brand: "Trane", serial: "", install: coverage({ install_date: "2015-06-01" }), repairs: [], supplyHouses: houses });
    expect(w.parts.status).toBe("not_covered");
  });

  it("uses the serial date when we didn't install it", () => {
    const old = evaluateWarranty({ today: "2026-12-19", brand: "Rheem", serial: "W101415064", repairs: [], supplyHouses: houses });
    expect(old.parts.status).toBe("not_covered");
    const mid = evaluateWarranty({ today: "2026-12-19", brand: "Rheem", serial: "W321915548", repairs: [], supplyHouses: houses });
    expect(mid.parts.status).toBe("check");
    expect(mid.claimThrough).toBe("Gemaire Distributors");
    const none = evaluateWarranty({ today: "2026-12-19", brand: "", serial: "", repairs: [], supplyHouses: houses });
    expect(none.parts.status).toBe("unknown");
  });

  it("mentions an active repair warranty", () => {
    const repair = coverage({ kind: "repair", install_date: "2026-12-15", labor_years: 1, parts_years: 1, warranty_text: "1-yr warranty on freon lines" });
    const w = evaluateWarranty({ today: "2027-02-01", brand: "Trane", serial: "", repairs: [repair], supplyHouses: houses });
    expect(w.repairNotes[0]).toContain("freon lines");
  });

  it("handles leap days", () => {
    expect(addYears("2024-02-29", 1)).toBe("2025-02-28");
  });
});

describe("suggestSupplyHouses", () => {
  it("sends brand-specific parts to the brand distributor first", () => {
    expect(suggestSupplyHouses("Trane", "control_board", houses)[0].name).toBe("Trane Supply");
  });
  it("sends motors to the motor specialists", () => {
    const names = suggestSupplyHouses("Trane", "motor_condenser_fan", houses).map((h) => h.name);
    expect(names.slice(0, 2)).toEqual(["Johnstone Supply", "Economic Electric Motors"]);
  });
});
