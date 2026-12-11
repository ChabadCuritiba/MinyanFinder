const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const crypto = require("crypto");

const U = require("./lib/util");
const { sendWhatsApp, sleep } = require("./lib/callmebot");
const evolution = require("./lib/evolution");
const cloud = require("./lib/cloud");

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

const TEMPLATE_SETTING = {
  invite: "cloudInviteTemplate",
  reminder: "cloudReminderTemplate",
  complete: "cloudCompleteTemplate",
  welcome: "cloudWelcomeTemplate",
};

/**
 * Send one WhatsApp message with whichever provider is selected in Settings.
 * `kind` + `vars` let the official API send the matching approved template instead of `text`.
 */
function sendMessage(member, text, s, kind = null, vars = {}) {
  if (s.whatsappProvider === "evolution") return evolution.sendText(evolution.config(s), member.phone, text);
  if (s.whatsappProvider === "cloud") {
    const c = cloud.config(s);
    const tpl = kind && String(s[TEMPLATE_SETTING[kind]] || "").trim();
    if (!tpl) return cloud.sendText(c, member.phone, text);
    const buttons = kind === "invite" || kind === "reminder" ? [`yes:${vars.date}`, `no:${vars.date}`] : [];
    return cloud.sendTemplate(c, member.phone, tpl, U.templateParams(kind, { ...vars, date: vars.dateLabel }), buttons);
  }
  return sendWhatsApp(member.phone, member.apikey, text);
}

/** Secret that Evolution must include when calling our webhook. Created once. */
async function webhookSecret() {
  const ref = db.doc("settings/main");
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    let secret = snap.exists && snap.get("webhookSecret");
    if (!secret) {
      secret = crypto.randomBytes(18).toString("base64url");
      tx.set(ref, { webhookSecret: secret }, { merge: true });
    }
    return secret;
  });
}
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
    const vars = {
      name: firstName(m.name),
      fullName: m.name,
      minyan: s.minyanName,
      shul: s.minyanName,
      date: U.formatDate(date, s.locale),
      time: ev.minyanTime || s.minyanTime,
      yes,
      required,
      missing: Math.max(0, required - yes),
      link,
      yesLink: `${link}&a=yes`,
      noLink: `${link}&a=no`,
      replyHint: U.replyHint(s),
      answer: U.answerText(s, `${link}&a=yes`, `${link}&a=no`),
    };
    const text = U.fillTemplate(template, vars);
    const r = await sendMessage(m, text, s, type, { ...vars, date, dateLabel: vars.date });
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
    // Space messages out: gentle with CallMeBot, and looks less like spam to WhatsApp.
    await sleep(s.whatsappProvider === "evolution" ? 1500 + Math.random() * 2000 :
      s.whatsappProvider === "cloud" ? 100 : 350);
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
  // Must run in the region that matches the Firestore database (nam5 = US multi-region → us-central1).
  { document: "events/{date}/responses/{memberId}", region: "us-central1", timeoutSeconds: 540 },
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
  const vars = { name: firstName(m.name), minyan: s.minyanName, shul: s.minyanName };
  const text = U.fillTemplate(s.welcomeTemplate, vars);
  const r = await sendMessage(m, text, s, "welcome", vars);
  await db.collection("logs").add({
    at: FieldValue.serverTimestamp(), type: "test", date: null,
    memberId: id, name: m.name || "", ok: r.ok, error: r.error || null,
  });
  return r;
});

exports.evolutionStatus = onCall(async (req) => {
  await requireAdmin(req);
  const s = await getSettings();
  if (s.whatsappProvider === "cloud") {
    const key = await webhookSecret();
    const webhook = { url: `${baseUrl(s)}/api/whatsapp?key=${encodeURIComponent(key)}`, verifyToken: key };
    try {
      return { ...(await cloud.getState(cloud.config(s))), webhook, lastIncomingAt: s.cloudLastIncomingAt || null };
    } catch (err) {
      return { state: "error", error: `Can't reach WhatsApp: ${err.message}`, webhook };
    }
  }
  try {
    return await evolution.getState(evolution.config(s));
  } catch (err) {
    return { state: "error", error: `Can't reach the server: ${err.message}` };
  }
});

