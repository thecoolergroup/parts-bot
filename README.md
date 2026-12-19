# Parts Bot

A web app for AC technicians. On their phone, a technician opens the app, chats with the bot (words, photos of the data plate, or voice notes) about the part they need, then follows the request's progress. The bot:

1. **Works out the part and the unit.** Claude reads the photos and messages, looks the job up in our records, asks short follow-up questions if something is missing, and lists alternatives (brand OEM part vs. universal) for comparison.
2. **Checks warranty from our own records.** Every night it reads QuickBooks for system installs (the "Installation" item, with the 10-year parts / 1-year labor terms on the invoice) and repairs with a stated warranty ("1 Year Warranty on the freon lines"). If we installed the unit, it says whether parts and labor are covered and until when. If we didn't, it estimates the unit's age from the serial number.
3. **Compares where to get it.** Warranty parts go to the brand's distributor (Trane Supply, Carrier, Lennox, Goodman, Gemaire). Other parts get a ranked list of supply houses by brand and part type. The comparison has columns for price, stock and drive time, which fill in when those lookups are added in a later step.
4. **Gets approval.** Admins with the **Approver** switch on get a phone notification that opens the request. The first approval counts, and the technician is notified right away. If every approver is switched off, the technician gets the recommendation directly.

The bot never orders anything, and only ever **reads** QuickBooks. Only people an admin has added can sign in.

Supply houses can be marked **call to confirm stock** (the technician sees the counter's number and is told to call ahead; automatic calls come later). They can also hold an encrypted **website login** and use a **verification mailbox** (Gmail or Outlook) for sign-in codes. These are groundwork for the price and stock lookups in a later step.

The earlier text-message version is archived on the `archive/sms-version` branch (tag `sms-version-v1`).

## What technicians see

- **Home:** a big "Request a part" button and their requests with live status (waiting, approved by whom, not approved).
- **Chat:** they type, dictate, attach photos, or (with Deepgram set up) record a voice note. Photos are shrunk on the phone before upload, so they send quickly on a weak signal. When the bot has what it needs, it submits the request and shows a link to it.
- **Request page:** a progress timeline, with the approver's name, time and note once it's decided. It also shows where to get the part (best option first, plus "call to confirm stock" with a tap-to-call number), the parts being compared, the warranty result, and a Cancel button while it's waiting.

## What admins see

- **Requests:** every request with warranty, best supplier and status. Each request has Approve / Deny with an optional note for the technician.
- **Settings:** people (with the **Approver** switches, sign-in links, and whether each person has notifications on), supply houses, the QuickBooks connection and the verification mailbox.
- **Records:** a search of the install records the bot sees.

If nobody answers within 15 minutes, approvers get a reminder notification (up to 3 times).

## Signing in

There are no passwords. An admin taps **Sign-in link** next to a person in Settings and the person scans the QR code with their phone (or opens the link). A link works once and for 7 days, and the phone stays signed in. Turning a person's Active box off signs them out everywhere.

When the app first starts, it prints a sign-in link for the first admin in the server log. To make a link from the server at any time: `npm run signin-link -- 954-555-0100`.

## Notifications

Notifications use standard web push, so no texting service is needed. Each person taps **Turn on notifications** in the app once per phone. On iPhone (iOS 16.4 or later), first add the app to the Home Screen (Share → Add to Home Screen) and open it from there. Settings warns when an approver hasn't turned notifications on.

## Setup

See [docs/SETUP.md](docs/SETUP.md) for the accounts to create and how to deploy.

## Development

```bash
npm install
npm test                 # tests, no accounts needed
npm run dev              # local server; the first admin's sign-in link is printed in the log
```

Code map:

| File | What it does |
|---|---|
| `src/agent.ts` | Claude conversation: reads photos/messages, looks up jobs, submits a structured request with part alternatives |
| `src/chat.ts` | The technician's chat: conversations, photos, voice notes, handing off to the request |
| `src/warranty.ts` | Warranty rules, serial number date decoding, supply house ranking |
| `src/requests.ts` | Creates requests, supplier options, approval routing, decisions, reminders |
| `src/push.ts`, `src/notify.ts` | Phone notifications (web push) |
| `src/quickbooks/` | QuickBooks connection and the nightly read of invoices |
| `src/web/` | The web app: `tech.ts` (technician), `admin.ts` (office), `auth.ts` (sign-in links), `layout.ts` (shared views) |
| `src/transcribe.ts` | Voice notes to text (Deepgram) |
| `src/secrets.ts`, `src/supplyLogins.ts` | Encrypted storage of supply house website logins |
| `src/verification.ts` | Sign-in codes from the Gmail/Outlook verification mailbox |
