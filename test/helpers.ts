import { type DB, listSupplyHouses } from "../src/db.js";
import { evaluateWarranty as evaluate, todayIn } from "../src/warranty.js";

export const listHouses = (db: DB) => listSupplyHouses(db);

export function evaluateWarranty(db: DB, opts: { brand: string; serial: string }) {
  return evaluate({ today: todayIn("America/New_York"), brand: opts.brand, serial: opts.serial, repairs: [], supplyHouses: listSupplyHouses(db) });
}

import type { Notifier } from "../src/notify.js";
import type { PushPayload } from "../src/push.js";
import { createSigninLink } from "../src/web/auth.js";

/** Records notifications instead of sending them. */
export function recordingNotifier() {
  const sent: Array<{ to: string; payload: PushPayload }> = [];
  const notifier: Notifier = { notify: async (person, payload) => void sent.push({ to: person.name, payload }) };
  return { notifier, sent, to: (name: string) => sent.filter((s) => s.to === name).map((s) => s.payload) };
}

type AppLike = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

/** Sign a person in through a sign-in link and return a request function that carries their cookie. */
export async function signedIn(app: AppLike, db: DB, personId: number) {
  const link = createSigninLink(db, personId, null);
  const res = await app.request(new URL(link).pathname, { method: "POST" });
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { ...((init.headers as Record<string, string>) ?? {}), cookie } });
}

export const form = (data: Record<string, string>) => ({
  method: "POST",
  body: new URLSearchParams(data),
  headers: { "Content-Type": "application/x-www-form-urlencoded" } as Record<string, string>,
});
