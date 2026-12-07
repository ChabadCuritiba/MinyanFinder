// Pure helpers (no Firebase imports) so they can be unit tested.

const DEFAULT_SETTINGS = {
  minyanName: "Minyan",
  minyanTime: "07:00",
  required: 10,
  timezone: "America/Sao_Paulo",
  locale: "en-GB",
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
  // How WhatsApp messages are sent: "evolution" (your own number, replies work) or "callmebot".
  whatsappProvider: "evolution",
  evolutionUrl: "",
  evolutionInstance: "minyan",
  evolutionApiKey: "",
  inviteTemplate:
    "Shalom {name}! 👋\n\nAre you coming to *{minyan}* tomorrow, {date} at *{time}*?\n\n{replyHint}✅ Yes, I'm coming:\n{yesLink}\n\n❌ No, I can't:\n{noLink}",
  reminderTemplate:
    "🚨 {name}, we are only *{missing}* short for the {minyan} on {date} at {time}! ({yes}/{required} confirmed)\n\nCan you make it? {replyHint}{yesLink}",
  // Replies sent back when someone answers by WhatsApp (Evolution only).
  ackYesTemplate: "✅ Thanks {name}, you're confirmed for {date} at {time}! ({yes}/{required})",
  ackNoTemplate: "👍 Thanks for letting us know, {name}. If plans change, just reply *YES*.",
  completeTemplate:
    "✅ We have a minyan! {yes}/{required} confirmed for {minyan} on {date} at {time}. See you there, {name}!",
  welcomeTemplate:
    "Shalom {name}! You're now on the {minyan} WhatsApp list. You'll get a message the evening before asking if you're coming. 🙏",
};

function withDefaults(settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  s.required = Math.max(1, parseInt(s.required, 10) || 10);
  s.reminderMissing = Math.max(1, parseInt(s.reminderMissing, 10) || 1);
  if (!Array.isArray(s.minyanDays) || s.minyanDays.length !== 7) {
    s.minyanDays = DEFAULT_SETTINGS.minyanDays;
  }
  return s;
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

/** Text inserted for {replyHint}: only when replies can be read (Evolution). */
function replyHint(s) {
  return s.whatsappProvider === "evolution" ? "Just reply *YES* or *NO* to this message, or tap:\n\n" : "";
}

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

module.exports = {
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
  parseReply,
  phoneVariants,
  normalizePhone,
  dueAutoMessages,
};
