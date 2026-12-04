const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const crypto = require("crypto");

const U = require("./lib/util");
const { sendWhatsApp, sleep } = require("./lib/callmebot");

// São Paulo region: closest to Curitiba. Must match REGION in public/js/app.js and firebase.json.
const REGION = "southamerica-east1";
setGlobalOptions({ region: REGION, maxInstances: 5 });

initializeApp();
const db = getFirestore();

const projectId = process.env.GCLOUD_PROJECT ||
  JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId;

// ───────────────────────── helpers ─────────────────────────

async function getSettings() {
  const snap = await db.doc("settings/main").get();
  return U.withDefaults(snap.exists ? snap.data() : {});
}

function baseUrl(s) {
  return (s.appUrl || `https://${projectId}.web.app`).replace(/\/+$/, "");
}

const newToken = () => crypto.randomBytes(12).toString("base64url");
const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";

async function ensureEvent(date, s) {
  const ref = db.doc(`events/${date}`);
  try {
    await ref.create({
      date,
      minyanTime: s.minyanTime,
      required: s.required,
      yes: 0,
      no: 0,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    if (err.code !== 6) throw err; // 6 = ALREADY_EXISTS
  }
  return ref;
}

/** Atomically mark `field` on the event as done. Returns false if someone already did. */
async function claim(ref, field) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.get(field)) return false;
    tx.set(ref, { [field]: Timestamp.now() }, { merge: true });
    return true;
  });
}

