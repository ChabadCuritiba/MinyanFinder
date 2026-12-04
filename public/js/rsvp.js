import { $, $$, ICONS } from "./common.js";

$("#logo").innerHTML = ICONS.logo;
const q = new URLSearchParams(location.search);
const e = q.get("e");
const t = q.get("t");
const preset = q.get("a");
let busy = false;

function showError(msg) {
  $("#loading").hidden = true;
  $("#content").hidden = true;
  $("#error").hidden = false;
  $("#errorText").textContent = msg;
}

function render(v) {
  $("#loading").hidden = true;
  $("#content").hidden = false;
  $("#minyanName").textContent = v.minyan;
  document.title = `${v.minyan} · RSVP`;
  $("#greeting").textContent = `Shalom, ${v.name}!`;
  $("#question").textContent = v.closed ? "This minyan has already started." : `Are you coming to ${v.minyan}?`;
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
    ? `${v.yes} / ${v.required} · ${missing} more needed`
    : `${v.yes} / ${v.required} · Minyan complete 🎉`;

  $("#result").textContent =
    v.status === "yes" ? "Thank you! We're counting on you. You can change your answer here anytime." :
    v.status === "no" ? "Thanks for letting us know. If plans change, just tap “I'm coming”." :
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
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { data });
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
  if (!e || !t) return showError("This link is incomplete. Please use the link from your WhatsApp message.");
  try {
    const v = await api("GET");
    render(v);
    if ((preset === "yes" || preset === "no") && !v.closed && v.status !== preset) answer(preset);
  } catch (err) {
    showError(err.message);
  }
})();
