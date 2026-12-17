const test = require("node:test");
const assert = require("node:assert");
const U = require("../lib/util");

const s = U.withDefaults({});

test("nowIn converts to the minyan timezone", () => {
  // 2026-12-04 02:30 UTC is still 2026-12-03 23:30 in São Paulo (UTC-3)
  const n = U.nowIn("America/Sao_Paulo", new Date("2026-12-04T02:30:00Z"));
  assert.deepStrictEqual(n, { date: "2026-12-03", time: "23:30" });
});

test("addDays crosses month/year boundaries", () => {
  assert.strictEqual(U.addDays("2026-12-31", 1), "2027-01-01");
  assert.strictEqual(U.addDays("2026-03-01", -1), "2026-02-28");
});

test("Shabbat guard: Friday evening and Saturday until shabbatEnd", () => {
  assert.strictEqual(U.isShabbatQuiet({ date: "2026-12-04", time: "16:59" }, s), false); // Fri
  assert.strictEqual(U.isShabbatQuiet({ date: "2026-12-04", time: "17:00" }, s), true);
  assert.strictEqual(U.isShabbatQuiet({ date: "2026-12-05", time: "20:59" }, s), true); // Sat
  assert.strictEqual(U.isShabbatQuiet({ date: "2026-12-05", time: "21:00" }, s), false);
  assert.strictEqual(U.isShabbatQuiet({ date: "2026-12-05", time: "12:00" }, { ...s, shabbatGuard: false }), false);
});

test("alert fires when exactly the configured number is missing", () => {
  const ev = { required: 10, yes: 9, invitesSentAt: 1 };
  assert.deepStrictEqual(U.dueAutoMessages(ev, s), { missing: 1, complete: false, reminder: true });
  assert.strictEqual(U.dueAutoMessages({ ...ev, yes: 8 }, s).reminder, false);
  assert.strictEqual(U.dueAutoMessages({ ...ev, yes: 8 }, { ...s, reminderMissing: 2 }).reminder, true);
  assert.strictEqual(U.dueAutoMessages({ ...ev, reminderSentAt: 1 }, s).reminder, false);
  assert.strictEqual(U.dueAutoMessages({ ...ev, invitesSentAt: null }, s).reminder, false);
  assert.strictEqual(U.dueAutoMessages(ev, { ...s, autoReminder: false }).reminder, false);
});

test("complete message fires once when full", () => {
  const ev = { required: 10, yes: 10, invitesSentAt: 1 };
  assert.strictEqual(U.dueAutoMessages(ev, s).complete, true);
  assert.strictEqual(U.dueAutoMessages(ev, s).reminder, false);
  assert.strictEqual(U.dueAutoMessages({ ...ev, completeSentAt: 1 }, s).complete, false);
});

test("isPast", () => {
  const now = { date: "2026-12-04", time: "07:00" };
  assert.strictEqual(U.isPast("2026-12-04", "07:00", now), true);
  assert.strictEqual(U.isPast("2026-12-04", "07:01", now), false);
  assert.strictEqual(U.isPast("2026-12-03", "23:00", now), true);
});

test("fillTemplate keeps unknown placeholders", () => {
  assert.strictEqual(U.fillTemplate("Hi {name} {x}", { name: "Moshe" }), "Hi Moshe {x}");
});

test("normalizePhone", () => {
  assert.strictEqual(U.normalizePhone("+55 (41) 99999-1234"), "+5541999991234");
  assert.strictEqual(U.normalizePhone("55 41 99999-1234"), "+5541999991234");
  assert.strictEqual(U.normalizePhone("41 99999-1234"), "+5541999991234"); // local mobile
  assert.strictEqual(U.normalizePhone("(41) 3333-4444"), "+554133334444"); // local landline
  assert.strictEqual(U.normalizePhone("041 99999-1234"), "+5541999991234"); // with trunk 0
  assert.strictEqual(U.normalizePhone("+972 50-123-4567"), "+972501234567"); // Israel with +
  assert.strictEqual(U.normalizePhone("00972501234567"), "+972501234567");
  assert.strictEqual(U.normalizePhone("+1 305 555 0100"), "+13055550100");
  assert.strictEqual(U.normalizePhone(""), "");
});

