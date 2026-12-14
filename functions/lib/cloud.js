// Client for the official WhatsApp Business Platform (Cloud API, by Meta).
// https://developers.facebook.com/docs/whatsapp/cloud-api
//
// Rules that shape how the app uses it:
// - A business may only start a conversation with an approved *template*. So invitations
//   and alerts go out as templates (with "Sim" / "Não" quick-reply buttons).
// - Within 24 hours after a member last wrote to us (or tapped a button), normal text
//   messages are allowed: that's how the "✅ confirmed" replies are sent.

// Overridable for tests.
const GRAPH = process.env.WHATSAPP_GRAPH_URL || "https://graph.facebook.com/v23.0";

/** `creds`: { phoneNumberId, token } (set once at deploy time, see functions/index.js). */
function config(s, creds) {
  return {
    phoneNumberId: String(creds.phoneNumberId || "").replace(/\D/g, ""),
    token: String(creds.token || "").replace(/\s+/g, ""),
    lang: s.language === "pt" ? "pt_BR" : "en",
  };
}

const isConfigured = (c) => !!(c.phoneNumberId && c.token);

async function call(c, method, path, body) {
  const res = await fetch(`${GRAPH}${path}`, {
    method,
    headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Turn a Graph API error into something an admin can act on. */
function errorText(r) {
  const e = (r.data && r.data.error) || {};
  const details = (e.error_data && e.error_data.details) || "";
  switch (e.code) {
    case 190:
      return "The access token is invalid or expired. Run firebase functions:secrets:set WHATSAPP_TOKEN with a permanent token, then firebase deploy.";
    case 131047:
      return "More than 24 hours since this person last wrote to the minyan number. WhatsApp only allows approved templates now.";
    case 132001:
      return `Template not found or not approved yet in this language (${details || e.message}).`;
    case 132000:
      return `The template has a different number of {{variables}} than expected (${details || e.message}).`;
    case 131030:
      return "This number isn't on the test recipient list. Add it in Meta (API Setup → To), or use a real business number.";
    case 131026:
      return "Message couldn't be delivered. This number may not have WhatsApp.";
    case 131031:
      return "Meta has restricted the WhatsApp account. Nothing can be sent until the business is verified (Business Support Home).";
    default:
      if (/API access blocked/i.test(e.message || "")) {
        return "Meta has restricted the WhatsApp account (API access blocked). Nothing can be sent until the business is verified (Business Support Home).";
      }
      return `HTTP ${r.status}: ${e.message || JSON.stringify(r.data).slice(0, 200)}${details ? ` (${details})` : ""}`.slice(0, 300);
  }
}

const digits = (phone) => String(phone || "").replace(/\D/g, "");

async function send(c, phone, payload) {
  if (!isConfigured(c)) return { ok: false, error: "WhatsApp token / phone number ID missing. Run firebase deploy and enter them." };
  const to = digits(phone);
  if (!to) return { ok: false, error: "Missing phone number" };
  try {
    const r = await call(c, "POST", `/${c.phoneNumberId}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      ...payload,
    });
    if (r.ok) return { ok: true, id: (r.data.messages && r.data.messages[0] && r.data.messages[0].id) || null };
    return { ok: false, error: errorText(r), code: (r.data && r.data.error && r.data.error.code) || null };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 240) };
  }
}

/** Free text. Only delivered within 24h after the member last wrote to us. */
function sendText(c, phone, text) {
  return send(c, phone, { type: "text", text: { body: text, preview_url: false } });
}

/**
 * Send an approved template.
 * `params`: values for {{1}}, {{2}} … in the template body.
 * `buttons`: payloads for the template's quick-reply buttons, in order (e.g. ["yes:2026-12-12", "no:2026-12-12"]).
 */
function sendTemplate(c, phone, name, params, buttons = []) {
  const components = [];
  if (params.length) {
    components.push({
      type: "body",
      // WhatsApp rejects empty values and values with newlines/tabs or 4+ spaces.
      parameters: params.map((p) => ({ type: "text", text: String(p ?? "").replace(/\s+/g, " ").trim() || "-" })),
    });
  }
  buttons.forEach((payload, i) => components.push({
    type: "button",
    sub_type: "quick_reply",
    index: String(i),
    parameters: [{ type: "payload", payload }],
  }));
  return send(c, phone, {
    type: "template",
    template: { name, language: { code: c.lang }, components },
  });
}

/** Check the number and token: { state: "open", phone, name, quality } or an error. */
async function getState(c) {
  if (!isConfigured(c)) return { state: "not_configured" };
  const r = await call(c, "GET", `/${c.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`);
  if (!r.ok) return { state: "error", error: errorText(r) };
  return {
    state: "open",
    phone: r.data.display_phone_number || "",
    name: r.data.verified_name || "",
    quality: r.data.quality_rating || "",
  };
}

/**
 * Pull the incoming messages out of a webhook POST.
 * Returns [{ digits, text, payload, id, ts }]. Delivery receipts ("statuses") are skipped.
 */
function parseWebhook(body) {
  const out = [];
  for (const entry of (body && body.entry) || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      for (const m of v.messages || []) {
        const text =
          (m.text && m.text.body) ||
          (m.button && m.button.text) ||
          (m.interactive && m.interactive.button_reply && m.interactive.button_reply.title) ||
          (m.reaction && m.reaction.emoji) ||
          "";
        const payload =
          (m.button && m.button.payload) ||
          (m.interactive && m.interactive.button_reply && m.interactive.button_reply.id) ||
          "";
        const d = digits(m.from);
        if (d) out.push({ digits: d, text: String(text), payload: String(payload), id: String(m.id || ""), ts: Number(m.timestamp) || 0 });
      }
    }
  }
  return out;
}

/**
 * The WhatsApp Business Account (WABA) that owns our phone number. Templates live there.
 * Found from the token's own permissions (debug_token), so nothing extra has to be configured.
 */
async function findWaba(c, preferredId) {
  const hasNumber = async (id) => {
    const p = await call(c, "GET", `/${id}/phone_numbers?fields=id`);
    return p.ok && (p.data.data || []).some((n) => n.id === c.phoneNumberId);
  };
  const manual = String(preferredId || "").replace(/\D/g, "");
  if (manual) {
    if (await hasNumber(manual)) return { id: manual };
    return { error: `The WhatsApp Business Account ID ${manual} doesn't have the configured phone number (or the token can't see it).` };
  }

  // 1. The token's own permissions list the accounts it may manage.
  const r = await call(c, "GET", `/debug_token?input_token=${encodeURIComponent(c.token)}`);
  if (!r.ok) return { error: errorText(r) };
  const d = r.data.data || {};
  const granted = [...new Set([...(d.scopes || []), ...(d.granular_scopes || []).map((x) => x.scope)])];
  const ids = new Set((d.granular_scopes || [])
    .filter((x) => x.scope === "whatsapp_business_management" || x.scope === "whatsapp_business_messaging")
    .flatMap((x) => x.target_ids || []));
  // 2. Accounts of the businesses the token belongs to.
  if (!ids.size) {
    const b = await call(c, "GET", "/me/businesses?fields=id&limit=50");
    for (const biz of (b.ok && b.data.data) || []) {
      for (const edge of ["owned_whatsapp_business_accounts", "client_whatsapp_business_accounts"]) {
        const w = await call(c, "GET", `/${biz.id}/${edge}?fields=id&limit=50`);
        for (const a of (w.ok && w.data.data) || []) ids.add(a.id);
      }
    }
  }
  for (const id of ids) if (await hasNumber(id)) return { id };
  const has = granted.includes("whatsapp_business_management");
  // Meta doesn't always describe a token to itself (e.g. some system-user tokens): don't blame the token then.
  const unknown = !granted.length;
  return {
    needId: true,
    error: has || unknown
      ? "Couldn't find your WhatsApp Business Account automatically. Paste its ID below (Meta → WhatsApp → API Setup)."
      : `This token doesn't have the whatsapp_business_management permission (it has: ${granted.join(", ") || "none"}). Paste the WhatsApp Business Account ID below, or create the templates by hand.`,
  };
}

/** Templates in the account: [{ name, language, status, category }]. */
async function listTemplates(c, wabaId) {
  const out = [];
  let path = `/${wabaId}/message_templates?fields=name,language,status,category,rejected_reason&limit=100`;
  for (let i = 0; path && i < 10; i++) {
    const r = await call(c, "GET", path);
    if (!r.ok) return { error: errorText(r) };
    out.push(...(r.data.data || []));
    const next = r.data.paging && r.data.paging.next;
    path = next ? next.replace(/^https?:\/\/[^/]+\/v[\d.]+/, "") : null;
  }
  return { templates: out };
}

/** Submit a template for approval. `def` is one of META_TEMPLATES (lib/templates.js). */
async function createTemplate(c, wabaId, def, langKey, buttons) {
  const components = [{
    type: "BODY",
    text: def.body[langKey],
    example: { body_text: [def.example[langKey]] },
  }];
  if (buttons && buttons.length) {
    components.push({ type: "BUTTONS", buttons: buttons.map((text) => ({ type: "QUICK_REPLY", text })) });
  }
  const r = await call(c, "POST", `/${wabaId}/message_templates`, {
    name: def.name,
    language: langKey === "pt" ? "pt_BR" : "en",
    category: "UTILITY",
    components,
  });
  if (r.ok) return { ok: true, status: r.data.status || "PENDING", category: r.data.category || "UTILITY" };
  const e = (r.data && r.data.error) || {};
  return { ok: false, error: e.error_user_msg || errorText(r) };
}

/**
 * Delivery reports Meta sends to the webhook after a message was accepted:
 * [{ id, status: "sent" | "delivered" | "read" | "failed", error? }].
 */
function parseStatuses(body) {
  const out = [];
  for (const entry of (body && body.entry) || []) {
    for (const change of entry.changes || []) {
      for (const st of (change.value && change.value.statuses) || []) {
        const e = (st.errors && st.errors[0]) || null;
        out.push({ id: String(st.id || ""), status: String(st.status || ""), error: e ? deliveryError(e) : null, code: e ? e.code : null });
      }
    }
  }
  return out;
}

/** Why Meta didn't deliver a message, in words an admin can act on. */
function deliveryError(e) {
  const details = (e.error_data && e.error_data.details) || e.message || e.title || "";
  switch (e.code) {
    case 131042:
      return "Meta couldn't charge for this message: add a payment method (WhatsApp Manager → Settings → Payment methods, or business.facebook.com/billing_hub).";
    case 131049:
      return "Meta held this message back to protect engagement (it limits how many similar messages one person gets). It isn't a problem with the number.";
    case 131026:
      return "Couldn't be delivered: this number may not have WhatsApp, or hasn't accepted WhatsApp's latest terms.";
    case 131031:
      return "The WhatsApp account is restricted or locked by Meta (see Business Support Home).";
    case 131047:
      return "More than 24 hours since this person last wrote to the minyan number.";
    case 131056:
      return "Too many messages to this person in a short time; try again later.";
    case 132015:
    case 132016:
      return "Meta paused or disabled this template because of low quality.";
    case 130472:
      return "Meta didn't deliver it because the person is part of a Meta experiment. Nothing to fix.";
    default:
      return `Not delivered (${e.code || "?"}): ${details}`.slice(0, 300);
  }
}

module.exports = { parseStatuses, config, isConfigured, sendText, sendTemplate, getState, parseWebhook, findWaba, listTemplates, createTemplate };
