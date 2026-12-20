// Booking page server: sign-in, wallet ledger, bookings, admin, Stripe and Google Calendar.
const express = require("express");
const crypto = require("node:crypto");
const path = require("node:path");
const { db, getSetting, setSetting, tx } = require("./db");
const { freeSlots, overlaps } = require("./slots");
const I = require("./integrations");

const PORT = +process.env.PORT || 3000;
const OWNER_EMAIL = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
const SECURE_COOKIE = I.BASE_URL.startsWith("https://");
const SESSION_DAYS = 30;

const app = express();
app.disable("x-powered-by");

/* ------------------------------ helpers ------------------------------ */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString("hex")}`;
}
function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(":");
  const test = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, "hex"));
}
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}
function setSessionCookie(res, token, maxAgeSec) {
  res.setHeader("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE_COOKIE ? "; Secure" : ""}`);
}
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, userId, Date.now() + SESSION_DAYS * 864e5);
  setSessionCookie(res, token, SESSION_DAYS * 86400);
}
const isOwner = (u) => !!u && !!OWNER_EMAIL && u.email.toLowerCase() === OWNER_EMAIL;
const balance = (userId) => db.prepare("SELECT COALESCE(SUM(amount_pence), 0) AS b FROM ledger WHERE user_id = ?").get(userId).b;
const publicUser = (u) => u && { id: u.id, name: u.name, email: u.email, isOwner: isOwner(u), balancePence: balance(u.id) };
const cleanText = (v, max) => String(v ?? "").trim().slice(0, max);
const toPence = (pounds) => Math.round(Number(pounds) * 100);

/* ----------------------------- middleware ---------------------------- */
// Stripe webhooks need the raw body for signature checks, so this route comes first.
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), wrap(async (req, res) => {
  const raw = req.body.toString("utf8");
  if (!I.verifyWebhook(raw, req.headers["stripe-signature"])) return res.status(400).send("Bad signature");
  const event = JSON.parse(raw);
  if (event.type === "checkout.session.completed") creditTopup(event.data.object);
  res.json({ received: true });
}));

app.use(express.json({ limit: "100kb" }));

// Who is signed in
app.use((req, res, next) => {
  const sid = cookies(req).sid;
  if (sid) {
    const row = db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?").get(sid, Date.now());
    if (row) req.user = row;
  }
  next();
});

// Basic CSRF protection: changes must come as JSON (browsers can't send that cross-site without permission).
app.use("/api", (req, res, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !req.is("application/json")) {
    return res.status(415).json({ error: "Send JSON" });
  }
  next();
});

const needUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Please sign in first." }));
const needOwner = (req, res, next) => (isOwner(req.user) ? next() : res.status(403).json({ error: "Only the page owner can do that." }));

// Slow down password guessing: 10 tries per 15 minutes per IP.
const tries = new Map();
function limitLogin(req, res, next) {
  const key = req.ip, now = Date.now();
  const list = (tries.get(key) || []).filter((t) => t > now - 15 * 60e3);
  if (list.length >= 10) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  list.push(now); tries.set(key, list); next();
}

/* -------------------------------- auth ------------------------------- */
app.post("/api/auth/register", limitLogin, (req, res) => {
  const name = cleanText(req.body.name, 80), email = cleanText(req.body.email, 200).toLowerCase(), pw = String(req.body.password || "");
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Please enter your name and a valid email.");
  if (pw.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) throw new HttpError(409, "That email already has an account. Sign in instead.");
  const { lastInsertRowid } = db.prepare("INSERT INTO users (email, name, pass_hash) VALUES (?, ?, ?)").run(email, name, hashPassword(pw));
  startSession(res, Number(lastInsertRowid));
  res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(lastInsertRowid)) });
});

app.post("/api/auth/login", limitLogin, (req, res) => {
  const email = cleanText(req.body.email, 200).toLowerCase();
  const u = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!u || !checkPassword(String(req.body.password || ""), u.pass_hash)) throw new HttpError(401, "Email or password is wrong.");
  startSession(res, u.id);
  res.json({ user: publicUser(u) });
});

