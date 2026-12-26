# Going live — server setup

The server build (`npm run build && npm run start` in `apps/web`) is the real product: logins, salon-only routes, payments, emails. Static builds (GitHub Pages, Android app) are demos that run in the browser.

## Supported modes

There are exactly two. The mode is fixed when the app is built, by `NEXT_PUBLIC_BACKEND`.

| Mode | How to get it | What it is | Real customer data? |
|---|---|---|---|
| **server** | leave `NEXT_PUBLIC_BACKEND` unset (the default) | The Next.js server with its `/api` routes and Postgres. Logins, permissions, payments, emails, full booking history, platform switches shared by everyone. | **Yes — the only mode for production.** |
| **local** | `NEXT_PUBLIC_BACKEND=local` (the GitHub Pages and Android builds set it) | A demo. The whole app runs in one browser and saves to that browser's storage. Nothing is sent anywhere; two browsers never see each other's data. | No. Demo only. |

A third mode, in which the browser talked to Supabase directly, has been **removed**. It could not protect customer data: the database key it used is public, so anyone could read and overwrite bookings, customer notes and messages. `NEXT_PUBLIC_BACKEND=supabase` no longer exists (any value other than `local` means the server), and the `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` variables are no longer read — delete them from your hosting settings.

Supabase is still a good place for the database. It is used only as a Postgres host, through `DATABASE_URL`, by the server.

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

### Closing the database to the public key (do this once)

Only the server may talk to the database. On Supabase every project also has a public key ("anon" / "publishable") that works from any browser, so the tables must be closed to it.

1. Supabase dashboard → **SQL Editor** → paste all of `db/supabase/schema.sql` → **Run**. It is safe to run again and deletes no data.
2. The last result must read `OK — no StyleNow table can be read or written with the public key`. If it starts with `NOT CLOSED`, it lists what is still open.

This matters most **if this Supabase project was ever used with the old direct-Supabase mode** (an earlier `schema.sql` was run in it): its `bookings`, `shop_state`, `waitlist` and other tables are open to the public key until you run the new file. The file closes them and removes the three functions that let any visitor write bookings. The old data stays in those tables, unreachable; the server never reads it. The commented block at the end of the file deletes those tables when you no longer need them — recommended, since they may hold guest names, phone numbers, customer notes and messages.

Also in that case: Supabase → **Authentication** → turn off new sign-ups (the app no longer uses Supabase logins) and delete any users listed there.

The server switches row-level security on for its own tables at every start as well, so a project where the file was never run is still closed for `stylenow_records` and `stylenow_backups`.

