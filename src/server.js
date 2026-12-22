// Booking page server: sign-in, bookings, Stripe payments and refunds, emails, admin, Google Calendar.
const express = require("express");
const crypto = require("node:crypto");
const path = require("node:path");
const { db, getSetting, setSetting, tx } = require("./db");
const { freeSlots, overlaps } = require("./slots");
const I = require("./integrations");

const PORT = +process.env.PORT || 3000;
const OWNER_EMAIL = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
const PROD = process.env.NODE_ENV === "production";
const SECURE_COOKIE = I.BASE_URL.startsWith("https://");
const SESSION_DAYS = 30;
const WALLET = process.env.WALLET_ENABLED === "true";
// Test payments (no card charged) are allowed only while Stripe isn't set up, and never in production.
const TEST_PAYMENTS = !I.stripeOn() && !PROD && process.env.ALLOW_TEST_PAYMENTS !== "false";
const CANCEL_HOURS = Math.max(0, Number(process.env.CLIENT_CANCEL_HOURS ?? 24));

if (PROD) {
  const missing = ["OWNER_EMAIL", "BASE_URL", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"].filter((k) => !process.env[k]);
  if (missing.length) { console.error(`Missing settings for production: ${missing.join(", ")}`); process.exit(1); }
  if (!SECURE_COOKIE) { console.error("BASE_URL must start with https:// in production"); process.exit(1); }
}

const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY !== "false") app.set("trust proxy", 1); // hosts like Render put a proxy in front

/* ------------------------------ helpers ------------------------------ */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const money = (p) => `£${(p / 100).toFixed(2)}`;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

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
  res.append("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE_COOKIE ? "; Secure" : ""}`);
}
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(sha(token), userId, Date.now() + SESSION_DAYS * 864e5);
  setSessionCookie(res, token, SESSION_DAYS * 86400);
}
const isOwner = (u) => !!u && !!OWNER_EMAIL && u.email.toLowerCase() === OWNER_EMAIL;
const balance = (userId) => db.prepare("SELECT COALESCE(SUM(amount_pence), 0) AS b FROM ledger WHERE user_id = ?").get(userId).b;
const publicUser = (u) => u && { id: u.id, name: u.name, email: u.email, isOwner: isOwner(u), balancePence: WALLET ? balance(u.id) : 0 };
const cleanText = (v, max) => String(v ?? "").trim().slice(0, max);
const toPence = (pounds) => Math.round(Number(pounds) * 100);
const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const ownerName = () => getSetting("profile")?.name || "your host";
const fmtWhen = (b) => (b.start_ms
  ? new Date(b.start_ms).toLocaleString("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) + " (UK time)"
  : "Priority DM");

/* ----------------------------- middleware ---------------------------- */
// Security headers on every response
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'");
  if (SECURE_COOKIE) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

// Stripe webhooks need the raw body for signature checks, so this route comes before the JSON parser.
app.post("/api/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), wrap(async (req, res) => {
  const raw = req.body.toString("utf8");
  if (!I.verifyWebhook(raw, req.headers["stripe-signature"])) return res.status(400).send("Bad signature");
  const event = JSON.parse(raw);
  const s = event.data?.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      await handlePaidSession(s);
      break;
    case "checkout.session.expired":
    case "checkout.session.async_payment_failed":
      if (s.metadata?.purpose === "booking") releaseHold(Number(s.metadata.booking_id), "expired");
      break;
  }
  res.json({ received: true });
}));

app.use(express.json({ limit: "100kb" }));

// Who is signed in
app.use((req, res, next) => {
  const sid = cookies(req).sid;
  if (sid) {
    const row = db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?").get(sha(sid), Date.now());
    if (row) req.user = row;
  }
  next();
});

// CSRF protection: changes must come as JSON (browsers can't send that cross-site without permission).
app.use("/api", (req, res, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !req.is("application/json")) {
    return res.status(415).json({ error: "Send JSON" });
  }
  next();
});

const needUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Please sign in first." }));
const needOwner = (req, res, next) => (isOwner(req.user) ? next() : res.status(403).json({ error: "Only the page owner can do that." }));

