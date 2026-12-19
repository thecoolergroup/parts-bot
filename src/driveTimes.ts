// Drive times from where the technician's phone was to each suggested supply house branch.
//
// Each branch is found on the map once (and again only when its address changes).
// With GOOGLE_MAPS_API_KEY: Google Geocoding + Routes (live traffic).
// Without: OpenStreetMap's free public services, Nominatim (addresses) and OSRM (driving),
// which ask for light use (about one request a second); this app makes a handful a day.

import { config } from "./config.js";
import { type DB, type PartsRequest, type SupplyHouse, getRequest, getSupplyHouse } from "./db.js";
import { requestOptions } from "./requests.js";

export interface DriveTime {
  minutes: number;
  miles: number;
}

export interface DriveTimes {
  source: "google" | "osm";
  traffic: boolean;
  at: string;
  houses: Record<string, DriveTime | null>; // house id -> time, or null if that branch isn't on the map
  error?: string; // set when the map service failed
}

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...args) => fetch(...args);
/** Tests swap in a fake. */
export function setDriveFetch(f: Fetch): void {
  fetchImpl = f;
}

const userAgent = () => `PartsBot/1.0 (${config.publicBaseUrl})`;

/** The text used to find a branch on the map: the street address if given, else the branch text without store numbers. */
export function mapQuery(house: SupplyHouse): string {
  const raw = (house.map_address || house.branch).trim();
  if (!raw) return "";
  const cleaned = raw
    .split(/\s+-\s+/)
    .map((p) => p.replace(/#\s*\d+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // "Dania Beach - 3224 SW 30th Ave." -> "3224 SW 30th Ave., Dania Beach"
  const street = cleaned.find((p) => /^\d+\s+\S/.test(p));
  const rest = cleaned.filter((p) => p !== street);
  const query = (street ? [street, ...rest] : cleaned).join(", ").replace(/\s+/g, " ");
  return /\b(FL|Florida)\b/i.test(query) ? query : `${query}, FL`;
}

let lastNominatim = 0;
async function nominatimSearch(query: string): Promise<{ lat: number; lng: number; label: string } | null> {
  const wait = lastNominatim + 1100 - Date.now(); // their limit: one request a second
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatim = Date.now();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(query)}`;
  const res = await fetchImpl(url, { headers: { "User-Agent": userAgent(), Accept: "application/json" } });
  if (!res.ok) throw new Error(`OpenStreetMap address search failed (${res.status})`);
  const rows = (await res.json()) as Array<{ lat: string; lon: string; display_name: string }>;
  return rows[0] ? { lat: Number(rows[0].lat), lng: Number(rows[0].lon), label: rows[0].display_name } : null;
}

async function googleGeocode(query: string): Promise<{ lat: number; lng: number; label: string } | null> {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?region=us&address=${encodeURIComponent(query)}&key=${encodeURIComponent(config.googleMapsApiKey)}`;
  const res = await fetchImpl(url);
  const body = (await res.json()) as { status: string; error_message?: string; results: Array<{ formatted_address: string; geometry: { location: { lat: number; lng: number } } }> };
  if (body.status === "ZERO_RESULTS") return null;
  if (body.status !== "OK") throw new Error(`Google address search failed: ${body.error_message ?? body.status}`);
  const r = body.results[0];
  return { lat: r.geometry.location.lat, lng: r.geometry.location.lng, label: r.formatted_address };
}

const locating = new Map<number, Promise<boolean>>();

/** Make sure the branch is on the map. Returns false if its address can't be found. */
export function locateHouse(db: DB, houseId: number, force = false): Promise<boolean> {
  // Two requests at once share one lookup.
  const running = locating.get(houseId);
  if (running && !force) return running;
  const job = findHouse(db, houseId, force).finally(() => locating.delete(houseId));
  locating.set(houseId, job);
  return job;
}

async function findHouse(db: DB, houseId: number, force: boolean): Promise<boolean> {
  const house = getSupplyHouse(db, houseId);
  if (!house) return false;
  const query = mapQuery(house);
  if (!query) {
    db.prepare("UPDATE supply_houses SET geo_query = '', geo_lat = NULL, geo_lng = NULL, geo_label = '' WHERE id = ?").run(houseId);
    return false;
  }
  if (!force && house.geo_query === query) return house.geo_lat !== null;
  const found = config.driveTimes === "google" ? await googleGeocode(query) : await nominatimSearch(query);
  db.prepare("UPDATE supply_houses SET geo_query = ?, geo_lat = ?, geo_lng = ?, geo_label = ? WHERE id = ?").run(
    query,
    found?.lat ?? null,
    found?.lng ?? null,
    found?.label ?? "",
    houseId,
  );
  return !!found;
}

type Point = { lat: number; lng: number };

async function osrmTimes(origin: Point, dests: Point[]): Promise<Array<DriveTime | null>> {
  const coords = [origin, ...dests].map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const url = `https://router.project-osrm.org/table/v1/driving/${coords}?sources=0&annotations=duration,distance`;
  const res = await fetchImpl(url, { headers: { "User-Agent": userAgent() } });
  if (!res.ok) throw new Error(`OpenStreetMap routing failed (${res.status})`);
  const body = (await res.json()) as { code: string; durations?: Array<Array<number | null>>; distances?: Array<Array<number | null>> };
  if (body.code !== "Ok" || !body.durations) throw new Error(`OpenStreetMap routing failed (${body.code})`);
  return dests.map((_, i) => {
    const seconds = body.durations![0][i + 1];
    const meters = body.distances?.[0][i + 1];
    return seconds == null ? null : { minutes: Math.max(1, Math.round(seconds / 60)), miles: Math.round(((meters ?? 0) / 1609.34) * 10) / 10 };
  });
}

async function googleTimes(origin: Point, dests: Point[]): Promise<Array<DriveTime | null>> {
  const waypoint = (p: Point) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
  const res = await fetchImpl("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": config.googleMapsApiKey,
      "X-Goog-FieldMask": "originIndex,destinationIndex,duration,distanceMeters,condition",
    },
    body: JSON.stringify({ origins: [waypoint(origin)], destinations: dests.map(waypoint), travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" }),
  });
  if (!res.ok) throw new Error(`Google routing failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const rows = (await res.json()) as Array<{ destinationIndex: number; duration?: string; distanceMeters?: number; condition?: string }>;
  const out: Array<DriveTime | null> = dests.map(() => null);
  for (const r of rows) {
    if (r.condition !== "ROUTE_EXISTS" || !r.duration) continue;
    out[r.destinationIndex] = { minutes: Math.max(1, Math.round(parseFloat(r.duration) / 60)), miles: Math.round(((r.distanceMeters ?? 0) / 1609.34) * 10) / 10 };
  }
  return out;
}

export function requestDriveTimes(req: PartsRequest): DriveTimes | null {
  if (!req.drive_json) return null;
  try {
    return JSON.parse(req.drive_json) as DriveTimes;
  } catch {
    return null;
  }
}

/** Work out and save drive times for a request's suggested supply houses. Needs the tech's location. */
export async function computeRequestDriveTimes(db: DB, requestId: number): Promise<DriveTimes | null> {
  if (config.driveTimes === "off") return null;
  const req = getRequest(db, requestId);
  if (!req || req.tech_lat == null || req.tech_lng == null) return null;
  const houseIds = [...new Set(requestOptions(req).map((o) => o.house_id))];
  const located: Array<{ id: number; point: Point }> = [];
  const houses: DriveTimes["houses"] = {};
  for (const id of houseIds) {
    try {
      if (await locateHouse(db, id)) {
        const h = getSupplyHouse(db, id)!;
        located.push({ id, point: { lat: h.geo_lat!, lng: h.geo_lng! } });
      } else {
        houses[id] = null;
      }
    } catch (err) {
      console.error("Couldn't find a branch on the map:", (err as Error).message);
      houses[id] = null;
    }
  }
  let error: string | undefined;
  if (located.length > 0) {
    const origin = { lat: req.tech_lat, lng: req.tech_lng };
    const dests = located.map((l) => l.point);
    try {
      const times = config.driveTimes === "google" ? await googleTimes(origin, dests) : await osrmTimes(origin, dests);
      located.forEach((l, i) => (houses[l.id] = times[i]));
    } catch (err) {
      error = (err as Error).message.slice(0, 200);
      console.error("Drive times failed:", error);
      located.forEach((l) => (houses[l.id] = null));
    }
  }
  const result: DriveTimes = { source: config.driveTimes, traffic: config.driveTimes === "google", at: new Date().toISOString(), houses, error };
  db.prepare("UPDATE requests SET drive_json = ? WHERE id = ?").run(JSON.stringify(result), requestId);
  return result;
}
