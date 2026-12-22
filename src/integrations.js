// Stripe (payments), Google Calendar and email, called over their REST APIs.
// All are optional while you develop: without keys the app still runs in test mode.
const crypto = require("node:crypto");
const { getSetting, setSetting } = require("./db");
const { TZ } = require("./slots");

const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");
const HOLD_MINUTES = 30; // a slot is held this long while the client pays (Stripe's minimum session life)

/* ============================== Stripe ============================== */
const stripeOn = () => !!process.env.STRIPE_SECRET_KEY;
const STRIPE_API = process.env.STRIPE_API_BASE || "https://api.stripe.com/v1"; // override only for tests

async function stripe(method, path, form, idempotencyKey) {
  const headers = { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(STRIPE_API + path, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return data;
}

// No payment_method_types is set on purpose: Stripe then shows every method you've switched on
// in your Dashboard (cards, Google Pay, Apple Pay, Link, PayPal, local methods...).
// adaptive_pricing lets visitors abroad see and pay in their own currency; you still receive GBP.
function checkoutForm({ name, pence, email, metadata, cancelPath, expiresAt }) {
  const form = {
    mode: "payment",
    "line_items[0][price_data][currency]": "gbp",
    "line_items[0][price_data][product_data][name]": name,
    "line_items[0][price_data][unit_amount]": String(pence),
    "line_items[0][quantity]": "1",
    customer_email: email,
    "adaptive_pricing[enabled]": "true",
    "payment_intent_data[description]": name,
    success_url: `${BASE_URL}/api/stripe/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${BASE_URL}${cancelPath}`,
  };
  if (expiresAt) form.expires_at = String(Math.floor(expiresAt / 1000));
  for (const [k, v] of Object.entries(metadata)) {
    form[`metadata[${k}]`] = String(v);
    form[`payment_intent_data[metadata][${k}]`] = String(v);
  }
  return form;
}

function createBookingSession(booking, user, label) {
  return stripe("POST", "/checkout/sessions", checkoutForm({
    name: label, pence: booking.price_pence, email: user.email,
    metadata: { purpose: "booking", booking_id: booking.id, user_id: user.id, amount_pence: booking.price_pence },
    cancelPath: `/?booking=cancelled&b=${booking.id}`,
    expiresAt: booking.hold_expires_at,
  }), `booking-${booking.id}-${booking.hold_expires_at}`);
}

function createTopupSession(user, pence) {
  return stripe("POST", "/checkout/sessions", checkoutForm({
    name: "Wallet top-up", pence, email: user.email,
    metadata: { purpose: "wallet_topup", user_id: user.id, amount_pence: pence },
    cancelPath: "/?topup=cancelled",
  }));
}

const getSession = (id) => stripe("GET", `/checkout/sessions/${encodeURIComponent(id)}`);
const expireSession = (id) => stripe("POST", `/checkout/sessions/${encodeURIComponent(id)}/expire`).catch(() => null);

// Full refund to the card that paid. The idempotency key stops a double refund.
function refundPayment(paymentIntent, bookingId) {
  return stripe("POST", "/refunds", { payment_intent: paymentIntent, "metadata[booking_id]": String(bookingId) }, `refund-${paymentIntent}`);
}

// Checks the Stripe-Signature header on webhook calls.
function verifyWebhook(rawBody, header) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=")));
  const t = +parts.t;
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const sigs = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/* =============================== Email =============================== */
// Sends through Resend (https://resend.com) when RESEND_API_KEY is set; otherwise prints to the console.
const emailOn = () => !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);

async function sendEmail({ to, subject, text, replyTo }) {
  if (!to) return;
  if (!emailOn()) {
    console.log(`\n--- email (not sent: set RESEND_API_KEY and EMAIL_FROM) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---\n`);
    return;
  }
  try {
    const res = await fetch(process.env.RESEND_API_BASE || "https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!res.ok) console.error("Email failed:", res.status, await res.text());
  } catch (e) {
    console.error("Email failed:", e.message);
  }
}

/* ========================== Google Calendar ========================== */
const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const googleConnected = () => !!getSetting("google", null)?.refresh_token;
const REDIRECT = `${BASE_URL}/api/google/callback`;
const SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy";

function googleAuthUrl(state) {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code",
    scope: SCOPES, access_type: "offline", prompt: "consent", state,
  });
}