// Simple in-memory rate limits (per IP)
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now(), list = (hits.get(req.ip) || []).filter((t) => t > now - windowMs);
    if (list.length >= max) return res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
    list.push(now); hits.set(req.ip, list); next();
  };
}
const authLimit = limiter(10, 15 * 60e3);
const mailLimit = limiter(5, 60 * 60e3);
const bookLimit = limiter(30, 60 * 60e3);

/* -------------------------------- auth ------------------------------- */
app.post("/api/auth/register", authLimit, (req, res) => {
  const name = cleanText(req.body.name, 80), email = cleanText(req.body.email, 200).toLowerCase(), pw = String(req.body.password || "");
  if (!name || !validEmail(email)) throw new HttpError(400, "Please enter your name and a valid email.");
  if (pw.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) throw new HttpError(409, "That email already has an account. Sign in instead.");
  const { lastInsertRowid } = db.prepare("INSERT INTO users (email, name, pass_hash) VALUES (?, ?, ?)").run(email, name, hashPassword(pw));
  startSession(res, Number(lastInsertRowid));
  res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(lastInsertRowid)) });
});

app.post("/api/auth/login", authLimit, (req, res) => {
  const email = cleanText(req.body.email, 200).toLowerCase();
  const u = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!u || !checkPassword(String(req.body.password || ""), u.pass_hash)) throw new HttpError(401, "Email or password is wrong.");
  startSession(res, u.id);
  res.json({ user: publicUser(u) });
});

app.post("/api/auth/logout", (req, res) => {
  const sid = cookies(req).sid;
  if (sid) db.prepare("DELETE FROM sessions WHERE token = ?").run(sha(sid));
  setSessionCookie(res, "", 0);
  res.json({ ok: true });
});

// Always answers the same way, so nobody can find out which emails have accounts.
app.post("/api/auth/forgot", mailLimit, wrap(async (req, res) => {
  const email = cleanText(req.body.email, 200).toLowerCase();
  const u = validEmail(email) && db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (u) {
    const token = crypto.randomBytes(32).toString("hex");
    db.prepare("DELETE FROM reset_tokens WHERE user_id = ? OR expires_at < ?").run(u.id, Date.now());
    db.prepare("INSERT INTO reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sha(token), u.id, Date.now() + 60 * 60e3);
    await I.sendEmail({
      to: u.email, subject: "Reset your password",
      text: `Hi ${u.name},\n\nUse this link within the next hour to choose a new password:\n${I.BASE_URL}/reset.html#${token}\n\nIf you didn't ask for this, you can ignore this email.\n\n${ownerName()}`,
    });
  }
  res.json({ ok: true });
}));

app.post("/api/auth/reset", authLimit, (req, res) => {
  const token = String(req.body.token || ""), pw = String(req.body.password || "");
  if (pw.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  const row = db.prepare("SELECT * FROM reset_tokens WHERE token_hash = ? AND expires_at > ?").get(sha(token), Date.now());
  if (!row) throw new HttpError(400, "This reset link has expired or was already used. Ask for a new one.");
  tx(() => {
    db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(hashPassword(pw), row.user_id);
    db.prepare("DELETE FROM reset_tokens WHERE user_id = ?").run(row.user_id);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.user_id); // sign out everywhere
  });
  startSession(res, row.user_id);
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
    payments: I.stripeOn() ? "stripe" : TEST_PAYMENTS ? "test" : "off",
    wallet: WALLET,
    cancelHours: CANCEL_HOURS,
    google: { configured: I.googleConfigured(), connected: I.googleConnected() },
  });
});

app.get("/healthz", (req, res) => res.json({ ok: true }));

// Booked slots, including ones held while someone is paying.
function takenSlots(exceptId = 0) {
  return db.prepare(`SELECT start_ms, end_ms FROM bookings WHERE start_ms IS NOT NULL AND end_ms > ? AND id != ?
    AND (status = 'confirmed' OR (status = 'pending' AND hold_expires_at > ?))`).all(Date.now(), exceptId, Date.now()).map((b) => [b.start_ms, b.end_ms]);
}
async function busyFor(windowEndMs) {
  return [...(await I.busyTimes(Date.now(), windowEndMs)), ...takenSlots()];
}

app.get("/api/slots", wrap(async (req, res) => {
  const s = db.prepare("SELECT * FROM services WHERE id = ? AND active = 1").get(String(req.query.service || ""));
  if (!s) throw new HttpError(404, "Service not found.");
  if (s.kind === "dm") return res.json({ slots: [] });
  const avail = getSetting("availability");
  res.json({ slots: freeSlots(avail, s.len, await busyFor(Date.now() + (avail.ahead + 2) * 864e5)) });
}));

