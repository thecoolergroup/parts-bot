# Setup guide

You need: a place to run the app (with an https address), Claude, QuickBooks access, an encryption key for stored logins, and optionally voice-note transcription and a verification mailbox.

Technicians don't need any account: an admin signs their phone in with a one-time link or QR code.

## 1. Anthropic API (Claude)

1. Create an account at **platform.claude.com** (separate from a claude.ai chat subscription) and add a payment method.
2. Create an API key. This becomes `ANTHROPIC_API_KEY`.
3. Optional: set a monthly spend limit in the console.

The bot uses `claude-opus-5-5` at `medium` effort. To lower cost, set `CLAUDE_MODEL=claude-sonnet-5-5`.

## 2. Notifications (nothing to sign up for)

Phone notifications use web push, built into browsers, so no texting service is needed. The app creates its own keys the first time it starts and keeps them in the database. To set them yourself instead, run `npx web-push generate-vapid-keys` and set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Changing the keys later means everyone has to turn notifications on again.

The app must be served over **https** for notifications and the iPhone Home Screen app to work. The hosts in step 6 give you https automatically.

## 3. QuickBooks (read-only use)

The bot reads invoices and sales receipts to find installs and repair warranties. It never creates or changes anything in QuickBooks: the code only sends read requests.

1. Sign in at **developer.intuit.com** with a QuickBooks admin login, and create an app for **QuickBooks Online and Payments** with the **Accounting** scope.
2. Under the app's **Production** settings, complete Intuit's app questions (a private app for your own company is fine), then copy the production **Client ID** and **Client Secret** into `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`.
3. Add this **Redirect URI**: `https://YOUR-APP-ADDRESS/admin/quickbooks/callback`.
4. After deploying, sign in, open **Settings**, and click **Connect QuickBooks**. Choose your company and allow access. The first read starts right away; after that it runs every night at 2 am.
5. Check **Records**: you should see your system installs (about 500 since 2020).

Intuit's access scope allows both reading and writing; there is no read-only option. The app's code only reads.

## 4. Deepgram (voice notes), optional

Without it, the chat has no record button and technicians use the microphone on their phone keyboard to dictate, which works fine.

1. Create an account at **deepgram.com** and create an API key.
2. Set `DEEPGRAM_API_KEY`.

## 5. Stored logins and the verification mailbox

**Encryption key.** Supply house website logins and the mailbox password are stored encrypted. Generate a key with `openssl rand -hex 32` and set it as `CREDENTIALS_KEY`. Keep a copy in your password manager: if the key is lost, the saved logins have to be entered again. Logins are never shown again after saving, never written to the activity log, and never sent to the AI.

