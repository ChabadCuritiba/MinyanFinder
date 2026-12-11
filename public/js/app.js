import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut, connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc,
  collection, onSnapshot, query, orderBy, limit, serverTimestamp, where, getDocs,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getFunctions, httpsCallable, connectFunctionsEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { $, $$, esc, initials, toast, ICONS } from "./common.js";
import { TEMPLATES, OLD_DEFAULTS } from "./templates.js";

// Always admins, even without a document in /admins.
// Keep in sync with OWNER_EMAILS in functions/index.js and firestore.rules.
const OWNER_EMAILS = ["shuey@chabadcuritiba.com"];

// Must match REGION in functions/index.js
const REGION = "southamerica-east1";

// Keep in sync with DEFAULT_SETTINGS in functions/lib/util.js
const DEFAULTS = {
  minyanName: "Minyan",
  language: "en",
  minyanTime: "07:00",
  required: 10,
  timezone: "America/Sao_Paulo",
  minyanDays: [true, true, true, true, true, true, false],
  inviteTime: "20:00",
  fridayInviteTime: "12:00",
  autoInvites: true,
  autoReminder: true,
  reminderMissing: 1,
  reminderIncludeNo: false,
  notifyWhenComplete: true,
  shabbatGuard: true,
  shabbatStart: "17:00",
  shabbatEnd: "21:00",
  paused: false,
  joinEnabled: true,
  joinRequiresApproval: true,
  appUrl: "",
  whatsappProvider: "evolution",
  includeLinks: false,
  evolutionUrl: "",
  evolutionInstance: "minyan",
  evolutionApiKey: "",
  cloudPhoneNumberId: "",
  cloudToken: "",
  cloudInviteTemplate: "minyan_convite",
  cloudReminderTemplate: "minyan_alerta",
  cloudCompleteTemplate: "",
  cloudWelcomeTemplate: "",
};
const PLACEHOLDERS = {
  inviteTemplate: ["{name}", "{shul}", "{date}", "{time}", "{answer}", "{yesLink}", "{noLink}", "{link}"],
  reminderTemplate: ["{name}", "{shul}", "{date}", "{time}", "{yes}", "{required}", "{missing}", "{answer}", "{yesLink}", "{noLink}"],
  ackYesTemplate: ["{name}", "{shul}", "{date}", "{time}", "{yes}", "{required}", "{missing}"],
  ackNoTemplate: ["{name}", "{shul}", "{date}", "{time}", "{yes}", "{required}", "{missing}"],
  completeTemplate: ["{name}", "{shul}", "{date}", "{time}", "{yes}", "{required}"],
  welcomeTemplate: ["{name}", "{shul}"],
};
const TEMPLATE_KEYS = Object.keys(TEMPLATES.en);
const isDefaultText = (v) => !String(v || "").trim() ||
  OLD_DEFAULTS.includes(String(v).trim()) ||
  Object.values(TEMPLATES).some((t) => Object.values(t).includes(String(v).trim()));
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// ───────────────────────── Firebase ─────────────────────────

const config = await fetch("/__/firebase/init.json").then((r) => r.json());
const fb = initializeApp(config);
const auth = getAuth(fb);
const db = getFirestore(fb);
const fns = getFunctions(fb, REGION);
if (["localhost", "127.0.0.1"].includes(location.hostname)) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectFunctionsEmulator(fns, "127.0.0.1", 5001);
}
const call = (name, data) => httpsCallable(fns, name, { timeout: 540000 })(data).then((r) => r.data);

// ───────────────────────── State ─────────────────────────

const state = {
  user: null,
  settings: { ...DEFAULTS },
  members: [],
  date: null,
  dateMode: "tomorrow",
  event: {},
  responses: {},
  admins: [],
  logs: [],
  wa: null, // WhatsApp (Evolution) connection state
};
let unsubs = [];
let dateUnsubs = [];

// ───────────────────────── Date helpers ─────────────────────────

function nowIn(tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  } catch {
    const d = new Date();
    return { date: d.toISOString().slice(0, 10), time: d.toTimeString().slice(0, 5) };
  }
}
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function fmtDate(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString(undefined, {
    timeZone: "UTC", weekday: "long", day: "numeric", month: "long",
  });
}
function fmtTs(ts) {
  if (!ts || !ts.toDate) return "";
  const d = ts.toDate();
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// Keep in sync with normalizePhone in functions/lib/util.js.
// Numbers without a country code are treated as Brazilian (+55).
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
const newToken = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const siteUrl = () => (state.settings.appUrl || location.origin).replace(/\/+$/, "");

// ───────────────────────── UI helpers ─────────────────────────

$$("[data-icon]").forEach((el) => (el.innerHTML = ICONS[el.dataset.icon] || ""));

function show(id) {
  ["boot", "login", "denied", "app"].forEach((v) => ($("#" + v).hidden = v !== id));
}

function confirmBox(title, text, okLabel = "Confirm") {
  const dlg = $("#confirmDialog");
  $("#confirmTitle").textContent = title;
  $("#confirmText").textContent = text;
  $("#confirmOk").textContent = okLabel;
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true }));
}

