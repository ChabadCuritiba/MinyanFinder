# Minyan RSVP

A small Firebase website for getting a minyan together over WhatsApp.

- **Admin dashboard** (Google sign-in, admins only): live count of who's coming, who said no and who hasn't replied. You can also manage the member list, see the message log and change settings.
- **WhatsApp invitations** through the official **WhatsApp Business API** (Meta). Every evening before a minyan day, each member gets *"Are you coming tomorrow?"* with two buttons, **Sim, eu vou** / **Não posso**. Typed answers ("sim", "não", 👍 …) work too. The answer is recorded and the member gets a short confirmation.
- **Automatic "only 1 missing!" alert.** When the count reaches 9/10 (configurable), everyone who hasn't confirmed gets an urgent message. When it reaches 10/10, everyone coming gets "We have a minyan!".
- **Shabbat minyanim.** With Sat turned on, members get one message on Friday at 12:00 and answer Friday night (19:30), Shabbat morning (10:00), both, or neither. Both times are in Settings; the dashboard has a Morning / Night switch on Fridays.
- **Shabbat guard.** No automatic messages from Friday afternoon until Saturday night. Anything due in that window goes out after Shabbat. There's also a pause switch for Yom Tov.
- **Self sign-up page** (`/join`). Members enter their name and number, and you approve them in the dashboard.


## Project layout

```
public/            Website (Firebase Hosting, no build step)
  index.html       Admin dashboard
  r.html           RSVP page that the WhatsApp links open
  join.html        Self sign-up page
  js/ css/
functions/         Cloud Functions (Node 22)
  index.js         Scheduler, Firestore trigger, admin actions, public /api
  lib/util.js      Date / Shabbat / alert logic (unit tested)
  lib/cloud.js     WhatsApp Business API client (templates, status, webhook parsing)
firestore.rules    Admin-only database access
```

## Setup (about 15 minutes)

1. **Create a Firebase project** at <https://console.firebase.google.com>.
   Switch it to the **Blaze (pay as you go)** plan. Cloud Functions need it. A single minyan's usage stays inside the free allowance.
2. **Authentication** → Get started → Sign-in method → enable **Google**.
3. **Firestore Database** → Create database → production mode. Any location works; if it is not `nam5` (US), change the `region` of `onResponseWrite` in `functions/index.js` to match it.
4. Install the CLI and deploy:

   ```bash
   npm install -g firebase-tools
   ```
   ```bash
   firebase login
   ```
   ```bash
   firebase use --add
   ```
   (choose your project; this replaces the placeholder in `.firebaserc`)
   ```bash
   cd functions && npm install && cd ..
   ```
   ```bash
   firebase deploy
   ```

5. **Admins.** The owner account(s) in `OWNER_EMAILS` (`firestore.rules`, `public/js/app.js`, `functions/index.js`) always have access. To add an admin without the dashboard: In the Firebase console go to Firestore → *Start collection*.
   - Collection ID: `admins`
   - Document ID: your Google email in lower case, e.g. `rabbi@gmail.com`
   - Add any field, e.g. `role` = `owner`

   You can add more admins later from **Settings → Admins** in the dashboard.
6. Open `https://<your-project-id>.web.app`, sign in with Google and go to **Settings**. Set the minyan name, time, days and the time invitations go out.

### Connecting WhatsApp (official WhatsApp Business API)

1. In Meta for Developers, open your app → **WhatsApp → API Setup**, pick your business number under "From" and copy its **Phone number ID**.
2. Create a **permanent token**: Business Settings → Users → **System users** → Add (Admin) → assign your app and WhatsApp account → *Generate new token*, expiration **Never**, permissions `whatsapp_business_messaging` and `whatsapp_business_management`.
3. Store the token (it goes to Google Secret Manager, never into the code):
   ```bash
   firebase functions:secrets:set WHATSAPP_TOKEN
   ```
   Then run `firebase deploy`. It asks once for `WHATSAPP_PHONE_NUMBER_ID` and saves it in `functions/.env.<project-id>` (not committed).
