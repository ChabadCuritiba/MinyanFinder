// Pure helpers (no Firebase imports) so they can be unit tested.
const { TEMPLATES, OLD_DEFAULTS, ANSWER, REPLY_HINT, LOCALES } = require("./templates");

const DEFAULT_SETTINGS = {
  // Shul name, shown in messages as {shul} (also {minyan}).
  minyanName: "Minyan",
  // Language of WhatsApp messages and of the pages members open: "en" or "pt".
  language: "en",
  minyanTime: "07:00",
  // Shabbat (turned on with Saturday in minyanDays): two minyanim, both asked about on Friday.
  shabbatNightTime: "19:30", // Friday night
  shabbatDayTime: "10:00", // Shabbat morning
  required: 10,
  timezone: "America/Sao_Paulo",
  // Index 0 = Sunday … 6 = Saturday. Which days have a minyan that needs RSVPs.
  minyanDays: [true, true, true, true, true, true, false],
  // Time (the day BEFORE the minyan) when the "are you coming tomorrow?" message goes out.
  inviteTime: "20:00",
  // On Friday (when the Shabbat guard is on) invitations go out earlier, before Shabbat.
  fridayInviteTime: "12:00",
  autoInvites: true,
  // Automatic "we're only N short!" alert.
  autoReminder: true,
  reminderMissing: 1,
  reminderIncludeNo: false,
  // Tell everyone who said yes when the minyan is complete.
  notifyWhenComplete: true,
  // Never send automatic messages between Friday shabbatStart and Saturday shabbatEnd.
  // Anything that was due in that window goes out right after Shabbat ends.
  shabbatGuard: true,
  shabbatStart: "17:00",
  shabbatEnd: "21:00",
  // Pause every automatic message (holidays, vacation …).
  paused: false,
  // Public sign-up page (join.html). New sign-ups wait for admin approval.
  joinEnabled: true,
  joinRequiresApproval: true,
  // Public URL of the site. Empty = https://<project-id>.web.app
  appUrl: "",
  // Messages go through the official WhatsApp Business API (members' replies are read).
  whatsappProvider: "cloud",
  wabaId: "", // WhatsApp Business Account ID; only needed if it can't be found automatically
  // Message texts: empty = the default for the chosen language (lib/templates.js).
  inviteTemplate: "",
  reminderTemplate: "",
  completeTemplate: "",
  welcomeTemplate: "",
  ackYesTemplate: "",
  ackNoTemplate: "",
};

function withDefaults(settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  s.required = Math.max(1, parseInt(s.required, 10) || 10);
  s.reminderMissing = Math.max(1, parseInt(s.reminderMissing, 10) || 1);
  if (!Array.isArray(s.minyanDays) || s.minyanDays.length !== 7) {
    s.minyanDays = DEFAULT_SETTINGS.minyanDays;
  }
  if (!TEMPLATES[s.language]) s.language = "en";
  s.locale = LOCALES[s.language];
  for (const k of Object.keys(TEMPLATES[s.language])) {
    const v = String(s[k] || "").trim();
    if (!v || OLD_DEFAULTS.includes(v)) s[k] = TEMPLATES[s.language][k];
  }
  // The replies after someone answers are fixed (not editable in the dashboard).
  s.ackYesTemplate = TEMPLATES[s.language].ackYesTemplate;
  s.ackNoTemplate = TEMPLATES[s.language].ackNoTemplate;
  return s;
}

/**
 * Minyan ids: "YYYY-MM-DD" is that day's minyan (on Saturday: Shabbat morning) and
 * "YYYY-MM-DD-night" is the Friday-night minyan. Returns { date, night } or null.
 */
function parseEventId(id) {
  const m = /^(\d{4}-\d{2}-\d{2})(-night)?$/.exec(String(id || ""));
  if (!m || !isValidDate(m[1])) return null;
  return { date: m[1], night: !!m[2] };
}
const isValidEventId = (id) => !!parseEventId(id);

/** Is this one of the two Shabbat minyanim (Friday night or Shabbat morning)? */
function isShabbatEvent(id) {
  const e = parseEventId(id);
  return !!e && (e.night || weekdayOf(e.date) === 6);
}

/** The two Shabbat minyanim that belong together: { night: "<fri>-night", day: "<sat>" }. */
function shabbatPair(id) {
  const e = parseEventId(id);
  const sat = e.night ? addDays(e.date, 1) : e.date;
  return { night: `${addDays(sat, -1)}-night`, day: sat };
}

/** Start time of a minyan. */
function eventTime(id, s) {
  const e = parseEventId(id);
  if (e && e.night) return s.shabbatNightTime || "19:30";
  if (e && weekdayOf(e.date) === 6) return s.shabbatDayTime || "10:00";
  return s.minyanTime;
}

