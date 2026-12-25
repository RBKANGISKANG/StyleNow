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
node e2e/money.mjs        # commission rules: six free months, own customers, the platform switch, ledger
node e2e/run-all.mjs      # every suite in this folder
```

Needs Playwright with a Chromium (`npm i -D playwright && npx playwright install chromium`
on a fresh machine). `E2E_BASE` and `STYLENOW_ADMIN_KEY` override the defaults.
