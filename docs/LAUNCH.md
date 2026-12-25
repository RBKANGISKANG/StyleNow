# Going live — server setup

The server build (`npm run build && npm run start` in `apps/web`) is the real product: logins, salon-only routes, payments, emails. Static builds (GitHub Pages, Android app) are demos that run in the browser.

## Environment variables

| Variable | Needed | What it does |
|---|---|---|
| `DATABASE_URL` | **yes** | Postgres (e.g. Supabase → Project settings → Database → connection string). Without it data is written to a local file. |
| `STYLENOW_SESSION_SECRET` | **yes** | Long random string that signs login cookies (`openssl rand -base64 32`). If missing, one is generated and kept in the database. |
| `STYLENOW_ADMIN_KEY` | **yes** | Password for `/admin`. |
| `NEXT_PUBLIC_SITE_ORIGIN` | **yes** | Public address, e.g. `https://stylenow.de` — used in email links, Stripe redirects, canonical links, the sitemap and link previews. Set it before **building**, not only at start. |
| `MAIL_FROM` | for email | e.g. `StyleNow <hallo@stylenow.de>` |
| `RESEND_API_KEY` **or** `SMTP_URL` | for email | Resend API key, or any SMTP server: `smtps://user:pass@smtp.ionos.de:465` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | optional | SMS confirmations + reminders |
| `STYLENOW_REMINDER_HOURS` | optional | Reminder lead time, default 24 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional | "Sign in with Google". Google Cloud Console → APIs & Services → Credentials → OAuth client (Web). Authorised redirect URI: `https://<your site>/api/auth/google/callback`. The button appears only when both are set. |
| `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` | for payments | Stripe keys. Webhook events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `account.updated`. Enable Connect → **Custom** accounts. |
| `STYLENOW_FOLLOWUP_HOURS` | optional | When review requests and "we miss you" emails may go out, Berlin time. Default `9-19` |
| `STYLENOW_REVIEW_AFTER_HOURS` | optional | How long after the visit the review request goes out. Default 2 |

Leave `NEXT_PUBLIC_BACKEND` unset on a server deployment (the default is the server). Static builds set it to `local`.

## Database

On first start the server creates `stylenow_records` (one row per booking, salon, account, lead …) and `stylenow_backups` (one full snapshot per day, last 14 kept). Data from the older single-row format is moved over automatically.

