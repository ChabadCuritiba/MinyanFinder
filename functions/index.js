const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { defineSecret, defineString } = require("firebase-functions/params");
const crypto = require("crypto");

const U = require("./lib/util");
const cloud = require("./lib/cloud");
const { META_TEMPLATES, META_BUTTONS } = require("./lib/templates");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// WhatsApp Business API credentials. `firebase deploy` asks for them the first time:
// the token is stored in Google Secret Manager, the phone number ID in functions/.env.<project>.
// To change the token later: firebase functions:secrets:set WHATSAPP_TOKEN, then deploy again.
const WHATSAPP_TOKEN = defineSecret("WHATSAPP_TOKEN");
const WHATSAPP_PHONE_NUMBER_ID = defineString("WHATSAPP_PHONE_NUMBER_ID", {
  description: "Meta → WhatsApp → API Setup → Phone number ID of your business number (not the phone number)",
});
const secrets = [WHATSAPP_TOKEN];
const wa = (s) => cloud.config(s, { token: WHATSAPP_TOKEN.value(), phoneNumberId: WHATSAPP_PHONE_NUMBER_ID.value() });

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

// Names of the approved templates in WhatsApp Manager (keep in sync with public/js/app.js).
const TEMPLATE_NAMES = {
  invite: "minyan_presenca",
  shabbat: "minyan_shabat_convite", // Friday: Shabbat Shalom + night / day / both / none
  reminder: "minyan_lembrete",
  complete: "minyan_completo",
  welcome: "minyan_boas_vindas",
};

/**
 * Send one WhatsApp message. Messages that start a conversation (`kind`) use the approved
 * template; the optional ones (complete, welcome) fall back to `text` if that template
 * doesn't exist, which works when the member wrote to us in the last 24 hours.
 */
async function sendMessage(member, text, s, kind = null, vars = {}) {
  const c = wa(s);
  if (!kind) return cloud.sendText(c, member.phone, text);
  const buttons =
    kind === "shabbat" ? ["night", "day", "both", "none"].map((a) => `${a}:${vars.date}`) :
    kind === "invite" || kind === "reminder" ? [`yes:${vars.date}`, `no:${vars.date}`] : [];
  const params = U.templateParams(kind, { ...vars, date: vars.dateLabel });
  // Optional messages: plain text while their template isn't approved (or Meta classed it Marketing).
  if ((kind === "complete" || kind === "welcome") && !(await templateReady(kind, s))) {
    return cloud.sendText(c, member.phone, text);
  }
  const r = await cloud.sendTemplate(c, member.phone, await templateName(kind), params, buttons);
  if (!r.ok && r.code === 132001 && (kind === "complete" || kind === "welcome")) {
    return cloud.sendText(c, member.phone, text);
  }
  return r;
}

/** Secret that Meta must include when calling our webhook (?key=…, also the verify token). Created once. */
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