/* ------------------------------ bookings ----------------------------- */
const bookingOut = (b) => ({
  id: b.id, serviceTitle: b.service_title, pricePence: b.price_pence, start: b.start_ms, end: b.end_ms,
  note: b.note, status: b.status, payMethod: b.pay_method, refundedPence: b.refunded_pence, cancelledBy: b.cancelled_by,
  inCalendar: !!b.gcal_event_id, createdAt: b.created_at,
  canCancel: b.status === "confirmed" && !!b.start_ms && b.start_ms - Date.now() > CANCEL_HOURS * 3600e3,
  ...(b.user_name ? { customerName: b.user_name, customerEmail: b.user_email } : {}),
});
const getBooking = (id) => db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
const getUser = (id) => db.prepare("SELECT * FROM users WHERE id = ?").get(id);

// After payment: confirm once, then calendar + emails. Safe to call many times for the same booking.
async function confirmBooking(bookingId, payment = {}) {
  const outcome = tx(() => {
    const b = getBooking(bookingId);
    if (!b || b.status === "confirmed" || b.status === "cancelled") return { b, changed: false };
    // A hold that ran out may have been taken by someone else in the meantime.
    if (b.start_ms && overlaps(b.start_ms, b.end_ms, takenSlots(b.id))) return { b, clash: true };
    db.prepare("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL, stripe_payment_intent = COALESCE(?, stripe_payment_intent) WHERE id = ?")
      .run(payment.paymentIntent || null, b.id);
    return { b: getBooking(b.id), changed: true };
  });
  if (outcome.clash) {
    // Paid for a slot that is no longer free: refund in full and tell the client.
    db.prepare("UPDATE bookings SET stripe_payment_intent = COALESCE(?, stripe_payment_intent) WHERE id = ?").run(payment.paymentIntent || null, bookingId);
    await refundAndCancel(getBooking(bookingId), "system");
    return getBooking(bookingId);
  }
  if (!outcome.changed) return outcome.b;
  const b = outcome.b, client = getUser(b.user_id);
  try {
    const ev = await I.createCalendarEvent(b, client);
    if (ev?.id) db.prepare("UPDATE bookings SET gcal_event_id = ? WHERE id = ?").run(ev.id, b.id);
  } catch (e) { console.error("Calendar event failed:", e.message); }
  const when = fmtWhen(b);
  await I.sendEmail({
    to: client.email, replyTo: OWNER_EMAIL || undefined, subject: `Booked: ${b.service_title} with ${ownerName()}`,
    text: `Hi ${client.name},\n\nYou're booked for ${b.service_title}.\nWhen: ${when}\nPaid: ${money(b.price_pence)}\n\n` +
      (b.start_ms ? (I.googleConnected() ? "A calendar invite with the meeting link is on its way.\n\n" : "") +
        (CANCEL_HOURS ? `You can cancel for a full refund up to ${CANCEL_HOURS} hours before the start, from "My bookings" on ${I.BASE_URL}\n\n` : "")
        : `You'll get a reply within ${db.prepare("SELECT len FROM services WHERE id = ?").get(b.service_id)?.len || 2} days.\n\n`) +
      `Your note: ${b.note || "(none)"}\n\nThanks,\n${ownerName()}`,
  });
  await I.sendEmail({
    to: OWNER_EMAIL, replyTo: client.email, subject: `New booking: ${b.service_title} — ${client.name}`,
    text: `${client.name} (${client.email}) booked ${b.service_title}.\nWhen: ${when}\nPaid: ${money(b.price_pence)} (${b.pay_method})\nNote: ${b.note || "(none)"}\n\nAll bookings: ${I.BASE_URL}`,
  });
  return getBooking(b.id);
}

// Give a held slot back (client cancelled checkout, or the payment window ran out).
function releaseHold(bookingId, status = "expired") {
  db.prepare("UPDATE bookings SET status = ?, hold_expires_at = NULL WHERE id = ? AND status = 'pending'").run(status, bookingId);
}