**Supply house websites.** Open **Settings → Supply houses → (name)** to set:
- **Call to confirm stock**: technicians are told to call ahead (with the counter's number), and later the bot will make that call itself.
- **Website address, username and password**: used by the price and stock lookups in a later step. Check each supplier's website terms, or ask your rep, before automated sign-in is turned on.

**Sign-in codes.** If a supplier website sends a one-time code at sign-in, have it emailed to a verification mailbox. Create a mailbox just for this, for example a new Gmail account, and use it as the login email on the supplier websites. Don't connect anyone's main inbox. The bot only reads mail from the last few minutes, only from the supply house website domains, and keeps only the code.

Connecting the mailbox (Settings → Verification mailbox):
- **Gmail:** turn on 2-Step Verification for the account, create an **app password** (Google Account → Security → App passwords), and enter the address and app password.
- **Outlook / Microsoft 365:** in the Microsoft Entra admin center (or Azure portal), register an app with the redirect URI `https://YOUR-APP-ADDRESS/admin/mailbox/outlook/callback`, add the delegated Microsoft Graph permissions `Mail.Read`, `User.Read` and `offline_access`, and create a client secret. Set `MS_CLIENT_ID`, `MS_CLIENT_SECRET` and `MS_TENANT` (use `common` for an Outlook.com mailbox). Then click **Connect Outlook** and sign in as the mailbox.

## 6. Deploy

The repository includes a Render blueprint (`render.yaml`), so Render sets most things up itself. Any other host that runs a Docker container with a persistent disk works too; use `.env.example` for the settings.

1. Sign up at **render.com** with your GitHub account, and allow Render to see the `parts-bot` repository.
2. **New → Blueprint**, pick `parts-bot`, and click through. Render asks for:
   - `COMPANY_NAME`: shown in the app's title, e.g. `Fleming Brothers`
   - `BOOTSTRAP_ADMIN_NAME` / `BOOTSTRAP_ADMIN_PHONE`: you, the first admin (gets Approver switched on)
   - `ANTHROPIC_API_KEY` from step 1
   - `QBO_CLIENT_ID` / `QBO_CLIENT_SECRET` from step 3 (can be left empty and added later under **Environment**)
   - `DEEPGRAM_API_KEY` from step 4 (optional; leave empty to skip voice notes)
3. Render creates the service on the Starter plan with a 1 GB disk for the database and photos, and generates `SESSION_SECRET` and `CREDENTIALS_KEY`. Copy `CREDENTIALS_KEY` (service → **Environment**) into your password manager.
4. When the deploy finishes, open the service's address plus `/health`: it should say `{"ok":true}`. The app finds its own address on Render; on another host, set `PUBLIC_BASE_URL`.

Changing a setting later: service → **Environment** → edit → **Save, rebuild and deploy**. Pushing to `main` on GitHub redeploys automatically.

## 7. First run

1. Open the service's **Logs** in Render: on first start the app prints a sign-in link for the first admin. Open it on your phone and tap **Sign in**. (Lost it? Run `npm run signin-link -- <your mobile number>` in the host's shell.) On iPhone, add the app to the Home Screen, open it from there, and tap **Turn on notifications**.
2. **Settings → People:** add your 5 technicians and the other 3 admins, one at a time or several at once by pasting lines like `Mike Rivera, 954-555-0101` (add `, admin` for admins). Switch **Approver** on for whoever should approve. Then tap **Sign-in link** for each person and let them scan the QR code with their phone. **Only people on this list can sign in**, and switching someone's Active box off signs them out everywhere. Make sure every approver turns on notifications: Settings warns about any who haven't.
3. **Settings → Supply houses:** check the brand mappings (especially which house handles Rheem/Ruud warranty claims), add counter phone numbers, tick **Call to confirm stock** where needed, and save website logins.
4. Connect QuickBooks (step 3.4).
5. Have one technician make a test request in the app, and approve it from the notification (or **Requests** in the app).

## Approval switches

- One or more approvers on: requests go to them, and the first answer counts.
- All approvers off: technicians get the recommendation straight away. Requests are still logged on the website.
- If approvers are switched off while a request is waiting, it's released to the technician at the next reminder.

## Costs to expect

- Claude: pay per use; with about 20–30 requests a day, roughly $50–150 a month (less on `claude-sonnet-5-5`).
- Notifications: free.
- Deepgram: a fraction of a cent per voice note.
- Hosting: a small always-on server plus a disk.

Check each provider's current pricing.

## Website price checks

When a technician submits a request, the bot signs in to each suggested supply house's website
(with the login saved on that supply house's page), searches for the part, and reads your account
price and the stock at your branch. Results appear on the request page and in the tech's chat.

- **Server size:** the checks run a headless Chrome on the server. Use Render's **Standard** plan
  (2 GB memory) or larger. Starter (512 MB) is not enough.
- **How many at once:** `BROWSER_CONCURRENCY` (default 3). Extra checks wait in line. Two checks never
  run on the same supply house at once, since they share one login.
- **Test a site:** Settings → Supply houses → a house → *Test this website*, or *Test all websites*
  on the Settings page. Each check shows every step with a screenshot.
- **Daily check:** Settings → Website price checks → Daily check. Admins get a notification if a
  site stops working.
- **Safety:** the AI never sees saved passwords (code types them, only on the supplier's own site),
  can't leave the supplier's site, and is blocked from clicking anything like "Place order" or
  "Checkout". Page text is treated as data, not instructions.
- **Sign-in codes:** emailed codes are read from the verification mailbox. Texted codes and
  CAPTCHAs can't be handled; the check reports that.

## Drive times

Each request shows how long it takes to drive from where the tech's phone was to each suggested
branch, and tags the closest one.

- The tech's phone shares its location when they send a chat message (they tap Allow once).
- Each branch is found on the map from its **Branch** text, or from **Street address for drive
  times** on the supply house page if you fill it in. Saving the page shows where it was found.
- Without a key, the free OpenStreetMap services are used (Nominatim for addresses, the OSRM
  demo server for driving). They have no live traffic and no uptime promise, and ask for light use.
- For live traffic, create a Google Maps Platform key with the **Geocoding API** and **Routes API**
  turned on, and set `GOOGLE_MAPS_API_KEY` in Render. Google charges per lookup above its free
  allowance.