/** Create the minyan record if needed. `id` is a date, or "<friday>-night". */
async function ensureEvent(id, s) {
  const ref = db.doc(`events/${id}`);
  const e = U.parseEventId(id);
  try {
    await ref.create({
      date: e.date,
      night: e.night,
      minyanTime: U.eventTime(id, s),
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
  // `date` is the minyan id ("YYYY-MM-DD" or "YYYY-MM-DD-night").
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
      date: U.eventLabel(date, s),
      time: ev.minyanTime || U.eventTime(date, s),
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
      wamid: r.id || null,
    });
    await sleep(100);
  }
  logger.info(`${type} for ${date}: ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

/**
 * Shabbat: one message on Friday for both minyanim (Friday night + Shabbat morning),
 * with buttons Night / Day / Both / Can't come.
 */
async function sendShabbatInvites(anyId, s) {
  const pair = U.shabbatPair(anyId);
  await Promise.all([ensureEvent(pair.night, s), ensureEvent(pair.day, s)]);
  const [members, rNight, rDay, evNight, evDay] = await Promise.all([
    activeMembers(), responsesFor(pair.night), responsesFor(pair.day),
    db.doc(`events/${pair.night}`).get(), db.doc(`events/${pair.day}`).get(),
  ]);
  const targets = members.filter((m) => !rNight[m.id] && !rDay[m.id] && U.memberComes(m, pair.day));
  const nightTime = evNight.get("minyanTime") || U.eventTime(pair.night, s);
  const dayTime = evDay.get("minyanTime") || U.eventTime(pair.day, s);
  let sent = 0;
  let failed = 0;
  for (const m of targets) {
    const vars = { name: firstName(m.name), nightTime, dayTime, shul: s.minyanName, date: pair.day };
    const r = await sendMessage(m, "", s, "shabbat", vars);
    r.ok ? sent++ : failed++;
    await db.collection("logs").add({
      at: FieldValue.serverTimestamp(), type: "invite", date: pair.day,
      memberId: m.id, name: m.name || "", ok: r.ok, error: r.error || null, wamid: r.id || null,
    });
    await sleep(100);
  }
  const mark = { invitesSentAt: Timestamp.now(), invitesSent: FieldValue.increment(sent) };
  await Promise.all([
    db.doc(`events/${pair.night}`).set(mark, { merge: true }),
    db.doc(`events/${pair.day}`).set(mark, { merge: true }),
  ]);
  logger.info(`shabbat invite for ${pair.day}: ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

async function sendInvites(date, s) {
  if (U.isShabbatEvent(date)) return sendShabbatInvites(date, s);
  await ensureEvent(date, s);
  const [members, responses] = await Promise.all([activeMembers(), responsesFor(date)]);
  // Only members who usually come on this day (Members → Days).
  const targets = members.filter((m) => !responses[m.id] && U.memberComes(m, date));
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
    if (!st && !U.memberComes(m, date)) return false; // not one of their days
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

// ───────────────────────── Message templates in Meta ─────────────────────────

/**
 * Runs every 10 minutes (from tick): creates any missing template in Meta for the current
 * message language, and remembers which are approved (system/templates). Nothing to click.
 */
async function syncTemplates(s) {
  const c = wa(s);
  if (!cloud.isConfigured(c)) return;
  const ref = db.doc("system/templates");
  let waba = await cloud.findWaba(c, s.wabaId);
  if (waba.error && s.wabaId) waba = await cloud.findWaba(c);
  if (waba.error) {
    logger.warn(`templates: ${waba.error}`);
    return ref.set({ error: waba.error, checkedAt: Timestamp.now() }, { merge: true });
  }
  if (waba.id !== s.wabaId) await db.doc("settings/main").set({ wabaId: waba.id }, { merge: true });
  const list = await cloud.listTemplates(c, waba.id);
  if (list.error) return ref.set({ error: list.error, checkedAt: Timestamp.now() }, { merge: true });
  const langKey = s.language === "pt" ? "pt" : "en";
  const status = {};
  const names = {};
  const prev = await ref.get();
  const created = (prev.exists && prev.get("created")) || [];
  for (const def of META_TEMPLATES) {
    // Only reads what's in Meta. Templates are created at most once per name, ever (no copies
    // under new names): too many submissions / deletions can get the account restricted by Meta.
    let chosen = null;
    const have = list.templates.find((t) => t.name === def.name && t.language === c.lang);
    if (have) {
      const ok = (!have.category || have.category === "UTILITY") && !/DELET/.test(have.status || "");
      chosen = { name: def.name, status: ok ? have.status : `NOT_USED_${have.category !== "UTILITY" ? have.category : have.status}` };
    } else if (!created.includes(`${def.name}:${c.lang}`)) {
      created.push(`${def.name}:${c.lang}`);
      await ref.set({ created }, { merge: true }); // remember before calling Meta, so it's never retried
      const r = await cloud.createTemplate(c, waba.id, def, langKey, def.buttons ? META_BUTTONS[def.buttons][langKey] : null);
      if (r.ok) logger.info(`templates: submitted ${def.name} (${c.lang}) to Meta`);
      else logger.warn(`templates: couldn't create ${def.name}: ${r.error}`);
      chosen = { name: def.name, status: r.ok ? r.status : "ERROR" };
    } else {
      chosen = { name: def.name, status: "MISSING" };
    }
    status[def.key] = chosen ? chosen.status : "ERROR";
    names[def.key] = chosen ? chosen.name : def.name;
  }
  await ref.set({ lang: c.lang, status, names, created, error: null, checkedAt: Timestamp.now() });
  logger.info(`templates: ${Object.keys(status).map((k) => `${names[k]}=${status[k]}`).join(", ")}`);
}

/** The template name in use for a kind of message (may be "<name>_2" etc., see syncTemplates). */
async function templateName(kind) {
  const snap = await db.doc("system/templates").get();
  return (snap.exists && snap.get("names") && snap.get("names")[kind]) || TEMPLATE_NAMES[kind];
}

/** False while Meta hasn't approved the template for this kind of message yet. */
async function templateReady(kind, s) {
  const snap = await db.doc("system/templates").get();
  const d = snap.exists ? snap.data() : null;
  if (!d || !d.status) return true; // never checked: just try
  if (d.lang !== (s.language === "pt" ? "pt_BR" : "en")) return false; // language changed, being created
  return !d.status[kind] || d.status[kind] === "APPROVED";
}

const NOT_APPROVED = "Meta hasn't approved this WhatsApp message yet.";

/** Send the "only N missing" alert and the "minyan complete" message when due. */
async function runAutoMessages(date, s, now) {
  if (s.paused || U.isShabbatQuiet(now, s)) return;
  const ref = db.doc(`events/${date}`);
  const snap = await ref.get();
  if (!snap.exists) return;
  const ev = snap.data();
  if (U.isPast(U.parseEventId(date).date, ev.minyanTime || U.eventTime(date, s), now)) return;

  const due = U.dueAutoMessages(ev, s);
  if (due.complete && (await claim(ref, "completeSentAt"))) await sendComplete(date, s);
  // Waits (unclaimed) until Meta approves the alert template; the next run sends it.
  if (due.reminder && (await templateReady("reminder", s)) && (await claim(ref, "reminderSentAt"))) {
    await sendReminder(date, s);
  }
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

function requireDate(id) {
  if (!U.isValidEventId(id)) throw new HttpsError("invalid-argument", "Invalid date.");
  return id;
}

// ───────────────────────── scheduled job ─────────────────────────

// Runs every 10 minutes: sends tomorrow's invitations once the invite time has
// passed, and catches up on alerts that were held back (e.g. during Shabbat).
exports.tick = onSchedule(
  { schedule: "every 10 minutes", timeZone: "America/Sao_Paulo", retryCount: 0, timeoutSeconds: 540, secrets },
  async () => {
    const s = await getSettings();
    // Keep the message templates in Meta up to date (creates missing ones, notes approvals).
    await syncTemplates(s).catch((err) => logger.warn(`templates: ${err.message}`));
    if (s.paused) return;
    const now = U.nowIn(s.timezone);
    const tomorrow = U.addDays(now.date, 1);
    const isFriday = U.weekdayOf(now.date) === 5;
    // Friday: invitations for the Shabbat minyan go out earlier, before Shabbat.
    const inviteTime = isFriday ? s.fridayInviteTime : s.inviteTime;

    if (
      s.autoInvites &&
      s.minyanDays[U.weekdayOf(tomorrow)] &&
      now.time >= inviteTime &&
      !U.isShabbatQuiet(now, s) &&
      // Not approved yet: try again in 10 minutes, so they go out as soon as Meta approves.
      (await templateReady(U.weekdayOf(tomorrow) === 6 ? "shabbat" : "invite", s))
    ) {
      // Tomorrow is Saturday: this sends the Shabbat message (Friday night + Shabbat morning).
      const ref = await ensureEvent(tomorrow, s);
      // Skipped if an admin already sent them manually.
      if (await claim(ref, "invitesSentAt")) await sendInvites(tomorrow, s);
    }

    const ids = [now.date, tomorrow];
    if (U.weekdayOf(now.date) === 5) ids.push(`${now.date}-night`);
    for (const id of ids) await runAutoMessages(id, s, now);
  },
);

// ───────────────────────── Firestore trigger ─────────────────────────

// Every time someone answers (via link or set by an admin) recount and check alerts.
exports.onResponseWrite = onDocumentWritten(
  // Must run in the region that matches the Firestore database (nam5 = US multi-region → us-central1).
  { document: "events/{date}/responses/{memberId}", region: "us-central1", timeoutSeconds: 540, secrets },
  async (e) => {
  const date = e.params.date; // minyan id
  if (!U.isValidEventId(date)) return;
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

exports.sendInvitesNow = onCall({ timeoutSeconds: 540, secrets }, async (req) => {
  await requireAdmin(req);
  const date = requireDate(req.data && req.data.date);
  const s = await getSettings();
  if (!(await templateReady(U.isShabbatEvent(date) ? "shabbat" : "invite", s))) {
    const day = U.isShabbatEvent(date) ? U.shabbatPair(date).day : date;
    const auto = s.autoInvites && s.minyanDays[U.weekdayOf(day)] && day === U.addDays(U.nowIn(s.timezone).date, 1);
    throw new HttpsError("failed-precondition", auto
      ? `${NOT_APPROVED} The invitations go out by themselves as soon as it is (checked every 10 minutes).`
      : `${NOT_APPROVED} Try again in a little while.`);
  }
  return sendInvites(date, s);
});

exports.sendAlertNow = onCall({ timeoutSeconds: 540, secrets }, async (req) => {
  await requireAdmin(req);
  const date = requireDate(req.data && req.data.date);
  const s = await getSettings();
  if (!(await templateReady("reminder", s))) throw new HttpsError("failed-precondition", `${NOT_APPROVED} Try again in a little while.`);
  const result = await sendReminder(date, s);
  await db.doc(`events/${date}`).set({ reminderSentAt: Timestamp.now() }, { merge: true });
  return result;
});

exports.sendTestMessage = onCall({ secrets }, async (req) => {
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
    memberId: id, name: m.name || "", ok: r.ok, error: r.error || null, wamid: r.id || null,
  });
  return r;
});

exports.whatsappStatus = onCall({ secrets }, async (req) => {
  await requireAdmin(req);
  const s = await getSettings();
  const key = await webhookSecret();
  const webhook = { url: `${baseUrl(s)}/api/whatsapp?key=${encodeURIComponent(key)}`, verifyToken: key };
  try {
    return { ...(await cloud.getState(wa(s))), webhook, lastIncomingAt: s.cloudLastIncomingAt || null };
  } catch (err) {
    return { state: "error", error: `Can't reach WhatsApp: ${err.message}`, webhook };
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
  const time = ev.minyanTime || U.eventTime(date, s);
  return {
    lang: s.language,
    name: firstName(member.name),
    minyan: s.minyanName,
    date,
    dateLabel: U.eventLabel(date, s),
    time,
    status: rSnap.exists ? rSnap.data().status : null,
    yes: ev.yes || 0,
    required: ev.required || s.required,
    closed: U.isPast(U.parseEventId(date).date, time, now),
  };
}

async function handleRsvp(req, res) {
  const src = req.method === "POST" ? req.body || {} : req.query;
  const date = String(src.e || "");
  const token = String(src.t || "");
  const s = await getSettings();
  const now = U.nowIn(s.timezone);

  const day = U.isValidEventId(date) && U.parseEventId(date).date;
  if (!day || day < U.addDays(now.date, -1) || day > U.addDays(now.date, 14)) {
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
  if (req.method === "GET") {
    return res.json({ lang: s.language, minyan: s.minyanName, joinEnabled: s.joinEnabled !== false });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (s.joinEnabled === false) return res.status(403).json({ error: U.apiText(s, "closed") });

  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot
  const name = String(b.name || "").trim().replace(/\s+/g, " ");
  const phone = U.normalizePhone(b.phone);

  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: U.apiText(s, "name") });
  if (phone.length < 9 || phone.length > 16) {
    return res.status(400).json({ error: U.apiText(s, "phone") });
  }

  const dup = await db.collection("members")
    .where("phone", "in", U.phoneVariants(phone).map((d) => `+${d}`)).limit(1).get();
  if (!dup.empty) return res.status(409).json({ error: U.apiText(s, "duplicate") });

  const approval = s.joinRequiresApproval !== false;
  const welcomeVars = { name: firstName(name), minyan: s.minyanName, shul: s.minyanName };
  const welcome = U.fillTemplate(s.welcomeTemplate, welcomeVars);
  if (!approval) await sendMessage({ phone }, welcome, s, "welcome", welcomeVars);

  await db.collection("members").add({
    name,
    phone,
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

/** Is minyan `id` open for answers (invited and not started)? Returns its data or null. */
async function openEvent(id, s, now) {
  const snap = await db.doc(`events/${id}`).get();
  if (!snap.exists) return null;
  const ev = snap.data();
  if (!(ev.invitesSentAt || ev.reminderSentAt)) return null;
  if (U.isPast(U.parseEventId(id).date, ev.minyanTime || U.eventTime(id, s), now)) return null;
  return ev;
}

/** The minyan a typed reply refers to: tomorrow's once invites went out, else tonight's / today's. */
async function openEventDate(s, now, preferred = null) {
  // A tapped button says exactly which minyan it was for.
  const ids = preferred ? [preferred] : [U.addDays(now.date, 1), `${now.date}-night`, now.date];
  for (const id of ids) {
    const ev = await openEvent(id, s, now);
    if (ev) return { date: id, ev };
  }
  return null;
}

/**
 * Work out which minyanim an answer is for: [{ id, ev, status }].
 * Shabbat buttons (and typed answers while the Shabbat message is open) cover both
 * Friday night and Shabbat morning; anything else covers one minyan.
 */
async function answerPlan(s, now, answer, button) {
  const shabbatButton = U.SHABBAT_ANSWERS[answer];
  const open = await openEventDate(s, now, button && button.date);
  if (!open) return [];
  if (!U.isShabbatEvent(open.date) || (button && !shabbatButton)) {
    return shabbatButton ? [] : [{ id: open.date, ev: open.ev, status: answer }];
  }
  const pair = U.shabbatPair(open.date);
  const wanted = shabbatButton || { night: answer, day: answer };
  const plan = [];
  for (const part of ["night", "day"]) {
    const ev = await openEvent(pair[part], s, now);
    if (ev) plan.push({ id: pair[part], ev, status: wanted[part], part });
  }
  return plan;
}

const SHABBAT_SHALOM = { pt: "Shabat Shalom! 🕯️🕯️", en: "Shabbat Shalom! 🕯️🕯️" };

/**
 * Record a WhatsApp answer ({ digits, text, payload?, id, ts }) and reply once.
 * Called by the WhatsApp webhook for each incoming message.
 */
async function processReply(s, now, msg) {
  const button = U.parsePayload(msg.payload);
  const answer = button ? button.answer : U.parseReply(msg.text);
  if (!answer) return; // normal chat: leave it for a human to read

  const member = await memberByPhone(msg.digits);
  if (!member || !member.active) return;
  const plan = await answerPlan(s, now, answer, button);
  if (!plan.length) return;

  // Record the answer(s) and decide on a reply in one transaction, so the same message
  // delivered twice (webhook retries) or a burst of messages gets at most one reply.
  // Reply bookkeeping lives on the last minyan of the plan.
  const refs = plan.map((p) => db.doc(`events/${p.id}/responses/${member.id}`));
  const main = refs[refs.length - 1];
  const shouldReply = await db.runTransaction(async (tx) => {
    const prevs = await Promise.all(refs.map((r) => tx.get(r)));
    const prev = prevs.map((p) => p.data() || {});
    const last = prev[prev.length - 1];
    if (msg.id && last.lastMsgId === msg.id) return false; // exact duplicate
    if (plan.every((p, i) => prev[i].status === p.status)) return false; // nothing changed
    const lastAck = last.ackAt ? last.ackAt.toMillis() : 0;
    const ackCount = last.ackCount || 0;
    // Reply only when the answer changes, at most once a minute and 5 times a day.
    const reply = Date.now() - lastAck > 60 * 1000 && ackCount < 5;
    plan.forEach((p, i) => {
      tx.set(refs[i], {
        status: p.status,
        name: member.name || "",
        via: "whatsapp",
        lastMsgId: msg.id || null,
        updatedAt: FieldValue.serverTimestamp(),
        ...(reply && refs[i] === main ? { ackAt: Timestamp.now(), ackCount: ackCount + 1 } : {}),
      }, { merge: true });
    });
    return reply;
  });
  if (!shouldReply) return;

  const pt = s.language === "pt";
  const shabbat = U.isShabbatEvent(plan[0].id) ? `\n\n${SHABBAT_SHALOM[pt ? "pt" : "en"]}` : "";
  let ack;
  if (plan.length === 2) {
    const line = (p) => {
      const t = p.ev.minyanTime || U.eventTime(p.id, s);
      const what = p.part === "night" ? (pt ? "🌙 Sexta à noite" : "🌙 Friday night") : (pt ? "☀️ Sábado de manhã" : "☀️ Shabbat morning");
      const ans = p.status === "yes" ? (pt ? "vou ✅" : "coming ✅") : (pt ? "não vou ❌" : "not coming ❌");
      return `${what} (${t}): ${ans}`;
    };
    ack = `${pt ? `Obrigado, ${firstName(member.name)}! Anotado:` : `Thanks ${firstName(member.name)}! Noted:`}\n${plan.map(line).join("\n")}`;
  } else {
    const p = plan[0];
    const all = await db.collection(`events/${p.id}/responses`).where("status", "==", "yes").get();
    const required = p.ev.required || s.required;
    ack = U.fillTemplate(p.status === "yes" ? s.ackYesTemplate : s.ackNoTemplate, {
      name: firstName(member.name),
      minyan: s.minyanName,
      shul: s.minyanName,
      date: U.eventLabel(p.id, s),
      time: p.ev.minyanTime || U.eventTime(p.id, s),
      yes: all.size,
      required,
      missing: Math.max(0, required - all.size),
    });
  }
  if (ack) await sendMessage(member, ack + shabbat, s);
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

  // Delivery reports: Meta accepted a message earlier; now it says whether it arrived.
  for (const st of cloud.parseStatuses(req.body || {})) {
    if (!st.id || !["delivered", "read", "failed"].includes(st.status)) continue;
    const q = await db.collection("logs").where("wamid", "==", st.id).limit(1).get();
    if (q.empty) continue;
    const ref = q.docs[0].ref;
    if (st.status === "failed") await ref.update({ ok: false, delivery: "failed", error: st.error });
    else if (q.docs[0].get("delivery") !== "read") await ref.update({ delivery: st.status });
  }

  const msgs = cloud.parseWebhook(req.body || {});
  if (msgs.length) await db.doc("settings/main").set({ cloudLastIncomingAt: Timestamp.now() }, { merge: true });
  const now = U.nowIn(s.timezone);
  for (const msg of msgs) {
    if (msg.ts && Date.now() / 1000 - msg.ts > 15 * 60) continue; // late re-delivery
    await processReply(s, now, msg);
  }
  return res.json({ ok: true });
}

exports.api = onRequest({ cors: false, secrets }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const path = req.path.replace(/^\/api/, "");
    if (path === "/rsvp") return await handleRsvp(req, res);
    if (path === "/join") return await handleJoin(req, res);
    if (path === "/whatsapp") return await handleCloud(req, res);
    return res.status(404).json({ error: "Not found" });
  } catch (err) {
    logger.error(err);
    return res.status(500).json({ error: "Something went wrong. Please try again. / Algo deu errado. Tente novamente." });
  }
});