// Pending holds past their time are released whenever anyone looks.
function sweepHolds() {
  db.prepare("UPDATE bookings SET status = 'expired' WHERE status = 'pending' AND hold_expires_at IS NOT NULL AND hold_expires_at < ?").run(Date.now() - 5 * 60e3);
}

async function refundAndCancel(b, by) {
  if (b.status === "cancelled") return b;
  let refunded = 0;
  if (b.pay_method === "card") {
    if (!b.stripe_payment_intent) throw new HttpError(409, "This payment can't be found in Stripe, so it can't be refunded here. Refund it from your Stripe Dashboard.");
    await I.refundPayment(b.stripe_payment_intent, b.id); // throws if Stripe refuses; then nothing is changed
    refunded = b.price_pence;
  }
  tx(() => {
    if (b.pay_method === "wallet") {
      db.prepare("INSERT OR IGNORE INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'refund', ?, ?)")
        .run(b.user_id, b.price_pence, `Refund: ${b.service_title}`, `refund:${b.id}`);
      refunded = b.price_pence;
    }
    db.prepare("UPDATE bookings SET status = 'cancelled', hold_expires_at = NULL, refunded_pence = ?, cancelled_by = ? WHERE id = ?").run(refunded, by, b.id);
  });
  try { await I.deleteCalendarEvent(b.gcal_event_id); } catch (e) { console.error("Calendar delete failed:", e.message); }
  const client = getUser(b.user_id), when = fmtWhen(b);
  const refundLine = refunded ? `${money(refunded)} has been refunded${b.pay_method === "card" ? " to your original payment method (it usually shows in 5–10 days)" : " to your wallet"}.` : "";
  const why = by === "system" ? "Sorry, that time was taken just before your payment came through, so we couldn't confirm it." : by === "owner" ? `${ownerName()} had to cancel this session.` : "Your booking has been cancelled as you asked.";
  await I.sendEmail({ to: client.email, replyTo: OWNER_EMAIL || undefined, subject: `Cancelled: ${b.service_title}`,
    text: `Hi ${client.name},\n\n${why}\n${b.service_title} — ${when}\n${refundLine}\n\nYou're welcome to book another time at ${I.BASE_URL}\n\n${ownerName()}` });
  if (by !== "owner") await I.sendEmail({ to: OWNER_EMAIL, subject: `Cancelled: ${b.service_title} — ${client.name}`,
    text: `${client.name} (${client.email}) ${by === "system" ? "paid for a slot that was already taken; it was refunded automatically" : "cancelled"}.\n${b.service_title} — ${when}\nRefunded: ${money(refunded)}` });
  return getBooking(b.id);
}

app.post("/api/bookings", needUser, bookLimit, wrap(async (req, res) => {
  sweepHolds();
  const s = db.prepare("SELECT * FROM services WHERE id = ? AND active = 1").get(String(req.body.serviceId || ""));
  if (!s) throw new HttpError(404, "Service not found.");
  const payWith = req.body.payWith === "wallet" ? "wallet" : "card";
  if (payWith === "wallet" && !WALLET) throw new HttpError(400, "Wallet payments are turned off.");
  if (payWith === "card" && !I.stripeOn() && !TEST_PAYMENTS) throw new HttpError(503, "Payments aren't set up yet. Please try again later.");
  const note = cleanText(req.body.note, 2000);
  let start = null, end = null;
  if (s.kind === "call") {
    start = Number(req.body.start);
    end = start + s.len * 6e4;
    const avail = getSetting("availability");
    if (!freeSlots(avail, s.len, await busyFor(Date.now() + (avail.ahead + 2) * 864e5)).includes(start)) {
      throw new HttpError(409, "That time is no longer free. Please pick another.");
    }
  }
  const method = payWith === "wallet" ? "wallet" : I.stripeOn() ? "card" : "test";
  const booking = tx(() => {
    if (start && overlaps(start, end, takenSlots())) throw new HttpError(409, "Someone just booked that time. Please pick another.");
    if (method === "wallet" && balance(req.user.id) < s.price_pence) throw new HttpError(402, "Not enough in your wallet. Top up first.");
    const hold = Date.now() + (method === "card" ? I.HOLD_MINUTES : 2) * 60e3; // wallet/test confirm right away
    const { lastInsertRowid: id } = db.prepare(
      "INSERT INTO bookings (user_id, service_id, service_title, price_pence, start_ms, end_ms, note, status, pay_method, hold_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
    ).run(req.user.id, s.id, s.title, s.price_pence, start, end, note, method, hold);
    if (method === "wallet") {
      db.prepare("INSERT INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'payment', ?, ?)")
        .run(req.user.id, -s.price_pence, s.title, `booking:${id}`);
    }
    return getBooking(Number(id));
  });

  if (method === "card") {
    try {
      const label = `${s.title} with ${ownerName()}${start ? " — " + fmtWhen(booking) : ""}`;
      const session = await I.createBookingSession(booking, req.user, label);
      db.prepare("UPDATE bookings SET stripe_session_id = ? WHERE id = ?").run(session.id, booking.id);
      return res.json({ redirect: session.url });
    } catch (e) {
      releaseHold(booking.id, "expired");
      console.error("Stripe checkout failed:", e.message);
      throw new HttpError(502, "Couldn't start the payment. Please try again.");
    }
  }
  const done = await confirmBooking(booking.id); // wallet or test payment
  res.json({ booking: bookingOut(done), user: publicUser(req.user) });
}));

