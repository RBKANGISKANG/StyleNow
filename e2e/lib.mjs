// Shared helpers for the end-to-end checks. They talk to a running server
// (see e2e/README.md) through its real HTTP API and a real browser.
export const BASE = process.env.E2E_BASE ?? 'http://localhost:8312';
export const ADMIN_KEY = process.env.STYLENOW_ADMIN_KEY ?? 'demo-admin-key';
export const stamp = Date.now();

const results = [];
export function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ' — ' + detail : ''}`);
}
/** Print the tally and set the exit code; call once at the end of a suite. */
export function finish(suite) {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${suite}: ${results.length - failed}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
}

/** JSON request as a given device (the app's identity for guests). */
export async function call(device, path, method = 'GET', body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(device ? { 'x-sn-device': device } : {}), 'idempotency-key': `i-${Math.random()}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    /* empty or non-JSON body */
  }
  return { status: res.status, ok: res.ok, j: json };
}
export const admin = (path, method = 'GET', body) => call(null, path, method, body, { 'x-admin-key': ADMIN_KEY });

const iso = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
export const today = () => iso(0);
export const inDays = iso;

/** First free slot for a service, looking from `fromDay` days ahead. Returns { start, day }. */
export async function freeSlot(device, shopId, serviceId, fromDay = 1) {
  for (let d = fromDay; d < fromDay + 45; d++) {
    const r = await call(device, `/api/availability?shopId=${shopId}&serviceIds=${serviceId}&date=${iso(d)}`);
    const s = r.j.slots?.[0];
    if (s) return { start: s.start, day: d };
  }
  throw new Error(`no free slot at ${shopId}`);
}

/** Hold + confirm a booking the way the app does. `extra` goes into the hold (source, guestPhone, …). */
export async function book(device, shopId, serviceId, extra = {}, fromDay = 1, payment = { method: 'at_salon', label: 'At the salon' }) {
  const slot = await freeSlot(device, shopId, serviceId, fromDay);
  const h = await call(device, '/api/bookings/hold', 'POST', { shopId, serviceIds: [serviceId], staffId: null, startsAt: slot.start, deviceId: device, guestName: 'E2E Guest', ...extra });
  if (!h.j.bookingId) throw new Error(`hold failed: ${JSON.stringify(h.j)}`);
  const c = await call(device, `/api/bookings/${h.j.bookingId}/confirm`, 'POST', { deviceId: device, payment });
  return { id: h.j.bookingId, quote: h.j.quote, day: slot.day, confirm: c };
}

/** Claim a demo business as its owner (demo shops accept further owners). */
export async function own(ownerDevice, shopId) {
  return call(ownerDevice, `/api/shop/${shopId}/owner`, 'POST', { ownerKey: ownerDevice });
}
export const complete = (ownerDevice, shopId, bookingId) => call(ownerDevice, `/api/shop/${shopId}/bookings/${bookingId}/status`, 'POST', { status: 'completed' });

export async function browser() {
  // Playwright is installed globally on the test machine; a project install works too.
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(import.meta.url)('playwright');
  return chromium.launch();
}
/** A page whose app identity is `device` (and, optionally, the admin key). */
export async function pageAs(b, device, { viewport = { width: 1280, height: 900 }, locale = 'en-GB', adminKey = false } = {}) {
  const ctx = await b.newContext({ viewport, locale, acceptDownloads: true });
  await ctx.addInitScript(
    ([d, k]) => {
      try {
        if (d) localStorage.setItem('sn-device', d);
        if (k) sessionStorage.setItem('stylenow.admin.key', k);
      } catch {
        /* storage blocked */
      }
    },
    [device, adminKey ? ADMIN_KEY : ''],
  );
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
  return { page, errors, ctx };
}

export const SHOP = { id: 'shop-fadehouse', slug: 'fadehouse-barbers', service: 'svc-fh-classic' };
export const SHOP2 = { id: 'shop-chroma-mitte', slug: 'chroma-studio-mitte', service: 'svc-cm-blowdry' };
export const OWNER = 'dev-e2e-owner-12345';