app.post("/api/auth/logout", (req, res) => {
  const sid = cookies(req).sid;
  if (sid) db.prepare("DELETE FROM sessions WHERE token = ?").run(sid);
  setSessionCookie(res, "", 0);
  res.json({ ok: true });
});

/* ----------------------------- public data --------------------------- */
const serviceOut = (s) => ({ id: s.id, kind: s.kind, title: s.title, len: s.len, pricePence: s.price_pence, popular: !!s.popular, sort: s.sort });

app.get("/api/site", (req, res) => {
  const services = db.prepare("SELECT * FROM services WHERE active = 1 ORDER BY sort, title").all().map(serviceOut);
  res.json({
    profile: getSetting("profile"),
    services,
    user: publicUser(req.user),
    payments: I.stripeOn() ? "stripe" : process.env.ALLOW_TEST_TOPUP === "false" ? "off" : "test",
    google: { configured: I.googleConfigured(), connected: I.googleConnected() },
  });
});

async function busyFor(windowEndMs) {
  const google = await I.busyTimes(Date.now(), windowEndMs);
  const booked = db.prepare("SELECT start_ms, end_ms FROM bookings WHERE status = 'confirmed' AND start_ms IS NOT NULL AND end_ms > ?")
    .all(Date.now()).map((b) => [b.start_ms, b.end_ms]);
  return [...google, ...booked];
}

app.get("/api/slots", wrap(async (req, res) => {
  const s = db.prepare("SELECT * FROM services WHERE id = ? AND active = 1").get(String(req.query.service || ""));
  if (!s) throw new HttpError(404, "Service not found.");
  if (s.kind === "dm") return res.json({ slots: [] });
  const avail = getSetting("availability");
  const busy = await busyFor(Date.now() + (avail.ahead + 2) * 864e5);
  res.json({ slots: freeSlots(avail, s.len, busy) });
}));

/* ------------------------------- wallet ------------------------------ */
app.get("/api/wallet", needUser, (req, res) => {
  const txns = db.prepare("SELECT amount_pence AS amountPence, kind, label, created_at AS at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100").all(req.user.id);
  res.json({ balancePence: balance(req.user.id), txns });
});

function creditTopup(session) {
  if (session.payment_status !== "paid" || session.metadata?.purpose !== "wallet_topup") return false;
  const userId = Number(session.metadata.user_id);
  if (!(Number(session.metadata.amount_pence) > 0)) return false;
  if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) return false;
  // ref is UNIQUE, so the same Stripe payment can never be credited twice.
  db.prepare("INSERT OR IGNORE INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'topup', 'Wallet top-up (card)', ?)")
    // Credit the GBP amount we asked for (amount_total can be in the visitor's own currency).
    .run(userId, Number(session.metadata.amount_pence), `stripe:${session.id}`);
  return true;
}

app.post("/api/wallet/topup", needUser, wrap(async (req, res) => {
  const pence = toPence(req.body.amount);
  if (!(pence >= 500 && pence <= 100000)) throw new HttpError(400, "Choose an amount between £5 and £1,000.");
  if (I.stripeOn()) {
    const session = await I.createTopupSession(req.user, pence);
    return res.json({ redirect: session.url });
  }
  if (process.env.ALLOW_TEST_TOPUP === "false") throw new HttpError(503, "Top-ups aren't set up yet.");
  db.prepare("INSERT INTO ledger (user_id, amount_pence, kind, label) VALUES (?, ?, 'topup', 'Test top-up (no card charged)')").run(req.user.id, pence);
  res.json({ balancePence: balance(req.user.id) });
}));

// Stripe sends the visitor back here after paying.
app.get("/api/stripe/return", wrap(async (req, res) => {
  try {
    const session = await I.getSession(String(req.query.session_id || ""));
    res.redirect(creditTopup(session) ? "/?topup=success" : "/?topup=pending");
  } catch (e) {
    console.error("Stripe return:", e.message);
    res.redirect("/?topup=pending");
  }
}));

/* ------------------------------ bookings ----------------------------- */
const bookingOut = (b) => ({
  id: b.id, serviceTitle: b.service_title, pricePence: b.price_pence, start: b.start_ms, end: b.end_ms,
  note: b.note, status: b.status, inCalendar: !!b.gcal_event_id, createdAt: b.created_at,
  ...(b.user_name ? { customerName: b.user_name, customerEmail: b.user_email } : {}),
});

