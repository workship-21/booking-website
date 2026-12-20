// Stripe (card top-ups) and Google Calendar, called over their REST APIs.
// Both are optional: without keys the app still runs.
const crypto = require("node:crypto");
const { getSetting, setSetting } = require("./db");
const { TZ } = require("./slots");

const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");

/* ============================== Stripe ============================== */
const stripeOn = () => !!process.env.STRIPE_SECRET_KEY;

async function stripe(method, path, form) {
  const res = await fetch("https://api.stripe.com/v1" + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return data;
}

function createTopupSession(user, pence) {
  return stripe("POST", "/checkout/sessions", {
    mode: "payment",
    "line_items[0][price_data][currency]": "gbp",
    "line_items[0][price_data][product_data][name]": "Wallet top-up",
    "line_items[0][price_data][unit_amount]": String(pence),
    "line_items[0][quantity]": "1",
    customer_email: user.email,
    client_reference_id: String(user.id),
    "metadata[user_id]": String(user.id),
    "metadata[purpose]": "wallet_topup",
    "metadata[amount_pence]": String(pence),
    // Visitors abroad see and pay the price in their own currency; you still receive GBP.
    "adaptive_pricing[enabled]": "true",
    success_url: `${BASE_URL}/api/stripe/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${BASE_URL}/?topup=cancelled`,
  });
}
const getSession = (id) => stripe("GET", `/checkout/sessions/${encodeURIComponent(id)}`);

// No payment_method_types is set on purpose: Stripe then shows every method you've
// switched on in your Dashboard (cards, Google Pay, Apple Pay, Link, PayPal, local methods...).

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
  BASE_URL, stripeOn, createTopupSession, getSession, verifyWebhook,
  googleConfigured, googleConnected, googleAuthUrl, googleExchangeCode, busyTimes, createCalendarEvent, deleteCalendarEvent,
};