async function withBusy(btn, fn) {
  if (!btn) return fn();
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Working…';
  try {
    return await fn();
  } catch (err) {
    console.error(err);
    toast(err.message || "Something went wrong", true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = html;
  }
}

// ───────────────────────── Auth ─────────────────────────

const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: "select_account" });

$("#signInBtn").onclick = () => signInWithPopup(auth, provider).catch((e) => {
  if (e.code === "auth/popup-closed-by-user" || e.code === "auth/cancelled-popup-request") return;
  const hint = e.code === "auth/unauthorized-domain"
    ? "This address isn't allowed. Add it in Firebase → Authentication → Settings → Authorized domains."
    : e.code === "auth/operation-not-allowed"
      ? "Google sign-in isn't turned on. Enable it in Firebase → Authentication → Sign-in method."
      : e.code === "auth/popup-blocked" ? "Your browser blocked the sign-in popup. Allow popups for this site." : e.message;
  toast(hint, true);
});
$("#signOutBtn").onclick = () => signOut(auth);
$("#deniedSignOut").onclick = () => signOut(auth);

onAuthStateChanged(auth, async (user) => {
  unsubs.forEach((u) => u());
  dateUnsubs.forEach((u) => u());
  unsubs = [];
  dateUnsubs = [];
  state.user = user;
  if (!user) return show("login");

  show("boot");
  const email = (user.email || "").toLowerCase();
  let isAdmin = user.emailVerified && OWNER_EMAILS.includes(email);
  if (!isAdmin) {
    try {
      const check = getDoc(doc(db, "admins", email));
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 12000));
      isAdmin = (await Promise.race([check, timeout])).exists();
    } catch (err) {
      console.error(err);
    }
  }
  if (!isAdmin) return show("denied");

  $("#userEmail").textContent = user.email;
  $("#userAvatar").innerHTML = user.photoURL
    ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">`
    : esc(initials(user.displayName || user.email));
  show("app");
  startListeners();
});

// ───────────────────────── Listeners ─────────────────────────

function startListeners() {
  let first = true;
  unsubs.push(onSnapshot(doc(db, "settings", "main"), (snap) => {
    state.settings = { ...DEFAULTS, ...(snap.exists() ? snap.data() : {}) };
    if (first) {
      first = false;
      fillSettingsForm();
      pickDate(defaultDateMode());
      if (state.settings.whatsappProvider !== "callmebot") checkWhatsApp();
    } else {
      renderOverview();
    }
  }));
  unsubs.push(onSnapshot(collection(db, "members"), (snap) => {
    state.members = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    renderMembers();
    renderOverview();
  }));
  unsubs.push(onSnapshot(collection(db, "admins"), (snap) => {
    state.admins = snap.docs.map((d) => d.id).sort();
    renderAdmins();
  }));
  unsubs.push(onSnapshot(query(collection(db, "logs"), orderBy("at", "desc"), limit(100)), (snap) => {
    state.logs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderLogs();
  }));
}

function defaultDateMode() {
  const s = state.settings;
  const now = nowIn(s.timezone);
  const todayIsMinyan = s.minyanDays[new Date(`${now.date}T12:00:00Z`).getUTCDay()];
  return todayIsMinyan && now.time < s.minyanTime ? "today" : "tomorrow";
}

function pickDate(mode, explicit) {
  const now = nowIn(state.settings.timezone);
  state.dateMode = mode;
  state.date = mode === "today" ? now.date : mode === "tomorrow" ? addDays(now.date, 1) : explicit;
  $$("#dateSwitch button").forEach((b) => b.classList.toggle("active", b.dataset.d === mode));
  $("#datePicker").value = state.date;

  dateUnsubs.forEach((u) => u());
  state.event = {};
  state.responses = {};
  dateUnsubs = [
    onSnapshot(doc(db, "events", state.date), (snap) => {
      state.event = snap.exists() ? snap.data() : {};
      renderOverview();
    }),
    onSnapshot(collection(db, "events", state.date, "responses"), (snap) => {
      state.responses = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      renderOverview();
    }),
  ];
  renderOverview();
}

$$("#dateSwitch button").forEach((b) => (b.onclick = () => pickDate(b.dataset.d)));
$("#datePicker").onchange = (e) => {
  if (!e.target.value) return;
  const now = nowIn(state.settings.timezone);
  const v = e.target.value;
  pickDate(v === now.date ? "today" : v === addDays(now.date, 1) ? "tomorrow" : "custom", v);
};

// ───────────────────────── Tabs ─────────────────────────

