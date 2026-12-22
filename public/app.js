// Booking page frontend. Talks to the server at /api/*.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (p) => "£" + (p / 100).toFixed(2);
  const short = (p) => "£" + (p % 100 ? (p / 100).toFixed(2) : p / 100);
  const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const fmtTime = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const fmtWhen = (s, e) => `${fmtDay(s)}, ${fmtTime(s)}–${fmtTime(e)}`;
  const metaOf = (s) => (s.kind === "dm" ? `Priority DM . ${s.len} days reply` : `Video meeting . ${s.len} mins`);
  const gcalLink = (title, s, e) => {
    const z = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
    return "https://calendar.google.com/calendar/render?" + new URLSearchParams({ action: "TEMPLATE", text: title, dates: `${z(s)}/${z(e)}` });
  };
  const setMsg = (el, text, kind = "") => { el.textContent = text; el.className = "msg " + kind; };

  async function api(path, body, method) {
    const res = await fetch("/api" + path, {
      method: method || (body ? "POST" : "GET"),
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: res.status });
    return data;
  }

  const S = { profile: {}, services: [], user: null, payments: "off", wallet: false, cancelHours: 24, google: {}, filter: "all" };

  /* ------------------------------ render ------------------------------ */
  function render() {
    const p = S.profile, u = S.user;
    document.title = p.name ? `${p.name} · Book a session` : "Book a session";
    $("pName").textContent = p.name || "";
    $("pTag").textContent = p.tagline || "";
    $("pAbout").textContent = p.about || "";
    $("pLink").hidden = !p.linkedin;
    if (p.linkedin) $("pLink").href = p.linkedin;

    $("walletBox").hidden = !S.wallet;
    $("bal").textContent = money(u ? u.balancePence : 0);
    $("walletBtns").hidden = !u;
    $("walletNote").textContent = u ? "Optional: pay for sessions from your balance." : "Sign in to use your wallet.";
    $("who").textContent = u ? `Signed in as ${u.name}` : "";
    $("signInBtn").hidden = !!u;
    $("signOutBtn").hidden = $("myBtn").hidden = !u;
    $("editBtn").hidden = $("adminBtn").hidden = !u?.isOwner;
    $("testBanner").hidden = S.payments !== "test";

    const list = S.services.filter((s) => S.filter === "all" || s.kind === S.filter);
    $("grid").innerHTML = list.length
      ? list.map((s) => `<button class="card" data-id="${esc(s.id)}" aria-label="Book ${esc(s.title)}, ${esc(short(s.pricePence))}">
          <div class="top"><div class="meta">${esc(metaOf(s))}</div><h3>${esc(s.title)}</h3></div>
          <div class="bot"><span class="price">${esc(short(s.pricePence))}</span>${s.popular ? '<span class="popular">Popular</span>' : ""}<span class="go" aria-hidden="true">→</span></div>
        </button>`).join("")
      : '<p class="muted">No services in this category yet.</p>';
    document.querySelectorAll(".pill").forEach((b) => b.setAttribute("aria-pressed", b.dataset.f === S.filter));
  }

  async function load() {
    const d = await api("/site");
    Object.assign(S, { profile: d.profile, services: d.services, user: d.user, payments: d.payments, wallet: d.wallet, cancelHours: d.cancelHours, google: d.google });
    render();
  }

  function banner(text, kind = "") { $("banner").textContent = text; $("banner").hidden = !text; $("banner").className = "banner " + kind; }

  /* ------------------------------ dialogs ----------------------------- */
  document.addEventListener("click", (e) => { const c = e.target.closest("[data-close]"); if (c) c.closest("dialog").close(); });
  const listDialog = (title, html) => { $("lTitle").textContent = title; $("lBody").innerHTML = html; if (!$("dList").open) $("dList").showModal(); };

  /* ------------------------------- auth ------------------------------- */
  let mode = "in", afterAuth = null;
  function openAuth(then) { afterAuth = then || null; setMsg($("aMsg"), ""); setAuthMode("in"); $("dAuth").showModal(); }
  function setAuthMode(m) {
    mode = m;
    $("tabIn").setAttribute("aria-pressed", m === "in"); $("tabUp").setAttribute("aria-pressed", m === "up");
    $("aNameL").hidden = m !== "up"; $("aPassL").hidden = m === "forgot"; $("aForgot").hidden = m !== "in";
    $("aPass").required = m !== "forgot";
    $("aTitle").textContent = $("aGo").textContent = { in: "Sign in", up: "Create account", forgot: "Send reset link" }[m];
    $("aPass").autocomplete = m === "up" ? "new-password" : "current-password";
    setMsg($("aMsg"), m === "forgot" ? "Enter your email and we'll send you a link to choose a new password." : "");
  }
  $("tabIn").onclick = () => setAuthMode("in");
  $("tabUp").onclick = () => setAuthMode("up");
  $("aForgot").onclick = () => setAuthMode("forgot");
  $("signInBtn").onclick = () => openAuth();
  $("fAuth").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("aGo").disabled = true;
    try {
      if (mode === "forgot") {
        await api("/auth/forgot", { email: $("aEmail").value });
        setMsg($("aMsg"), "If that email has an account, a reset link is on its way. Check your inbox.", "ok");
        return;
      }
      const body = { email: $("aEmail").value, password: $("aPass").value, ...(mode === "up" ? { name: $("aName").value } : {}) };
      const d = await api(mode === "up" ? "/auth/register" : "/auth/login", body);
      S.user = d.user; $("aPass").value = ""; $("dAuth").close(); render();
      if (afterAuth) afterAuth();
    } catch (err) { setMsg($("aMsg"), err.message, "bad"); }
    finally { $("aGo").disabled = false; }
  });
  $("signOutBtn").onclick = async () => { await api("/auth/logout", {}); S.user = null; render(); };

  /* ------------------------------ booking ----------------------------- */
  let cur = null, slotPick = null, slots = [];
  async function openBook(id) {
    cur = S.services.find((s) => s.id === id);
    if (!cur) return;
    if (!S.user) return openAuth(() => openBook(id));
    slotPick = null; slots = [];
    $("bTitle").textContent = cur.title; $("bMeta").textContent = metaOf(cur);
    $("bPrice").textContent = money(cur.pricePence);
    $("bWhen").hidden = cur.kind === "dm";
    $("bPay").textContent = S.payments === "test" ? `Book (test, no charge)` : `Pay ${money(cur.pricePence)}`;
    $("bPay").disabled = S.payments === "off";
    $("bPayNote").textContent = S.payments === "stripe" ? "Pay securely with card, Google Pay or Apple Pay. Visitors abroad can pay in their own currency."
      : S.payments === "test" ? "Test mode: no card is charged." : "Payments aren't set up yet.";
    $("bWalletRow").hidden = $("bWallet").hidden = !S.wallet;
    $("bCancelNote").textContent = cur.kind === "call" && S.cancelHours ? `Free cancellation up to ${S.cancelHours} hours before the start.` : "";
    setMsg($("bMsg"), "");
    updWallet();
    $("dBook").showModal();
    if (cur.kind === "call") {
      $("bSlots").innerHTML = '<p class="muted" style="margin:0">Finding free times…</p>';
      try { slots = (await api(`/slots?service=${encodeURIComponent(cur.id)}`)).slots; drawSlots(); }
      catch (err) { $("bSlots").innerHTML = `<p class="msg bad">${esc(err.message)}</p>`; }
    }
  }
  function drawSlots() {
    const byDay = {};
    slots.forEach((t) => (byDay[fmtDay(t)] ||= []).push(t));
    $("bSlots").innerHTML = slots.length
      ? Object.entries(byDay).map(([d, ts]) => `<div class="day"><b>${esc(d)}</b><div class="chips">${ts.map((t) =>
          `<button type="button" class="chip" data-t="${t}" aria-pressed="${slotPick === t}">${esc(fmtTime(t))}</button>`).join("")}</div></div>`).join("")
      : '<p class="muted" style="margin:0">No free times right now. Please check back soon.</p>';
  }
  $("bSlots").onclick = (e) => { const b = e.target.closest(".chip"); if (b) { slotPick = +b.dataset.t; drawSlots(); } };
  function updWallet() {
    $("bTop").hidden = true;
    if (!cur || !S.user || !S.wallet) return;
    const enough = S.user.balancePence >= cur.pricePence;
    $("bWalletBal").textContent = money(S.user.balancePence);
    $("bWallet").disabled = !enough;
    $("bWallet").textContent = enough ? "Pay from wallet" : "Wallet too low";
    $("bTop").hidden = enough;
  }
  async function book(payWith) {
    if (cur.kind === "call" && !slotPick) return setMsg($("bMsg"), "Please pick a time.", "bad");
    $("bPay").disabled = $("bWallet").disabled = true;
    setMsg($("bMsg"), payWith === "card" && S.payments === "stripe" ? "Taking you to secure payment…" : "Booking…");
    try {
      const d = await api("/bookings", { serviceId: cur.id, start: slotPick, note: $("bNote").value, payWith });
      if (d.redirect) { location.href = d.redirect; return; }
      if (d.user) S.user = d.user;
      render(); $("dBook").close(); $("bNote").value = "";
      showBooked(d.booking);
    } catch (err) {
      setMsg($("bMsg"), err.message, "bad");
      if (err.status === 409) { slotPick = null; slots = (await api(`/slots?service=${encodeURIComponent(cur.id)}`)).slots; drawSlots(); }
    } finally { $("bPay").disabled = S.payments === "off"; updWallet(); }
  }
  $("fBook").addEventListener("submit", (e) => { e.preventDefault(); book("card"); });
  $("bWallet").onclick = () => book("wallet");
  $("bTop").onclick = () => { $("dBook").close(); openTop(Math.max(5, Math.ceil((cur.pricePence - S.user.balancePence) / 100))); };

  function showBooked(b) {
    listDialog("You're booked", `<p>You're booked for <b>${esc(b.serviceTitle)}</b>${b.start ? " on " + esc(fmtWhen(b.start, b.end)) : ""}. ${esc(money(b.pricePence))} ${b.payMethod === "test" ? "(test, nothing charged)" : "paid"}.</p>` +
      "<p>A confirmation email is on its way" + (b.inCalendar ? ", with a calendar invite and meeting link" : "") + ".</p>" +
      (b.start ? `<a class="btn" href="${esc(gcalLink(b.serviceTitle + " with " + S.profile.name, b.start, b.end))}" target="_blank" rel="noopener">Add to Google Calendar</a>` : ""));
  }

  /* ------------------------------ top up ------------------------------ */
  let pick = null;
  const PRESETS = [25, 50, 100, 200];
  function openTop(need) {
    pick = PRESETS.includes(need) ? need : null;
    $("tAmt").value = need && !pick ? need : "";
    $("tNote").textContent = S.payments === "stripe" ? "You'll pay securely on Stripe (card, Google Pay or Apple Pay), then come back here."
      : S.payments === "test" ? "Test mode: no card is charged." : "Top-ups aren't available yet.";
    drawChips(); setMsg($("tMsg"), ""); $("dTop").showModal();
  }
  function drawChips() { $("tChips").innerHTML = PRESETS.map((v) => `<button type="button" class="chip" data-v="${v}" aria-pressed="${pick === v}">£${v}</button>`).join(""); }
  $("tChips").onclick = (e) => { const b = e.target.closest(".chip"); if (b) { pick = +b.dataset.v; $("tAmt").value = ""; drawChips(); } };
  $("tAmt").oninput = () => { pick = null; drawChips(); };
  $("topBtn").onclick = () => { cur = null; openTop(null); };
  $("fTop").addEventListener("submit", async (e) => {
    e.preventDefault();
    const amount = $("tAmt").value ? +$("tAmt").value : pick;
    if (!amount || amount < 5 || amount > 1000) return setMsg($("tMsg"), "Choose an amount between £5 and £1,000.", "bad");
    $("tGo").disabled = true;
    try {
      const d = await api("/wallet/topup", { amount });
      if (d.redirect) { location.href = d.redirect; return; }
      S.user.balancePence = d.balancePence; render(); $("dTop").close();
      if (cur && S.user.balancePence >= cur.pricePence) openBook(cur.id);
    } catch (err) { setMsg($("tMsg"), err.message, "bad"); }
    finally { $("tGo").disabled = false; }
  });
  $("histBtn").onclick = async () => {
    const d = await api("/wallet");
    listDialog("Wallet history", d.txns.length ? d.txns.map((t) =>
      `<div class="tx"><span>${esc(t.at)} UTC<br>${esc(t.label)}</span><span class="${t.amountPence > 0 ? "plus" : "minus"}">${t.amountPence > 0 ? "+" : "−"}${esc(money(Math.abs(t.amountPence)))}</span></div>`).join("")
      : "<p>No transactions yet.</p>");
  };

  /* ------------------------------- lists ------------------------------ */
  const whenText = (b) => (b.start ? fmtWhen(b.start, b.end) : "Priority DM");
  const statusText = (b) => b.status === "cancelled"
    ? `<b>Cancelled</b>${b.refundedPence ? ` · ${esc(money(b.refundedPence))} refunded` : ""}`
    : b.status === "pending" ? "<b>Waiting for payment</b>" : "";
  async function showMine() {
    const d = await api("/bookings/mine");
    listDialog("My bookings", d.bookings.length ? d.bookings.map((b) =>
      `<div class="tx"><span><b>${esc(b.serviceTitle)}</b> · ${esc(whenText(b))}${b.note ? "<br>" + esc(b.note) : ""}${statusText(b) ? "<br>" + statusText(b) : ""}
        ${b.start && b.status === "confirmed" ? `<br><a class="mini" href="${esc(gcalLink(b.serviceTitle + " with " + S.profile.name, b.start, b.end))}" target="_blank" rel="noopener">Add to Google Calendar</a>` : ""}
        ${b.canCancel ? ` <button type="button" class="mini" data-mycancel="${b.id}">Cancel &amp; refund</button>` : ""}</span>
        <span class="minus">${esc(money(b.pricePence))}</span></div>`).join("") : "<p>You haven't booked anything yet.</p>");
  }
  $("myBtn").onclick = showMine;

  async function showAdminBookings() {
    const d = await api("/admin/bookings");
    listDialog("Bookings received", d.bookings.length
      ? `<div class="sum"><span>${d.paidCount} paid booking${d.paidCount === 1 ? "" : "s"}</span><span>${esc(money(d.earnedPence))} earned</span></div>` +
        d.bookings.map((b) => `<div class="tx"><span>${esc(b.customerName)} (${esc(b.customerEmail)})<br><b>${esc(b.serviceTitle)}</b> · ${esc(whenText(b))}
          · ${esc({ card: "card", wallet: "wallet", test: "test, unpaid" }[b.payMethod] || b.payMethod)}
          ${b.note ? "<br>" + esc(b.note) : ""}<br>${b.status === "cancelled" ? statusText(b) + (b.cancelledBy ? ` by ${esc(b.cancelledBy)}` : "") : (b.inCalendar ? '<span class="plus">In your Google Calendar</span> ' : "") +
          `<button type="button" class="mini" data-cancel="${b.id}">Cancel &amp; refund</button>`}</span><span class="minus">${esc(money(b.pricePence))}</span></div>`).join("")
      : "<p>No bookings yet.</p>");
  }
  $("adminBtn").onclick = showAdminBookings;

  // Cancel buttons ask for a second tap, so nobody refunds by accident.
  $("lBody").addEventListener("click", async (e) => {
    const c = e.target.closest("[data-cancel],[data-mycancel]");
    if (!c) return;
    if (c.dataset.sure !== "1") { c.dataset.sure = "1"; c.textContent = "Tap again to cancel and refund"; return; }
    c.disabled = true; c.textContent = "Cancelling…";
    try {
      if (c.dataset.cancel) { await api(`/admin/bookings/${c.dataset.cancel}/cancel`, {}); await showAdminBookings(); }
      else { await api(`/bookings/${c.dataset.mycancel}/cancel`, {}); await load(); await showMine(); }
    } catch (err) { c.textContent = err.message; }
  });

  /* ---------------------------- edit page ----------------------------- */
  let draft = [];
  const DAYS = [["Mon", 1], ["Tue", 2], ["Wed", 3], ["Thu", 4], ["Fri", 5], ["Sat", 6], ["Sun", 0]];
  function svcRow(s, i) {
    return `<div class="svc" data-i="${i}">
      <label>Title<input data-k="title" value="${esc(s.title)}" maxlength="80"></label>
      <label>Type<select data-k="kind"><option value="call"${s.kind === "call" ? " selected" : ""}>Video call</option><option value="dm"${s.kind === "dm" ? " selected" : ""}>Priority DM</option></select></label>
      <label>${s.kind === "dm" ? "Reply days" : "Minutes"}<input data-k="len" type="number" min="1" value="${esc(s.len)}"></label>
      <label>Price £<input data-k="price" type="number" min="0.3" step="0.5" value="${esc(s.price)}"></label>
      <div class="full"><label><input data-k="popular" type="checkbox"${s.popular ? " checked" : ""}> Popular badge</label>
      <label>Order<input data-k="sort" type="number" style="width:80px" value="${esc(s.sort)}"></label>
      <button type="button" class="del" data-del="${i}">Remove</button></div></div>`;
  }
  const drawSvcs = () => { $("eSvcs").innerHTML = draft.map(svcRow).join(""); };
  function drawCal() {
    const g = S.google;
    $("eCalNote").textContent = !g.configured ? "Not set up yet. Add your Google keys to the server settings (see README), then restart."
      : g.connected ? "Connected. Busy times are hidden from visitors, and every paid call booking is added to your calendar with a Meet link and an invite to the client."
      : "Connect your calendar so visitors only see times you're free, and bookings land in your calendar automatically.";
    $("eCalBtns").innerHTML = !g.configured ? "" : g.connected
      ? '<button type="button" class="btn" id="gOff">Disconnect</button>'
      : '<a class="btn dark" href="/api/google/connect">Connect Google Calendar</a>';
  }
  $("eCalBtns").addEventListener("click", async (e) => {
    if (e.target.id !== "gOff") return;
    await api("/google/disconnect", {}); S.google.connected = false; drawCal();
  });
  $("editBtn").onclick = async () => {
    const d = await api("/admin/settings");
    const p = d.profile, a = d.availability;
    $("eName").value = p.name; $("eTag").value = p.tagline; $("eAbout").value = p.about; $("eLink").value = p.linkedin;
    $("eDays").innerHTML = DAYS.map(([n, v]) => `<label><input type="checkbox" data-d="${v}"${a.days.includes(v) ? " checked" : ""}> ${n}</label>`).join("");
    $("eFrom").value = a.from; $("eTo").value = a.to; $("eAhead").value = a.ahead;
    draft = d.services.map((s) => ({ ...s, price: s.pricePence / 100 }));
    drawSvcs(); drawCal(); setMsg($("eMsg"), ""); $("dEdit").showModal();
  };
  $("eSvcs").addEventListener("input", (e) => {
    const r = e.target.closest(".svc"), k = e.target.dataset.k;
    if (!r || !k) return;
    const s = draft[+r.dataset.i];
    s[k] = e.target.type === "checkbox" ? e.target.checked : e.target.type === "number" ? +e.target.value : e.target.value;
    if (k === "kind") drawSvcs();
  });
  $("eSvcs").addEventListener("click", (e) => { const d = e.target.dataset.del; if (d != null) { draft.splice(+d, 1); drawSvcs(); } });
  $("eAdd").onclick = () => {
    draft.push({ id: "", kind: "call", title: "New session", len: 30, price: 30, popular: false, sort: Math.max(0, ...draft.map((s) => s.sort)) + 1 });
    drawSvcs(); $("eSvcs").lastElementChild?.querySelector("input")?.focus();
  };
  $("fEdit").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("eSave").disabled = true; setMsg($("eMsg"), "Saving…");
    try {
      await api("/admin/settings", {
        profile: { name: $("eName").value, tagline: $("eTag").value, about: $("eAbout").value, linkedin: $("eLink").value },
        availability: { days: [...$("eDays").querySelectorAll("input:checked")].map((x) => +x.dataset.d), from: $("eFrom").value, to: $("eTo").value, ahead: +$("eAhead").value },
        services: draft,
      }, "PUT");
      await load(); $("dEdit").close();
    } catch (err) { setMsg($("eMsg"), err.message, "bad"); }
    finally { $("eSave").disabled = false; }
  });

  /* ---------------------- coming back from Stripe ---------------------- */
  async function readReturnParams() {
    const q = new URLSearchParams(location.search);
    if (q.toString()) history.replaceState(null, "", location.pathname);
    const msgs = {
      "topup=success": ["Payment received. Your wallet has been topped up.", "ok"],
      "topup=pending": ["We're confirming your payment. Your balance will update shortly.", ""],
      "topup=cancelled": ["Top-up cancelled. No money was taken.", ""],
      "booking=refunded": ["Sorry, that time was taken just before your payment came through. You've been refunded in full; please pick another time.", "bad"],
      "google=connected": ["Google Calendar connected. Busy times are now hidden and bookings go straight into your calendar.", "ok"],
      "google=failed": ["Couldn't connect Google Calendar. Please try again.", "bad"],
      "google=cancelled": ["Google Calendar connection was cancelled.", ""],
      "google=not-configured": ["Google Calendar isn't set up on the server yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see README).", "bad"],
      "google=owner-only": ["Only the page owner can connect Google Calendar. Sign in with the owner email first.", "bad"],
      "reset=done": ["Your password has been changed and you're signed in.", "ok"],
    };
    for (const [k, v] of q) if (msgs[`${k}=${v}`]) banner(...msgs[`${k}=${v}`]);
    const id = Number(q.get("b"));
    const status = q.get("booking");
    if (status === "cancelled" && id) {
      banner("Payment cancelled. No money was taken, and the time has been released.");
      api(`/bookings/${id}/abandon`, {}).catch(() => {});
    }
    if ((status === "confirmed" || status === "processing") && id) {
      // Stripe may take a few seconds to confirm (longer for bank payments): check a few times.
      banner("Confirming your payment…");
      for (let i = 0; i < 8; i++) {
        const b = await api(`/bookings/${id}`).then((d) => d.booking).catch(() => null);
        if (b?.status === "confirmed") { banner(""); showBooked(b); return; }
        if (b?.status === "cancelled") { banner(msgs["booking=refunded"][0], "bad"); return; }
        await new Promise((r) => setTimeout(r, 2000));
      }
      banner("Your payment is still being confirmed. You'll get an email as soon as it's done, and it will show in My bookings.");
    }
  }

  /* ------------------------------ start ------------------------------- */
  document.querySelector(".pills").onclick = (e) => { const b = e.target.closest(".pill"); if (b) { S.filter = b.dataset.f; render(); } };
  $("grid").onclick = (e) => { const c = e.target.closest(".card"); if (c) openBook(c.dataset.id); };
  load().then(readReturnParams).catch(() => { $("grid").innerHTML = '<p class="msg bad">Can\'t reach the server. Is it running? (npm start)</p>'; });
})();
