# Minyan RSVP

A small Firebase website for getting a minyan together over WhatsApp.

- **Admin dashboard** (Google sign-in, admins only): live count of who's coming, who said no and who hasn't replied. You can also manage the member list, see the message log and change settings.
- **WhatsApp invitations** via [CallMeBot](https://www.callmebot.com/blog/free-api-whatsapp-messages/). Every evening before a minyan day, each member gets *"Are you coming tomorrow?"* with a personal ✅ Yes / ❌ No link. One tap records the answer.
- **Automatic "only 1 missing!" alert.** When the count reaches 9/10 (configurable), everyone who hasn't confirmed gets an urgent message. When it reaches 10/10, everyone coming gets "We have a minyan!".
- **Shabbat guard.** No automatic messages from Friday afternoon until Saturday night. Anything due in that window goes out after Shabbat. There's also a pause switch for Yom Tov.
- **Self sign-up page** (`/join`). Members enter their name, number and CallMeBot key. The site checks the key by sending them a WhatsApp, and you approve them in the dashboard.

> **Why links and not replying "yes" in WhatsApp?** CallMeBot can only *send* messages; it can't read replies.
> The personal links make answering a single tap.

## Project layout

```
public/            Website (Firebase Hosting, no build step)
  index.html       Admin dashboard
  r.html           RSVP page that the WhatsApp links open
  join.html        Self sign-up page
  js/ css/
functions/         Cloud Functions (Node 20)
  index.js         Scheduler, Firestore trigger, admin actions, public /api
  lib/util.js      Date / Shabbat / alert logic (unit tested)
  lib/callmebot.js CallMeBot WhatsApp client
firestore.rules    Admin-only database access
```

## Setup (about 15 minutes)

1. **Create a Firebase project** at <https://console.firebase.google.com>.
   Switch it to the **Blaze (pay as you go)** plan. Cloud Functions and outgoing calls to CallMeBot need it. A single minyan's usage stays inside the free allowance.
2. **Authentication** → Get started → Sign-in method → enable **Google**.
3. **Firestore Database** → Create database → production mode. Pick the location `southamerica-east1 (São Paulo)`.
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

### Adding members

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
