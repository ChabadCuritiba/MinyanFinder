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

// Several organizations share this WhatsApp number. Each has orgs/<id> (name, owners, admins)
// with its own settings/main, members, events and logs underneath.
// Global (shared) data stays in settings/main: webhookSecret, wabaId.
const DEFAULT_ORG = "beit-chabad-curitiba"; // the first organization (old links and buttons)
const SUPER_ADMINS = ["shuey@chabadcuritiba.com"]; // the HQ panel (keep in sync with firestore.rules, hq.js)

async function getGlobal() {
  const snap = await db.doc("settings/main").get();
  return snap.exists ? snap.data() : {};
}

/** An organization's settings (with defaults), plus s.org / s.orgName. Null if it doesn't exist. */
async function getSettings(org) {
  if (!U.isValidOrgId(org)) return null;
  const [o, snap, g] = await Promise.all([
    db.doc(`orgs/${org}`).get(), db.doc(`orgs/${org}/settings/main`).get(), getGlobal(),
  ]);
  if (!o.exists) return null;
  const s = U.withDefaults(snap.exists ? snap.data() : {});
  s.org = org;
  s.orgName = o.get("name") || org;
  // Paused from HQ: nothing at all is sent for this organization (see sendMessage).
  s.orgPaused = !!o.get("paused");
  // Paused in the organization's own Settings (e.g. Yom Tov): no automatic messages.
  s.paused = !!(s.paused || s.orgPaused);
  s.maxMembers = o.get("maxMembers") || null;
  s.wabaId = g.wabaId || "";
  return s;
}

/** Firestore paths inside an organization. */
const od = (s, path) => db.doc(`orgs/${s.org}/${path}`);
const oc = (s, path) => db.collection(`orgs/${s.org}/${path}`);
/** The organization a document under orgs/<id>/... belongs to (null for old top-level data). */
const orgOf = (ref) => {
  const m = /^orgs\/([^/]+)\//.exec(ref.path);
  return m ? m[1] : null;
};

function baseUrl(s) {
  return (s.appUrl || `https://${projectId}.web.app`).replace(/\/+$/, "");
}

const ORG_PAUSED = "This organization is paused. No WhatsApp messages are sent.";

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
  if (s.orgPaused) return { ok: false, error: ORG_PAUSED };
  const c = wa(s);
  if (!kind) return cloud.sendText(c, member.phone, text);
  const buttons =
    kind === "shabbat" ? ["night", "day", "both", "none"].map((a) => `${a}:${vars.date}:${s.org}`) :
    kind === "invite" || kind === "reminder" ? [`yes:${vars.date}:${s.org}`, `no:${vars.date}:${s.org}`] : [];
  const params = U.templateParams(kind, { ...vars, date: vars.dateLabel });
  // Optional messages: plain text while their template isn't approved (or Meta classed it Marketing).
  if ((kind === "complete" || kind === "welcome") && !(await templateReady(kind, s))) {
    return cloud.sendText(c, member.phone, text);
  }
  const r = await cloud.sendTemplate(c, member.phone, await templateName(kind, s), params, buttons);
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
  const ref = od(s, `events/${id}`);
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