async function activeMembers() {
  const snap = await db.collection("members").where("active", "==", true).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function responsesFor(date) {
  const snap = await db.collection(`events/${date}/responses`).get();
  const map = {};
  snap.forEach((d) => (map[d.id] = d.data().status));
  return map;
}

/** Send `template` to each member, log every attempt. */
async function sendBatch(type, date, members, template, s) {
  const evSnap = await db.doc(`events/${date}`).get();
  const ev = evSnap.exists ? evSnap.data() : {};
  const required = ev.required || s.required;
  const yes = ev.yes || 0;
  const base = baseUrl(s);
  let sent = 0;
  let failed = 0;

  for (const m of members) {
    if (!m.token) {
      m.token = newToken();
      await db.doc(`members/${m.id}`).update({ token: m.token });
    }
    const link = `${base}/r.html?e=${date}&t=${m.token}`;
    const text = U.fillTemplate(template, {
      name: firstName(m.name),
      fullName: m.name,
      minyan: s.minyanName,
      date: U.formatDate(date, s.locale),
      time: ev.minyanTime || s.minyanTime,
      yes,
      required,
      missing: Math.max(0, required - yes),
      link,
      yesLink: `${link}&a=yes`,
      noLink: `${link}&a=no`,
    });
    const r = await sendWhatsApp(m.phone, m.apikey, text);
    r.ok ? sent++ : failed++;
    await db.collection("logs").add({
      at: FieldValue.serverTimestamp(),
      type,
      date,
      memberId: m.id,
      name: m.name || "",
      ok: r.ok,
      error: r.error || null,
    });
    await sleep(350); // be gentle with CallMeBot
  }
  logger.info(`${type} for ${date}: ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

async function sendInvites(date, s) {
  await ensureEvent(date, s);
  const [members, responses] = await Promise.all([activeMembers(), responsesFor(date)]);
  const targets = members.filter((m) => !responses[m.id]);
  const result = await sendBatch("invite", date, targets, s.inviteTemplate, s);
  await db.doc(`events/${date}`).set(
    { invitesSentAt: Timestamp.now(), invitesSent: FieldValue.increment(result.sent) },
    { merge: true },
  );
  return result;
}

async function sendReminder(date, s) {
  await ensureEvent(date, s);
  const [members, responses] = await Promise.all([activeMembers(), responsesFor(date)]);
  const targets = members.filter((m) => {
    const st = responses[m.id];
    if (st === "yes") return false;
    if (st === "no") return !!s.reminderIncludeNo;
    return true;
  });
  return sendBatch("reminder", date, targets, s.reminderTemplate, s);
}

async function sendComplete(date, s) {
  const [members, responses] = await Promise.all([activeMembers(), responsesFor(date)]);
  const targets = members.filter((m) => responses[m.id] === "yes");
  return sendBatch("complete", date, targets, s.completeTemplate, s);
}

/** Send the "only N missing" alert and the "minyan complete" message when due. */
async function runAutoMessages(date, s, now) {
  if (s.paused || U.isShabbatQuiet(now, s)) return;
  const ref = db.doc(`events/${date}`);
  const snap = await ref.get();
  if (!snap.exists) return;
  const ev = snap.data();
  if (U.isPast(date, ev.minyanTime || s.minyanTime, now)) return;

  const due = U.dueAutoMessages(ev, s);
  if (due.complete && (await claim(ref, "completeSentAt"))) await sendComplete(date, s);
  if (due.reminder && (await claim(ref, "reminderSentAt"))) await sendReminder(date, s);
}

// Always admins, even without a document in /admins (keep in sync with firestore.rules and public/js/app.js).
const OWNER_EMAILS = ["shuey@chabadcuritiba.com"];

async function requireAdmin(req) {
  const t = req.auth && req.auth.token;
  if (!t || !t.email || !t.email_verified) {
    throw new HttpsError("unauthenticated", "Sign in first.");
  }
  if (OWNER_EMAILS.includes(t.email.toLowerCase())) return;
  const snap = await db.doc(`admins/${t.email.toLowerCase()}`).get();
  if (!snap.exists) throw new HttpsError("permission-denied", "Not an admin.");
}

function requireDate(date) {
  if (!U.isValidDate(date)) throw new HttpsError("invalid-argument", "Invalid date.");
  return date;
}

// ───────────────────────── scheduled job ─────────────────────────

// Runs every 10 minutes: sends tomorrow's invitations once the invite time has
// passed, and catches up on alerts that were held back (e.g. during Shabbat).
exports.tick = onSchedule(
  { schedule: "every 10 minutes", timeZone: "America/Sao_Paulo", retryCount: 0, timeoutSeconds: 540 },
  async () => {
    const s = await getSettings();
    if (s.paused) return;
    const now = U.nowIn(s.timezone);
    const tomorrow = U.addDays(now.date, 1);
    const isFriday = U.weekdayOf(now.date) === 5;
    const inviteTime = isFriday && s.shabbatGuard ? s.fridayInviteTime : s.inviteTime;

    if (
      s.autoInvites &&
      s.minyanDays[U.weekdayOf(tomorrow)] &&
      now.time >= inviteTime &&
      !U.isShabbatQuiet(now, s)
    ) {
      const ref = await ensureEvent(tomorrow, s);
      // Skipped if an admin already sent them manually.
      if (await claim(ref, "invitesSentAt")) await sendInvites(tomorrow, s);
    }

    for (const d of [now.date, tomorrow]) await runAutoMessages(d, s, now);
  },
);

// ───────────────────────── Firestore trigger ─────────────────────────

// Every time someone answers (via link or set by an admin) recount and check alerts.
exports.onResponseWrite = onDocumentWritten(
  { document: "events/{date}/responses/{memberId}", timeoutSeconds: 540 },
  async (e) => {
  const date = e.params.date;
  if (!U.isValidDate(date)) return;
  const s = await getSettings();
  await ensureEvent(date, s);

  const snap = await db.collection(`events/${date}/responses`).get();
  let yes = 0;
  let no = 0;
  snap.forEach((d) => {
    const st = d.data().status;
    if (st === "yes") yes++;
    else if (st === "no") no++;
  });
  await db.doc(`events/${date}`).set({ yes, no, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await runAutoMessages(date, s, U.nowIn(s.timezone));
  },
);

// ───────────────────────── admin callables ─────────────────────────

exports.sendInvitesNow = onCall({ timeoutSeconds: 540 }, async (req) => {
  await requireAdmin(req);
  const date = requireDate(req.data && req.data.date);
  return sendInvites(date, await getSettings());
});

exports.sendAlertNow = onCall({ timeoutSeconds: 540 }, async (req) => {
  await requireAdmin(req);
  const date = requireDate(req.data && req.data.date);
  const s = await getSettings();
  const result = await sendReminder(date, s);
  await db.doc(`events/${date}`).set({ reminderSentAt: Timestamp.now() }, { merge: true });
  return result;
});

exports.sendTestMessage = onCall(async (req) => {
  await requireAdmin(req);
  const id = req.data && req.data.memberId;
  if (!id) throw new HttpsError("invalid-argument", "memberId required");
  const snap = await db.doc(`members/${id}`).get();
  if (!snap.exists) throw new HttpsError("not-found", "Member not found");
  const s = await getSettings();
  const m = snap.data();
  const text = U.fillTemplate(s.welcomeTemplate, { name: firstName(m.name), minyan: s.minyanName });
  const r = await sendWhatsApp(m.phone, m.apikey, text);
  await db.collection("logs").add({
    at: FieldValue.serverTimestamp(), type: "test", date: null,
    memberId: id, name: m.name || "", ok: r.ok, error: r.error || null,
  });
  return r;
});

// ───────────────────────── public HTTP API (/api/*) ─────────────────────────

async function memberByToken(token) {
  if (!token || typeof token !== "string" || token.length > 64) return null;
  const snap = await db.collection("members").where("token", "==", token).limit(1).get();
  return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
}

async function rsvpView(date, member, s, now) {
  const [evSnap, rSnap] = await Promise.all([
    db.doc(`events/${date}`).get(),
    db.doc(`events/${date}/responses/${member.id}`).get(),
  ]);
  const ev = evSnap.exists ? evSnap.data() : {};
  const time = ev.minyanTime || s.minyanTime;
  return {
    name: firstName(member.name),
    minyan: s.minyanName,
    date,
    dateLabel: U.formatDate(date, s.locale),
    time,
    status: rSnap.exists ? rSnap.data().status : null,
    yes: ev.yes || 0,
    required: ev.required || s.required,
    closed: U.isPast(date, time, now),
  };
}

async function handleRsvp(req, res) {
  const src = req.method === "POST" ? req.body || {} : req.query;
  const date = String(src.e || "");
  const token = String(src.t || "");
  const s = await getSettings();
  const now = U.nowIn(s.timezone);

  if (!U.isValidDate(date) || date < U.addDays(now.date, -1) || date > U.addDays(now.date, 14)) {
    return res.status(400).json({ error: "This link is no longer valid." });
  }
  const member = await memberByToken(token);
  if (!member) return res.status(404).json({ error: "We couldn't find you on the list." });

  if (req.method === "POST") {
    const answer = src.a;
    if (answer !== "yes" && answer !== "no") return res.status(400).json({ error: "Invalid answer." });
    const view = await rsvpView(date, member, s, now);
    if (view.closed) return res.status(409).json({ error: "This minyan already started.", ...view });
    await ensureEvent(date, s);
    await db.doc(`events/${date}/responses/${member.id}`).set({
      status: answer,
      name: member.name || "",
      via: "link",
      updatedAt: FieldValue.serverTimestamp(),
    });
    const after = await rsvpView(date, member, s, now);
    // The counter is updated by the trigger; reflect the change optimistically.
    const wasYes = view.status === "yes";
    after.yes = Math.max(0, after.yes + (answer === "yes" ? (wasYes ? 0 : 1) : (wasYes ? -1 : 0)));
    after.status = answer;
    return res.json(after);
  }
  return res.json(await rsvpView(date, member, s, now));
}

async function handleJoin(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const s = await getSettings();
  if (s.joinEnabled === false) return res.status(403).json({ error: "Sign-ups are closed." });

  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot
  const name = String(b.name || "").trim().replace(/\s+/g, " ");
  const phone = U.normalizePhone(b.phone);
  const apikey = String(b.apikey || "").trim();

  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: "Please enter your name." });
  if (phone.length < 9 || phone.length > 16) {
    return res.status(400).json({ error: "Enter your WhatsApp number with country code, e.g. +55 41 99999-9999." });
  }
  if (!/^[A-Za-z0-9]{3,20}$/.test(apikey)) return res.status(400).json({ error: "That API key doesn't look right." });

  const dup = await db.collection("members").where("phone", "==", phone).limit(1).get();
  if (!dup.empty) return res.status(409).json({ error: "This number is already on the list." });

  const text = U.fillTemplate(s.welcomeTemplate, { name: firstName(name), minyan: s.minyanName });
  const r = await sendWhatsApp(phone, apikey, text);
  if (!r.ok) {
    return res.status(400).json({
      error: "We couldn't send you a WhatsApp message. Please check your number and API key.",
    });
  }

  const approval = s.joinRequiresApproval !== false;
  await db.collection("members").add({
    name,
    phone,
    apikey,
    token: newToken(),
    active: !approval,
    pending: approval,
    source: "join",
    createdAt: FieldValue.serverTimestamp(),
  });
  return res.json({ ok: true, pending: approval });
}

exports.api = onRequest({ cors: false }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const path = req.path.replace(/^\/api/, "");
    if (path === "/rsvp") return await handleRsvp(req, res);
    if (path === "/join") return await handleJoin(req, res);
    return res.status(404).json({ error: "Not found" });
  } catch (err) {
    logger.error(err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});