$$("#tabs .tab").forEach((t) => (t.onclick = () => {
  $$("#tabs .tab").forEach((x) => x.classList.toggle("active", x === t));
  $$("[data-view]").forEach((v) => (v.hidden = v.dataset.view !== t.dataset.tab));
  window.scrollTo({ top: 0 });
}));
document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-goto]");
  if (g) $(`#tabs .tab[data-tab="${g.dataset.goto}"]`).click();
});

// ───────────────────────── Overview ─────────────────────────

function personRow(p, kind) {
  const sub = kind === "wait"
    ? esc(p.phone || "")
    : `${p.via === "admin" ? "Set by admin" : p.via === "whatsapp" ? "Replied on WhatsApp" : "Replied"} ${esc(fmtTs(p.updatedAt))}`;
  const acts = [];
  if (kind !== "yes") acts.push(`<button class="icon-btn yes" title="Mark as coming" data-set="yes" data-id="${p.id}">${ICONS.check}</button>`);
  if (kind !== "no") acts.push(`<button class="icon-btn no" title="Mark as not coming" data-set="no" data-id="${p.id}">${ICONS.x}</button>`);
  if (kind !== "wait") acts.push(`<button class="icon-btn" title="Clear answer" data-set="clear" data-id="${p.id}">${ICONS.undo}</button>`);
  if (kind === "wait" && p.token) acts.push(`<button class="icon-btn" title="Copy personal RSVP link" data-copy="${p.id}">${ICONS.link}</button>`);
  return `<li class="person">
    <span class="avatar">${esc(initials(p.name))}</span>
    <div class="info"><div class="nm">${esc(p.name || "Unknown")}</div><div class="sub">${sub}</div></div>
    <div class="acts">${acts.join("")}</div>
  </li>`;
}

function renderList(el, items, kind, emptyText) {
  el.innerHTML = items.length
    ? items.map((p) => personRow(p, kind)).join("")
    : `<li class="list-empty">${emptyText}</li>`;
}

function renderOverview() {
  if (!state.date) return;
  const s = state.settings;
  const ev = state.event;
  const required = ev.required || Number(s.required) || 10;
  const time = ev.minyanTime || s.minyanTime;
  const memberById = Object.fromEntries(state.members.map((m) => [m.id, m]));

  const yes = [];
  const no = [];
  for (const [id, r] of Object.entries(state.responses)) {
    const m = memberById[id] || {};
    const p = { ...m, ...r, id, name: m.name || r.name };
    (r.status === "yes" ? yes : no).push(p);
  }
  const wait = state.members.filter((m) => m.active && !state.responses[m.id]);
  const byName = (a, b) => (a.name || "").localeCompare(b.name || "");
  yes.sort(byName); no.sort(byName);

  const count = yes.length;
  const missing = Math.max(0, required - count);
  const full = missing === 0;

  // Title
  const label = state.dateMode === "today" ? "Today's minyan" : state.dateMode === "tomorrow" ? "Tomorrow's minyan" : "Minyan";
  $("#ovTitle").textContent = label;
  $("#ovSubtitle").textContent = `${fmtDate(state.date)} · ${time}`;

  // Ring
  const C = 2 * Math.PI * 68;
  const fg = $("#ring .fg");
  fg.style.strokeDasharray = C;
  fg.style.strokeDashoffset = C * (1 - Math.min(1, count / required));
  $("#ring").classList.toggle("full", full);
  $("#ringNum").textContent = count;
  $("#ringOf").textContent = `of ${required}`;

  // Hero text
  $("#heroTitle").textContent = full
    ? "Minyan confirmed 🎉"
    : missing === 1 ? "Just 1 more needed" : `${missing} more needed`;
  $("#heroText").textContent = full
    ? `${count} people are coming. Everyone who confirmed ${ev.completeSentAt ? "was notified" : "will be notified"}.`
    : `${count} confirmed · ${wait.length} haven't replied · ${no.length} can't come`;

  const nowL = nowIn(s.timezone);
  const isPast = state.date < nowL.date || (state.date === nowL.date && nowL.time >= time);
  const meta = [];
  if (s.paused) meta.push(`<span class="badge no"><span class="dot"></span>Automatic messages paused</span>`);
  if (s.whatsappProvider !== "callmebot" && state.wa && state.wa.state !== "open") {
    // Say why, so it's clear what to fix.
    const reason = state.wa.error || {
      not_configured: s.whatsappProvider === "cloud" ? "fill in the phone number ID and token" : "fill in the server address and API key",
      missing: "click Save & connect and scan the QR code",
      connecting: "scan the QR code with the minyan phone",
      close: "the phone was disconnected, click Save & connect and scan again",
    }[state.wa.state] || "";
    const name = s.whatsappProvider === "cloud" ? "WhatsApp Business" : "WhatsApp";
    meta.push(`<button type="button" class="badge no badge-alert" data-goto="settings" title="${esc(reason)}">
      <span class="dot"></span>${name} not connected${reason ? `: ${esc(reason.length > 90 ? reason.slice(0, 88) + "…" : reason)}` : ""} →</button>`);
  }
  if (isPast) meta.push(`<span class="badge">Finished</span>`);
  meta.push(ev.invitesSentAt
    ? `<span class="badge accent">Invitations sent ${esc(fmtTs(ev.invitesSentAt))}</span>`
    : `<span class="badge">Invitations not sent yet${s.autoInvites ? ` · auto at ${esc(s.inviteTime)} the day before` : ""}</span>`);
  if (ev.reminderSentAt) meta.push(`<span class="badge wait">Alert sent ${esc(fmtTs(ev.reminderSentAt))}</span>`);
  else if (s.autoReminder && !full) meta.push(`<span class="badge">Auto alert when ${s.reminderMissing} missing</span>`);
  $("#heroMeta").innerHTML = meta.join("");

  $("#sendInvitesBtn").disabled = isPast || wait.length === 0;
  $("#sendAlertBtn").disabled = isPast || full;

  // Lists
  $("#cntYes").textContent = yes.length;
  $("#cntNo").textContent = no.length;
  $("#cntWait").textContent = wait.length;
  renderList($("#listYes"), yes, "yes", "Nobody yet");
  renderList($("#listNo"), no, "no", "Nobody");
  renderList($("#listWait"), wait, "wait", state.members.length ? "Everyone replied 👏" : "Add members first");
}

