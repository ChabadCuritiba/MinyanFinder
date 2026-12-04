import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut, connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc,
  collection, onSnapshot, query, orderBy, limit, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getFunctions, httpsCallable, connectFunctionsEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { $, $$, esc, initials, toast, ICONS } from "./common.js";

// Must match REGION in functions/index.js
const REGION = "southamerica-east1";

// Keep in sync with DEFAULT_SETTINGS in functions/lib/util.js
const DEFAULTS = {
  minyanName: "Minyan",
  minyanTime: "07:00",
  required: 10,
  timezone: "America/Sao_Paulo",
  locale: "en-GB",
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
  inviteTemplate:
    "Shalom {name}! 👋\n\nAre you coming to *{minyan}* tomorrow, {date} at *{time}*?\n\n✅ Yes, I'm coming:\n{yesLink}\n\n❌ No, I can't:\n{noLink}",
  reminderTemplate:
    "🚨 {name}, we are only *{missing}* short for the {minyan} on {date} at {time}! ({yes}/{required} confirmed)\n\nCan you make it? Tap here:\n{yesLink}",
  completeTemplate:
    "✅ We have a minyan! {yes}/{required} confirmed for {minyan} on {date} at {time}. See you there, {name}!",
  welcomeTemplate:
    "Shalom {name}! You're now on the {minyan} WhatsApp list. You'll get a message the evening before asking if you're coming. 🙏",
};
const PLACEHOLDERS = {
  inviteTemplate: ["{name}", "{minyan}", "{date}", "{time}", "{yesLink}", "{noLink}", "{link}"],
  reminderTemplate: ["{name}", "{minyan}", "{date}", "{time}", "{yes}", "{required}", "{missing}", "{yesLink}", "{noLink}"],
  completeTemplate: ["{name}", "{minyan}", "{date}", "{time}", "{yes}", "{required}"],
  welcomeTemplate: ["{name}", "{minyan}"],
};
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

const normalizePhone = (raw) => {
  const d = String(raw || "").replace(/[^\d]/g, "");
  return d ? `+${d}` : "";
};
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
$("#deniedSignOut").onclick = () => signOut(auth).then(() => signInWithPopup(auth, provider)).catch(() => {});

onAuthStateChanged(auth, async (user) => {
  unsubs.forEach((u) => u());
  dateUnsubs.forEach((u) => u());
  unsubs = [];
  dateUnsubs = [];
  state.user = user;
  if (!user) return show("login");

  show("boot");
  let isAdmin = false;
  let problem = "";
  try {
    const check = getDoc(doc(db, "admins", user.email.toLowerCase()));
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 12000));
    isAdmin = (await Promise.race([check, timeout])).exists();
  } catch (err) {
    console.error(err);
    problem = err.code === "permission-denied"
      ? "The database rules haven't been deployed yet, or you aren't in the admins list. Run “firebase deploy” and check the admins collection in Firestore."
      : err.message === "timeout" || /offline|not exist|NOT_FOUND/i.test(err.message || "")
        ? "Couldn't reach the database. Make sure Firestore is created in the Firebase console (Firestore Database → Create database), then run “firebase deploy”."
        : `Couldn't check access: ${err.message}`;
  }
  if (!isAdmin) {
    $("#deniedEmail").textContent = user.email;
    $("#deniedProblem").textContent = problem;
    $("#deniedProblem").hidden = !problem;
    return show("denied");
  }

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
    $("#brandName").textContent = state.settings.minyanName;
    if (first) {
      first = false;
      fillSettingsForm();
      pickDate(defaultDateMode());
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

// ───────────────────────── Overview ─────────────────────────

function personRow(p, kind) {
  const sub = kind === "wait"
    ? esc(p.phone || "")
    : `${p.via === "admin" ? "Set by admin" : "Replied"} ${esc(fmtTs(p.updatedAt))}`;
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
  const n = state.members.filter((m) => m.active && !state.responses[m.id]).length;
  const ok = await confirmBox(
    "Send invitations?",
    `${n} member${n === 1 ? "" : "s"} who haven't replied yet will get a WhatsApp asking if they're coming on ${fmtDate(state.date)}.`,
    "Send now",
  );
  if (!ok) return;
  await withBusy(e.currentTarget, async () => {
    const r = await call("sendInvitesNow", { date: state.date });
    toast(`Sent ${r.sent}${r.failed ? `, ${r.failed} failed (see Messages)` : ""}`, r.failed > 0);
  });
};

$("#sendAlertBtn").onclick = async (e) => {
  const ok = await confirmBox(
    "Send “need more people” alert?",
    "Everyone who hasn't confirmed gets a WhatsApp saying how many people are still missing.",
    "Send alert",
  );
  if (!ok) return;
  await withBusy(e.currentTarget, async () => {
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
      <td>${maskKey(m.apikey)}</td>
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
    await updateDoc(doc(db, "members", id), { active: true, pending: false }).catch((err) => toast(err.message, true));
    return toast(`${m.name} approved`);
  }
  if (t.dataset.del || t.dataset.reject) {
    const ok = await confirmBox(`Remove ${m.name}?`, "They will no longer receive messages.", "Remove");
    if (ok) await deleteDoc(doc(db, "members", id)).catch((err) => toast(err.message, true));
    return;
  }
  if (t.dataset.test) {
    if (!m.apikey) return toast("Add the member's CallMeBot API key first", true);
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
  $$("[data-s]").forEach((el) => {
    const v = s[el.dataset.s];
    if (el.type === "checkbox") el.checked = !!v;
    else el.value = v ?? "";
  });
  days = Array.isArray(s.minyanDays) && s.minyanDays.length === 7 ? [...s.minyanDays] : [...DEFAULTS.minyanDays];
  renderDays();
}

$("#settingsForm").onsubmit = (e) => e.preventDefault();
$("#saveSettingsBtn").onclick = (e) => withBusy(e.currentTarget, async () => {
  const data = { minyanDays: days };
  $$("[data-s]").forEach((el) => {
    const k = el.dataset.s;
    data[k] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value.trim();
  });
  if (!data.minyanName) data.minyanName = DEFAULTS.minyanName;
  if (!(data.required >= 1)) data.required = DEFAULTS.required;
  if (!(data.reminderMissing >= 1)) data.reminderMissing = DEFAULTS.reminderMissing;
  try {
    new Intl.DateTimeFormat("en", { timeZone: data.timezone || "x" });
  } catch {
    throw new Error("Unknown timezone. Use a name like America/Sao_Paulo");
  }
  await setDoc(doc(db, "settings", "main"), { ...data, updatedAt: serverTimestamp() }, { merge: true });
  toast("Settings saved");
});

function renderAdmins() {
  $("#adminList").innerHTML = state.admins.map((email) => `<li class="person">
      <span class="avatar">${esc(initials(email))}</span>
      <div class="info"><div class="nm">${esc(email)}</div>${email === state.user?.email?.toLowerCase() ? '<div class="sub">You</div>' : ""}</div>
      ${email === state.user?.email?.toLowerCase() ? "" : `<button class="icon-btn no" type="button" title="Remove" data-rmadmin="${esc(email)}">${ICONS.trash}</button>`}
    </li>`).join("");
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
