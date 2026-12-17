import { $, $$, ICONS } from "./common.js";

$("#logo").innerHTML = ICONS.logo;

// English texts live in join.html; Portuguese ones replace them by data-i18n key.
const T = {
  en: {
    checking: "Checking…",
    submit: "Join the list",
    closed: "Sign-ups are closed right now.",
    error: "Something went wrong.",
    pending: "An admin will approve you shortly, and you'll get a welcome message on WhatsApp.",
  },
  pt: {
    title: "Entre na lista do WhatsApp",
    sub: "Receba uma mensagem na noite anterior perguntando se você vem.",
    name: "Seu nome",
    phone: "Número do WhatsApp",
    phoneHint: "Com DDD.",
    done: "Pronto!",
    doneText: "Confira o WhatsApp — acabamos de enviar uma mensagem de boas-vindas.",
    checking: "Verificando…",
    submit: "Entrar na lista",
    closed: "As inscrições estão fechadas no momento.",
    error: "Algo deu errado.",
    pending: "Um administrador vai aprovar você em breve, e você vai receber uma mensagem de boas-vindas no WhatsApp.",
  },
};
let lang = (navigator.language || "").toLowerCase().startsWith("pt") ? "pt" : "en";
const tr = () => T[lang] || T.en;

function applyLang() {
  const L = tr();
  document.documentElement.lang = lang === "pt" ? "pt-BR" : "en";
  $$("[data-i18n]").forEach((el) => {
    if (el.dataset.en === undefined) el.dataset.en = el.innerHTML;
    el.innerHTML = L[el.dataset.i18n] ?? el.dataset.en;
  });
  $("#submitBtn").textContent = L.submit;
  document.title = L.submit;
}
applyLang();

// Which organization: /join?o=<id> (links without it belong to the first organization).
const ORG = new URLSearchParams(location.search).get("o") || "";
fetch(`/api/join${ORG ? `?o=${encodeURIComponent(ORG)}` : ""}`)
  .then((r) => r.json())
  .then((info) => {
    if (T[info.lang]) lang = info.lang;
    applyLang();
    if (info.minyan) $("#shulName").textContent = info.minyan;
    if (info.joinEnabled === false) {
      $("#joinForm").innerHTML = `<p class="muted" style="text-align:center">${tr().closed}</p>`;
    }
  })
  .catch(() => {});

$("#joinForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("#submitBtn");
  $("#msg").textContent = "";
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> ${tr().checking}`;
  try {
    const res = await fetch(`/api/join${ORG ? `?o=${encodeURIComponent(ORG)}` : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: $("#name").value,
        phone: $("#phone").value,
        website: $("#website").value,
        o: ORG || undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || tr().error);
    $("#formWrap").hidden = true;
    $("#done").hidden = false;
    if (data.pending) $("#doneText").textContent = tr().pending;
  } catch (err) {
    $("#msg").textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = tr().submit;
  }
});