Run exactly **one** server process per database: a second one refuses to start (it would overwrite the first one's data). For more traffic, give that one process more CPU/RAM.

Check the database any time: `DATABASE_URL=… npm run db:check`. It fails if any table is reachable with the public key, if the server's state or its daily backup is missing, or if a booking breaks a money rule.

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
- A paid fee is split 50/50 between the business and StyleNow (`FEE_SALON_SHARE_PCT`), as section 10 of the partner terms says; each side pays the card fee on its half. The same goes for the part of an online payment that is kept. If the owner gives the fee back, its half is taken back from its Stripe account, or else deducted from its next payout.
- The business's daily summary and export show its half of fees that were really paid. **Have a lawyer check the guarantee wording and the fee amounts before switching this on for real guests** (consumer law limits flat-rate damages).
- `STRIPE_API_BASE` is for tests only and ignored with live keys.

## Calendar links

Dashboard → Shop → **Calendar on your phone** (whole business, owner) and My day (own appointments, team). One-way: StyleNow → Apple / Google / Outlook. The address is the key; "Create a new link" ends the old one. Google refreshes subscribed calendars slowly (up to a day).

## Booking button for a business's website

Dashboard → Shop → booking link → **Booking button for your website**: a snippet that loads `/embed.js` and draws a link, or a plain HTML link where scripts are not allowed. Bookings through it count as the business's own.

## Not built: card terminal and certified cash register

Both need hardware, contracts and certification (Germany: TSE under the KassenSichV). Businesses keep their existing till and terminal.

**Cash functions are off for German salons.** Software that *can* record cash counts as a till in Germany (AEAO zu § 146a AO, 1.2), so the platform switch Admin → "Cash functions for German salons" is off by default. While it is off:

- the "Paid cash" button, the cash book and "Sell a gift card at the counter" are gone, and the server refuses them (`cash_off`);
- gift cards and company orders need an online payment;
- prepaid cards (5er-Karte) are not sold, because they can only be paid at the salon so far. Cards already sold stay valid;
- a finished visit is marked "Complete". Only money paid online counts as paid; the daily summary and the revenue page list the rest "For the salon's own till". Commission is unchanged. Online booking and online payment are unchanged.

Entries made earlier stay stored and come back when the switch is turned on. Ask a tax adviser before turning it on. Salons in other countries are not affected.

## Terms for salons (draft)

`/partner-terms` (Partner Terms) and `/dpa` (data processing agreement, AVV) are linked from the sign-up form and the footer; the accepted version is stored with each application. Both are **drafts**. Before real salons sign up:

- have a lawyer check both, above all sections 3-4 (free now, 30 days' notice), 10 (no-show fees, 50/50), 11 (unused gift cards), 16-18 and the AVV;
- put the real company into `/imprint` and name the hosting provider in `/dpa`;
- sign the data processing contracts with the hosting provider, Stripe, Resend and Twilio.

The terms state what the software does. When a money rule changes, change the text and raise `PARTNER_TERMS_VERSION` in `apps/web/src/lib/legal.ts`.

## Booking fee for customers: off

Admin → "Booking fee for customers" is **off** by default. The amount is set there too (€0.50 to €5.00, €1.50 to start with). Once it is on:

- only customers StyleNow brought pay it, once per booking (a pair, a group or a series is one booking). The salon's own link and QR code, its own entries and its own customers stay free, and so does a visit that costs nothing;
- it is always paid online, also when the visit is paid at the salon, and no seat is confirmed without it;
- customers see it on the salon's page, beside the times, as its own line in the total, on `/pricing` and in the terms. These texts follow the switch by themselves;
- it is fixed when the seat is held: changing the amount never touches existing bookings, and moving an appointment costs no new fee;
- the salon cancels: the customer gets it back. The customer cancels or does not turn up: StyleNow keeps it;
- it is StyleNow's own money, VAT included. It is not part of the salon's price, reports, payout or commission. Admin shows the sum per period.

Before switching it on:

- have a lawyer check the customer terms (section 4), above all that the fee is kept when the customer cancels;
- have the lawyer look at how prices are shown too (Preisangabenverordnung): lists show the salon's price, with the fee named beside it and added in the total;
- make sure the bookkeeping covers it: StyleNow is the seller of this fee and owes the VAT on it;
- make one real booking with it through Stripe, and cancel it as the salon.

## Commission: off (StyleNow is free for businesses)

The platform switch Admin → "Commission for businesses" is **off** by default: no commission on any booking. StyleNow still earns its half of the Prime extra, half of paid no-show fees and unused gift cards.

Switching it on starts the commission 30 days later (`COMMISSION_NOTICE_DAYS`), and bookings that exist at that moment stay free for good. Nothing is sent automatically. On the same day:

- email every business (partner terms, sections 4 and 17);
- update `/partner-terms` and raise `PARTNER_TERMS_VERSION`;
- update the texts `partner_sub`, `vr_biz_share`, `sref_sub`, `sref_share_text` and `sref_mail_subject`, which all say that StyleNow is free for businesses.

The value calculator under Admin → Growth still calculates with 12 % and 6 free months; type in your own numbers.

### The rule once it is switched on

- First 6 months on the platform: no commission (plus 1 month for every business a salon brings in, and 1 welcome month for the newcomer). Months earned by inviting count from the start date of the commission, so they are never lost.
- After that, 12 % on completed bookings **StyleNow brought** (search, map, deals, invites) — whether paid online or at the salon.
- Bookings through the salon's **own link or QR code** (dashboard → Shop), and bookings the salon **enters itself** (walk-in, phone), are always commission-free.
- **Your customers stay yours** (platform switch, on by default — Admin → "Own customers stay free"): a customer whose *first* booking at a salon came through its own link, QR code or its own entry never costs that salon commission, however they book later. The same customer still brings commission at *other* businesses they find on StyleNow. Customers are recognised by device, phone number or email. The decision is fixed on each booking when it is made, so switching the rule later never changes past bookings.
- Card payments: Stripe's fee (1.5 % + €0.25) is deducted from the payout at cost; each side pays it on its own share.
- The bookkeeping export (Dashboard → Revenue → CSV) shows per booking whose customer it was ("Own customer" / "StyleNow") and StyleNow's share.
- Cancelling a StyleNow booking and entering the same guest again (same phone, email or device; or same name and service) within 14 days keeps the commission. The admin shows per business how many StyleNow bookings it called off or never closed.
- Commission on visits paid at the salon is deducted from the salon's next payout; the admin shows what is still open per salon.

## Bringing customers along (import)

Dashboard → Customers → **Import customers (CSV)**. One row per customer with a name and a phone number or an email address; column names such as `Name`, `Phone`/`Telefon`/`Mobil`, `Email`/`E-Mail`, or `Vorname` + `Nachname` are recognised, with `;` or `,` as separator.

- Imported customers appear in the customer list ("imported") until they book, and are recognised as the business's own customers by phone or email — commission-free under the rule above.
- Each contact detail counts from the day it was imported: importing someone *after* StyleNow brought them changes nothing.
- At most 5,000 imported customers per business. "Remove imported list" deletes the list again; bookings are not touched.
- The list is personal data: it is stored on the server only and is not part of the shop's backup download. A customer's "delete my data" removes them from it.
- This recognition (and the "own customers" rule in general) needs **server mode** with the full booking history. The browser-only demo knows only what happened in that one browser and is not reliable for it.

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
