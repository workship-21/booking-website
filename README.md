# Booking website

A personal booking page (like Topmate) with its own backend.

- Clients create an account, pick a **free time slot** and **pay when they book**: card, **Google Pay**, **Apple Pay**, Link, PayPal and local payment methods, through Stripe. Visitors abroad pay in **their own currency**, and you're paid in GBP.
- The slot is **held for 30 minutes** while they pay. If they abandon the payment, the slot is released.
- **Emails** go out for confirmations, cancellations and password resets, to you and to the client.
- Clients can **cancel up to 24 hours before** a call for an automatic **refund to their card**. You can cancel and refund any booking.
- **Google Calendar:** your busy times are hidden from visitors, and every paid booking is added to your calendar with a Meet link and an invite to the client.
- You **edit your profile, services, prices and working hours** inside the page.
- An optional prepaid **wallet** is included but **off by default** (see "About the wallet").

---

## 1. Run it on your computer (VS Code)

You need **Node.js 24** (or at least 22.13): https://nodejs.org

```bash
git clone https://github.com/workship-21/booking-website
cd booking-website
cp .env.example .env        # then open .env and set OWNER_EMAIL to your email
npm install
npm run dev
```

Open http://localhost:3000 and **create an account with your OWNER_EMAIL**. The owner buttons then appear.

Without Stripe keys the site runs in **test mode**: bookings are free, nothing is charged, and emails are printed in the terminal instead of sent. Press **F5** in VS Code to run it with the debugger.

---

## 2. Go-live checklist

Work through these in order. Each step says where to get the value and which `.env` setting it goes in.

### A. Stripe: real payments
1. Sign up at https://dashboard.stripe.com and **activate your account** (identity and bank details). Stripe reviews this; it's often the same day.
2. **Test first.** In test mode, copy **Developers → API keys → Secret key** (`sk_test_…`) into `STRIPE_SECRET_KEY`.
3. **Payment methods:** in **Settings → Payment methods**, turn on **Google Pay**, **Apple Pay**, **Link**, and any others you want (PayPal, Klarna, etc.). The checkout shows whatever you turn on.
4. **Global payments:** in **Settings → Adaptive Pricing**, turn it on. Visitors then see and pay in their local currency. They pay the small conversion fee, and you're paid in GBP.
5. **Webhook** (confirms payments even if a client closes the tab):
   - Locally: install the Stripe CLI and run `stripe listen --forward-to localhost:3000/api/stripe/webhook`. Put the `whsec_…` it prints into `STRIPE_WEBHOOK_SECRET`.
   - Live: in **Developers → Webhooks → Add endpoint**, enter `https://YOUR-DOMAIN/api/stripe/webhook`, with the events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`. Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
6. **Test a booking** with card `4242 4242 4242 4242`, any future date and any CVC. Cancel it and check the refund appears in Stripe.
7. When you're ready, switch to the **live** key (`sk_live_…`) and the live webhook secret.

### B. Emails (Resend)
1. Sign up at https://resend.com and **verify your domain** (add the DNS records it shows you).
2. Create an API key and put it in `RESEND_API_KEY`.
3. Set `EMAIL_FROM`, for example `Riddhi <bookings@your-domain.com>`.

### C. Google Calendar
1. In https://console.cloud.google.com, create a project and enable the **Google Calendar API**.
2. **OAuth consent screen:** choose External, then add your own Google account as a test user. That's enough, because only you connect.
3. Go to **Credentials → Create credentials → OAuth client ID → Web application**. Add both redirect URIs:
   `http://localhost:3000/api/google/callback` and `https://YOUR-DOMAIN/api/google/callback`
4. Put the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and restart.
5. On the site, sign in as the owner, then go to **Edit page & prices → Connect Google Calendar**.

### D. Put it online (Render)
1. Sign up at https://render.com, then click **New → Blueprint** and pick this repo. `render.yaml` sets everything up, including a persistent disk for the database (paid "Starter" plan, about $7/month).
2. Fill in the settings it asks for, with the same names as in `.env`. Set `BASE_URL` to your live `https://…` address.
3. Add your own domain under **Settings → Custom domains**, and update `BASE_URL`, the Stripe webhook and the Google redirect URI to match.

Any other Node host or Docker host works too (a `Dockerfile` is included). Just keep `DB_FILE` on a persistent disk.

With `NODE_ENV=production`, the server **refuses to start** if Stripe keys, `BASE_URL` (https) or `OWNER_EMAIL` are missing, and test payments are disabled.

### E. Your pages
- Edit **`public/terms.html`** and **`public/privacy.html`**. Replace every `EDIT-ME`, check the wording fits your business, and remove the "Draft" box. If you change `CLIENT_CANCEL_HOURS`, update the terms to match.
- Set your profile, services, prices and hours from **Edit page & prices**.

### F. Final check
- Book a real £1 test service with your own card, cancel it, and confirm the refund, the emails and the calendar event. Then delete that service.

---

## About the wallet
Holding customer money that's spent later can count as **e-money** under UK FCA rules. That's why the wallet is **off** and clients pay per booking. To turn it on, set `WALLET_ENABLED=true`, but please get advice first.

## Backups
All data is in one SQLite file (`DB_FILE`). Back it up regularly. On Render, use disk snapshots, or copy the file with `sqlite3 app.db ".backup backup.db"`.

## How it's built

| Part | File |
|---|---|
| Server, all API routes, payments, refunds, emails | `src/server.js` |
| Database tables and starting data | `src/db.js` |
| Time slots and UK time zone | `src/slots.js` |
| Stripe, Resend and Google Calendar | `src/integrations.js` |
| Web pages | `public/` |

- **Payments:** a booking starts as *pending* and holds the slot. It's confirmed only when Stripe says it's paid, either through the webhook or the return page; both are safe to repeat. If a hold ran out and someone else took the slot before payment arrived, the client is refunded automatically.
- **Security:** passwords are hashed with scrypt, sessions are stored as hashes in secure HttpOnly cookies, and every request gets CSRF protection, rate limits on sign-in and booking, strict security headers (CSP, HSTS), and Stripe webhook signature checks.
- **No card data** ever touches this server; Stripe handles it.