4. Dashboard → **Settings → WhatsApp** → *Check connection* shows the **Callback URL** and **Verify token**. Paste them in Meta → WhatsApp → **Configuration → Webhook** → *Verify and save*, then subscribe to **messages**.
5. Nothing to do for the message templates: every 10 minutes the site creates any missing template in Meta (each name at most once, ever: a deleted or Marketing-classed template is not re-submitted, because many submissions and deletions can get the account restricted) (category **Utility**, in the message language) and notes when Meta approves it. Invitations and alerts wait until their template is approved, then go out by themselves. For reference, the `{{n}}` order is fixed:
   - `minyan_presenca`: {{1}} name, {{2}} date, {{3}} time, {{4}} shul + quick-reply buttons *Sim, eu vou* / *Não posso*
   - `minyan_shabat_convite`: {{1}} name, {{2}} Friday-night time, {{3}} Shabbat-morning time, {{4}} shul + four quick-reply buttons *Sexta à noite* / *Sábado de manhã* / *Os dois* / *Não posso*
   - `minyan_lembrete`: {{1}} name, {{2}} date, {{3}} time, {{4}} missing, {{5}} shul + the same buttons
   - optional `minyan_completo`: {{1}} name, {{2}} date, {{3}} time, {{4}} shul
   - optional `minyan_boas_vindas`: {{1}} name, {{2}} shul

To replace the token later: `firebase functions:secrets:set WHATSAPP_TOKEN`, then `firebase deploy --only functions`.

Meta charges per template message (Utility, Brazil: roughly US$0.01 each, check Meta's current price list). Confirmation replies within 24 hours are free.

## Organizations

Several shuls can use the site, all sending from the same WhatsApp number.

- **HQ** (`/hq`): only the super admin (`shuey@chabadcuritiba.com`, see `SUPER_ADMINS` in `functions/index.js`, `public/js/hq.js` and `firestore.rules`) can open it. Create organizations, set their owners, pause or delete them, see members and messages per organization, and check the WhatsApp number, templates and webhook.
- **Dashboard** (`/`): owners and admins sign in with Google and see only their organization. Owners add admins under Settings → Team. Someone in several organizations gets a switcher next to the logo.
- **Data**: `orgs/<id>` holds the name, `owners` and `admins` (lower-case emails); its members, events, logs and `settings/main` are underneath. Shared data (webhook secret, WhatsApp account id) stays in the top-level `settings/main`; template status in `system/templates`.
- **Sign-up link** per organization: `/join?o=<id>`. Buttons in WhatsApp carry the organization; a typed "sim/não" goes to the organization that invited that person most recently.
- **Moving from one organization**: the data from before organizations (top-level `members`, `events`, `logs`, `settings/main`, `admins`) is copied into `orgs/beit-chabad-curitiba` by the first 10-minute check after deploying (or the button in HQ). The originals are kept as a backup.

## How it works

| When | What happens |
|---|---|
| Every 10 min (`tick`) | If tomorrow is a minyan day and the invite time has passed, send invitations to everyone who hasn't answered yet (once). Also catches up on alerts held back during Shabbat. |
| Someone taps Sim/Não or types an answer | `/api/whatsapp` (Meta webhook) records it for that minyan and replies "✅ confirmed" once. Other messages are ignored, so normal chats still reach a human. |
| Someone taps Yes/No (or an admin sets it) | `onResponseWrite` recounts. At *N missing* it sends the alert to everyone not confirmed (once per day). At *full* it sends "We have a minyan!" to everyone coming (once). |
| Dashboard buttons | **Send invitations**: to everyone who hasn't replied. **Send "need more" alert**: manually, any time. |

The invitation and alert texts are the templates in WhatsApp Manager; the confirmation replies are editable in Settings.

**Data** (Firestore): `members/*`, `events/{YYYY-MM-DD}` with `responses/{memberId}`, `settings/main`, `admins/{email}`, `logs/*`.
Only admins can read or write the database. The public RSVP and sign-up pages go through the `/api` function, which checks each member's secret link token.

## Local development

```bash
firebase emulators:start
```

The dashboard connects to the emulators automatically when opened on `localhost`. Add an `admins/<email>` doc in the emulator UI first.

Unit tests for the scheduling and alert logic:

```bash
cd functions && npm test
```

## Notes and limits

- The Shabbat guard uses fixed times (default Fri 17:00 to Sat 21:00), not the actual zmanim. Adjust them seasonally in Settings, and use **Pause** for Yom Tov.
- The functions region is `southamerica-east1`. If you change it, update `REGION` in `functions/index.js`, `public/js/app.js` and the rewrite in `firebase.json`.