async function tokenRequest(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || "Google sign-in failed");
  return data;
}

async function googleExchangeCode(code) {
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: REDIRECT });
  setSetting("google", { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in - 60) * 1000 });
  setSetting("busyCache", null);
}

async function accessToken() {
  const g = getSetting("google", null);
  if (!g?.refresh_token) throw new Error("Google Calendar is not connected");
  if (g.access_token && g.expires_at > Date.now()) return g.access_token;
  const t = await tokenRequest({ refresh_token: g.refresh_token, grant_type: "refresh_token" });
  setSetting("google", { ...g, access_token: t.access_token, expires_at: Date.now() + (t.expires_in - 60) * 1000 });
  return t.access_token;
}

async function gcal(method, path, body) {
  const res = await fetch("https://www.googleapis.com/calendar/v3" + path, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? {} : await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Google Calendar error ${res.status}`);
  return data;
}

// Busy times from your primary calendar, cached for 5 minutes.
async function busyTimes(fromMs, toMs) {
  if (!googleConnected()) return [];
  const cache = getSetting("busyCache", null);
  if (cache && cache.at > Date.now() - 5 * 60e3 && cache.to >= toMs) return cache.busy;
  try {
    const data = await gcal("POST", "/freeBusy", {
      timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), timeZone: TZ, items: [{ id: "primary" }],
    });
    const busy = (data.calendars?.primary?.busy || []).map((b) => [Date.parse(b.start), Date.parse(b.end)]);
    setSetting("busyCache", { at: Date.now(), to: toMs, busy });
    return busy;
  } catch (e) {
    console.error("Google free/busy failed:", e.message);
    return cache?.busy || [];
  }
}

async function createCalendarEvent(booking, customer) {
  if (!googleConnected() || !booking.start_ms) return null;
  const event = {
    summary: `${booking.service_title} with ${customer.name}`,
    description: `Booked through your booking page.\nEmail: ${customer.email}\nPaid: £${(booking.price_pence / 100).toFixed(2)}${booking.note ? `\nNotes: ${booking.note}` : ""}`,
    start: { dateTime: new Date(booking.start_ms).toISOString(), timeZone: TZ },
    end: { dateTime: new Date(booking.end_ms).toISOString(), timeZone: TZ },
    attendees: [{ email: customer.email, displayName: customer.name }],
  };
  let ev;
  try {
    // With a Google Meet link
    ev = await gcal("POST", "/calendars/primary/events?sendUpdates=all&conferenceDataVersion=1", {
      ...event,
      conferenceData: { createRequest: { requestId: `booking-${booking.id}`, conferenceSolutionKey: { type: "hangoutsMeet" } } },
    });
  } catch {
    // Some accounts can't create Meet links: add the event without one
    ev = await gcal("POST", "/calendars/primary/events?sendUpdates=all", event);
  }
  setSetting("busyCache", null);
  return ev;
}

async function deleteCalendarEvent(eventId) {
  if (!googleConnected() || !eventId) return;
  await gcal("DELETE", `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
  setSetting("busyCache", null);
}

module.exports = {
  BASE_URL, HOLD_MINUTES, stripeOn, createBookingSession, createTopupSession, getSession, expireSession, refundPayment, verifyWebhook,
  emailOn, sendEmail,
  googleConfigured, googleConnected, googleAuthUrl, googleExchangeCode, busyTimes, createCalendarEvent, deleteCalendarEvent,
};
