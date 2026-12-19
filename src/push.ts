// Web push notifications: phone notifications from the web app, no texting service needed.
// On iPhone, notifications work once the app is added to the Home Screen (iOS 16.4 or later).

import * as webpushModule from "web-push";
import { config } from "./config.js";
import { type DB, type Person, getSetting, setSetting } from "./db.js";

export interface PushPayload {
  title: string;
  body: string;
  url: string;
}

// web-push is CommonJS: depending on the loader its functions sit on the module or on .default.
const webpush = ((webpushModule as unknown as { default?: typeof webpushModule }).default ?? webpushModule) as typeof webpushModule;

let configured = false;

/** VAPID keys identify this server to the browsers' push services. Made once and kept in the database. */
export function vapidKeys(db: DB): { publicKey: string; privateKey: string } {
  if (config.vapid.publicKey && config.vapid.privateKey) return config.vapid;
  const stored = getSetting(db, "vapid_keys");
  if (stored) return JSON.parse(stored) as { publicKey: string; privateKey: string };
  const keys = webpush.generateVAPIDKeys();
  setSetting(db, "vapid_keys", JSON.stringify(keys));
  return keys;
}

function setup(db: DB): void {
  if (configured) return;
  const keys = vapidKeys(db);
  const subject = config.publicBaseUrl.startsWith("https://") ? config.publicBaseUrl : "mailto:parts-bot@localhost";
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  configured = true;
}

export function saveSubscription(
  db: DB,
  personId: number,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  userAgent: string,
): void {
  db.prepare(
    `INSERT INTO push_subscriptions (person_id, endpoint, keys_json, user_agent) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET person_id = excluded.person_id, keys_json = excluded.keys_json, user_agent = excluded.user_agent`,
  ).run(personId, sub.endpoint, JSON.stringify(sub.keys), userAgent.slice(0, 200));
}

export function removeSubscription(db: DB, endpoint: string): void {
  db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
}

export function subscriptionCount(db: DB, personId: number): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE person_id = ?").get(personId) as { n: number }).n;
}

export type PushSender = (db: DB, person: Person, payload: PushPayload) => Promise<number>;

/** Send to every device this person turned notifications on for. Returns how many devices got it. */
export const sendPush: PushSender = async (db, person, payload) => {
  const subs = db.prepare("SELECT endpoint, keys_json FROM push_subscriptions WHERE person_id = ?").all(person.id) as Array<{
    endpoint: string;
    keys_json: string;
  }>;
  if (subs.length === 0) return 0;
  setup(db);
  let delivered = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: JSON.parse(sub.keys_json) }, JSON.stringify(payload), { TTL: 86_400 });
      delivered++;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) removeSubscription(db, sub.endpoint); // the device turned notifications off
      else console.error(`Push to ${person.name} failed:`, err);
    }
  }
  return delivered;
};
