import { $, ICONS } from "./common.js";

$("#logo").innerHTML = ICONS.logo;

$("#joinForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("#submitBtn");
  $("#msg").textContent = "";
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Checking…';
  try {
    const res = await fetch("/api/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: $("#name").value,
        phone: $("#phone").value,
        apikey: $("#apikey").value,
        website: $("#website").value,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong.");
    $("#formWrap").hidden = true;
    $("#done").hidden = false;
    if (data.pending) {
      $("#doneText").textContent =
        "We just sent you a welcome message on WhatsApp. An admin will approve you shortly.";
    }
  } catch (err) {
    $("#msg").textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Join the list";
  }
});