document.addEventListener("click", async (e) => {
  const setBtn = e.target.closest("[data-set]");
  if (setBtn) {
    const id = setBtn.dataset.id;
    const ref = doc(db, "events", state.date, "responses", id);
    const m = state.members.find((x) => x.id === id);
    try {
      if (setBtn.dataset.set === "clear") await deleteDoc(ref);
      else {
        await setDoc(ref, {
          status: setBtn.dataset.set,
          name: m?.name || state.responses[id]?.name || "",
          via: "admin",
          by: state.user.email,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const m = state.members.find((x) => x.id === copyBtn.dataset.copy);
    if (m) copy(`${siteUrl()}/r.html?e=${state.date}&t=${m.token}`, "Personal RSVP link copied");
  }
});

function copy(text, msg) {
  navigator.clipboard.writeText(text).then(() => toast(msg), () => prompt("Copy this:", text));
}

$("#sendInvitesBtn").onclick = async (e) => {
  const btn = e.currentTarget; // read before any await: the browser clears it afterwards
  const n = state.members.filter((m) => m.active && !state.responses[m.id]).length;
  const ok = await confirmBox(
    "Send invitations?",
    `${n} member${n === 1 ? "" : "s"} who haven't replied yet will get a WhatsApp asking if they're coming on ${fmtDate(state.date)}.`,
    "Send now",
  );
  if (!ok) return;
  await withBusy(btn, async () => {
    const r = await call("sendInvitesNow", { date: state.date });
    toast(`Sent ${r.sent}${r.failed ? `, ${r.failed} failed (see Messages)` : ""}`, r.failed > 0);
  });
};

$("#sendAlertBtn").onclick = async (e) => {
  const btn = e.currentTarget; // read before any await: the browser clears it afterwards
  const ok = await confirmBox(
    "Send “need more people” alert?",
    "Everyone who hasn't confirmed gets a WhatsApp saying how many people are still missing.",
    "Send alert",
  );
  if (!ok) return;
  await withBusy(btn, async () => {
    const r = await call("sendAlertNow", { date: state.date });
    toast(`Alert sent to ${r.sent}${r.failed ? `, ${r.failed} failed` : ""}`, r.failed > 0);
  });
};

// ───────────────────────── Members ─────────────────────────

function maskKey(k) {
  if (!k) return `<span class="badge no">Missing</span>`;
  return `<span class="mono muted">${esc(k.slice(0, 2))}${"•".repeat(Math.max(0, k.length - 2))}</span>`;
}

function renderMembers() {
  const q = $("#memberSearch").value.trim().toLowerCase();
  const pending = state.members.filter((m) => m.pending);
  const list = state.members.filter((m) => !m.pending &&
    (!q || (m.name || "").toLowerCase().includes(q) || (m.phone || "").includes(q)));

  $("#pendingCard").hidden = pending.length === 0;
  $("#pendingCount").hidden = pending.length === 0;
  $("#pendingCount").textContent = pending.length;
  $("#pendingBadge").textContent = `${pending.length} new`;
  $("#pendingList").innerHTML = pending.map((m) => `<li class="person">
      <span class="avatar">${esc(initials(m.name))}</span>
      <div class="info"><div class="nm">${esc(m.name)}</div><div class="sub">${esc(m.phone)} · signed up ${esc(fmtTs(m.createdAt))}</div></div>
      <div class="row" style="flex-wrap:nowrap">
        <button class="btn sm" data-reject="${m.id}">Reject</button>
        <button class="btn sm primary" data-approve="${m.id}">Approve</button>
      </div>
    </li>`).join("");

  $("#membersEmpty").hidden = state.members.length > 0;
  $("#membersBody").innerHTML = list.map((m) => `<tr>
      <td><div class="row"><span class="avatar">${esc(initials(m.name))}</span><strong>${esc(m.name)}</strong></div></td>
      <td class="mono">${esc(m.phone)}</td>
      <td class="cmb-only">${maskKey(m.apikey)}</td>
      <td><label class="switch"><input type="checkbox" data-toggle="${m.id}" ${m.active ? "checked" : ""}><span class="track"></span></label></td>
      <td><div class="row" style="justify-content:flex-end">
        <button class="icon-btn" title="Send test message" data-test="${m.id}">${ICONS.msg}</button>
        <button class="icon-btn" title="Edit" data-edit="${m.id}">${ICONS.edit}</button>
        <button class="icon-btn no" title="Delete" data-del="${m.id}">${ICONS.trash}</button>
      </div></td>
    </tr>`).join("");
}

$("#memberSearch").oninput = renderMembers;
$("#copyJoinBtn").onclick = () => copy(`${siteUrl()}/join`, "Sign-up link copied, share it in your WhatsApp group");

let editingId = null;
function openMemberDialog(m) {
  editingId = m ? m.id : null;
  $("#memberDialogTitle").textContent = m ? "Edit member" : "Add member";
  $("#mName").value = m?.name || "";
  $("#mPhone").value = m?.phone || "";
  $("#mKey").value = m?.apikey || "";
  $("#mActive").checked = m ? !!m.active : true;
  $("#memberDialog").showModal();
}
$("#addMemberBtn").onclick = () => openMemberDialog(null);

$("#memberForm").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const name = $("#mName").value.trim();
  const phone = normalizePhone($("#mPhone").value);
  const apikey = $("#mKey").value.trim();
  if (!name) return toast("Please enter a name", true);
  if (phone.length < 9) return toast("Enter the WhatsApp number with country code", true);
  const dup = state.members.find((m) => m.phone === phone && m.id !== editingId);
  if (dup) return toast(`${dup.name} already has this number`, true);

  const data = { name, phone, apikey, active: $("#mActive").checked, pending: false };
  try {
    if (editingId) await updateDoc(doc(db, "members", editingId), data);
    else await addDoc(collection(db, "members"), { ...data, token: newToken(), source: "admin", createdAt: serverTimestamp() });
    $("#memberDialog").close();
    toast(editingId ? "Member updated" : `${name} added`);
  } catch (err) {
    toast(err.message, true);
  }
});

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-edit],[data-del],[data-test],[data-approve],[data-reject]");
  if (!t) return;
  const id = t.dataset.edit || t.dataset.del || t.dataset.test || t.dataset.approve || t.dataset.reject;
  const m = state.members.find((x) => x.id === id);
  if (!m) return;

  if (t.dataset.edit) return openMemberDialog(m);
  if (t.dataset.approve) {
    try {
      await updateDoc(doc(db, "members", id), { active: true, pending: false });
      toast(`${m.name} approved`);
      if (waProvider() !== "callmebot") await call("sendTestMessage", { memberId: id }); // welcome message
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  if (t.dataset.del || t.dataset.reject) {
    const ok = await confirmBox(`Remove ${m.name}?`, "They will no longer receive messages.", "Remove");
    if (ok) await deleteDoc(doc(db, "members", id)).catch((err) => toast(err.message, true));
    return;
  }
  if (t.dataset.test) {
    if (waProvider() === "callmebot" && !m.apikey) return toast("Add the member's CallMeBot API key first", true);
    t.disabled = true;
    try {
      const r = await call("sendTestMessage", { memberId: id });
      r.ok ? toast(`Test message sent to ${m.name}`) : toast(`Failed: ${r.error}`, true);
    } catch (err) {
      toast(err.message, true);
    } finally {
      t.disabled = false;
    }
  }
});

document.addEventListener("change", async (e) => {
  const id = e.target.dataset?.toggle;
  if (!id) return;
  await updateDoc(doc(db, "members", id), { active: e.target.checked }).catch((err) => toast(err.message, true));
});

// ───────────────────────── Messages log ─────────────────────────

const LOG_TYPES = {
  invite: ["Invitation", "accent"],
  reminder: ["Alert", "wait"],
  complete: ["Complete", "yes"],
  test: ["Test", ""],
};
function renderLogs() {
  $("#logEmpty").hidden = state.logs.length > 0;
  $("#logList").innerHTML = state.logs.map((l) => {
    const [label, cls] = LOG_TYPES[l.type] || [l.type, ""];
    return `<div class="log-item">
      <span class="badge ${cls}">${esc(label)}</span>
      <div style="flex:1;min-width:0">
        <div><strong>${esc(l.name)}</strong>${l.date ? ` <span class="muted small">· for ${esc(fmtDate(l.date))}</span>` : ""}</div>
        ${l.ok ? "" : `<div class="err">${esc(l.error || "Failed")}</div>`}
      </div>
      <span class="badge ${l.ok ? "yes" : "no"}">${l.ok ? "Sent" : "Failed"}</span>
      <span class="when">${esc(fmtTs(l.at))}</span>
    </div>`;
  }).join("");
}

// ───────────────────────── Settings ─────────────────────────

let days = [...DEFAULTS.minyanDays];
function renderDays() {
  $("#daysPicker").innerHTML = DAY_NAMES.map((d, i) =>
    `<button type="button" class="day ${days[i] ? "on" : ""}" data-day="${i}">${d}</button>`).join("");
}
$("#daysPicker").onclick = (e) => {
  const b = e.target.closest("[data-day]");
  if (!b) return;
  days[+b.dataset.day] = !days[+b.dataset.day];
  renderDays();
};

$$(".placeholders").forEach((wrap) => {
  wrap.innerHTML = PLACEHOLDERS[wrap.dataset.for].map((p) => `<code title="Insert">${p}</code>`).join("");
  wrap.onclick = (e) => {
    const c = e.target.closest("code");
    if (!c) return;
    const ta = $(`[data-s="${wrap.dataset.for}"]`);
    const pos = ta.selectionStart ?? ta.value.length;
    ta.value = ta.value.slice(0, pos) + c.textContent + ta.value.slice(ta.selectionEnd ?? pos);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = pos + c.textContent.length;
  };
});

function fillSettingsForm() {
  const s = state.settings;
  const lang = TEMPLATES[s.language] ? s.language : "en";
  $$("[data-s]").forEach((el) => {
    const v = s[el.dataset.s];
    if (el.type === "checkbox") el.checked = !!v;
    else if (TEMPLATE_KEYS.includes(el.dataset.s) && isDefaultText(v)) el.value = TEMPLATES[lang][el.dataset.s];
    else el.value = v ?? "";
  });
  days = Array.isArray(s.minyanDays) && s.minyanDays.length === 7 ? [...s.minyanDays] : [...DEFAULTS.minyanDays];
  renderDays();
  applyProvider();
}

$("#settingsForm").onsubmit = (e) => e.preventDefault();

// Switching language swaps the message texts for that language's versions.
// Texts you edited yourself are only replaced after asking.
$("#languageSelect").addEventListener("change", (e) => {
  const lang = e.target.value;
  const boxes = TEMPLATE_KEYS.map((k) => $(`[data-s="${k}"]`)).filter(Boolean);
  const edited = boxes.filter((ta) => !isDefaultText(ta.value));
  const replaceEdited = edited.length > 0 && confirm(
    lang === "pt"
      ? "Também substituir as mensagens que você editou pelas versões em português?"
      : "Also replace the messages you edited with the English versions?");
  for (const ta of boxes) {
    if (!edited.includes(ta) || replaceEdited) ta.value = TEMPLATES[lang][ta.dataset.s];
  }
  toast(lang === "pt" ? "Mensagens em português. Clique em Salvar." : "Messages in English. Click Save.");
});

async function saveSettings() {
  const data = { minyanDays: days };
  $$("[data-s]").forEach((el) => {
    const k = el.dataset.s;
    data[k] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value.trim();
  });
  if (!data.minyanName) data.minyanName = DEFAULTS.minyanName;
  for (const k of TEMPLATE_KEYS) if (isDefaultText(data[k])) data[k] = "";
  if (!(data.required >= 1)) data.required = DEFAULTS.required;
  if (!(data.reminderMissing >= 1)) data.reminderMissing = DEFAULTS.reminderMissing;
  // Used in URLs on the Evolution server: keep it to simple characters.
  data.evolutionInstance = data.evolutionInstance.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
    || DEFAULTS.evolutionInstance;
  data.evolutionUrl = data.evolutionUrl.replace(/\/+$/, "");
  data.cloudPhoneNumberId = data.cloudPhoneNumberId.replace(/\D/g, "");
  data.cloudToken = data.cloudToken.replace(/\s+/g, "");
  for (const k of ["cloudInviteTemplate", "cloudReminderTemplate", "cloudCompleteTemplate", "cloudWelcomeTemplate"]) {
    data[k] = data[k].toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: data.timezone || "x" });
  } catch {
    throw new Error("Unknown timezone. Use a name like America/Sao_Paulo");
  }
  await setDoc(doc(db, "settings", "main"), { ...data, updatedAt: serverTimestamp() }, { merge: true });
  await updateUpcomingEvents(data);
}