/** "sábado, 12 de dezembro" / "sexta-feira, 11 de dezembro, à noite". */
function eventLabel(id, s) {
  const e = parseEventId(id);
  const d = formatDate(e.date, s.locale);
  if (!e.night) return d;
  return s.language === "pt" ? `${d}, à noite` : `${d}, evening`;
}

/** Current local date/time in a timezone: { date: "YYYY-MM-DD", time: "HH:MM" } */
function nowIn(tz, at = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

function isValidDate(dateStr) {
  return typeof dateStr === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) &&
    !isNaN(new Date(`${dateStr}T12:00:00Z`));
}

function formatDate(dateStr, locale = "en-GB") {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString(locale, {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

/** True while automatic messages must not go out because of Shabbat. */
function isShabbatQuiet(now, s) {
  if (!s.shabbatGuard) return false;
  const wd = weekdayOf(now.date);
  return (wd === 5 && now.time >= s.shabbatStart) || (wd === 6 && now.time < s.shabbatEnd);
}

/** Has the minyan on `date` (at `minyanTime`) already started? */
function isPast(date, minyanTime, now) {
  return date < now.date || (date === now.date && now.time >= minyanTime);
}

function fillTemplate(tpl, vars) {
  return String(tpl || "")
    .replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Evolution and the official API receive members' replies; CallMeBot can't. */
const canReadReplies = (s) => s.whatsappProvider === "evolution" || s.whatsappProvider === "cloud";

/** Text inserted for {replyHint}: only when replies can be read. */
function replyHint(s) {
  return canReadReplies(s) ? REPLY_HINT[s.language] || REPLY_HINT.en : "";
}

/**
 * Values for {{1}}, {{2}} … of each WhatsApp Business template, in order.
 * The templates created in WhatsApp Manager must use exactly these (see README).
 */
const TEMPLATE_PARAMS = {
  invite: ["name", "date", "time", "shul"],
  reminder: ["name", "date", "time", "missing", "shul"],
  complete: ["name", "date", "time", "shul"],
  welcome: ["name", "shul"],
  shabbat: ["name", "nightTime", "dayTime", "shul"],
};
const templateParams = (kind, vars) => (TEMPLATE_PARAMS[kind] || []).map((k) => vars[k]);

/**
 * Quick-reply button payloads: "yes:<minyan id>" / "no:<minyan id>", and for the Shabbat
 * invitation "night|day|both|none:<saturday>".
 */
/** Organization ids: lower-case letters, digits and dashes. */
const isValidOrgId = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,59}$/.test(id);

/**
 * Button payload "answer[:date[:org]]". Buttons sent before there were several
 * organizations have no org (they belong to the first organization).
 */
function parsePayload(payload) {
  const m = /^(yes|no|night|day|both|none)(?::(\d{4}-\d{2}-\d{2}(?:-night)?))?(?::([a-z0-9][a-z0-9-]{0,59}))?$/.exec(String(payload || ""));
  return m ? { answer: m[1], date: m[2] || null, org: m[3] || null } : null;
}

/** Shabbat invitation button → answer for each of the two minyanim. */
const SHABBAT_ANSWERS = {
  night: { night: "yes", day: "no" },
  day: { night: "no", day: "yes" },
  both: { night: "yes", day: "yes" },
  none: { night: "no", day: "no" },
};

/**
 * Text for {answer}: how to answer. Evolution reads replies, so by default it's just
 * "reply YES or NO"; CallMeBot can't, so it gets the ✅/❌ links.
 */
function answerText(s, yesLink, noLink) {
  const a = ANSWER[s.language] || ANSWER.en;
  const links = fillTemplate(a.links, { yesLink, noLink });
  if (!canReadReplies(s)) return links;
  return s.includeLinks ? `${a.reply}\n\n${links}` : a.reply;
}

/** Texts the public pages (RSVP, sign-up) show, in the members' language. */
const API_TEXT = {
  en: {
    linkInvalid: "This link is no longer valid.",
    notFound: "We couldn't find you on the list.",
    invalidAnswer: "Invalid answer.",
    started: "This minyan already started.",
    closed: "Sign-ups are closed.",
    name: "Please enter your name.",
    phone: "Enter your WhatsApp number with area code, e.g. 41 99999-9999.",
    apikey: "That API key doesn't look right.",
    duplicate: "This number is already on the list.",
    full: "This list is full. Please contact the shul.",
    sendFailed: "We couldn't send you a WhatsApp message. Please check your number and API key.",
    error: "Something went wrong. Please try again.",
  },
  pt: {
    linkInvalid: "Este link não é mais válido.",
    notFound: "Não encontramos você na lista.",
    invalidAnswer: "Resposta inválida.",
    started: "Este minyan já começou.",
    closed: "As inscrições estão fechadas.",
    name: "Por favor, digite seu nome.",
    phone: "Digite seu WhatsApp com DDD, por exemplo 41 99999-9999.",
    apikey: "Essa chave de API não parece correta.",
    duplicate: "Este número já está na lista.",
    full: "Esta lista está cheia. Fale com a sinagoga.",
    sendFailed: "Não conseguimos enviar uma mensagem no seu WhatsApp. Confira o número e a chave de API.",
    error: "Algo deu errado. Tente novamente.",
  },
};
const apiText = (s, key) => (API_TEXT[s && s.language] || API_TEXT.en)[key];

/**
 * Understand a WhatsApp reply. Returns "yes", "no" or null.
 * Works for Portuguese, English and Hebrew short answers, numbers and emoji.
 */
function parseReply(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 60) return null;
  if (/^(👍|✅|✔️|☑️|🙋|💪|🙌)/u.test(raw)) return "yes";
  if (/^(👎|❌|✖️|🚫|😔|😞)/u.test(raw)) return "no";
  const t = raw.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[!.,?*_~"'()]/g, " ").replace(/\s+/g, " ").trim();
  if (/^(כן|אני בא|בא)( |$)/.test(t)) return "yes";
  if (/^(לא)( |$)/.test(t)) return "no";
  if (/^(nao|n|no|nope|2|negativo|infelizmente|hoje nao|amanha nao|nao vou|nao posso)( |$)/.test(t)) return "no";
  if (/^(sim|s|yes|y|yep|yeah|1|vou|eu vou|estarei|estou|confirmo|confirmado|confirmada|presente|claro|positivo|ok|okay|com certeza|pode contar)( |$)/.test(t)) return "yes";
  return null;
}

/** Brazilian mobiles may arrive with or without the 9th digit; return both forms. */
function phoneVariants(digits) {
  const d = String(digits || "").replace(/\D/g, "");
  const out = [d];
  if (d.startsWith("55")) {
    if (d.length === 12) out.push(d.slice(0, 4) + "9" + d.slice(4));
    if (d.length === 13 && d[4] === "9") out.push(d.slice(0, 4) + d.slice(5));
  }
  return [...new Set(out)];
}

/** Normalise a phone number to +<digits> (CallMeBot wants the international format). */
/**
 * Normalise a phone number to +<country><number>.
 * Numbers typed without a country code (e.g. "41 99999-8888" or "041 99999-8888")
 * are treated as Brazilian and get +55.
 */
function normalizePhone(raw, defaultCountry = "55") {
  const str = String(raw || "").trim();
  let digits = str.replace(/[^\d]/g, "");
  if (!digits) return "";
  if (str.startsWith("+")) return `+${digits}`;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.length <= 12 && digits.startsWith("0")) digits = digits.replace(/^0+/, "");
  if (digits.length <= 11 && !(digits.startsWith(defaultCountry) && digits.length >= 12)) {
    return `+${defaultCountry}${digits}`;
  }
  return `+${digits}`;
}

/**
 * Decide which automatic messages are due for an event.
 * Returns { complete: bool, reminder: bool, missing }.
 */
function dueAutoMessages(event, s) {
  const required = event.required || s.required;
  const yes = event.yes || 0;
  const missing = required - yes;
  return {
    missing,
    complete: !!s.notifyWhenComplete && missing <= 0 && !event.completeSentAt,
    reminder: !!s.autoReminder && missing > 0 && missing <= s.reminderMissing &&
      !event.reminderSentAt && !!event.invitesSentAt,
  };
}

/**
 * Does this member usually come to minyan `id`? `member.days` is optional: 7 booleans,
 * Sunday first; missing means every day. Both Shabbat minyanim (Friday night and Shabbat
 * morning) count as Saturday.
 */
function memberComes(member, id) {
  const days = member && member.days;
  if (!Array.isArray(days) || days.length !== 7) return true;
  return !!days[isShabbatEvent(id) ? 6 : weekdayOf(parseEventId(id).date)];
}

/** Is there room for one more member? `max` empty / 0 / missing = no limit. */
function hasRoom(count, max) {
  const n = Number(max);
  return !(n > 0) || Number(count || 0) < n;
}

module.exports = {
  hasRoom,
  isValidOrgId,
  memberComes,
  DEFAULT_SETTINGS,
  withDefaults,
  nowIn,
  addDays,
  weekdayOf,
  isValidDate,
  formatDate,
  isShabbatQuiet,
  isPast,
  fillTemplate,
  replyHint,
  canReadReplies,
  TEMPLATE_PARAMS,
  templateParams,
  parsePayload,
  SHABBAT_ANSWERS,
  parseEventId,
  isValidEventId,
  isShabbatEvent,
  shabbatPair,
  eventTime,
  eventLabel,
  answerText,
  apiText,
  TEMPLATES,
  parseReply,
  phoneVariants,
  normalizePhone,
  dueAutoMessages,
};