// The client came back from Stripe without paying: free the slot straight away.
app.post("/api/bookings/:id/abandon", needUser, wrap(async (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (b && b.user_id === req.user.id && b.status === "pending") {
    if (b.stripe_session_id) {
      const s = await I.getSession(b.stripe_session_id).catch(() => null);
      if (s?.payment_status === "paid") { await handlePaidSession(s); return res.json({ ok: true, paid: true }); }
      await I.expireSession(b.stripe_session_id);
    }
    releaseHold(b.id, "expired");
  }
  res.json({ ok: true });
}));

app.get("/api/bookings/mine", needUser, (req, res) => {
  sweepHolds();
  res.json({ bookings: db.prepare("SELECT * FROM bookings WHERE user_id = ? AND status != 'expired' ORDER BY id DESC").all(req.user.id).map(bookingOut) });
});

app.get("/api/bookings/:id", needUser, (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b || (b.user_id !== req.user.id && !isOwner(req.user))) throw new HttpError(404, "Booking not found.");
  res.json({ booking: bookingOut(b) });
});

app.post("/api/bookings/:id/cancel", needUser, wrap(async (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b || b.user_id !== req.user.id) throw new HttpError(404, "Booking not found.");
  if (b.status === "cancelled") throw new HttpError(400, "This booking is already cancelled.");
  if (!bookingOut(b).canCancel) throw new HttpError(400, `Bookings can only be cancelled up to ${CANCEL_HOURS} hours before the start. Please contact ${ownerName()}.`);
  res.json({ booking: bookingOut(await refundAndCancel(b, "client")) });
}));

/* ------------------------- Stripe: payments in ----------------------- */
async function handlePaidSession(s) {
  if (s.payment_status !== "paid") return null;
  const m = s.metadata || {};
  if (m.purpose === "booking") {
    const b = getBooking(Number(m.booking_id));
    if (!b || b.stripe_session_id !== s.id) return null; // only the session we created for this booking
    return confirmBooking(b.id, { paymentIntent: typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id });
  }
  if (m.purpose === "wallet_topup" && WALLET) {
    const userId = Number(m.user_id), pence = Number(m.amount_pence);
    if (!(pence > 0) || !getUser(userId)) return null;
    // ref is UNIQUE: the same payment is never credited twice. Credit the GBP amount (amount_total can be in another currency).
    db.prepare("INSERT OR IGNORE INTO ledger (user_id, amount_pence, kind, label, ref) VALUES (?, ?, 'topup', 'Wallet top-up (card)', ?)")
      .run(userId, pence, `stripe:${s.id}`);
  }
  return null;
}

// Stripe sends the client back here after paying.
app.get("/api/stripe/return", wrap(async (req, res) => {
  try {
    const s = await I.getSession(String(req.query.session_id || ""));
    const b = await handlePaidSession(s);
    if (s.metadata?.purpose === "wallet_topup") return res.redirect(s.payment_status === "paid" ? "/?topup=success" : "/?topup=pending");
    const id = Number(s.metadata?.booking_id) || 0;
    if (b?.status === "confirmed") return res.redirect(`/?booking=confirmed&b=${id}`);
    if (b?.status === "cancelled") return res.redirect(`/?booking=refunded&b=${id}`);
    res.redirect(`/?booking=processing&b=${id}`);
  } catch (e) {
    console.error("Stripe return:", e.message);
    res.redirect("/?booking=processing");
  }
}));