app.post("/api/bookings", needUser, wrap(async (req, res) => {
  const s = db.prepare("SELECT * FROM services WHERE id = ? AND active = 1").get(String(req.body.serviceId || ""));
  if (!s) throw new HttpError(404, "Service not found.");
  const note = cleanText(req.body.note, 2000);
  let start = null, end = null;
  let busy = [];
  if (s.kind === "call") {
    start = Number(req.body.start);
    end = start + s.len * 6e4;
    const avail = getSetting("availability");
    busy = await busyFor(Date.now() + (avail.ahead + 2) * 864e5);
    if (!freeSlots(avail, s.len, busy).includes(start)) throw new HttpError(409, "That time is no longer free. Please pick another.");
  }
  // Everything money-related happens in one transaction.
  const booking = tx(() => {
    if (start) {
      const clash = db.prepare("SELECT start_ms, end_ms FROM bookings WHERE status = 'confirmed' AND start_ms IS NOT NULL").all().map((b) => [b.start_ms, b.end_ms]);
      if (overlaps(start, end, clash)) throw new HttpError(409, "Someone just booked that time. Please pick another.");
    }
    if (balance(req.user.id) < s.price_pence) throw new HttpError(402, "Not enough in your wallet. Top up first.");
    const { lastInsertRowid: id } = db.prepare(
      "INSERT INTO bookings (user_id, service_id, service_title, price_pence, start_ms, end_ms, note) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(req.user.id, s.id, s.title, s.price_pence, start, end, note);
    db.prepare("INSERT INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'payment', ?, ?)")
      .run(req.user.id, -s.price_pence, s.title, `booking:${id}`);
    return db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
  });
  // Put it in your Google Calendar (the customer gets an invite). A failure here doesn't undo the booking.
  try {
    const ev = await I.createCalendarEvent(booking, req.user);
    if (ev?.id) { db.prepare("UPDATE bookings SET gcal_event_id = ? WHERE id = ?").run(ev.id, booking.id); booking.gcal_event_id = ev.id; }
  } catch (e) { console.error("Calendar event failed:", e.message); }
  res.json({ booking: bookingOut(booking), balancePence: balance(req.user.id) });
}));

app.get("/api/bookings/mine", needUser, (req, res) => {
  res.json({ bookings: db.prepare("SELECT * FROM bookings WHERE user_id = ? ORDER BY id DESC").all(req.user.id).map(bookingOut) });
});

/* -------------------------------- admin ------------------------------ */
app.get("/api/admin/bookings", needOwner, (req, res) => {
  const rows = db.prepare("SELECT b.*, u.name AS user_name, u.email AS user_email FROM bookings b JOIN users u ON u.id = b.user_id ORDER BY b.id DESC LIMIT 500").all();
  const earned = db.prepare("SELECT COALESCE(SUM(price_pence), 0) AS t FROM bookings WHERE status = 'confirmed'").get().t;
  res.json({ bookings: rows.map(bookingOut), earnedPence: earned });
});

app.post("/api/admin/bookings/:id/cancel", needOwner, wrap(async (req, res) => {
  const b = db.prepare("SELECT * FROM bookings WHERE id = ?").get(Number(req.params.id));
  if (!b || b.status !== "confirmed") throw new HttpError(404, "Booking not found or already cancelled.");
  tx(() => {
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
    db.prepare("INSERT OR IGNORE INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'refund', ?, ?)")
      .run(b.user_id, b.price_pence, `Refund: ${b.service_title}`, `refund:${b.id}`);
  });
  try { await I.deleteCalendarEvent(b.gcal_event_id); } catch (e) { console.error("Calendar delete failed:", e.message); }
  res.json({ ok: true });
}));

app.get("/api/admin/settings", needOwner, (req, res) => {
  const services = db.prepare("SELECT * FROM services WHERE active = 1 ORDER BY sort, title").all().map(serviceOut);
  res.json({ profile: getSetting("profile"), availability: getSetting("availability"), services });
});

app.put("/api/admin/settings", needOwner, (req, res) => {
  const p = req.body.profile || {}, a = req.body.availability || {}, list = Array.isArray(req.body.services) ? req.body.services : [];
  const profile = {
    name: cleanText(p.name, 80) || "My booking page", tagline: cleanText(p.tagline, 140),
    about: cleanText(p.about, 3000), linkedin: /^https:\/\//.test(p.linkedin || "") ? cleanText(p.linkedin, 300) : "",
  };
  const days = [...new Set((a.days || []).map(Number).filter((d) => d >= 0 && d <= 6))];
  const okTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t || "");
  if (!okTime(a.from) || !okTime(a.to) || a.from >= a.to) throw new HttpError(400, "Check your working hours: 'Until' must be later than 'From'.");
  const availability = { days, from: a.from, to: a.to, ahead: Math.min(60, Math.max(1, Number(a.ahead) || 14)) };
  const services = list.map((s, i) => {
    const out = {
      id: /^[a-z0-9-]{1,40}$/.test(s.id || "") ? s.id : `svc-${crypto.randomBytes(4).toString("hex")}`,
      kind: s.kind === "dm" ? "dm" : "call", title: cleanText(s.title, 80), len: Math.round(Number(s.len)),
      price_pence: toPence(s.price), popular: s.popular ? 1 : 0, sort: Number(s.sort) || i + 1,
    };
    if (!out.title || !(out.len > 0 && out.len <= 600) || !(out.price_pence >= 0 && out.price_pence <= 1e6)) {
      throw new HttpError(400, `Check "${out.title || "untitled"}": it needs a title, a length and a price.`);
    }
    return out;
  });
  tx(() => {
    setSetting("profile", profile);
    setSetting("availability", availability);
    // Removed services are hidden, not deleted, so old bookings keep their history.
    db.prepare("UPDATE services SET active = 0").run();
    const up = db.prepare(`INSERT INTO services (id, kind, title, len, price_pence, popular, sort, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, title = excluded.title, len = excluded.len, price_pence = excluded.price_pence,
      popular = excluded.popular, sort = excluded.sort, active = 1`);
    services.forEach((s) => up.run(s.id, s.kind, s.title, s.len, s.price_pence, s.popular, s.sort));
  });
  res.json({ ok: true });
});

