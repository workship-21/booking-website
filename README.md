# Booking page with wallet, payments and Google Calendar

A personal booking page (like Topmate) that you run yourself.

- Visitors create an account, top up a wallet and pay for sessions from it.
- Payments go through **Stripe Checkout**: cards, **Google Pay**, **Apple Pay**, Link, PayPal and local methods. Visitors abroad pay in **their own currency** (Adaptive Pricing), and you're paid in GBP.
- Calls are booked into **free time slots**. If you connect Google Calendar, your busy times are hidden, and every booking is added to your calendar with a Google Meet link and an invite to the client.
- You (the owner) edit your profile, services, prices and working hours inside the page, see all bookings, and can cancel and refund a booking.

## Run it in VS Code

You need **Node.js 22.13 or newer** (24 LTS recommended): https://nodejs.org

1. Open this folder in VS Code.
2. Copy `.env.example` to a new file called `.env`, and set `OWNER_EMAIL` to your email.
3. In the VS Code terminal, run:
   ```bash
   npm install
   npm run dev
   ```
4. Open http://localhost:3000. Create an account with your `OWNER_EMAIL` to get the owner buttons.

`npm run dev` restarts automatically when you change code. You can also press **F5** to run it with the debugger.

With no Stripe keys, top-ups are **test top-ups**: no card is charged, so you can try everything.

## Turn on real payments (Stripe)

1. Create an account at https://dashboard.stripe.com and stay in **test mode** at first.
2. Copy your secret key (Developers → API keys) into `STRIPE_SECRET_KEY` in `.env`.
3. Payment methods: in Settings → Payment methods, switch on **Google Pay**, **Apple Pay**, PayPal and any local methods you want. The app shows whatever you switch on there.
4. Global payments: in Settings → **Adaptive Pricing**, switch it on. Visitors then see and pay prices in their own currency. Stripe charges them the conversion fee, and you're paid in GBP.
5. Webhook (so payments are credited even if a visitor closes the tab):
   - Locally: install the Stripe CLI, run `stripe listen --forward-to localhost:3000/api/stripe/webhook`, and put the `whsec_...` it prints into `STRIPE_WEBHOOK_SECRET`.
   - Live: in Developers → Webhooks, add `https://your-domain/api/stripe/webhook` with the event `checkout.session.completed`.
6. Test card: `4242 4242 4242 4242`, any future date, any CVC. Google Pay appears in Chrome when you're signed in to Google with a card saved.

**Before using live keys:** holding customer balances that are spent later can count as **e-money** in the UK (FCA rules). Many solo businesses avoid this by keeping balances small, making them non-refundable credit for your own services only, or charging per booking instead. Please get advice before going live with the wallet.

## Connect Google Calendar

1. Go to https://console.cloud.google.com, create a project, and enable the **Google Calendar API**.
2. Under APIs & Services → OAuth consent screen, set it up as **External** and add your own Google account as a test user.
3. Under Credentials → Create credentials → **OAuth client ID** → Web application:
   - Authorised redirect URI: `http://localhost:3000/api/google/callback` (add your live domain's version later).
4. Put the client ID and secret into `.env`, then restart the app.
5. Sign in as the owner → **Edit page & prices** → **Connect Google Calendar**.

The app only reads when you're busy (not event names) and creates events for bookings.

## How it's built

| Part | Where |
|---|---|
| Server, all API routes | `src/server.js` |
| Database tables and starting data | `src/db.js` (SQLite file in `data/app.db`) |
| Time slots and UK time zone | `src/slots.js` |
| Stripe and Google Calendar | `src/integrations.js` |
| Web page | `public/index.html`, `public/app.js`, `public/styles.css` |

- **Wallet:** every top-up, payment and refund is a row in the `ledger` table, and the balance is their sum. Only the server changes it, and each Stripe payment can be credited only once.
- **Bookings:** the server re-checks that the slot is free and the balance is enough, inside one database transaction.
- **Sign-in:** passwords are hashed (scrypt), and sessions use secure cookies.

## Put it online

Any Node host works, such as Render, Railway or Fly.io. Set the same values from `.env` in the host's settings, change `BASE_URL` to your `https://` domain, and keep the `data/` folder on a persistent disk (or move to Postgres later). Add your live URLs to Stripe (webhook) and Google (redirect URI).

## Ideas for next steps

- Email confirmations (for example, with Resend or Postmark)
- Pay directly at booking with Google Pay, without topping up first
- Reschedule links for clients
- Password reset by email