// Each minyan keeps the time and head-count it was created with, so a change in
// Settings is copied to the minyanim that haven't started yet (today's and later).
async function updateUpcomingEvents(data) {
  const now = nowIn(data.timezone);
  const snap = await getDocs(query(collection(db, "events"), where("date", ">=", now.date)));
  await Promise.all(snap.docs.map((d) => {
    const ev = d.data();
    if (ev.date === now.date && now.time >= (ev.minyanTime || data.minyanTime)) return null;
    if (ev.minyanTime === data.minyanTime && ev.required === data.required) return null;
    return updateDoc(d.ref, { minyanTime: data.minyanTime, required: data.required });
  }));
}
$("#saveSettingsBtn").onclick = (e) => withBusy(e.currentTarget, async () => {
  await saveSettings();
  toast("Settings saved");
});

// ── WhatsApp provider / Evolution connection ──

const waProvider = () => $("#providerSelect").value || state.settings.whatsappProvider;
function applyProvider() {
  for (const p of ["evolution", "cloud", "callmebot"]) document.body.classList.toggle(`p-${p}`, waProvider() === p);
  renderCloudGuide();
}
$("#providerSelect").addEventListener("change", applyProvider);

// What to type in WhatsApp Manager for each template. The {{n}} order must match
// TEMPLATE_PARAMS in functions/lib/util.js.
const CLOUD_GUIDE = {
  pt: {
    lang: "Portuguese (BR)",
    yes: "Sim, eu vou",
    no: "Não posso",
    invite: "Shalom {{1}}! 👋\n\nVocê vem ao minyan amanhã, {{2}}, às *{{3}}*?\n📍 *{{4}}*\n\nToque em um botão abaixo 👇",
    reminder: "🚨 {{1}}, falta só *{{2}}* para o minyan de {{3}} às {{4}}!\n📍 {{5}}\n\nVocê pode vir? Toque em um botão abaixo 👇",
    complete: "✅ {{1}}, temos minyan! Confirmados para {{2}} às {{3}}.\n📍 {{4}}\n\nAté lá!",
    welcome: "Shalom {{1}}! Agora você está na lista de WhatsApp do minyan ({{2}}). Na véspera de cada minyan você vai receber uma mensagem perguntando se vem. 🙏",
  },
  en: {
    lang: "English",
    yes: "Yes, I'm coming",
    no: "No, I can't",
    invite: "Shalom {{1}}! 👋\n\nAre you coming to the minyan tomorrow, {{2}} at *{{3}}*?\n📍 *{{4}}*\n\nTap a button below 👇",
    reminder: "🚨 {{1}}, we are only *{{2}}* short for the minyan on {{3}} at {{4}}!\n📍 {{5}}\n\nCan you make it? Tap a button below 👇",
    complete: "✅ {{1}}, we have a minyan! Confirmed for {{2}} at {{3}}.\n📍 {{4}}\n\nSee you there!",
    welcome: "Shalom {{1}}! You're now on the WhatsApp list for the minyan at {{2}}. The evening before each minyan you'll get a message asking if you're coming. 🙏",
  },
};
function renderCloudGuide() {
  const g = CLOUD_GUIDE[$("#languageSelect").value] || CLOUD_GUIDE.en;
  const val = (k, d) => esc($(`[data-s="${k}"]`).value.trim() || d);
  const item = (name, body, buttons, optional) => `<li><strong>${name}</strong>${optional ? " (optional)" : ""}
    · Category <strong>Utility</strong> · Language <strong>${g.lang}</strong>
    <pre>${esc(body)}</pre>${buttons ? `Buttons: <strong>Quick reply</strong> “${esc(g.yes)}” and “${esc(g.no)}”, in this order.` : ""}</li>`;
  $("#cloudGuide").innerHTML = `<p class="small muted" style="margin-top:8px">In Meta: <strong>WhatsApp Manager → Message templates → Create template</strong>. Use these names and texts exactly, submit, and wait for approval (usually minutes). When Meta asks for sample values, type anything, e.g. Moshe, domingo, 07:30, Beit Chabad.</p>
    <ol>
      ${item(val("cloudInviteTemplate", "minyan_convite"), g.invite, true)}
      ${item(val("cloudReminderTemplate", "minyan_alerta"), g.reminder, true)}
      ${item(val("cloudCompleteTemplate", "minyan_completo"), g.complete, false, true)}
      ${item(val("cloudWelcomeTemplate", "minyan_boas_vindas"), g.welcome, false, true)}
    </ol>`;
}
$("#languageSelect").addEventListener("change", renderCloudGuide);
$$("[data-s^=cloud][data-s$=Template]").forEach((el) => el.addEventListener("change", renderCloudGuide));

