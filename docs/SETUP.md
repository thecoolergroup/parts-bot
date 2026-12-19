# Setup guide

You need five things: a place to run the app, Claude, a texting number, QuickBooks access, and (optionally) voice-note transcription. Do steps 1–3 first: Twilio texting registration can take a week or two, so start it early.

Technicians don't need any account: they just text the bot's number.

## 1. Anthropic API (Claude)

1. Create an account at **platform.claude.com** (separate from a claude.ai chat subscription) and add a payment method.
2. Create an API key. This becomes `ANTHROPIC_API_KEY`.
3. Optional: set a monthly spend limit in the console.

The bot uses `claude-opus-5-5` at `medium` effort. To lower cost, set `CLAUDE_MODEL=claude-sonnet-5-5`.

## 2. Twilio (the texting number)

1. Create a Twilio account and buy a local (954/305) phone number with SMS and MMS.
2. **Register for business texting.** US carriers block texts from unregistered business numbers. In the Twilio console, complete **A2P 10DLC** registration (your business "brand" plus a "campaign"; describe it as *internal notifications to employees about parts requests*). Approval usually takes days, sometimes a couple of weeks. A toll-free number with toll-free verification is the alternative.
3. Values for the environment: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` (like `+19545551234`).
4. After deploying (step 5), open the number's settings and set **A message comes in** to Webhook, `https://YOUR-APP-ADDRESS/twilio/sms`, HTTP POST.

## 3. QuickBooks (read-only use)

The bot reads invoices and sales receipts to find installs and repair warranties. It never creates or changes anything in QuickBooks: the code only sends read requests.

1. Sign in at **developer.intuit.com** with a QuickBooks admin login, and create an app for **QuickBooks Online and Payments** with the **Accounting** scope.
2. Under the app's **Production** settings, complete Intuit's app questions (a private app for your own company is fine), then copy the production **Client ID** and **Client Secret** into `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`.
3. Add this **Redirect URI**: `https://YOUR-APP-ADDRESS/admin/quickbooks/callback`.
4. After deploying, log in to the admin website, open **Settings**, and click **Connect QuickBooks**. Choose your company and allow access. The first read starts right away; after that it runs every night at 2 am.
5. Check **Records** on the admin website: you should see your system installs (about 500 since 2020).

Intuit's access scope allows both reading and writing; there is no read-only option. The app's code only reads.

## 4. Deepgram (voice notes), optional

Without it, voice notes get a reply asking the technician to use the microphone on their keyboard instead, which works fine.

1. Create an account at **deepgram.com** and create an API key.
2. Set `DEEPGRAM_API_KEY`.

## 5. Deploy

Any host that runs a Docker container with a **persistent disk** works (for example Render, Railway or Fly.io). On Render:

1. Push this code to a private GitHub repository.
2. In Render, create a **Web Service** from the repository. It finds the `Dockerfile`.
3. Add a **Disk** mounted at `/app/data` (1 GB is plenty to start). This keeps the database and photos.
4. Add the environment variables from `.env.example`:
   - `PUBLIC_BASE_URL`: the service's https address, e.g. `https://parts-bot.onrender.com`
   - `SESSION_SECRET`: a long random string
   - `BOOTSTRAP_ADMIN_NAME` / `BOOTSTRAP_ADMIN_PHONE`: the first admin (gets Approver switched on)
   - the Anthropic, Twilio, QuickBooks and Deepgram values from steps 1–4
5. Deploy, then open `https://YOUR-APP-ADDRESS/health`: it should say `{"ok":true}`.

Use a plan that stays running all the time: the app sends approval reminders and runs the nightly QuickBooks read.

## 6. First run

1. Go to `https://YOUR-APP-ADDRESS/login`, enter the first admin's mobile number, and type in the texted code.
2. **Settings → People:** add your 5 technicians (Technician checked) and the other 3 admins (Admin checked). Switch **Approver** on for whoever should approve.
3. **Settings → Supply houses:** check the brand mappings (especially which house handles Rheem/Ruud warranty claims) and add phone numbers.
4. Connect QuickBooks (step 3.4).
5. Have one technician text the bot a test request, and approve it by replying `YES` and the number.

## Approval switches

- One or more approvers on: requests go to them, and the first answer counts.
- All approvers off: technicians get the recommendation straight away. Requests are still logged on the website.
- If approvers are switched off while a request is waiting, the technician is sent the recommendation at the next reminder.

## Costs to expect

- Claude: pay per use; with about 20–30 requests a day, roughly $50–150 a month (less on `claude-sonnet-5-5`).
- Twilio: a phone number plus a small amount per text and photo, and a one-time and monthly fee for the A2P registration.
- Deepgram: a fraction of a cent per voice note.
- Hosting: a small always-on server plus a disk.

Check each provider's current pricing.