async function activeMembers(s) {
  const snap = await oc(s, "members").where("active", "==", true).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function responsesFor(date, s) {
  const snap = await oc(s, `events/${date}/responses`).get();
  const map = {};
  snap.forEach((d) => (map[d.id] = d.data().status));
  return map;
}

/** Send `template` to each member, log every attempt. */
async function sendBatch(type, date, members, template, s) {
  // `date` is the minyan id ("YYYY-MM-DD" or "YYYY-MM-DD-night").
  const evSnap = await od(s, `events/${date}`).get();
  const ev = evSnap.exists ? evSnap.data() : {};
  const required = ev.required || s.required;
  const yes = ev.yes || 0;
  const base = baseUrl(s);
  let sent = 0;
  let failed = 0;

  for (const m of members) {
    if (!m.token) {
      m.token = newToken();
      await od(s, `members/${m.id}`).update({ token: m.token });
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
    await oc(s, "logs").add({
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
    activeMembers(s), responsesFor(pair.night, s), responsesFor(pair.day, s),
    od(s, `events/${pair.night}`).get(), od(s, `events/${pair.day}`).get(),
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
    await oc(s, "logs").add({
      at: FieldValue.serverTimestamp(), type: "invite", date: pair.day,
      memberId: m.id, name: m.name || "", ok: r.ok, error: r.error || null, wamid: r.id || null,
    });
    await sleep(100);
  }
  const mark = { invitesSentAt: Timestamp.now(), invitesSent: FieldValue.increment(sent) };
  await Promise.all([
    od(s, `events/${pair.night}`).set(mark, { merge: true }),
    od(s, `events/${pair.day}`).set(mark, { merge: true }),
  ]);
  logger.info(`shabbat invite for ${pair.day}: ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

async function sendInvites(date, s) {
  if (U.isShabbatEvent(date)) return sendShabbatInvites(date, s);
  await ensureEvent(date, s);
  const [members, responses] = await Promise.all([activeMembers(s), responsesFor(date, s)]);
  // Only members who usually come on this day (Members → Days).
  const targets = members.filter((m) => !responses[m.id] && U.memberComes(m, date));
  const result = await sendBatch("invite", date, targets, s.inviteTemplate, s);
  await od(s, `events/${date}`).set(
    { invitesSentAt: Timestamp.now(), invitesSent: FieldValue.increment(result.sent) },
    { merge: true },
  );
  return result;
}

async function sendReminder(date, s) {
  await ensureEvent(date, s);
  const [members, responses] = await Promise.all([activeMembers(s), responsesFor(date, s)]);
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
  const [members, responses] = await Promise.all([activeMembers(s), responsesFor(date, s)]);
  const targets = members.filter((m) => responses[m.id] === "yes");
  return sendBatch("complete", date, targets, s.completeTemplate, s);
}

// ───────────────────────── Message templates in Meta ─────────────────────────

/**
 * Runs every 10 minutes (from tick): reads which templates are approved in Meta, for every
 * message language the organizations use, and submits a missing one once (system/templates).
 */
async function syncTemplates(list) {
  if (!list.length) return;
  const c = wa(list[0]);
  if (!cloud.isConfigured(c)) return;
  const ref = db.doc("system/templates");
  const wabaId = list[0].wabaId;
  let waba = await cloud.findWaba(c, wabaId);
  if (waba.error && wabaId) waba = await cloud.findWaba(c);
  if (waba.error) {
    logger.warn(`templates: ${waba.error}`);
    return ref.set({ error: waba.error, checkedAt: Timestamp.now() }, { merge: true });
  }
  if (waba.id !== wabaId) await db.doc("settings/main").set({ wabaId: waba.id }, { merge: true });
  const tl = await cloud.listTemplates(c, waba.id);
  if (tl.error) return ref.set({ error: tl.error, checkedAt: Timestamp.now() }, { merge: true });
  const prev = await ref.get();
  const created = (prev.exists && prev.get("created")) || [];
  const byLang = {};
  for (const langKey of [...new Set(list.map((x) => (x.language === "pt" ? "pt" : "en")))]) {
    const lang = langKey === "pt" ? "pt_BR" : "en";
    const status = {};
    const names = {};
    for (const def of META_TEMPLATES) {
      // Only reads what's in Meta. Templates are created at most once per name, ever (no copies
      // under new names): too many submissions / deletions can get the account restricted by Meta.
      const have = tl.templates.find((t) => t.name === def.name && t.language === lang);
      if (have) {
        const ok = (!have.category || have.category === "UTILITY") && !/DELET/.test(have.status || "");
        status[def.key] = ok ? have.status : `NOT_USED_${have.category !== "UTILITY" ? have.category : have.status}`;
      } else if (!created.includes(`${def.name}:${lang}`)) {
        created.push(`${def.name}:${lang}`);
        await ref.set({ created }, { merge: true }); // remember before calling Meta, so it's never retried
        const r = await cloud.createTemplate(c, waba.id, def, langKey, def.buttons ? META_BUTTONS[def.buttons][langKey] : null);
        if (r.ok) logger.info(`templates: submitted ${def.name} (${lang}) to Meta`);
        else logger.warn(`templates: couldn't create ${def.name}: ${r.error}`);
        status[def.key] = r.ok ? r.status : "ERROR";
      } else {
        status[def.key] = "MISSING";
      }
      names[def.key] = def.name;
    }
    byLang[lang] = { status, names };
    logger.info(`templates ${lang}: ${Object.keys(status).map((k) => `${names[k]}=${status[k]}`).join(", ")}`);
  }
  await ref.set({ byLang, created, error: null, checkedAt: Timestamp.now() });
}

const langCode = (s) => (s.language === "pt" ? "pt_BR" : "en");

/** Template info for this organization's language (also reads the older single-language format). */
async function templateInfo(s) {
  const snap = await db.doc("system/templates").get();
  const d = snap.exists ? snap.data() : null;
  if (!d) return { never: true };
  if (d.byLang) return d.byLang[langCode(s)] || { missing: true };
  if (!d.status) return { never: true };
  return d.lang === langCode(s) ? d : { missing: true };
}

async function templateName(kind, s) {
  const t = await templateInfo(s);
  return (t.names && t.names[kind]) || TEMPLATE_NAMES[kind];
}

/** False while Meta hasn't approved the template for this kind of message yet. */
async function templateReady(kind, s) {
  const t = await templateInfo(s);
  if (t.never) return true; // never checked: just try
  if (t.missing) return false; // this language is being created
  return !t.status[kind] || t.status[kind] === "APPROVED";
}

const NOT_APPROVED = "Meta hasn't approved this WhatsApp message yet.";

/** Send the "only N missing" alert and the "minyan complete" message when due. */
async function runAutoMessages(date, s, now) {
  if (s.paused || U.isShabbatQuiet(now, s)) return;
  const ref = od(s, `events/${date}`);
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

function requireEmail(req) {
  const t = req.auth && req.auth.token;
  if (!t || !t.email || !t.email_verified) throw new HttpsError("unauthenticated", "Sign in first.");
  return t.email.toLowerCase();
}

function requireSuper(req) {
  const email = requireEmail(req);
  if (!SUPER_ADMINS.includes(email)) throw new HttpsError("permission-denied", "Not allowed.");
  return email;
}

/** The caller must be an owner or admin of `org` (or a super admin). Returns its settings. */
async function requireOrgAdmin(req) {
  const email = requireEmail(req);
  const org = req.data && req.data.org;
  if (!U.isValidOrgId(org)) throw new HttpsError("invalid-argument", "Organization required.");
  const o = await db.doc(`orgs/${org}`).get();
  if (!o.exists) throw new HttpsError("not-found", "Organization not found.");
  const ok = SUPER_ADMINS.includes(email) ||
    (o.get("owners") || []).includes(email) || (o.get("admins") || []).includes(email);
  if (!ok) throw new HttpsError("permission-denied", "Not an admin of this organization.");
  const s = await getSettings(org);
  // Everything an admin can trigger here sends WhatsApp messages.
  if (s.orgPaused) throw new HttpsError("failed-precondition", ORG_PAUSED);
  return s;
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
    await migrateLegacy().catch((err) => logger.error(`migration: ${err.message}`));
    const orgs = await db.collection("orgs").get();
    const list = (await Promise.all(orgs.docs.map((d) => getSettings(d.id)))).filter(Boolean);
    // Keep the message templates in Meta up to date (notes approvals, submits a missing one once).
    await syncTemplates(list).catch((err) => logger.warn(`templates: ${err.message}`));
    for (const s of list) {
      await tickOrg(s).catch((err) => logger.error(`tick ${s.org}: ${err.message}`));
    }
  },
);

async function tickOrg(s) {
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
}

/**
 * One time: the data from before there were several organizations (top-level members,
 * events, logs, settings/main and admins) is copied into orgs/beit-chabad-curitiba.
 * The originals are left as they are (a backup); everything reads from orgs/ now.
 */
async function migrateLegacy() {
  const g = await getGlobal();
  if (g.migratedAt) return null;
  const orgRef = db.doc(`orgs/${DEFAULT_ORG}`);
  const legacyMembers = await db.collection("members").limit(1).get();
  const hasLegacy = !legacyMembers.empty || g.minyanName || g.minyanTime;
  if (!hasLegacy) {
    await db.doc("settings/main").set({ migratedAt: Timestamp.now() }, { merge: true });
    return null;
  }
  const admins = (await db.collection("admins").get()).docs.map((d) => d.id.toLowerCase());
  const orgSnap = await orgRef.get();
  await orgRef.set({
    name: (orgSnap.exists && orgSnap.get("name")) || "Beit Chabad Curitiba",
    owners: [...new Set([...((orgSnap.exists && orgSnap.get("owners")) || []), ...SUPER_ADMINS])],
    admins: [...new Set([...((orgSnap.exists && orgSnap.get("admins")) || []), ...admins])].filter((e) => !SUPER_ADMINS.includes(e)),
    createdAt: (orgSnap.exists && orgSnap.get("createdAt")) || Timestamp.now(),
  }, { merge: true });

  const GLOBAL_KEYS = ["webhookSecret", "wabaId", "cloudLastIncomingAt", "migratedAt"];
  const orgSettings = Object.fromEntries(Object.entries(g).filter(([k]) => !GLOBAL_KEYS.includes(k)));
  await db.doc(`orgs/${DEFAULT_ORG}/settings/main`).set(orgSettings, { merge: true });

  const bw = db.bulkWriter();
  let count = 0;
  const copy = async (col, dest) => {
    for (const d of (await col.get()).docs) {
      bw.set(db.doc(`${dest}/${d.id}`), d.data());
      count++;
      for (const sub of await d.ref.listCollections()) await copy(sub, `${dest}/${d.id}/${sub.id}`);
    }
  };
  for (const name of ["members", "events", "logs"]) await copy(db.collection(name), `orgs/${DEFAULT_ORG}/${name}`);
  await bw.close();
  const memberCount = (await db.collection(`orgs/${DEFAULT_ORG}/members`).count().get()).data().count;
  await orgRef.update({ memberCount });
  await db.doc("settings/main").set({ migratedAt: Timestamp.now() }, { merge: true });
  logger.info(`migration: copied ${count} documents into orgs/${DEFAULT_ORG}`);
  return { copied: count };
}

// ───────────────────────── Firestore trigger ─────────────────────────

// Every time someone answers (via link, WhatsApp or set by an admin) recount and check alerts.
exports.onOrgResponseWrite = onDocumentWritten(
  // Must run in the region that matches the Firestore database (nam5 = US multi-region → us-central1).
  { document: "orgs/{org}/events/{date}/responses/{memberId}", region: "us-central1", timeoutSeconds: 540, secrets },
  async (e) => {
    const date = e.params.date; // minyan id
    if (!U.isValidEventId(date)) return;
    const s = await getSettings(e.params.org);
    if (!s) return;
    await ensureEvent(date, s);

    const snap = await oc(s, `events/${date}/responses`).get();
    let yes = 0;
    let no = 0;
    snap.forEach((d) => {
      const st = d.data().status;
      if (st === "yes") yes++;
      else if (st === "no") no++;
    });
    await od(s, `events/${date}`).set({ yes, no, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await runAutoMessages(date, s, U.nowIn(s.timezone));
  },
);

// Keeps orgs/<id>.memberCount up to date. The security rules use it to enforce the
// member limit HQ sets (maxMembers), since rules can't count documents themselves.
exports.onOrgMemberWrite = onDocumentWritten(
  { document: "orgs/{org}/members/{memberId}", region: "us-central1" },
  async (e) => {
    if (e.data.before.exists === e.data.after.exists) return; // an edit, not added / removed
    const org = e.params.org;
    const count = (await db.collection(`orgs/${org}/members`).count().get()).data().count;
    const ref = db.doc(`orgs/${org}`);
    if ((await ref.get()).exists) await ref.update({ memberCount: count });
  },
);

// ───────────────────────── admin callables ─────────────────────────

exports.sendInvitesNow = onCall({ timeoutSeconds: 540, secrets }, async (req) => {
  const s = await requireOrgAdmin(req);
  const date = requireDate(req.data && req.data.date);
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
  const s = await requireOrgAdmin(req);
  const date = requireDate(req.data && req.data.date);
  if (!(await templateReady("reminder", s))) throw new HttpsError("failed-precondition", `${NOT_APPROVED} Try again in a little while.`);
  const result = await sendReminder(date, s);
  await od(s, `events/${date}`).set({ reminderSentAt: Timestamp.now() }, { merge: true });
  return result;
});

exports.sendTestMessage = onCall({ secrets }, async (req) => {
  const s = await requireOrgAdmin(req);
  const id = req.data && req.data.memberId;
  if (!id || typeof id !== "string") throw new HttpsError("invalid-argument", "memberId required");
  const snap = await od(s, `members/${id}`).get();
  if (!snap.exists) throw new HttpsError("not-found", "Member not found");
  const m = snap.data();
  const vars = { name: firstName(m.name), minyan: s.minyanName, shul: s.minyanName };
  const text = U.fillTemplate(s.welcomeTemplate, vars);
  const r = await sendMessage(m, text, s, "welcome", vars);
  await oc(s, "logs").add({
    at: FieldValue.serverTimestamp(), type: "test", date: null,
    memberId: id, name: m.name || "", ok: r.ok, error: r.error || null, wamid: r.id || null,
  });
  return r;
});

// HQ only: the shared WhatsApp number, its webhook and the message templates.
exports.whatsappStatus = onCall({ secrets }, async (req) => {
  requireSuper(req);
  const g = await getGlobal();
  const s = U.withDefaults({});
  const key = await webhookSecret();
  const webhook = { url: `${baseUrl(s)}/api/whatsapp?key=${encodeURIComponent(key)}`, verifyToken: key };
  const tsnap = await db.doc("system/templates").get();
  const templates = tsnap.exists ? tsnap.get("byLang") || null : null;
  try {
    return { ...(await cloud.getState(wa(s))), webhook, templates, lastIncomingAt: g.cloudLastIncomingAt || null };
  } catch (err) {
    return { state: "error", error: `Can't reach WhatsApp: ${err.message}`, webhook, templates };
  }
});

// HQ only: delete an organization and everything in it.
exports.deleteOrg = onCall({ timeoutSeconds: 540 }, async (req) => {
  requireSuper(req);
  const org = req.data && req.data.org;
  if (!U.isValidOrgId(org)) throw new HttpsError("invalid-argument", "Organization required.");
  await db.recursiveDelete(db.doc(`orgs/${org}`));
  return { ok: true };
});

// HQ only, when the super admin clicks "Submit to Meta": submit the templates that are
// missing in Meta for one language (e.g. a new English-speaking organization). Never runs by
// itself; templates that already exist in Meta (in any state) are left alone.
exports.submitTemplates = onCall({ timeoutSeconds: 120, secrets }, async (req) => {
  requireSuper(req);
  const lang = req.data && req.data.lang;
  if (lang !== "pt_BR" && lang !== "en") throw new HttpsError("invalid-argument", "Unknown language.");
  const langKey = lang === "pt_BR" ? "pt" : "en";
  const g = await getGlobal();
  const c = wa(U.withDefaults({ language: langKey }));
  if (!cloud.isConfigured(c)) throw new HttpsError("failed-precondition", "WhatsApp isn't set up.");
  const waba = await cloud.findWaba(c, g.wabaId);
  if (waba.error) throw new HttpsError("failed-precondition", waba.error);
  const tl = await cloud.listTemplates(c, waba.id);
  if (tl.error) throw new HttpsError("failed-precondition", tl.error);
  const ref = db.doc("system/templates");
  const prev = await ref.get();
  const created = (prev.exists && prev.get("created")) || [];
  const results = [];
  for (const def of META_TEMPLATES) {
    if (tl.templates.some((t) => t.name === def.name && t.language === lang)) continue;
    const r = await cloud.createTemplate(c, waba.id, def, langKey, def.buttons ? META_BUTTONS[def.buttons][langKey] : null);
    if (!created.includes(`${def.name}:${lang}`)) created.push(`${def.name}:${lang}`);
    results.push({ name: def.name, ok: r.ok, error: r.error || null });
    logger.info(`templates: HQ submitted ${def.name} (${lang}): ${r.ok ? "ok" : r.error}`);
  }
  await ref.set({ created }, { merge: true });
  // Refresh the status shown in HQ right away (instead of waiting for the 10-minute check).
  const orgs = await db.collection("orgs").get();
  const list = (await Promise.all(orgs.docs.map((d) => getSettings(d.id)))).filter(Boolean);
  await syncTemplates(list).catch((err) => logger.warn(`templates: ${err.message}`));
  return { submitted: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) };
});

// HQ only: copy the data from before organizations into Beit Chabad Curitiba now
// (the 10-minute check also does it by itself).
exports.migrateLegacyNow = onCall({ timeoutSeconds: 540 }, async (req) => {
  requireSuper(req);
  return (await migrateLegacy()) || { copied: 0 };
});

// ───────────────────────── public HTTP API (/api/*) ─────────────────────────

async function memberByToken(token) {
  if (!token || typeof token !== "string" || token.length > 64) return null;
  const snap = await db.collectionGroup("members").where("token", "==", token).limit(5).get();
  const d = snap.docs.find((x) => orgOf(x.ref));
  return d ? { id: d.id, org: orgOf(d.ref), ...d.data() } : null;
}

async function rsvpView(date, member, s, now) {
  const [evSnap, rSnap] = await Promise.all([
    od(s, `events/${date}`).get(),
    od(s, `events/${date}/responses/${member.id}`).get(),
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
  const member = await memberByToken(token);
  const s = (member && (await getSettings(member.org))) || U.withDefaults({});
  if (!member || !s.org) return res.status(404).json({ error: U.apiText(s, "notFound"), lang: s.language });
  const now = U.nowIn(s.timezone);

  const day = U.isValidEventId(date) && U.parseEventId(date).date;
  if (!day || day < U.addDays(now.date, -1) || day > U.addDays(now.date, 14)) {
    return res.status(400).json({ error: U.apiText(s, "linkInvalid"), lang: s.language });
  }

  if (req.method === "POST") {
    const answer = src.a;
    if (answer !== "yes" && answer !== "no") return res.status(400).json({ error: U.apiText(s, "invalidAnswer") });
    const view = await rsvpView(date, member, s, now);
    if (view.closed) return res.status(409).json({ error: U.apiText(s, "started"), ...view });
    await ensureEvent(date, s);
    await od(s, `events/${date}/responses/${member.id}`).set({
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
  const org = String((req.query && req.query.o) || (req.body && req.body.o) || DEFAULT_ORG);
  const s = await getSettings(org);
  if (!s) return res.status(404).json({ error: "Not found", lang: "en" });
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

  const count = (await oc(s, "members").count().get()).data().count;
  if (!U.hasRoom(count, s.maxMembers)) return res.status(409).json({ error: U.apiText(s, "full") });

  const dup = await oc(s, "members")
    .where("phone", "in", U.phoneVariants(phone).map((d) => `+${d}`)).limit(1).get();
  if (!dup.empty) return res.status(409).json({ error: U.apiText(s, "duplicate") });

  const approval = s.joinRequiresApproval !== false;
  const welcomeVars = { name: firstName(name), minyan: s.minyanName, shul: s.minyanName };
  const welcome = U.fillTemplate(s.welcomeTemplate, welcomeVars);
  if (!approval) await sendMessage({ phone }, welcome, s, "welcome", welcomeVars);

  await oc(s, "members").add({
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

/** This phone number's membership in each organization: [{ id, org, ...member }]. */
async function membersByPhone(digits) {
  const variants = U.phoneVariants(digits).map((d) => `+${d}`);
  const snap = await db.collectionGroup("members").where("phone", "in", variants).limit(30).get();
  return snap.docs.filter((d) => orgOf(d.ref)).map((d) => ({ id: d.id, org: orgOf(d.ref), ...d.data() }));
}

/** Is minyan `id` open for answers (invited and not started)? Returns its data or null. */
async function openEvent(id, s, now) {
  const snap = await od(s, `events/${id}`).get();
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
async function processReply(msg) {
  const button = U.parsePayload(msg.payload);
  const answer = button ? button.answer : U.parseReply(msg.text);
  if (!answer) return; // normal chat: leave it for a human to read

  // The same person can be on the list of several organizations. A button says which one
  // (buttons from before organizations belong to the first); a typed answer goes to the
  // organization that has a minyan open for them, the most recently invited one first.
  let candidates = (await membersByPhone(msg.digits)).filter((m) => m.active);
  if (button && button.date) candidates = candidates.filter((m) => m.org === (button.org || DEFAULT_ORG));
  let best = null;
  for (const m of candidates) {
    const os = await getSettings(m.org);
    if (!os) continue;
    const p = await answerPlan(os, U.nowIn(os.timezone), answer, button);
    if (!p.length) continue;
    const at = Math.max(...p.map((x) => (x.ev.invitesSentAt ? x.ev.invitesSentAt.toMillis() : 0)));
    if (!best || at > best.at) best = { member: m, s: os, plan: p, at };
  }
  if (!best) return;
  const { member, s, plan } = best;

  // Record the answer(s) and decide on a reply in one transaction, so the same message
  // delivered twice (webhook retries) or a burst of messages gets at most one reply.
  // Reply bookkeeping lives on the last minyan of the plan.
  const refs = plan.map((p) => od(s, `events/${p.id}/responses/${member.id}`));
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
    const all = await oc(s, `events/${p.id}/responses`).where("status", "==", "yes").get();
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
  const s = await getGlobal();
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
    const q = await db.collectionGroup("logs").where("wamid", "==", st.id).limit(5).get();
    const doc = q.docs.find((d) => orgOf(d.ref));
    if (!doc) continue;
    if (st.status === "failed") await doc.ref.update({ ok: false, delivery: "failed", error: st.error });
    else if (doc.get("delivery") !== "read") await doc.ref.update({ delivery: st.status });
  }

  const msgs = cloud.parseWebhook(req.body || {});
  if (msgs.length) await db.doc("settings/main").set({ cloudLastIncomingAt: Timestamp.now() }, { merge: true });
  for (const msg of msgs) {
    if (msg.ts && Date.now() / 1000 - msg.ts > 15 * 60) continue; // late re-delivery
    await processReply(msg);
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