/* ------------------------------- wallet ------------------------------ */
app.get("/api/wallet", needUser, (req, res) => {
  if (!WALLET) throw new HttpError(404, "Wallet is turned off.");
  const txns = db.prepare("SELECT amount_pence AS amountPence, kind, label, created_at AS at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100").all(req.user.id);
  res.json({ balancePence: balance(req.user.id), txns });
});

app.post("/api/wallet/topup", needUser, wrap(async (req, res) => {
  if (!WALLET) throw new HttpError(404, "Wallet is turned off.");
  const pence = toPence(req.body.amount);
  if (!(pence >= 500 && pence <= 100000)) throw new HttpError(400, "Choose an amount between £5 and £1,000.");
  if (I.stripeOn()) return res.json({ redirect: (await I.createTopupSession(req.user, pence)).url });
  if (!TEST_PAYMENTS) throw new HttpError(503, "Top-ups aren't set up yet.");
  db.prepare("INSERT INTO ledger (user_id, amount_pence, kind, label) VALUES (?, ?, 'topup', 'Test top-up (no card charged)')").run(req.user.id, pence);
  res.json({ balancePence: balance(req.user.id) });
}));

/* -------------------------------- admin ------------------------------ */
app.get("/api/admin/bookings", needOwner, (req, res) => {
  sweepHolds();
  const rows = db.prepare("SELECT b.*, u.name AS user_name, u.email AS user_email FROM bookings b JOIN users u ON u.id = b.user_id WHERE b.status IN ('confirmed','cancelled') ORDER BY b.id DESC LIMIT 500").all();
  const t = db.prepare("SELECT COALESCE(SUM(price_pence), 0) AS earned, COUNT(*) AS n FROM bookings WHERE status = 'confirmed' AND pay_method != 'test'").get();
  res.json({ bookings: rows.map(bookingOut), earnedPence: t.earned, paidCount: t.n });
});

app.post("/api/admin/bookings/:id/cancel", needOwner, wrap(async (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b || b.status !== "confirmed") throw new HttpError(404, "Booking not found or already cancelled.");
  try { await refundAndCancel(b, "owner"); }
  catch (e) { if (e instanceof HttpError) throw e; console.error("Refund failed:", e.message); throw new HttpError(502, `Stripe refused the refund: ${e.message}`); }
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
    // Stripe's minimum charge in GBP is 30p.
    if (!out.title || !(out.len > 0 && out.len <= 600) || !(out.price_pence >= 30 && out.price_pence <= 1e6)) {
      throw new HttpError(400, `Check "${out.title || "untitled"}": it needs a title, a length and a price of at least £0.30.`);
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
  res.append("Set-Cookie", `gstate=${state}; Path=/api/google; HttpOnly; SameSite=Lax; Max-Age=600${SECURE_COOKIE ? "; Secure" : ""}`);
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
app.use(express.static(path.join(__dirname, "..", "public"), { extensions: ["html"] }));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, next) => {
  if (!(err instanceof HttpError)) console.error(err);
  res.status(err.status || 500).json({ error: err instanceof HttpError ? err.message : "Something went wrong. Please try again." });
});

// Release expired holds every few minutes.
setInterval(sweepHolds, 5 * 60e3).unref();

app.listen(PORT, () => {
  console.log(`\n  Booking page running at ${I.BASE_URL}  (${PROD ? "production" : "development"})`);
  console.log(`  Owner account: ${OWNER_EMAIL || "(set OWNER_EMAIL in .env)"}`);
  console.log(`  Payments: ${I.stripeOn() ? (process.env.STRIPE_SECRET_KEY.startsWith("sk_live_") ? "Stripe LIVE" : "Stripe test mode") : TEST_PAYMENTS ? "test payments (no card charged)" : "OFF"}${WALLET ? " + wallet" : ""}`);
  console.log(`  Emails: ${I.emailOn() ? "Resend" : "printed here (not sent)"}`);
  console.log(`  Google Calendar: ${I.googleConnected() ? "connected" : I.googleConfigured() ? "ready to connect" : "not set up"}\n`);
});
