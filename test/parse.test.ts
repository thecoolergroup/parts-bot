import { describe, expect, it } from "vitest";
import { extractModels, extractUnitIds, parseTransaction, type QboTxn } from "../src/quickbooks/parse.js";

// Shapes follow real QuickBooks invoices; names and addresses are made up.
const opts = { installItemIds: new Set(["102"]), defaultPartsYears: 10, defaultLaborYears: 1 };
const item = (value: string, name: string, Description: string) => ({
  DetailType: "SalesItemLineDetail",
  Description,
  SalesItemLineDetail: { ItemRef: { value, name } },
});

const install: QboTxn = {
  Id: "20432",
  DocNumber: "67433",
  TxnDate: "2026-12-01",
  PrivateNote: "AHRI 215232493\nRA14AY30AJ\nRH2TY3617STANNJ\nHT4040",
  TotalAmt: 6703.88,
  CustomerRef: { value: "140", name: "Sample, Amanda" },
  BillAddr: { Line1: "10 Palm Ave", City: "Plantation", CountrySubDivisionCode: "FL", PostalCode: "33317" },
  Line: [
    item("102", "Installation", "Rheem 2.5 Ton 15.2 SEER2 Air Conditioning System\n-454B Refrigerant (New)"),
    item("102", "Installation", "-5 KW Heater\n-Float Safety Switch"),
    item("103", "New Unit Warranty", "*10 Year Parts Warranty\n*1 Year Labor Warranty"),
    { DetailType: "SubTotalLineDetail", Amount: 6703.88 },
  ],
};

describe("parseTransaction", () => {
  it("reads a system install", () => {
    const { coverage } = parseTransaction(install, "Invoice", opts);
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({
      kind: "system",
      brand: "Rheem",
      install_date: "2026-12-01",
      parts_years: 10,
      labor_years: 1,
      ahri: "215232493",
      address: "10 Palm Ave, Plantation, FL 33317",
      description: "Rheem 2.5 Ton 15.2 SEER2 Air Conditioning System",
    });
    expect(coverage[0].models).toContain("RA14AY30AJ");
    expect(coverage[0].models).toContain("RH2TY3617STANNJ");
    expect(coverage[0].models).not.toContain("215232493");
  });

  it("reads a repair warranty", () => {
    const txn: QboTxn = {
      Id: "40569",
      DocNumber: "67571",
      TxnDate: "2026-12-15",
      CustomerRef: { value: "1", name: "Sample, Mike" },
      Line: [item("101", "Line Job", "Replaced both freon lines from the condenser unit to the 1st floor slab.\n\n*1 Year Warranty on the freon lines")],
    };
    const { coverage } = parseTransaction(txn, "Invoice", opts);
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({ kind: "repair", labor_years: 1, warranty_text: "1-yr warranty on freon lines" });
  });

  it("ignores ordinary service calls but keeps a written serial number", () => {
    const txn: QboTxn = {
      Id: "11925",
      TxnDate: "2024-01-22",
      CustomerRef: { value: "2", name: "Sample, Ricky" },
      Line: [item("67", "Service Call", "Found American standard condenser unit has a very noisey compressor. Model #4A7A6049h1000aa, serial #1430356r2f")],
    };
    const { coverage, units } = parseTransaction(txn, "Invoice", opts);
    expect(coverage).toHaveLength(0);
    expect(units[0]).toMatchObject({ serial: "1430356R2F", model: "4A7A6049H1000AA", brand: "American Standard" });
  });

  it("skips voided invoices", () => {
    expect(parseTransaction({ ...install, TotalAmt: 0, PrivateNote: "Voided" }, "Invoice", opts).coverage).toHaveLength(0);
  });

  it("does not treat an install line without equipment as a system", () => {
    const txn: QboTxn = { Id: "9", TxnDate: "2025-01-01", Line: [item("102", "Installation", "Install thermostat wire")] };
    expect(parseTransaction(txn, "Invoice", opts).coverage).toHaveLength(0);
  });
});

describe("text extraction", () => {
  it("finds models in a memo", () => {
    expect(extractModels("AHRI 218353107").ahri).toBe("218353107");
    expect(extractModels('RACBYB060AJT000NA\nRX0J-C10J\nRheem 8" tie down').models).toEqual(["RACBYB060AJT000NA", "RX0J-C10J"]);
  });
  it("finds model and serial labels", () => {
    expect(extractUnitIds("MODEL NUMBER RA1630AJINA\nSERIAL NUMBER W321915548")).toEqual({ model: "RA1630AJINA", serial: "W321915548" });
  });
});
