// HQ: the super admin's panel. Create organizations, set their owners, see how they're doing,
// and check the shared WhatsApp number. Only SUPER_ADMINS can open it (enforced by firestore.rules
// and the Cloud Functions too, not just here).
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut, connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, updateDoc, collection, onSnapshot,
  query, where, getCountFromServer, getDocs, serverTimestamp, Timestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getFunctions, httpsCallable, connectFunctionsEmulator,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { $, $$, esc, initials, toast, ICONS } from "./common.js";

// Keep in sync with SUPER_ADMINS in functions/index.js and firestore.rules.
const SUPER_ADMINS = ["shuey@chabadcuritiba.com"];
const REGION = "southamerica-east1";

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

$$("[data-icon]").forEach((el) => (el.innerHTML = ICONS[el.dataset.icon] || ""));

const state = { orgs: [], stats: {}, editing: null, month: null, price: 0.04 };

// Messages Meta charges for: the templates that start a conversation (see functions/index.js).
const BILLED_TYPES = ["invite", "reminder", "complete", "test"];
const money = (n) => `R$ ${n.toFixed(2).replace(".", ",")}`;

// Month picker: this month and the 11 before it ("2026-12").
(function fillMonths() {
  const now = new Date();
  const opts = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const id = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    opts.push(`<option value="${id}">${d.toLocaleDateString(undefined, { month: "long", year: "numeric" })}${i === 0 ? " (so far)" : ""}</option>`);
  }
  $("#monthSelect").innerHTML = opts.join("");
  state.month = $("#monthSelect").value;
})();
$("#monthSelect").onchange = (e) => {
  state.month = e.target.value;
  loadStats();
};
$("#priceInput").onchange = async (e) => {
  state.price = Math.max(0, Number(e.target.value) || 0);
  render();
  await setDoc(doc(db, "settings", "main"), { pricePerMessage: state.price }, { merge: true })
    .catch((err) => toast(err.message, true));
};
let unsub = null;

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
    await fn();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = html;
  }
}
const emails = (text) => [...new Set(String(text || "").toLowerCase().split(/[\s,;]+/)
  .map((e) => e.trim()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
const slug = (name) => String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "org";

// ── sign-in
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: "select_account" });
$("#signInBtn").onclick = () => signInWithPopup(auth, provider).catch((e) => {
  if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") toast(e.message, true);
});
$("#signOutBtn").onclick = () => signOut(auth);
$("#deniedSignOut").onclick = () => signOut(auth);

onAuthStateChanged(auth, (user) => {
  if (unsub) unsub();
  unsub = null;
  if (!user) return show("login");
  if (!user.emailVerified || !SUPER_ADMINS.includes((user.email || "").toLowerCase())) return show("denied");
  $("#userEmail").textContent = user.email;
  $("#userAvatar").innerHTML = user.photoURL
    ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">`
    : esc(initials(user.displayName || user.email));
  show("app");
  unsub = onSnapshot(collection(db, "orgs"), (snap) => {
    state.orgs = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
    render();
    loadStats();
  }, (err) => toast(err.message, true));
  checkMigration();
  checkWhatsApp();
  getDoc(doc(db, "settings", "main")).then((g) => {
    const p = g.exists() ? g.get("pricePerMessage") : null;
    if (typeof p === "number") state.price = p;
    $("#priceInput").value = state.price;
    render();
  }).catch(() => ($("#priceInput").value = state.price));
});

// ── organizations
function render() {
  $("#orgEmpty").hidden = state.orgs.length > 0;
  $("#orgBody").innerHTML = state.orgs.map((o) => {
    const st = state.stats[o.id] || {};
    const owners = (o.owners || []).join(", ") || "—";
    return `<tr>
      <td><div class="row"><span class="avatar">${esc(initials(o.name || o.id))}</span><div><strong>${esc(o.name || o.id)}</strong>
        <div class="small muted mono">${esc(o.id)}</div></div></div></td>
      <td class="small">${esc(owners)}${(o.admins || []).length ? `<div class="muted">+ ${(o.admins || []).length} admin${(o.admins || []).length === 1 ? "" : "s"}</div>` : ""}</td>
      <td>${st.members ?? "…"}${o.maxMembers ? ` <span class="muted">/ ${o.maxMembers}</span>` : ""}</td>
      <td>${st.messages ?? "…"}</td>
      <td style="white-space:nowrap"><strong>${st.messages == null ? "…" : money(st.messages * state.price)}</strong></td>
      <td>${o.paused ? '<span class="badge no"><span class="dot"></span>Paused</span>' : '<span class="badge yes"><span class="dot"></span>Active</span>'}</td>
      <td><div class="row" style="justify-content:flex-end">
        <a class="btn sm" href="/?org=${encodeURIComponent(o.id)}">Open</a>
        <button class="icon-btn" title="Edit" data-edit="${esc(o.id)}">${ICONS.edit}</button>
        <button class="icon-btn no" title="Delete" data-del="${esc(o.id)}">${ICONS.trash}</button>
      </div></td>
    </tr>`;
  }).join("");
  const known = state.orgs.map((o) => state.stats[o.id]?.messages).filter((n) => n != null);
  const total = known.reduce((a, b) => a + b, 0);
  $("#orgFoot").innerHTML = state.orgs.length > 1 && known.length
    ? `<tr><td colspan="3"><strong>Total</strong></td><td><strong>${total}</strong></td><td style="white-space:nowrap"><strong>${money(total * state.price)}</strong></td><td colspan="2"></td></tr>`
    : "";
}

async function loadStats() {
  const [y, mo] = state.month.split("-").map(Number);
  const from = Timestamp.fromDate(new Date(y, mo - 1, 1));
  const to = Timestamp.fromDate(new Date(y, mo, 1));
  state.orgs.forEach((o) => { if (state.stats[o.id]) state.stats[o.id].messages = null; });
  render();
  await Promise.all(state.orgs.map(async (o) => {
    try {
      const [m, l] = await Promise.all([
        getCountFromServer(collection(db, "orgs", o.id, "members")),
        getDocs(query(collection(db, "orgs", o.id, "logs"), where("at", ">=", from), where("at", "<", to))),
      ]);
      // Only messages WhatsApp accepted and that didn't fail on delivery.
      const messages = l.docs.filter((d) => d.get("ok") && BILLED_TYPES.includes(d.get("type"))).length;
      state.stats[o.id] = { members: m.data().count, messages };
    } catch (err) {
      console.error(err);
    }
  }));
  render();
}

function openOrgDialog(o) {
  state.editing = o ? o.id : null;
  $("#orgDialogTitle").textContent = o ? `Edit ${o.name || o.id}` : "New organization";
  $("#oName").value = o?.name || "";
  $("#oLang").value = "pt";
  $("#oLangField").hidden = !!o; // the language is in the organization's own Settings afterwards
  $("#oOwners").value = (o?.owners || []).join("\n");
  $("#oAdmins").value = (o?.admins || []).join("\n");
  $("#oAdminsField").hidden = !o;
  $("#oPaused").checked = !!o?.paused;
  $("#oMax").value = o?.maxMembers || "";
  $("#oPausedRow").hidden = !o;
  $("#orgDialog").showModal();
}
$("#newOrgBtn").onclick = () => openOrgDialog(null);

$("#orgForm").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const name = $("#oName").value.trim();
  if (!name) return toast("Enter a name", true);
  const owners = emails($("#oOwners").value);
  const maxMembers = Math.max(0, parseInt($("#oMax").value, 10) || 0) || null;
  try {
    if (state.editing) {
      const admins = emails($("#oAdmins").value).filter((x) => !owners.includes(x));
      await updateDoc(doc(db, "orgs", state.editing), { name, owners, admins, maxMembers, paused: $("#oPaused").checked, ...(state.stats[state.editing] ? { memberCount: state.stats[state.editing].members } : {}) });
      toast("Saved");
    } else {
      let id = slug(name);
      for (let n = 2; (await getDoc(doc(db, "orgs", id))).exists(); n++) id = `${slug(name)}-${n}`;
      await setDoc(doc(db, "orgs", id), { name, owners, admins: [], maxMembers, memberCount: 0, paused: false, createdAt: serverTimestamp() });
      await setDoc(doc(db, "orgs", id, "settings", "main"), { minyanName: name, language: $("#oLang").value });
      toast(`${name} created${owners.length ? ". Owners can sign in now." : ""}`);
    }
    $("#orgDialog").close();
  } catch (err) {
    toast(err.message, true);
  }
});

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-edit],[data-del]");
  if (!t) return;
  const o = state.orgs.find((x) => x.id === (t.dataset.edit || t.dataset.del));
  if (!o) return;
  if (t.dataset.edit) return openOrgDialog(o);
  const ok = await confirmBox(`Delete ${o.name || o.id}?`,
    "This permanently deletes the organization with all its members, minyanim and messages.", "Delete");
  if (!ok) return;
  const typed = prompt(`To confirm, type the organization's name:\n${o.name || o.id}`);
  if ((typed || "").trim().toLowerCase() !== (o.name || o.id).trim().toLowerCase()) return toast("Not deleted");
  try {
    await call("deleteOrg", { org: o.id });
    toast("Deleted");
  } catch (err) {
    toast(err.message, true);
  }
});