/* --------------------------- Google connect -------------------------- */
app.get("/api/google/connect", (req, res) => {
  if (!isOwner(req.user)) return res.redirect("/?google=owner-only");
  if (!I.googleConfigured()) return res.redirect("/?google=not-configured");
  const state = crypto.randomBytes(16).toString("hex");
  res.setHeader("Set-Cookie", `gstate=${state}; Path=/api/google; HttpOnly; SameSite=Lax; Max-Age=600${SECURE_COOKIE ? "; Secure" : ""}`);
  res.redirect(I.googleAuthUrl(state));
});

app.get("/api/google/callback", wrap(async (req, res) => {
  if (!isOwner(req.user) || !req.query.state || req.query.state !== cookies(req).gstate) return res.redirect("/?google=failed");
  if (req.query.error) return res.redirect("/?google=cancelled");
  try { await I.googleExchangeCode(String(req.query.code || "")); res.redirect("/?google=connected"); }
  catch (e) { console.error("Google connect:", e.message); res.redirect("/?google=failed"); }
}));

app.post("/api/google/disconnect", needOwner, (req, res) => {
  setSetting("google", null); setSetting("busyCache", null);
  res.json({ ok: true });
});

/* ------------------------------ frontend ----------------------------- */
app.use(express.static(path.join(__dirname, "..", "public")));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, next) => {
  if (!(err instanceof HttpError)) console.error(err);
  res.status(err.status || 500).json({ error: err instanceof HttpError ? err.message : "Something went wrong. Please try again." });
});

app.listen(PORT, () => {
  console.log(`\n  Booking page running at ${I.BASE_URL}`);
  console.log(`  Owner account: ${OWNER_EMAIL || "(set OWNER_EMAIL in .env)"}`);
  console.log(`  Payments: ${I.stripeOn() ? "Stripe" : "test top-ups (no card charged)"}`);
  console.log(`  Google Calendar: ${I.googleConnected() ? "connected" : I.googleConfigured() ? "ready to connect" : "not set up"}\n`);
});