test("default invite renders links when switched on", () => {
  const s = U.withDefaults({ includeLinks: true });
  const t = U.fillTemplate(s.inviteTemplate, {
    name: "Moshe", shul: "Beit Chabad", date: U.formatDate("2026-12-06"), time: "07:00",
    answer: U.answerText(s, "https://x/r.html?e=1&t=2&a=yes", "https://x/r.html?e=1&t=2&a=no"),
  });
  assert.match(t, /Sunday 6 December/);
  assert.match(t, /a=yes/);
  assert.doesNotMatch(t, /\{/);
});

test("parseReply understands short answers", () => {
  for (const t of ["Sim", "sim!", "S", "yes", "1", "Vou sim", "👍", "✅ vou", "Confirmado", "כן", "ok"]) {
    assert.strictEqual(U.parseReply(t), "yes", t);
  }
  for (const t of ["Não", "nao", "N", "no", "2", "Não vou conseguir", "❌", "👎", "לא", "infelizmente não"]) {
    assert.strictEqual(U.parseReply(t), "no", t);
  }
  for (const t of ["", "Bom dia rabino, tudo bem?", "Quem mais vai?", "a".repeat(80)]) {
    assert.strictEqual(U.parseReply(t), null, t);
  }
});

test("phoneVariants handles the Brazilian 9th digit", () => {
  assert.deepStrictEqual(U.phoneVariants("554188887777").sort(), ["554188887777", "5541988887777"].sort());
  assert.deepStrictEqual(U.phoneVariants("5541988887777").sort(), ["554188887777", "5541988887777"].sort());
  assert.deepStrictEqual(U.phoneVariants("972501234567"), ["972501234567"]);
});

test("replyHint only for Evolution, and blank lines collapse", () => {
  const ev = U.withDefaults({ whatsappProvider: "evolution" });
  const cb = U.withDefaults({ whatsappProvider: "callmebot" });
  assert.match(U.replyHint(ev), /reply \*YES\*/);
  assert.strictEqual(U.replyHint(cb), "");
  const t = U.fillTemplate(cb.inviteTemplate, { replyHint: U.replyHint(cb), name: "A" });
  assert.doesNotMatch(t, /\n\n\n/);
});

test("Portuguese: messages, date and reply hint", () => {
  const pt = U.withDefaults({ language: "pt", whatsappProvider: "evolution", minyanName: "Beit Chabad Curitiba" });
  assert.strictEqual(pt.locale, "pt-BR");
  const t = U.fillTemplate(pt.inviteTemplate, {
    name: "Moshe", shul: pt.minyanName, date: U.formatDate("2026-12-06", pt.locale), time: "07:00",
    answer: U.answerText(pt, "Y", "N"),
  });
  assert.match(t, /Você vem ao minyan amanhã, domingo, 6 de dezembro, às \*07:00\*\?/);
  assert.match(t, /📍 \*Beit Chabad Curitiba\*/);
  assert.match(t, /Responda \*SIM\* ou \*NÃO\*/);
  assert.doesNotMatch(t, /\{/);
});

test("saved custom texts win over language defaults; empty falls back", () => {
  const s1 = U.withDefaults({ language: "pt", inviteTemplate: "Oi {name}" });
  assert.strictEqual(s1.inviteTemplate, "Oi {name}");
  assert.match(s1.reminderTemplate, /falta só/);
  const s2 = U.withDefaults({ language: "xx", inviteTemplate: "  " });
  assert.strictEqual(s2.language, "en");
  assert.match(s2.inviteTemplate, /Are you coming/);
});

test("every template has the same placeholders in both languages", () => {
  const ph = (t) => [...t.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const k of Object.keys(U.TEMPLATES.en)) assert.strictEqual(ph(U.TEMPLATES.pt[k]), ph(U.TEMPLATES.en[k]), k);
});

test("dashboard copy of the templates is identical to the server copy", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "../../public/js/templates.js"), "utf8")
    .replace(/^export const /gm, "const ");
  const client = new Function(`${src}; return { TEMPLATES, OLD_DEFAULTS, ANSWER, REPLY_HINT, LOCALES, META_BUTTONS, META_TEMPLATES };`)();
  const server = require("../lib/templates");
  assert.deepStrictEqual(client, { ...server });
});

test("old English default texts follow the chosen language", () => {
  const { OLD_DEFAULTS } = require("../lib/templates");
  const s = U.withDefaults({ language: "pt", inviteTemplate: OLD_DEFAULTS[0] });
  assert.match(s.inviteTemplate, /Você vem ao minyan/);
});

test("{answer}: reply-only for Evolution, links for CallMeBot or when switched on", () => {
  const pt = U.withDefaults({ language: "pt" });
  assert.strictEqual(U.answerText(pt, "Y", "N"), "Responda *SIM* ou *NÃO* a esta mensagem.");
  const withLinks = U.answerText({ ...pt, includeLinks: true }, "Y", "N");
  assert.match(withLinks, /Responda \*SIM\*.*\n\n✅ Sim, eu vou:\nY\n\n❌ Não posso:\nN$/s);
  const cmb = U.answerText({ ...pt, whatsappProvider: "callmebot" }, "Y", "N");
  assert.doesNotMatch(cmb, /Responda/);
  const msg = U.fillTemplate(pt.inviteTemplate, { name: "Moshe", shul: "Beit Chabad", date: "d", time: "07:00", answer: U.answerText(pt, "Y", "N") });
  assert.doesNotMatch(msg, /http|Y\n/);
  assert.match(msg, /📍 \*Beit Chabad\*\n\nResponda \*SIM\* ou \*NÃO\* a esta mensagem\.$/);
});