// ── moving the data from before organizations (also happens by itself)
async function checkMigration() {
  try {
    const g = await getDoc(doc(db, "settings", "main"));
    const d = g.exists() ? g.data() : {};
    $("#migrateCard").hidden = !!d.migratedAt || !(d.minyanName || d.minyanTime);
  } catch (err) {
    console.error(err);
  }
}
$("#migrateBtn").onclick = (e) => withBusy(e.currentTarget, async () => {
  const r = await call("migrateLegacyNow", {});
  toast(`Moved ${r.copied} items into Beit Chabad Curitiba`);
  checkMigration();
});

// ── the shared WhatsApp number
const TPL_LABEL = { APPROVED: ["yes", "Approved"], PENDING: ["wait", "In review"], REJECTED: ["no", "Rejected"], MISSING: ["no", "Missing"] };
async function checkWhatsApp() {
  let st;
  try {
    st = await call("whatsappStatus", {});
  } catch (err) {
    st = { state: "error", error: err.message };
  }
  const ok = st.state === "open";
  $("#waBadge").className = `badge ${ok ? "yes" : "no"}`;
  $("#waBadge").innerHTML = `<span class="dot"></span>${ok ? "Connected" : st.state === "not_configured" ? "Not set up" : "Error"}`;
  $("#waText").textContent = ok
    ? `${st.name || ""} ${st.phone || ""}${st.quality ? ` · quality ${st.quality}` : ""}`.trim()
    : st.error || "";
  if (st.webhook) {
    $("#hookUrl").value = st.webhook.url;
    $("#hookToken").value = st.webhook.verifyToken;
  }
  const langs = Object.entries(st.templates || {});
  $("#waTemplates").innerHTML = langs.map(([lang, t]) => {
    const missing = Object.values(t.status || {}).some((v) => v === "MISSING" || v === "ERROR");
    return `<div class="row" style="margin-top:6px"><span class="muted mono" style="width:56px">${esc(lang)}</span>
    ${Object.entries(t.status || {}).map(([k, v]) => {
      const [cls, label] = TPL_LABEL[v] || ["no", v.replace(/^NOT_USED_/, "Not used: ").toLowerCase()];
      return `<span class="badge ${cls}" title="${esc((t.names || {})[k] || k)}">${esc(k)}: ${esc(label)}</span>`;
    }).join("")}
    ${missing ? `<button type="button" class="btn sm primary" data-submit-lang="${esc(lang)}">Submit to Meta</button>` : ""}</div>`;
  }).join("");
}
// Submits the missing templates of one language to Meta, once, only when clicked.
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-submit-lang]");
  if (!b) return;
  const lang = b.dataset.submitLang;
  const ok = await confirmBox(`Submit the ${lang === "en" ? "English" : "Portuguese"} messages to Meta?`,
    "The missing message templates for this language are sent to Meta for approval, once. Organizations using this language can send as soon as Meta approves them (usually minutes to a few hours).",
    "Submit");
  if (!ok) return;
  await withBusy(b, async () => {
    const r = await call("submitTemplates", { lang });
    if (r.failed.length) toast(`${r.submitted} submitted, ${r.failed.length} refused by Meta: ${r.failed[0].error}`, true);
    else toast(`${r.submitted} templates sent to Meta for approval`);
    await checkWhatsApp();
  });
});
$("#waCheckBtn").onclick = (e) => withBusy(e.currentTarget, checkWhatsApp);
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copyfield]");
  if (b) navigator.clipboard.writeText($(b.dataset.copyfield).value).then(() => toast("Copied"));
});
