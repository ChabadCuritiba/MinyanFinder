// Default WhatsApp message texts per language.
// Keep identical to public/js/templates.js (a unit test checks this).
// Placeholders: {name} {shul} {date} {time} {yes} {required} {missing} {answer} {yesLink} {noLink} {link}
const TEMPLATES = {
  en: {
    inviteTemplate:
      "Shalom {name}! 👋\n\nAre you coming to the minyan tomorrow, {date} at *{time}*?\n📍 *{shul}*\n\n{answer}",
    reminderTemplate:
      "🚨 {name}, we are only *{missing}* short for the minyan on {date} at {time}! ({yes}/{required} confirmed)\n📍 {shul}\n\nCan you make it? {answer}",
    completeTemplate:
      "✅ We have a minyan! {yes}/{required} confirmed for {date} at {time}.\n📍 {shul}\n\nSee you there, {name}!",
    welcomeTemplate:
      "Shalom {name}! You're now on the WhatsApp list for the minyan at {shul}. The evening before each minyan you'll get a message asking if you're coming. 🙏",
    ackYesTemplate: "✅ Thanks {name}, you're confirmed for {date} at {time}! ({yes}/{required})",
    ackNoTemplate: "👍 Thanks for letting us know, {name}. If plans change, just reply *YES*.",
  },
  pt: {
    inviteTemplate:
      "Shalom {name}! 👋\n\nVocê vem ao minyan amanhã, {date}, às *{time}*?\n📍 *{shul}*\n\n{answer}",
    reminderTemplate:
      "🚨 {name}, falta só *{missing}* para o minyan de {date} às {time}! ({yes}/{required} confirmados)\n📍 {shul}\n\nVocê pode vir? {answer}",
    completeTemplate:
      "✅ Temos minyan! {yes}/{required} confirmados para {date} às {time}.\n📍 {shul}\n\nAté lá, {name}!",
    welcomeTemplate:
      "Shalom {name}! Agora você está na lista de WhatsApp do minyan ({shul}). Na véspera de cada minyan você vai receber uma mensagem perguntando se vem. 🙏",
    ackYesTemplate: "✅ Obrigado, {name}! Você está confirmado para {date} às {time}. ({yes}/{required})",
    ackNoTemplate: "👍 Obrigado por avisar, {name}. Se mudar de ideia, é só responder *SIM*.",
  },
};

// Default texts of earlier versions. A saved text equal to one of these counts as
// "not edited", so it follows the chosen language.
const OLD_DEFAULTS = [
  "Shalom {name}! 👋\n\nAre you coming to *{minyan}* tomorrow, {date} at *{time}*?\n\n{answer}",
  "🚨 {name}, we are only *{missing}* short for the {minyan} on {date} at {time}! ({yes}/{required} confirmed)\n\nCan you make it? {answer}",
  "✅ Thanks {name}, you're confirmed for {date} at {time}! ({yes}/{required})",
  "👍 Thanks for letting us know, {name}. If plans change, just reply *YES*.",
  "✅ We have a minyan! {yes}/{required} confirmed for {minyan} on {date} at {time}. See you there, {name}!",
  "Shalom {name}! You're now on the {minyan} WhatsApp list. You'll get a message the evening before asking if you're coming. 🙏",
  "Shalom {name}! 👋\n\nAre you coming to the minyan tomorrow, {date} at *{time}*?\n📍 *{shul}*\n\n{replyHint}✅ Yes, I'm coming:\n{yesLink}\n\n❌ No, I can't:\n{noLink}",
  "🚨 {name}, we are only *{missing}* short for the minyan on {date} at {time}! ({yes}/{required} confirmed)\n📍 {shul}\n\nCan you make it? {replyHint}{yesLink}",
  "Shalom {name}! 👋\n\nVocê vem ao minyan amanhã, {date}, às *{time}*?\n📍 *{shul}*\n\n{replyHint}✅ Sim, eu vou:\n{yesLink}\n\n❌ Não posso:\n{noLink}",
  "🚨 {name}, falta só *{missing}* para o minyan de {date} às {time}! ({yes}/{required} confirmados)\n📍 {shul}\n\nVocê pode vir? {replyHint}{yesLink}",
];

// What {answer} becomes: "reply YES/NO" (Evolution), the links (CallMeBot), or both.
const ANSWER = {
  en: {
    reply: "Just reply *YES* or *NO* to this message.",
    links: "✅ Yes, I'm coming:\n{yesLink}\n\n❌ No, I can't:\n{noLink}",
  },
  pt: {
    reply: "Responda *SIM* ou *NÃO* a esta mensagem.",
    links: "✅ Sim, eu vou:\n{yesLink}\n\n❌ Não posso:\n{noLink}",
  },
};

