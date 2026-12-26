# End-to-end checks

Real HTTP requests and a real browser against a running server. They create
their own customers and bookings (unique per run) and leave the data in the
test database.

```bash
# 1. a test database and a production build
service postgresql start
(cd apps/web && npm run build)

# 2. the server (test admin key; TLS check off only so the push test can use a local fake push service)
(cd apps/web && NODE_TLS_REJECT_UNAUTHORIZED=0 STYLENOW_ADMIN_KEY=demo-admin-key \
  DATABASE_URL=postgres://stylenow:stylenow@localhost:5432/stylenow npx next start -p 8312)

# 3. the suites
node e2e/money.mjs        # free for businesses by default; once switched on: 30 days' notice, six free months, own customers, ledger
node e2e/booking-fee.mjs  # the customer's booking fee: admin switch and amount, who pays, pages, cancelling (platform-wide: run it alone on its server)
node e2e/booking.mjs      # customer journey in the browser (book, pay at the salon / demo card, cancel) + booking API rules
node e2e/cash.mjs         # cash functions of German salons: off by default, admin switch
node e2e/auth.mjs         # accounts: register, session cookie, login, profile, password, GDPR export and delete
node e2e/dashboard.mjs    # business side: Today + checklist, customer list and CSV import, access, "imported stays yours"
node e2e/pages.mjs        # every screen on desktop/English and phone/German: errors, hydration, 5xx, sideways overflow; SEO
node e2e/guarantee.mjs    # card guarantee, the 50/50 split of fees, automatic emails, unsubscribe, calendar links, website button (starts its own server on 8313)
node e2e/run-all.mjs      # every suite in this folder, in sequence (or: node e2e/run-all.mjs auth pages)
```

`guarantee.mjs` brings a fake Stripe, a mailbox and a movable clock. Point `STRIPE_MOCK_URL` at a running
[stripe-mock](https://github.com/stripe/stripe-mock) of the same API version as the SDK (currently v0.205.0) and
every request is also validated against Stripe's official API description.

Each suite prints `PASS`/`FAIL` lines and ends with `<suite>: x/y passed`; the exit code is non-zero on any failure.

- `E2E_SLOW=1 node e2e/booking.mjs` also waits for a real hold to run out (8 minutes).
- `auth.mjs` registers accounts, and the server allows 10 registrations per 15 minutes per IP:
  the suite uses 3 per run, so run it at most three times in a quarter of an hour.
- `auth.mjs` only notes (does not fail) when the confirmation mail could not be delivered;
  start a mail catcher on the `SMTP_URL` port if you want it delivered.
- Suites share one server and one database: run them one at a time (`run-all.mjs` does).

Needs Playwright with a Chromium (`npm i -D playwright && npx playwright install chromium`
on a fresh machine). `E2E_BASE` and `STYLENOW_ADMIN_KEY` override the defaults.

Run one `run-all` at a time against a server: the suites share the same demo business.

The browser-only build has its own suite (page sweep plus a booking without a server):

```bash
STATIC_DIR=apps/web/out node e2e/static.mjs   # an export built with PAGES_BASE_PATH=/StyleNow
```
