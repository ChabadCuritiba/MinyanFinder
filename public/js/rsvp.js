import { $, $$, ICONS } from "./common.js";

$("#logo").innerHTML = ICONS.logo;
const q = new URLSearchParams(location.search);
const e = q.get("e");
const t = q.get("t");
const preset = q.get("a");
let busy = false;

const T = {
  en: {
    hello: (n) => `Shalom, ${n}!`,
    question: (m) => `Are you coming to ${m}?`,
    started: "This minyan has already started.",
    yes: "I'm coming",
    no: "Can't make it",
    soFar: "Confirmed so far",
    more: (n) => `${n} more needed`,
    complete: "Minyan complete 🎉",
    thanksYes: "Thank you! We're counting on you. You can change your answer here anytime.",
    thanksNo: "Thanks for letting us know. If plans change, just tap “I'm coming”.",
    incomplete: "This link is incomplete. Please use the link from your WhatsApp message.",
    error: "Something went wrong.",
  },
  pt: {
    hello: (n) => `Shalom, ${n}!`,
    question: (m) => `Você vem ao minyan?`,
    started: "Este minyan já começou.",
    yes: "Eu vou",
    no: "Não posso",
    soFar: "Confirmados até agora",
    more: (n) => (n === 1 ? "falta 1" : `faltam ${n}`),
    complete: "Minyan completo 🎉",
    thanksYes: "Obrigado! Contamos com você. Você pode mudar sua resposta aqui quando quiser.",
    thanksNo: "Obrigado por avisar. Se mudar de ideia, é só tocar em “Eu vou”.",
    incomplete: "Este link está incompleto. Use o link da sua mensagem no WhatsApp.",
    error: "Algo deu errado.",
  },
};
let lang = (navigator.language || "").toLowerCase().startsWith("pt") ? "pt" : "en";
const tr = () => T[lang] || T.en;

function showError(msg) {
  $("#loading").hidden = true;
  $("#content").hidden = true;
  $("#error").hidden = false;
  $("#errorText").textContent = msg;
}

function render(v) {
  $("#loading").hidden = true;
  $("#content").hidden = false;
  if (T[v.lang]) lang = v.lang;
  const L = tr();
  document.documentElement.lang = lang === "pt" ? "pt-BR" : "en";
  $("#yesLabel").textContent = L.yes;
  $("#noLabel").textContent = L.no;
  $("#soFar").textContent = L.soFar;
  $("#minyanName").textContent = v.minyan;
  document.title = `${v.minyan} · RSVP`;
  $("#greeting").textContent = L.hello(v.name);
  $("#question").textContent = v.closed ? L.started : L.question(v.minyan);
  $("#whenLabel").textContent = v.dateLabel;
  $("#whenTime").textContent = v.time;

  $$(".choice").forEach((b) => {
    b.classList.toggle("selected", b.dataset.a === v.status);
    b.disabled = v.closed;
  });

  const pct = Math.min(100, Math.round((v.yes / v.required) * 100));
  $("#meter span").style.width = pct + "%";
  $("#meter").classList.toggle("full", v.yes >= v.required);
  const missing = v.required - v.yes;
  $("#countText").textContent = missing > 0
    ? `${v.yes} / ${v.required} · ${L.more(missing)}`
    : `${v.yes} / ${v.required} · ${L.complete}`;

  $("#result").textContent =
    v.status === "yes" ? L.thanksYes :
    v.status === "no" ? L.thanksNo :
    "";
}

async function api(method, body) {
  const url = method === "GET" ? `/api/rsvp?e=${encodeURIComponent(e)}&t=${encodeURIComponent(t)}` : "/api/rsvp";
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || tr().error), { data });
  return data;
}

async function answer(a) {
  if (busy) return;
  busy = true;
  $("#result").innerHTML = '<span class="spinner"></span>';
  try {
    render(await api("POST", { e, t, a }));
    // Drop ?a= from the URL so a refresh doesn't resubmit.
    history.replaceState(null, "", `?e=${encodeURIComponent(e)}&t=${encodeURIComponent(t)}`);
  } catch (err) {
    if (err.data && err.data.name) render(err.data);
    $("#result").textContent = err.message;
  } finally {
    busy = false;
  }
}

$$(".choice").forEach((b) => b.addEventListener("click", () => answer(b.dataset.a)));

(async () => {
  if (!e || !t) return showError(tr().incomplete);
  try {
    const v = await api("GET");
    render(v);
    if ((preset === "yes" || preset === "no") && !v.closed && v.status !== preset) answer(preset);
  } catch (err) {
    showError(err.message);
  }
})();
