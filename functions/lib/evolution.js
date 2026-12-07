// Client for a self-hosted Evolution API server (https://github.com/evolution-foundation/evolution-api).
// Messages are sent from your own WhatsApp number (linked by scanning a QR code),
// so members don't need to set anything up, and their replies come back by webhook.

function config(s) {
  return {
    url: String(s.evolutionUrl || "").trim().replace(/\/+$/, ""),
    instance: String(s.evolutionInstance || "minyan").trim().toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "minyan",
    apiKey: String(s.evolutionApiKey || "").trim(),
  };
}

const isConfigured = (c) => !!(c.url && c.instance && c.apiKey);

async function call(c, method, path, body) {
  const res = await fetch(`${c.url}${path}`, {
    method,
    headers: { apikey: c.apiKey, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = { raw };
  }
  return { ok: res.ok, status: res.status, data };
}

function errorText(r) {
  const d = r.data || {};
  const m = (d.response && d.response.message) ?? d.message ?? d.error ?? d.raw ?? "";
  return `HTTP ${r.status}: ${typeof m === "string" ? m : JSON.stringify(m)}`.slice(0, 240);
}

const inst = (c) => encodeURIComponent(c.instance);

/** Send a text message. `phone` may contain + and spaces. */
async function sendText(c, phone, text) {
  if (!isConfigured(c)) return { ok: false, error: "WhatsApp server (Evolution API) is not set up in Settings." };
  const number = String(phone || "").replace(/\D/g, "");
  if (!number) return { ok: false, error: "Missing phone number" };
  try {
    const r = await call(c, "POST", `/message/sendText/${inst(c)}`, { number, text });
    return r.ok ? { ok: true } : { ok: false, error: errorText(r) };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 240) };
  }
}

/** "open" = connected, "connecting", "close", or "missing" if the instance doesn't exist yet. */
async function getState(c) {
  if (!isConfigured(c)) return { state: "not_configured" };
  const r = await call(c, "GET", `/instance/connectionState/${inst(c)}`);
  if (r.status === 404) return { state: "missing" };
  if (r.status === 401 || r.status === 403) return { state: "error", error: "The API key was rejected." };
  if (!r.ok) return { state: "error", error: errorText(r) };
  return { state: (r.data.instance && r.data.instance.state) || r.data.state || "unknown" };
}

/**
 * Make sure the instance exists, point its webhook at us, and return a QR code
 * (base64 data URL) if the phone still has to be linked.
 */
async function connect(c, webhookUrl) {
  let st = await getState(c);
  if (st.state === "error" || st.state === "not_configured") return st;
  if (st.state === "missing") {
    const cr = await call(c, "POST", "/instance/create", {
      instanceName: c.instance,
      integration: "WHATSAPP-BAILEYS",
      qrcode: true,
    });
    if (!cr.ok && cr.status !== 403) return { state: "error", error: errorText(cr) };
  }

  const wh = await call(c, "POST", `/webhook/set/${inst(c)}`, {
    webhook: { enabled: true, url: webhookUrl, byEvents: false, base64: false, events: ["MESSAGES_UPSERT"] },
  });
  if (!wh.ok) return { state: "error", error: `Couldn't set webhook: ${errorText(wh)}` };

  st = await getState(c);
  if (st.state === "open") return st;

  const q = await call(c, "GET", `/instance/connect/${inst(c)}`);
  if (!q.ok) return { state: "error", error: errorText(q) };
  let qr = q.data.base64 || (q.data.qrcode && q.data.qrcode.base64) || null;
  if (qr && !qr.startsWith("data:")) qr = `data:image/png;base64,${qr}`;
  return { state: st.state, qr, pairingCode: q.data.pairingCode || null };
}

/** Pull (phoneDigits, text) out of one incoming message from the webhook payload. */
/** Digits of a WhatsApp id such as "5541999998888:12@s.whatsapp.net". */
const jidDigits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");

function parseIncoming(d) {
  if (!d || !d.key || d.key.fromMe) return null;
  let jid = d.key.remoteJid || "";
  if (jid.includes("@lid") && d.key.remoteJidAlt) jid = d.key.remoteJidAlt;
  if (!jid.endsWith("@s.whatsapp.net")) return null; // ignore groups, status, unknown ids
  const digits = jidDigits(jid);
  const m = d.message || {};
  const text =
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.buttonsResponseMessage && m.buttonsResponseMessage.selectedDisplayText) ||
    (m.reactionMessage && m.reactionMessage.text) ||
    "";
  const ts = Number(d.messageTimestamp && (d.messageTimestamp.low ?? d.messageTimestamp)) || 0;
  return digits ? { digits, text: String(text), pushName: d.pushName || "", id: String(d.key.id || ""), ts } : null;
}

module.exports = { config, isConfigured, sendText, getState, connect, parseIncoming, jidDigits };