exports.evolutionConnect = onCall({ timeoutSeconds: 120 }, async (req) => {
  await requireAdmin(req);
  const s = await getSettings();
  const c = evolution.config(s);
  if (!evolution.isConfigured(c)) {
    return { state: "error", error: "Fill in the server address and API key, then save." };
  }
  const hook = `${baseUrl(s)}/api/evolution?key=${encodeURIComponent(await webhookSecret())}`;
  try {
    return await evolution.connect(c, hook);
  } catch (err) {
    return { state: "error", error: `Can't reach the server: ${err.message}` };
  }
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
    lang: s.language,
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
    return res.status(400).json({ error: U.apiText(s, "linkInvalid"), lang: s.language });
  }
  const member = await memberByToken(token);
  if (!member) return res.status(404).json({ error: U.apiText(s, "notFound"), lang: s.language });

  if (req.method === "POST") {
    const answer = src.a;
    if (answer !== "yes" && answer !== "no") return res.status(400).json({ error: U.apiText(s, "invalidAnswer") });
    const view = await rsvpView(date, member, s, now);
    if (view.closed) return res.status(409).json({ error: U.apiText(s, "started"), ...view });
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
  const s = await getSettings();
  const needsKey = s.whatsappProvider === "callmebot";
  if (req.method === "GET") {
    return res.json({ lang: s.language, minyan: s.minyanName, joinEnabled: s.joinEnabled !== false, needsKey });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (s.joinEnabled === false) return res.status(403).json({ error: U.apiText(s, "closed") });

  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot
  const name = String(b.name || "").trim().replace(/\s+/g, " ");
  const phone = U.normalizePhone(b.phone);
  const apikey = String(b.apikey || "").trim();

  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: U.apiText(s, "name") });
  if (phone.length < 9 || phone.length > 16) {
    return res.status(400).json({ error: U.apiText(s, "phone") });
  }
  if (needsKey && !/^[A-Za-z0-9]{3,20}$/.test(apikey)) {
    return res.status(400).json({ error: U.apiText(s, "apikey") });
  }

  const dup = await db.collection("members")
    .where("phone", "in", U.phoneVariants(phone).map((d) => `+${d}`)).limit(1).get();
  if (!dup.empty) return res.status(409).json({ error: U.apiText(s, "duplicate") });

  const approval = s.joinRequiresApproval !== false;
  const welcomeVars = { name: firstName(name), minyan: s.minyanName, shul: s.minyanName };
  const welcome = U.fillTemplate(s.welcomeTemplate, welcomeVars);
  if (needsKey) {
    // CallMeBot: sending the welcome proves the number and key belong together.
    const r = await sendWhatsApp(phone, apikey, welcome);
    if (!r.ok) {
      return res.status(400).json({
        error: U.apiText(s, "sendFailed"),
      });
    }
  } else if (!approval) {
    // Evolution: only message numbers an admin approved (or when approval is off).
    await sendMessage({ phone }, welcome, s, "welcome", welcomeVars);
  }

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

async function memberByPhone(digits) {
  const variants = U.phoneVariants(digits).map((d) => `+${d}`);
  const snap = await db.collection("members").where("phone", "in", variants).limit(1).get();
  return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
}

/** The minyan a WhatsApp reply refers to: tomorrow's if invites went out, else today's. */
async function openEventDate(s, now, preferred = null) {
  // A tapped button says exactly which minyan it was for.
  const dates = preferred ? [preferred] : [U.addDays(now.date, 1), now.date];
  for (const date of dates) {
    const snap = await db.doc(`events/${date}`).get();
    if (!snap.exists) continue;
    const ev = snap.data();
    if ((ev.invitesSentAt || ev.reminderSentAt) && !U.isPast(date, ev.minyanTime || s.minyanTime, now)) {
      return { date, ev };
    }
  }
  return null;
}

/**
 * Record a WhatsApp answer ({ digits, text, payload?, id, ts }) and reply once.
 * Shared by the Evolution and official-API webhooks.
 */
async function processReply(s, now, msg) {
  const button = U.parsePayload(msg.payload);
  const answer = button ? button.answer : U.parseReply(msg.text);
  if (!answer) return; // normal chat: leave it for a human to read

  const member = await memberByPhone(msg.digits);
  if (!member || !member.active) return;
  const open = await openEventDate(s, now, button && button.date);
  if (!open) return;

  // Record the answer and decide on a reply in one transaction, so the same message
  // delivered twice (webhook retries) or a burst of messages gets at most one reply.
  const ref = db.doc(`events/${open.date}/responses/${member.id}`);
  const shouldReply = await db.runTransaction(async (tx) => {
    const prev = (await tx.get(ref)).data() || {};
    if (msg.id && prev.lastMsgId === msg.id) return false; // exact duplicate
    const changed = prev.status !== answer;
    if (!changed) return false; // same answer again: nothing to record or reply
    const lastAck = prev.ackAt ? prev.ackAt.toMillis() : 0;
    const ackCount = prev.ackCount || 0;
    // Reply only when the answer changes, at most once a minute and 5 times a day.
    const reply = Date.now() - lastAck > 60 * 1000 && ackCount < 5;
    tx.set(ref, {
      status: answer,
      name: member.name || "",
      via: "whatsapp",
      lastMsgId: msg.id || null,
      updatedAt: FieldValue.serverTimestamp(),
      ...(reply ? { ackAt: Timestamp.now(), ackCount: ackCount + 1 } : {}),
    }, { merge: true });
    return reply;
  });
  if (!shouldReply) return;

  const all = await db.collection(`events/${open.date}/responses`).where("status", "==", "yes").get();
  const required = open.ev.required || s.required;
  const ack = U.fillTemplate(answer === "yes" ? s.ackYesTemplate : s.ackNoTemplate, {
    name: firstName(member.name),
    minyan: s.minyanName,
    shul: s.minyanName,
    date: U.formatDate(open.date, s.locale),
    time: open.ev.minyanTime || s.minyanTime,
    yes: all.size,
    required,
    missing: Math.max(0, required - all.size),
  });
  if (ack) await sendMessage(member, ack, s);
}

// Evolution calls this for every incoming WhatsApp message.
async function handleEvolution(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const s = await getSettings();
  if (!s.webhookSecret || req.query.key !== s.webhookSecret) return res.status(403).json({ error: "Forbidden" });

  const body = req.body || {};
  const event = String(body.event || "").toLowerCase().replace(/_/g, ".");
  if (event !== "messages.upsert") return res.json({ ok: true, ignored: event });

  const items = Array.isArray(body.data) ? body.data : [body.data];
  const now = U.nowIn(s.timezone);
  // The linked phone's own number: never answer it (that would answer ourselves, in a loop).
  const self = U.phoneVariants(evolution.jidDigits(body.sender));
  for (const d of items) {
    const msg = evolution.parseIncoming(d);
    if (!msg) continue;
    if (self[0] && U.phoneVariants(msg.digits).some((v) => self.includes(v))) continue;
    // Old messages re-delivered after the phone reconnects: don't answer them.
    if (msg.ts && Date.now() / 1000 - msg.ts > 15 * 60) continue;
    await processReply(s, now, msg);
  }
  return res.json({ ok: true });
}

// Meta calls this for incoming WhatsApp Business messages (and to verify the URL once).
async function handleCloud(req, res) {
  const s = await getSettings();
  if (req.method === "GET") {
    const q = req.query;
    if (q["hub.mode"] === "subscribe" && s.webhookSecret && q["hub.verify_token"] === s.webhookSecret) {
      return res.status(200).send(String(q["hub.challenge"] || ""));
    }
    return res.status(403).send("Forbidden");
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!s.webhookSecret || req.query.key !== s.webhookSecret) return res.status(403).json({ error: "Forbidden" });

  const msgs = cloud.parseWebhook(req.body || {});
  if (msgs.length) await db.doc("settings/main").set({ cloudLastIncomingAt: Timestamp.now() }, { merge: true });
  const now = U.nowIn(s.timezone);
  for (const msg of msgs) {
    if (msg.ts && Date.now() / 1000 - msg.ts > 15 * 60) continue; // late re-delivery
    await processReply(s, now, msg);
  }
  return res.json({ ok: true });
}

exports.api = onRequest({ cors: false }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const path = req.path.replace(/^\/api/, "");
    if (path === "/rsvp") return await handleRsvp(req, res);
    if (path === "/join") return await handleJoin(req, res);
    if (path === "/evolution") return await handleEvolution(req, res);
    if (path === "/whatsapp") return await handleCloud(req, res);
    return res.status(404).json({ error: "Not found" });
  } catch (err) {
    logger.error(err);
    return res.status(500).json({ error: "Something went wrong. Please try again. / Algo deu errado. Tente novamente." });
  }
});
