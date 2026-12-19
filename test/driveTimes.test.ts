import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { type DB, getRequest, getSupplyHouse, openDb, saveLocation } from "../src/db.js";
import { computeRequestDriveTimes, locateHouse, mapQuery, setDriveFetch } from "../src/driveTimes.js";
import { createRequest } from "../src/requests.js";
import { createApp } from "../src/web/app.js";
import { form, recordingNotifier, signedIn } from "./helpers.js";

let db: DB;
let calls: string[];
let johnstone: number;
let tropic: number;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function fakeMaps(opts: { routingFails?: boolean } = {}) {
  setDriveFetch(async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://nominatim.openstreetmap.org/")) {
      expect((init?.headers as Record<string, string>)["User-Agent"]).toMatch(/^PartsBot\//);
      if (url.includes("Nowhere")) return json([]);
      return json([{ lat: url.includes("Dania") ? "26.0459" : "26.1224", lon: "-80.1696", display_name: "Found place, Florida" }]);
    }
    if (url.startsWith("https://router.project-osrm.org/table/v1/driving/")) {
      if (opts.routingFails) return json({ code: "TooBig" }, 400);
      const n = url.split("/").pop()!.split("?")[0].split(";").length;
      return json({ code: "Ok", durations: [[0, 840, 1500].slice(0, n)], distances: [[0, 9978, 20000].slice(0, n)] });
    }
    if (url.startsWith("https://maps.googleapis.com/maps/api/geocode/")) {
      return json({ status: "OK", results: [{ formatted_address: "Google place", geometry: { location: { lat: 26.05, lng: -80.17 } } }] });
    }
    if (url === "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix") {
      const headers = init?.headers as Record<string, string>;
      expect(headers["X-Goog-Api-Key"]).toBe("test-key");
      expect(JSON.parse(String(init?.body)).routingPreference).toBe("TRAFFIC_AWARE");
      return json([{ originIndex: 0, destinationIndex: 0, duration: "1260s", distanceMeters: 16093, condition: "ROUTE_EXISTS" }]);
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
}

beforeEach(() => {
  db = openDb(":memory:");
  calls = [];
  config.driveTimes = "osm";
  config.googleMapsApiKey = "";
  db.prepare("INSERT INTO people (name, phone, is_tech, is_admin) VALUES ('Mike', '+15550000001', 1, 1)").run();
  johnstone = (db.prepare("SELECT id FROM supply_houses WHERE name = 'Johnstone Supply'").get() as { id: number }).id;
  tropic = (db.prepare("SELECT id FROM supply_houses WHERE name = 'Tropic Supply'").get() as { id: number }).id;
  db.prepare("UPDATE supply_houses SET branch = 'Dania Beach - #468 - 3224 SW 30th Ave.' WHERE id = ?").run(johnstone);
  db.prepare("UPDATE supply_houses SET branch = 'Fort Lauderdale', map_address = '1000 W Broward Blvd, Fort Lauderdale, FL 33312' WHERE id = ?").run(tropic);
});
afterEach(() => {
  config.driveTimes = "off";
});

async function capacitorRequest(withLocation = true) {
  if (withLocation) saveLocation(db, 1, 26.0, -80.2, 15);
  const conv = Number(db.prepare("INSERT INTO conversations (person_id, status) VALUES (1, 'submitted')").run().lastInsertRowid);
  const mike = db.prepare("SELECT * FROM people WHERE id = 1").get() as never;
  return createRequest({ db, notifier: recordingNotifier().notifier }, mike, conv, {
    customer_record_id: "", job_label: "", equipment_brand: "", equipment_model: "", equipment_serial: "", equipment_type: "unknown",
    part_description: "45/5 MFD 440V capacitor", part_number: "", part_category: "capacitor", quantity: 1, urgency: "today",
    notes_for_office: "", alternatives: [],
  }, []);
}

describe("drive times", () => {
  it("turns a branch into a map search", () => {
    expect(mapQuery(getSupplyHouse(db, johnstone)!)).toBe("3224 SW 30th Ave., Dania Beach, FL");
    expect(mapQuery(getSupplyHouse(db, tropic)!)).toBe("1000 W Broward Blvd, Fort Lauderdale, FL 33312");
  });

  it("works out drive times from the tech's location and shows the closest branch", async () => {
    fakeMaps();
    const req = await capacitorRequest();
    const drive = await computeRequestDriveTimes(db, req.id);
    expect(drive?.houses[String(johnstone)]).toEqual({ minutes: 14, miles: 6.2 });
    // Each branch is looked up on the map once, then remembered.
    await computeRequestDriveTimes(db, req.id);
    expect(calls.filter((c) => c.includes("nominatim")).length).toBe(new Set(calls.filter((c) => c.includes("nominatim"))).size);
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    const page = await (await (await signedIn(app, db, 1))(`/app/requests/${req.id}`)).text();
    expect(page).toContain("14 min");
    expect(page).toContain("Drive · 6.2 mi");
    expect(page).toContain("Closest");
    expect(page).toContain("without traffic");
    expect(page).toContain("Tech's location");
  });

  it("starts by itself when a request is made", async () => {
    fakeMaps();
    const req = await capacitorRequest();
    await new Promise((r) => setTimeout(r, 2500));
    expect(getRequest(db, req.id)?.drive_json).toContain('"minutes":14');
  });

  it("says so when the tech didn't share a location, and doesn't call the map service", async () => {
    fakeMaps();
    const req = await capacitorRequest(false);
    expect(await computeRequestDriveTimes(db, req.id)).toBeNull();
    expect(calls).toEqual([]);
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    expect(await (await (await signedIn(app, db, 1))(`/app/requests/${req.id}`)).text()).toContain("didn't share its location");
  });

  it("records a map service failure instead of waiting forever", async () => {
    fakeMaps({ routingFails: true });
    const req = await capacitorRequest();
    const drive = await computeRequestDriveTimes(db, req.id);
    expect(drive?.error).toContain("routing failed");
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    const page = await (await (await signedIn(app, db, 1))(`/app/requests/${req.id}`)).text();
    expect(page).toContain("Drive times didn't work this time");
    expect(page).not.toContain("Working out drive times");
  });

  it("uses Google, with traffic, when a key is set", async () => {
    fakeMaps();
    config.driveTimes = "google";
    config.googleMapsApiKey = "test-key";
    db.prepare("UPDATE supply_houses SET branch = '' WHERE id = ?").run(tropic);
    const req = await capacitorRequest();
    const drive = await computeRequestDriveTimes(db, req.id);
    expect(drive).toMatchObject({ source: "google", traffic: true });
    expect(drive?.houses[String(johnstone)]).toEqual({ minutes: 21, miles: 10 });
  });

  it("finds the branch on the map when the admin saves it, and says when it can't", async () => {
    fakeMaps();
    const app = createApp({ db, notifier: recordingNotifier().notifier });
    const admin = await signedIn(app, db, 1);
    const save = (map_address: string) =>
      admin(`/admin/supply-houses/${johnstone}`, form({ name: "Johnstone Supply", branch: "Dania Beach - #468 - 3224 SW 30th Ave.", map_address }));
    expect(decodeURIComponent((await save("")).headers.get("location")!)).toContain("Branch found on the map");
    expect(await (await admin(`/admin/supply-houses/${johnstone}`)).text()).toContain("On the map as");
    expect(decodeURIComponent((await save("1 Nowhere Rd")).headers.get("location")!)).toContain("wasn't found on the map");
    expect(await locateHouse(db, johnstone)).toBe(false);
  });
});