Run exactly **one** server process per database: a second one refuses to start (it would overwrite the first one's data). For more traffic, give that one process more CPU/RAM.

Check the database any time: `DATABASE_URL=… npm run db:check`.

## Before launch: test Stripe for real

With **test** keys on the server:

    STRIPE_SECRET_KEY=sk_test_… npm run stripe:test -- --url https://your-test-site

It signs up a salon with a test IBAN, completes payout setup with Stripe's test identity, pays a booking with card 4242 in the real checkout, completes the visit and checks the salon's transfer, then cancels a second paid booking and checks the refund.

## What emails go out

- Account: confirm email address; reset password (link valid 1 hour).
- Guest: booking confirmed; reminder ~24 h before (SMS too, if Twilio is set); cancelled (with refund amount); moved.
- Salon: new booking / cancelled / moved, to the email from its sign-up.

`GET /api/admin/outbox` (with the admin key) lists the last 200 attempts and whether each was sent.

- Guest: no-show or late-cancellation fee charged / declined / given back.
- Guest, only with consent (tick box at checkout or marketing consent in the account): review request ~2 h after the visit (at most every 90 days per business) and, if the business switches it on, "we miss you" after 4–52 weeks. Each has a one-click unsubscribe; the server checks every 10 minutes.

## Card guarantee (no-show protection)

Dashboard → Shop → **Protection against no-shows** (off by default). Guests who choose "pay at the salon" then leave a card with Stripe; nothing is charged at booking.

- Fees come from the business's own policy at the moment of booking, are shown before the card form, and the agreed wording is stored with the booking.
- Marking a no-show (only possible after the appointment has started) or a late cancellation charges the fee. A completed visit, a cancellation in time or a cancellation by the business deletes the card without a charge.
- Declined card: the business can try again or waive the fee. Charged fee: the owner can give it back.
- No answer from Stripe: the server asks again after 10 minutes with the same key, so nobody is charged twice.
- A charged fee currently stays with the platform. **Have a lawyer check the guarantee wording and the fee amounts before switching this on for real guests** (consumer law limits flat-rate damages).
- `STRIPE_API_BASE` is for tests only and ignored with live keys.

## Calendar links

Dashboard → Shop → **Calendar on your phone** (whole business, owner) and My day (own appointments, team). One-way: StyleNow → Apple / Google / Outlook. The address is the key; "Create a new link" ends the old one. Google refreshes subscribed calendars slowly (up to a day).

## Booking button for a business's website

Dashboard → Shop → booking link → **Booking button for your website**: a snippet that loads `/embed.js` and draws a link, or a plain HTML link where scripts are not allowed. Bookings through it count as the business's own.

## Not built: card terminal and certified cash register

Both need hardware, contracts and certification (Germany: TSE under the KassenSichV). Businesses keep their existing till and terminal; at checkout they mark a visit as paid in cash or by card.

## Commission rule (built in)

- First 6 months on the platform: no commission (plus 1 month for every business a salon brings in, and 1 welcome month for the newcomer).
- After that, 12 % on completed bookings **StyleNow brought** (search, map, deals, invites) — whether paid online or at the salon.
- Bookings through the salon's **own link or QR code** (dashboard → Shop), and bookings the salon **enters itself** (walk-in, phone), are always commission-free.
- **Your customers stay yours** (platform switch, on by default — Admin → "Own customers stay free"): a customer whose *first* booking at a salon came through its own link, QR code or its own entry never costs that salon commission, however they book later. The same customer still brings commission at *other* businesses they find on StyleNow. Customers are recognised by device, phone number or email. The decision is fixed on each booking when it is made, so switching the rule later never changes past bookings.
- Card payments: Stripe's fee (1.5 % + €0.25) is deducted from the payout at cost; each side pays it on its own share.
- The bookkeeping export (Dashboard → Revenue → CSV) shows per booking whose customer it was ("Own customer" / "StyleNow") and StyleNow's share.
- Cancelling a StyleNow booking and entering the same guest again (same phone, email or device; or same name and service) within 14 days keeps the commission. The admin shows per business how many StyleNow bookings it called off or never closed.
- The Prime extra is split 50/50.
- Commission on visits paid at the salon is deducted from the salon's next payout; the admin shows what is still open per salon.

## Bringing customers along (import)

Dashboard → Customers → **Import customers (CSV)**. One row per customer with a name and a phone number or an email address; column names such as `Name`, `Phone`/`Telefon`/`Mobil`, `Email`/`E-Mail`, or `Vorname` + `Nachname` are recognised, with `;` or `,` as separator.

- Imported customers appear in the customer list ("imported") until they book, and are recognised as the business's own customers by phone or email — commission-free under the rule above.
- Each contact detail counts from the day it was imported: importing someone *after* StyleNow brought them changes nothing.
- At most 5,000 imported customers per business. "Remove imported list" deletes the list again; bookings are not touched.
- The list is personal data: it is stored on the server only and is never part of the shop document that browsers sync. A customer's "delete my data" removes them from it.
- This recognition (and the "own customers" rule in general) needs **server mode** with the full booking history. The browser-only demo and the direct-Supabase mode only see recent bookings and are not reliable for it.

## Getting-started checklist

The dashboard's Today screen shows "Get your business ready" with a progress bar: logo, photos, payout details, first booking through the own link, customer list, notifications, first completed visit, inviting another business. Every tick is derived from what really happened; the business can hide the panel.

## Search engines

- Every business page has its own title, description and schema.org data (`HairSalon` / `BeautySalon` / `LocalBusiness`, with a "reserve" action).
- `/sitemap.xml` and `/robots.txt` are generated. They use `NEXT_PUBLIC_SITE_ORIGIN` (see above) for the real address; without it they say `https://stylenow.app`.
- The demo businesses carry demo ratings, which are published as rating markup. Remove the demo businesses before pointing a real domain at the server.

## Tests

`npm test` runs the engine tests. `e2e/` holds end-to-end suites that drive a running server through its real API and a browser — see `e2e/README.md` (`node e2e/run-all.mjs`).

## Staff

Owners give team members a login under Dashboard → Team → Team logins. Staff sign in with that email and see only "My day" (their schedule, customer notes, time-off requests).