const REPLY_HINT = {
  en: "Just reply *YES* or *NO* to this message, or tap:\n\n",
  pt: "Responda *SIM* ou *NÃO* a esta mensagem, ou toque:\n\n",
};

const LOCALES = { en: "en-GB", pt: "pt-BR" };

// The WhatsApp Business templates the app sends, as created in Meta (one per language).
// {{n}} order must match TEMPLATE_PARAMS in functions/lib/util.js; button order must match
// the payloads in functions/index.js (sendMessage). Created automatically from Settings.
const META_BUTTONS = {
  yesno: { pt: ["Sim, eu vou", "Não posso"], en: ["Yes, I'm coming", "No, I can't"] },
  shabbat: {
    pt: ["Sexta à noite", "Sábado de manhã", "Os dois", "Não posso"],
    en: ["Friday night", "Shabbat morning", "Both", "Can't come"],
  },
};
const META_TEMPLATES = [
  {
    key: "invite",
    name: "minyan_presenca", // minyan_convite was classed Marketing by Meta
    buttons: "yesno",
    body: {
      pt: "Olá {{1}}, confirmação de presença no minyan de amanhã, {{2}}, às *{{3}}*.\n📍 *{{4}}*\n\nVocê vem? Responda tocando em um botão abaixo.",
      en: "Hello {{1}}, please confirm your attendance at tomorrow's minyan, {{2}} at *{{3}}*.\n📍 *{{4}}*\n\nAre you coming? Reply by tapping a button below.",
    },
    example: { pt: ["Moshe", "domingo, 13 de dezembro", "07:30", "Beit Chabad"], en: ["Moshe", "Sunday, 13 December", "07:30", "Beit Chabad"] },
  },
  {
    key: "shabbat",
    name: "minyan_shabat_convite",
    // English: minyan_shabat_convite was classed Marketing by Meta, so English uses its own name.
    langNames: { en: "minyan_shabbat_rsvp" },
    buttons: "shabbat",
    body: {
      pt: "Confirmação de presença no minyan de Shabat.\n\n{{1}}, você vem?\n🌙 Sexta à noite, às *{{2}}*\n☀️ Sábado de manhã, às *{{3}}*\n📍 *{{4}}*\n\nResponda tocando em um botão abaixo.",
      en: "Hello {{1}}, please confirm your attendance for this week's Shabbat services:\nFriday night at {{2}}\nShabbat morning at {{3}}\nLocation: {{4}}\n\nPlease reply using the buttons below.",
    },
    example: { pt: ["Moshe", "19:30", "10:00", "Beit Chabad"], en: ["Moshe", "19:30", "10:00", "Beit Chabad"] },
  },
  {
    key: "reminder",
    name: "minyan_lembrete", // minyan_alerta / minyan_aviso were classed Marketing by Meta
    buttons: "yesno",
    body: {
      pt: "Olá {{1}}, lembrete: sua confirmação de presença para o minyan de {{2}}, às {{3}}, ainda está pendente. Faltam {{4}} confirmação(ões).\n📍 {{5}}\n\nPor favor, responda tocando em um botão abaixo.",
      en: "Hello {{1}}, reminder: your RSVP for the minyan on {{2}} at {{3}} is still pending. {{4}} more confirmation(s) needed.\n📍 {{5}}\n\nPlease reply by tapping a button below.",
    },
    example: { pt: ["Moshe", "domingo, 13 de dezembro", "07:30", "1", "Beit Chabad"], en: ["Moshe", "Sunday, 13 December", "07:30", "1", "Beit Chabad"] },
  },
  {
    key: "complete",
    name: "minyan_completo",
    optional: true,
    body: {
      pt: "✅ {{1}}, temos minyan! Confirmados para {{2}} às {{3}}.\n📍 {{4}}\n\nAté lá!",
      en: "✅ {{1}}, we have a minyan! Confirmed for {{2}} at {{3}}.\n📍 {{4}}\n\nSee you there!",
    },
    example: { pt: ["Moshe", "domingo, 13 de dezembro", "07:30", "Beit Chabad"], en: ["Moshe", "Sunday, 13 December", "07:30", "Beit Chabad"] },
  },
  {
    key: "welcome",
    name: "minyan_boas_vindas",
    optional: true,
    body: {
      pt: "Shalom {{1}}! Agora você está na lista de WhatsApp do minyan ({{2}}). Na véspera de cada minyan você vai receber uma mensagem perguntando se vem. 🙏",
      en: "Shalom {{1}}! You're now on the WhatsApp list for the minyan at {{2}}. The evening before each minyan you'll get a message asking if you're coming. 🙏",
    },
    example: { pt: ["Moshe", "Beit Chabad"], en: ["Moshe", "Beit Chabad"] },
  },
];

module.exports = { TEMPLATES, OLD_DEFAULTS, ANSWER, REPLY_HINT, LOCALES, META_BUTTONS, META_TEMPLATES };