$("#settingsForm").addEventListener("click", (e) => {
  const b = e.target.closest("[data-copyfield]");
  if (b) copy($(b.dataset.copyfield).value, "Copied");
});

const WA_LABELS = {
  open: ["Connected", "yes", "Messages are sent from your WhatsApp number."],
  connecting: ["Waiting for QR scan", "wait", "Scan the QR code with the minyan phone."],
  close: ["Disconnected", "no", "Click “Save & connect” and scan the QR code again."],
  missing: ["Not connected yet", "wait", "Click “Save & connect” to link a WhatsApp number."],
  not_configured: ["Not set up", "", "Fill in the server address and API key."],
};
function renderCloud(st) {
  const ok = st.state === "open";
  $("#cloudBadge").className = `badge ${ok ? "yes" : st.state === "not_configured" ? "" : "no"}`;
  $("#cloudBadge").innerHTML = `<span class="dot"></span>${ok ? "Connected" : st.state === "not_configured" ? "Not set up" : "Error"}`;
  $("#cloudText").textContent = ok
    ? `${st.name || ""} ${st.phone || ""}${st.quality ? ` · quality ${st.quality}` : ""}${st.lastIncomingAt ? " · replies are arriving" : ""}`.trim()
    : st.error || "Fill in the phone number ID and access token.";
  if (st.webhook) {
    $("#cloudHook").hidden = false;
    $("#cloudHookUrl").value = st.webhook.url;
    $("#cloudHookToken").value = st.webhook.verifyToken;
  }
}
function renderWa(st) {
  state.wa = st;
  if (st.webhook || waProvider() === "cloud") {
    renderCloud(st);
    renderOverview();
    return;
  }
  const [label, cls, text] = WA_LABELS[st.state] || ["Error", "no", ""];
  $("#waBadge").className = `badge ${cls}`;
  $("#waBadge").innerHTML = `<span class="dot"></span>${esc(label)}`;
  $("#waText").textContent = st.error || text;
  if (st.state === "open") $("#waQr").hidden = true;
  renderOverview();
}
async function checkWhatsApp() {
  try {
    renderWa(await call("evolutionStatus", {}));
  } catch (err) {
    renderWa({ state: "error", error: err.message });
  }
}
$("#waCheckBtn").onclick = (e) => withBusy(e.currentTarget, checkWhatsApp);
$("#cloudCheckBtn").onclick = (e) => withBusy(e.currentTarget, async () => {
  await saveSettings();
  await checkWhatsApp();
  if (state.wa && state.wa.state === "open") toast("WhatsApp Business API connected");
});

