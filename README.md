# ResumeWala

AI resume builder for Indian job seekers, running as a web chat. Users open
`/chat`, type or send voice notes (or upload their current resume), pay ₹49
through Razorpay Checkout, and download their resume as PDF and Word.

One Node/Express app (`index.js`) with Postgres. It also serves the admin
panel (`/admin`), the referral program (`/referral`), the privacy page and the
payment success page.

## Main pages and endpoints

| Path | What it is |
|---|---|
| `/chat` | The chat page (Meta Pixel: PageView, ViewContent, Lead, InitiateCheckout, Purchase) |
| `/chat?ref=rwxxxxxxx` | Referral link: credits the referrer when the visitor pays |
| `/start`, `/` | Redirect to `/chat` (old links keep working) |
| `/api/chat/*` | Chat session, messages, voice notes, file uploads |
| `/api/payment/order`, `/api/payment/verify` | Razorpay order + signature check |
| `/razorpay-webhook` | Signed Razorpay webhook (backup path for payments) |
| `/resume/:token` | Resume download (stored in Postgres, 24-hour links) |
| `/admin` | Admin dashboard |
| `/referral` | Referral program |
| `/privacy` | Privacy policy |

## Run locally

```bash
npm install
cp .env.example .env   # fill in values, then export them
node index.js
```

For a local Postgres without SSL, use a `localhost` / `127.0.0.1` address in
`DATABASE_URL` or set `PGSSLMODE=disable`. Leave the Razorpay keys empty to run
in free mode (no payment step).

## Deploy on Railway

The Railway service deploys `main` automatically and runs `node index.js`.
Set the variables listed in `.env.example` in the Railway service. `PORT` is
set by Railway.

Razorpay webhook: in the Razorpay Dashboard, add a webhook to
`BASE_URL/razorpay-webhook` with the events `payment.captured` and
`order.paid`, and put its secret in `RAZORPAY_WEBHOOK_SECRET`.
