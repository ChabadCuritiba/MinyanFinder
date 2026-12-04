// Thin wrapper around the CallMeBot WhatsApp API.
// Every recipient must activate CallMeBot once and gets their own API key:
// https://www.callmebot.com/blog/free-api-whatsapp-messages/

const ENDPOINT = "https://api.callmebot.com/whatsapp.php";

async function sendWhatsApp(phone, apikey, text) {
  if (!phone || !apikey) return { ok: false, error: "Missing phone or API key" };
  const url = `${ENDPOINT}?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apikey)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const body = (await res.text())
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const looksOk = /queued|message sent|will receive/i.test(body);
    const looksBad = /error|invalid|not\s+(?:active|allowed)|paused/i.test(body);
    const failed = !res.ok || (looksBad && !looksOk);
    return failed
      ? { ok: false, error: body.slice(0, 240) || `HTTP ${res.status}` }
      : { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 240) };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { sendWhatsApp, sleep };