let qrTimer = null;
$("#waConnectBtn").onclick = (e) => withBusy(e.currentTarget, async () => {
  await saveSettings();
  const r = await call("evolutionConnect", {});
  renderWa(r);
  if (r.state === "open") return toast("WhatsApp is connected");
  if (!r.qr) return;
  $("#waQr img").src = r.qr;
  $("#waQr").hidden = false;
  clearInterval(qrTimer);
  let ticks = 0;
  qrTimer = setInterval(async () => {
    ticks++;
    const st = await call("evolutionStatus", {}).catch(() => null);
    if (st && st.state === "open") {
      clearInterval(qrTimer);
      renderWa(st);
      toast("WhatsApp connected 🎉");
    } else if (ticks % 6 === 0) {
      // QR codes expire after ~40s: fetch a fresh one.
      const again = await call("evolutionConnect", {}).catch(() => null);
      if (again && again.qr) $("#waQr img").src = again.qr;
    }
    if (ticks > 45) clearInterval(qrTimer); // stop after ~3 minutes
  }, 4000);
});

function renderAdmins() {
  const me = state.user?.email?.toLowerCase();
  const all = [...new Set([...OWNER_EMAILS, ...state.admins])];
  $("#adminList").innerHTML = all.map((email) => {
    const owner = OWNER_EMAILS.includes(email);
    const tags = [owner ? "Owner" : "", email === me ? "You" : ""].filter(Boolean).join(" · ");
    return `<li class="person">
      <span class="avatar">${esc(initials(email))}</span>
      <div class="info"><div class="nm">${esc(email)}</div>${tags ? `<div class="sub">${tags}</div>` : ""}</div>
      ${owner || email === me ? "" : `<button class="icon-btn no" type="button" title="Remove" data-rmadmin="${esc(email)}">${ICONS.trash}</button>`}
    </li>`;
  }).join("");
}
$("#addAdminBtn").onclick = async () => {
  const email = $("#newAdmin").value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return toast("Enter a valid email", true);
  try {
    await setDoc(doc(db, "admins", email), { addedBy: state.user.email, addedAt: serverTimestamp() });
    $("#newAdmin").value = "";
    toast(`${email} can now sign in`);
  } catch (err) {
    toast(err.message, true);
  }
};
$("#adminList").onclick = async (e) => {
  const b = e.target.closest("[data-rmadmin]");
  if (!b) return;
  const ok = await confirmBox(`Remove ${b.dataset.rmadmin}?`, "They will lose access to this dashboard.", "Remove");
  if (ok) await deleteDoc(doc(db, "admins", b.dataset.rmadmin)).catch((err) => toast(err.message, true));
};
