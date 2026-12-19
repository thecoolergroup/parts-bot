// Sends notifications to people's phones. The web app also shows everything on screen,
// so a notification is only a nudge to open it.

import type { DB, Person } from "./db.js";
import { type PushPayload, sendPush } from "./push.js";

export interface Notifier {
  notify(person: Person, payload: PushPayload): Promise<void>;
}

export function pushNotifier(db: DB): Notifier {
  return {
    async notify(person, payload) {
      try {
        await sendPush(db, person, payload);
      } catch (err) {
        console.error("Notification failed:", err);
      }
    },
  };
}
