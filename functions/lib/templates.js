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
module.exports = { TEMPLATES, OLD_DEFAULTS, ANSWER, REPLY_HINT, LOCALES };
