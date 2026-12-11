# Minyan RSVP

A small Firebase website for getting a minyan together over WhatsApp.

- **Admin dashboard** (Google sign-in, admins only): live count of who's coming, who said no and who hasn't replied. You can also manage the member list, see the message log and change settings.
- **WhatsApp invitations.** Every evening before a minyan day, each member gets *"Are you coming tomorrow?"*. They answer by **replying YES / NO** (or "sim" / "não", 👍, 1 / 2…) or by tapping their personal ✅ / ❌ link. Messages are sent with either:
  - **[Evolution API](https://github.com/evolution-foundation/evolution-api)** (recommended): from your own WhatsApp number, on a small server you run. Members don't set anything up, and replies are read automatically.
  - **[CallMeBot](https://www.callmebot.com/blog/free-api-whatsapp-messages/)**: free, but every member must activate it once, and replies can't be read (links only).
- **Automatic "only 1 missing!" alert.** When the count reaches 9/10 (configurable), everyone who hasn't confirmed gets an urgent message. When it reaches 10/10, everyone coming gets "We have a minyan!".
- **Shabbat guard.** No automatic messages from Friday afternoon until Saturday night. Anything due in that window goes out after Shabbat. There's also a pause switch for Yom Tov.
- **Self sign-up page** (`/join`). Members enter their name, number and CallMeBot key. The site checks the key by sending them a WhatsApp, and you approve them in the dashboard.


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
  lib/callmebot.js CallMeBot WhatsApp client
  lib/evolution.js Evolution API client (send, connect/QR, parse replies)
firestore.rules    Admin-only database access
evolution/         docker-compose + .env for your own Evolution API server
```

## Setup (about 15 minutes)

1. **Create a Firebase project** at <https://console.firebase.google.com>.
   Switch it to the **Blaze (pay as you go)** plan. Cloud Functions and outgoing calls to CallMeBot need it. A single minyan's usage stays inside the free allowance.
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

### Connecting the official WhatsApp Business API (Meta)

Messages come from a verified business number, and members tap **Sim / Não** buttons.

1. In Meta for Developers, open your app → **WhatsApp → API Setup**. Copy the **Phone number ID**.
2. Create a **permanent token**: Business Settings → Users → **System users** → Add (Admin) → *Generate new token* for your app with `whatsapp_business_messaging` and `whatsapp_business_management`. (The token on API Setup expires after 24 hours.)
3. Dashboard → **Settings → WhatsApp**: choose *WhatsApp Business API*, paste the ID and token, click **Save & check**.
4. Copy the **Callback URL** and **Verify token** shown there into Meta → WhatsApp → **Configuration → Webhook** → *Verify and save*, then subscribe to **messages**.
5. Create the templates listed under *How to create the templates* in Settings (WhatsApp Manager → Message templates), category **Utility**, in the language you chose. The `{{n}}` order is fixed:
   - `minyan_convite`: {{1}} name, {{2}} date, {{3}} time, {{4}} shul + quick-reply buttons *Sim, eu vou* / *Não posso*
   - `minyan_alerta`: {{1}} name, {{2}} missing, {{3}} date, {{4}} time, {{5}} shul + the same buttons
   - optional `minyan_completo`: {{1}} name, {{2}} date, {{3}} time, {{4}} shul
   - optional `minyan_boas_vindas`: {{1}} name, {{2}} shul

Meta charges per template message (Utility, Brazil: roughly US$0.01 each, check Meta's current price list). Replies to members within 24 hours are free.

### Connecting WhatsApp with Evolution API

Evolution links a WhatsApp number the same way WhatsApp Web does (by scanning a QR code) and sends messages from it.

**Use a separate number** (a cheap prepaid SIM in a spare phone), not your personal one. Evolution isn't an official WhatsApp product, so there is a small risk of the number being blocked. Sending a few dozen messages a day to people who know you is low-risk.

1. **Get a small Linux server with Docker** (1 GB RAM is enough), e.g. a Hostinger VPS, or Oracle Cloud's "Always Free" tier.
2. **Point a domain at it**, e.g. add a DNS `A` record `whatsapp.yourdomain.com` → the server's IP. Open ports 80 and 443.
3. On the server, copy the [`evolution/`](evolution) folder from this repo, then:
   ```bash
   cd evolution && cp .env.example .env
   ```
   Edit `.env` and change `DOMAIN`, `POSTGRES_PASSWORD` and `AUTHENTICATION_API_KEY` (long random values). Then:
   ```bash
   docker compose up -d
   ```
   After a minute, `https://whatsapp.yourdomain.com` should answer with a JSON welcome message.
4. In the dashboard, open **Settings → WhatsApp**:
   - Send messages with: **Evolution API**
   - Server address: `https://whatsapp.yourdomain.com`
   - API key: the `AUTHENTICATION_API_KEY` from `.env`
   - Click **Save & connect**. A QR code appears.
5. On the minyan phone, open WhatsApp → **Settings → Linked devices → Link a device**, and scan it. The badge turns green: **Connected**.
6. Add a member (yourself) and press 💬 to send a test message. Then reply "sim" to an invitation to check that answers come back.

Keep the phone switched on and connected to the internet now and then, so WhatsApp keeps the link active. If it ever disconnects, the overview shows a red badge. Click **Save & connect** again and rescan.

### Adding members (CallMeBot only)

Each person activates CallMeBot once (it's free):

1. Save the CallMeBot WhatsApp number in their contacts. The current number is on callmebot.com; at the time of writing it's +34 644 66 32 62.
2. Send it: `I allow callmebot to send me messages`
3. They get back an **API key**.

Then either add them in **Members → Add member**, or send them the sign-up link (**Members → Copy sign-up link**) and approve them when they show up.
Use the 💬 button to send a test message.

## How it works

| When | What happens |
|---|---|
| Every 10 min (`tick`) | If tomorrow is a minyan day and the invite time has passed, send invitations to everyone who hasn't answered yet (once). Also catches up on alerts held back during Shabbat. |
| Someone replies YES/NO on WhatsApp (Evolution) | `/api/evolution` webhook records the answer for the next open minyan (tomorrow's once invites went out, otherwise today's), and replies "✅ confirmed". Other messages are ignored, so normal chats still reach a human. |
| Someone taps Yes/No (or an admin sets it) | `onResponseWrite` recounts. At *N missing* it sends the alert to everyone not confirmed (once per day). At *full* it sends "We have a minyan!" to everyone coming (once). |
| Dashboard buttons | **Send invitations**: to everyone who hasn't replied. **Send "need more" alert**: manually, any time. |

Messages are editable in Settings, with placeholders like `{name}`, `{date}`, `{time}`, `{missing}`, `{yesLink}`.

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

- CallMeBot is a free, best-effort service with rate limits, and its number sometimes changes. Failed messages appear in the **Messages** tab with the error. For a larger community, the official WhatsApp Business Cloud API would be the upgrade path. Only `functions/lib/callmebot.js` would need to change.
- The Shabbat guard uses fixed times (default Fri 17:00 to Sat 21:00), not the actual zmanim. Adjust them seasonally in Settings, and use **Pause** for Yom Tov.
- The functions region is `southamerica-east1`. If you change it, update `REGION` in `functions/index.js`, `public/js/app.js` and the rewrite in `firebase.json`.