test("button payloads and official-API webhook parsing", () => {
  assert.deepStrictEqual(U.parsePayload("yes:2026-12-12"), { answer: "yes", date: "2026-12-12", org: null });
  assert.deepStrictEqual(U.parsePayload("night:2026-12-12:beit-chabad-curitiba"), { answer: "night", date: "2026-12-12", org: "beit-chabad-curitiba" });
  assert.strictEqual(U.parsePayload("yes:2026-12-12:Bad Org"), null);
  assert.deepStrictEqual(U.parsePayload("no"), { answer: "no", date: null, org: null });
  assert.strictEqual(U.parsePayload("hello"), null);
  const cloud = require("../lib/cloud");
  const msgs = cloud.parseWebhook({ entry: [{ changes: [{ value: {
    statuses: [{ id: "s" }],
    messages: [
      { from: "554188887777", id: "a", timestamp: "100", type: "button", button: { payload: "yes:2026-12-12", text: "Sim, eu vou" } },
      { from: "5541977776666", id: "b", timestamp: "101", type: "text", text: { body: "não" } },
    ],
  } }] }] });
  assert.deepStrictEqual(msgs.map((m) => [m.digits, m.text, m.payload]), [
    ["554188887777", "Sim, eu vou", "yes:2026-12-12"],
    ["5541977776666", "não", ""],
  ]);
  assert.deepStrictEqual(U.templateParams("reminder", { name: "M", missing: 1, date: "d", time: "t", shul: "S" }), ["M", "d", "t", 1, "S"]);
});

test("Shabbat minyanim: Friday night and Shabbat morning", () => {
  assert.deepStrictEqual(U.parseEventId("2026-12-11-night"), { date: "2026-12-11", night: true });
  assert.deepStrictEqual(U.parseEventId("2026-12-12"), { date: "2026-12-12", night: false });
  assert.strictEqual(U.isValidEventId("2026-12-11-day"), false);
  assert.strictEqual(U.isShabbatEvent("2026-12-11-night"), true);
  assert.strictEqual(U.isShabbatEvent("2026-12-12"), true);
  assert.strictEqual(U.isShabbatEvent("2026-12-11"), false);
  assert.deepStrictEqual(U.shabbatPair("2026-12-11-night"), { night: "2026-12-11-night", day: "2026-12-12" });
  assert.deepStrictEqual(U.shabbatPair("2026-12-12"), { night: "2026-12-11-night", day: "2026-12-12" });
  assert.strictEqual(U.eventTime("2026-12-11-night", s), "19:30");
  assert.strictEqual(U.eventTime("2026-12-12", s), "10:00");
  assert.strictEqual(U.eventTime("2026-12-11", s), s.minyanTime);
  assert.deepStrictEqual(U.parsePayload("both:2026-12-12"), { answer: "both", date: "2026-12-12", org: null });
  assert.deepStrictEqual(U.SHABBAT_ANSWERS.night, { night: "yes", day: "no" });
  assert.deepStrictEqual(U.templateParams("shabbat", { name: "M", nightTime: "19:30", dayTime: "10:00", shul: "S" }), ["M", "19:30", "10:00", "S"]);
});

test("Meta template definitions match the parameters the server sends", () => {
  const { META_TEMPLATES, META_BUTTONS } = require("../lib/templates");
  for (const t of META_TEMPLATES) {
    const n = U.TEMPLATE_PARAMS[t.key].length;
    for (const lang of ["pt", "en"]) {
      const vars = t.body[lang].match(/\{\{\d+\}\}/g);
      assert.strictEqual(vars.length, n, `${t.name} ${lang}`);
      assert.strictEqual(t.example[lang].length, n, `${t.name} ${lang} example`);
      if (t.buttons) for (const b of META_BUTTONS[t.buttons][lang]) assert.ok(b.length <= 25, b);
    }
  }
});

test("members only get invitations on their days", () => {
  const every = { name: "A" };
  const monSat = { name: "B", days: [false, true, false, false, false, false, true] };
  assert.strictEqual(U.memberComes(every, "2026-12-15"), true);
  assert.strictEqual(U.memberComes(monSat, "2026-12-14"), true); // Monday
  assert.strictEqual(U.memberComes(monSat, "2026-12-15"), false); // Tuesday
  assert.strictEqual(U.memberComes(monSat, "2026-12-11"), false); // Friday morning
  assert.strictEqual(U.memberComes(monSat, "2026-12-11-night"), true); // Friday night = Shabbat
  assert.strictEqual(U.memberComes(monSat, "2026-12-12"), true); // Shabbat morning
});

test("reply texts are fixed, even if an old custom text is saved", () => {
  const s = U.withDefaults({ language: "pt", ackYesTemplate: "custom!" });
  assert.match(s.ackYesTemplate, /Obrigado/);
});

test("member limit", () => {
  assert.strictEqual(U.hasRoom(5, null), true);
  assert.strictEqual(U.hasRoom(5, 0), true);
  assert.strictEqual(U.hasRoom(4, 5), true);
  assert.strictEqual(U.hasRoom(5, 5), false);
});
