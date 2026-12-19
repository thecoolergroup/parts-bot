# Parts Bot

A text-message assistant for AC technicians. A technician texts the bot's number (words, photos of the data plate, or voice notes) saying what part they need. The bot:

1. **Works out the part and the unit.** Claude reads the photos and messages, looks the job up in our records, and asks short follow-up questions if something is missing.
2. **Checks warranty from our own records.** Every night it reads QuickBooks for system installs (the "Installation" item, with the 10-year parts / 1-year labor terms on the invoice) and repairs with a stated warranty ("1 Year Warranty on the freon lines"). If we installed the unit, it says whether parts and labor are covered and until when. If we didn't, it estimates the unit's age from the serial number.
3. **Recommends where to get it.** Warranty parts go to the brand's distributor (Trane Supply, Carrier, Lennox, Goodman, Gemaire). Other parts get a short list of supply houses by brand and part type. *Price, stock and distance checks are a later step.*
4. **Gets approval.** Admins with the **Approver** switch on get a text and a link. The first approval counts, and the technician is texted right away. If every approver is switched off, the technician gets the recommendation directly.

The bot never orders anything, and only ever **reads** QuickBooks. It only answers phone numbers an admin has added; texts from anyone else get no reply.

Supply houses can be marked **call to confirm stock** (technicians are told to call ahead; automatic calls come later), and can hold an encrypted **website login** and use a **verification mailbox** (Gmail or Outlook) or the bot's own number for sign-in codes. Those are groundwork for the price and stock lookups in a later step.

## What technicians do

Text the bot's number, for example:

> Need a condenser fan motor at the Sample job on Palm Ave *(photo of data plate)*

They get back something like:

> Request #14 sent to the office for approval. I'll text you when it's approved.
> Part: Condenser fan motor 1/4 HP 825 RPM 208-230V
> Unit: Trane model 4TTR4042L1000AA SN 2610356R2F
> Parts: COVERED. Installed by us 03/09/2026 (invoice 67522), 10-yr parts
> Labor: COVERED until 03/09/2027. Don't bill labor.
> Get it: Trane Supply (warranty claim, bring model & serial)

Other texts: **HELP**, **CANCEL** (start over), **CANCEL 14** (cancel request #14).

## What admins do

- **Approve by text:** reply `YES 14`, or `NO 14 use the one on the truck`.
- **Or tap the link** in the text to see the photos and approve or deny.
- **Admin website** (log in with a code texted to your phone): request history, the **Approver** switches, technicians, supply houses, the QuickBooks connection, and a search of the install records the bot sees.

If nobody answers within 15 minutes, approvers get a reminder (up to 3 times) and the technician is told it's still waiting.

## Setup

See [docs/SETUP.md](docs/SETUP.md) for the accounts to create and how to deploy.

## Development

```bash
npm install
npm test                 # tests, no accounts needed
npm run dev              # local server; texts are printed instead of sent
npm run simulate -- "+19545550101" "Need a 45/5 cap for the Sample job"   # needs ANTHROPIC_API_KEY
```

Code map:

| File | What it does |
|---|---|
| `src/agent.ts` | Claude conversation: reads photos/texts, looks up jobs, submits a structured request |
| `src/warranty.ts` | Warranty rules, serial number date decoding, supply house suggestions |
| `src/requests.ts` | Creates requests, approval routing, decisions, reminders |
| `src/inbound.ts` | Handles incoming texts (technicians and admin YES/NO replies) |
| `src/quickbooks/` | QuickBooks connection and the nightly read of invoices |
| `src/web/` | Admin website, approval links, Twilio webhook |
| `src/transcribe.ts` | Voice notes to text (Deepgram) |
| `src/secrets.ts`, `src/supplyLogins.ts` | Encrypted storage of supply house website logins |
| `src/verification.ts` | Sign-in codes from texts and the Gmail/Outlook verification mailbox |
