// Card guarantee, automatic emails and calendar links — on a server of its own (port 8313) with a
// fake Stripe, a local mailbox and a clock the test can move. Needs a production build, nothing else.
//   STRIPE_MOCK_URL=http://localhost:12111 node e2e/guarantee.mjs   also validates every Stripe request
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fakeStripe, mailbox } from './fakes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 8313;
process.env.E2E_BASE = `http://localhost:${PORT}`;
const { BASE, SHOP, OWNER, admin, browser, call, check, finish, freeSlot, own, pageAs, stamp } = await import('./lib.mjs');

const dir = mkdtempSync(join(tmpdir(), 'stylenow-e2e-'));
const clock = join(dir, 'clock');
writeFileSync(clock, '0');
const stripe = await fakeStripe(8314);
const box = await mailbox(8315);
const WEBHOOK_SECRET = 'whsec_e2e';
const server = spawn('npx', ['next', 'start', '-p', String(PORT)], {
  cwd: join(here, '..', 'apps', 'web'),
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, DATABASE_URL: '', STYLENOW_DATA_FILE: join(dir, 'state.json'), STYLENOW_ADMIN_KEY: 'demo-admin-key',
    NODE_OPTIONS: `--import ${pathToFileURL(join(here, 'clock.mjs'))}`, E2E_CLOCK_FILE: clock,
    STRIPE_SECRET_KEY: 'sk_test_e2e', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_e2e', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_API_BASE: 'http://127.0.0.1:8314',
    MAIL_FROM: 'StyleNow <test@example.com>', SMTP_URL: 'smtp://127.0.0.1:8315', RESEND_API_KEY: '',
    STYLENOW_FOLLOWUP_TICK_MS: '400', STYLENOW_FOLLOWUP_HOURS: '0-24', NEXT_PUBLIC_SITE_ORIGIN: BASE,
  },
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await f();
    if (v) return v;
  }
  return null;
};
let offset = 0;
const now = () => Date.now() + offset;
const moveTo = async (t) => {
  offset = Math.max(offset, t - Date.now());
  writeFileSync(clock, String(offset));
  await sleep(300);
};
const HOUR = 36e5, DAY = 24 * HOUR;

async function main() {
  if (!(await until(async () => (await fetch(BASE + '/api/stripe/config').catch(() => null))?.ok, 40000))) throw new Error('server did not start: ' + log.slice(-400));
  await own(OWNER, SHOP.id);
  const settings = (body, who = OWNER) => call(who, `/api/shop/${SHOP.id}/policies`, 'PUT', body);
  const status = (id, st, who = OWNER) => call(who, `/api/shop/${SHOP.id}/bookings/${id}/status`, 'POST', { status: st });
  const fee = (id, action, who = OWNER) => call(who, `/api/shop/${SHOP.id}/bookings/${id}/fee`, 'POST', { action });
  const mine = async (dev, id) => ((await call(dev, `/api/me/bookings?deviceId=${dev}`)).j.bookings ?? []).find((b) => b.id === id);
  const charges = () => stripe.requests.filter((r) => r.path === '/v1/payment_intents');
  let n = 0;
  const guest = () => ({ dev: `dev-g-${++n}-${stamp}`, email: `guest${n}-${stamp}@example.com` });
  let fromDay = 2;
  const hold = async (g, extra = {}) => {
    const day0 = Math.ceil(offset / DAY) + fromDay;
    const slot = await freeSlot(g.dev, SHOP.id, SHOP.service, day0);
    const h = await call(g.dev, '/api/bookings/hold', 'POST', { shopId: SHOP.id, serviceIds: [SHOP.service], staffId: null, startsAt: slot.start, deviceId: g.dev, guestName: 'Gül Müller', guestEmail: g.email, ...extra });
    if (!h.j.bookingId) throw new Error('hold: ' + JSON.stringify(h.j));
    return { id: h.j.bookingId, start: slot.start, h: h.j };
  };
  const setup = (g, ids, extra = {}) => call(g.dev, '/api/stripe/card-hold', 'POST', { bookingIds: ids, deviceId: g.dev, consent: true, lang: 'de', ...extra });
  /** The whole guest side: hold, tick the terms, save the card, come back from Stripe. */
  const guaranteed = async (g, extra) => {
    const x = await hold(g, extra);
    const s = await setup(g, [x.id]);
    if (!s.ok) throw new Error('card-hold: ' + JSON.stringify(s.j));
    x.pm = stripe.saveCard(s.j.sessionId);
    x.back = await call(g.dev, `/api/stripe/session?id=${s.j.sessionId}`);
    return x;
  };

  // ---- the switch
  check('a stranger cannot switch the guarantee on', (await settings({ cardHold: true }, 'dev-stranger')).status >= 401);
  const free = await hold(guest());
  check('off by default: no card asked for', free.h.guarantee === null);
  const set = await settings({ cardHold: true });
  check('the owner switches it on', set.ok && set.j.cardHold === true, JSON.stringify(set.j));

  // ---- booking
  const a = guest();
  const x = await hold(a);
  const total = x.h.quote.totalCents;
  check('the hold says what the card may be charged', x.h.guarantee?.noShowCents > 0 && x.h.guarantee.noShowCents <= total, JSON.stringify(x.h.guarantee));
  const bare = await call(a.dev, `/api/bookings/${x.id}/confirm`, 'POST', { deviceId: a.dev, payment: { method: 'at_salon', label: 'x' } });
  check('pay at the salon without a card is refused', bare.status === 402 && bare.j.error === 'card_required', JSON.stringify(bare.j));
  const fake = await call(a.dev, `/api/bookings/${x.id}/confirm`, 'POST', { deviceId: a.dev, payment: { method: 'at_salon', label: 'x' }, cardLabel: 'Visa ····1', cardConsent: true });
  check('…and a made-up card does not count when Stripe is on', fake.status === 402, JSON.stringify(fake.j));
  check('no terms ticked, no card form', (await setup(a, [x.id], { consent: false })).j.error === 'consent_required');
  check("someone else cannot attach a card to this booking", (await setup(guest(), [x.id])).status === 403);
  const s = await setup(a, [x.id]);
  check('the card form opens', s.ok && s.j.clientSecret, JSON.stringify(s.j));
  const req = stripe.requests.find((r) => r.path === '/v1/checkout/sessions');
  check('…only to save a card, never to pay', req.p.mode === 'setup' && !Object.keys(req.p).some((k) => k.startsWith('line_items')));
  await call(a.dev, `/api/stripe/session?id=${s.j.sessionId}`);
  check('an unfinished form confirms nothing', (await mine(a.dev, x.id))?.status !== 'confirmed');
  x.pm = stripe.saveCard(s.j.sessionId);
  const ev = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: { id: s.j.sessionId, object: 'checkout.session' } } });
  const hook = (secret) => {
    const t = Math.floor(now() / 1000);
    return fetch(BASE + '/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${ev}`).digest('hex')}` }, body: ev });
  };
  check('a forged Stripe message is refused', (await hook('whsec_wrong')).status === 400 && (await mine(a.dev, x.id))?.status !== 'confirmed');
  const okHook = await hook(WEBHOOK_SECRET);
  let b = await mine(a.dev, x.id);
  check('card saved: the booking stands, nothing paid', okHook.ok && b?.status === 'confirmed' && b.paidCents === 0 && /4242/.test(b.cardLabel ?? ''), JSON.stringify(b && { s: b.status, p: b.paidCents, c: b.cardLabel }));
  check('the same message twice changes nothing', (await hook(WEBHOOK_SECRET)).ok && (await mine(a.dev, x.id)).reference === b.reference);
  check('nothing was charged when booking', charges().length === 0);

  // ---- no-show
  const early = await status(x.id, 'no_show');
  check('a no-show cannot be marked before the appointment', early.status === 409 && early.j.error === 'too_early', JSON.stringify(early.j));
  check('the guest sees no way to be charged by a stranger', (await status(x.id, 'no_show', 'dev-stranger')).status >= 401);
  await moveTo(x.start + HOUR);
  const both = await Promise.all([status(x.id, 'no_show'), status(x.id, 'no_show')]);
  b = await mine(a.dev, x.id);
  const c1 = charges()[0]?.p ?? {};
  check('no-show: the agreed fee is taken once, even on a double click', both.some((r) => r.ok) && charges().length === 1 && b.feeCharge?.status === 'paid', JSON.stringify([both.map((r) => r.j), charges().length]));
  check('…the agreed amount, from the saved card, without the guest', Number(c1.amount) === x.h.guarantee.noShowCents && c1.payment_method === x.pm && c1.off_session === 'true' && c1.confirm === 'true' && c1.currency === 'eur', JSON.stringify(c1));
  check('…then the card is deleted', stripe.detached.includes(x.pm) && b.cardLabel === null);
  const m1 = await until(() => box.to(a.email).find((m) => /Gebühr/.test(m.subject)));
  check('…and the guest is told how much and why', m1 && m1.text.includes('4242') && /nicht wahrgenommen/.test(m1.text), JSON.stringify(box.to(a.email).map((m) => m.subject)));
  check('a team member or stranger cannot give fees back', (await fee(x.id, 'waive', 'dev-stranger')).status >= 401);
  const w = await fee(x.id, 'waive');
  const w2 = await fee(x.id, 'waive');
  check('the owner gives the fee back — once', w.j.feeCharge?.status === 'refunded' && w2.ok && stripe.refunds.length === 1, JSON.stringify([w.j, w2.j, stripe.refunds.length]));
  check('…and the guest hears about it', await until(() => box.to(a.email).some((m) => /zurückerstattet/.test(m.subject))));

  check('…a business without a payout account got no half, so nothing is taken back', stripe.transfers.length === 0 && stripe.reversals.length === 0);

  // ---- the bank says no
  const d = guest();
  const y = await guaranteed(d);
  check('coming back from Stripe confirms too', y.back.j.paid === true && (await mine(d.dev, y.id)).status === 'confirmed', JSON.stringify(y.back.j));
  await moveTo(y.start + HOUR);
  stripe.mode = 'decline';
  const ns = await status(y.id, 'no_show');
  check('declined card: still a no-show, fee open, card kept', ns.j.status === 'no_show' && ns.j.feeCharge?.status === 'failed' && !stripe.detached.includes(y.pm), JSON.stringify(ns.j));
  stripe.mode = 'ok';
  const before = charges().at(-1).key;
  const re = await fee(y.id, 'retry');
  check('trying again works, as a new attempt', re.j.feeCharge?.status === 'paid' && charges().at(-1).key !== before && stripe.detached.includes(y.pm), JSON.stringify(re.j));

  // ---- half of the fee is the business's
  const cardFee = (c) => Math.round(c * 0.015) + 25;
  /** Half of the fee, minus the business's part of the card fee. */
  const share = (c) => Math.round(c / 2) - Math.round((cardFee(c) * Math.round(c / 2)) / c);
  const sent = (id) => stripe.transfers.filter((t) => t.bookingId === id);
  check('no payout account yet: the half waits', sent(y.id).length === 0);
  const owed = async () => ((await admin('/api/admin/shops?from=2026-01-01&to=2030-01-01')).j.rows ?? []).find((r) => r.shopId === SHOP.id)?.owedCents;
  const conn = await call(OWNER, '/api/stripe/connect', 'POST', { shopId: SHOP.id, ownerKey: OWNER, company: { legalName: 'Test GmbH' } });
  check('business connected: the waiting half is sent, once', conn.j.payoutsEnabled === true && conn.j.freeUntil === null && (await until(() => sent(y.id).length)) === 1 && sent(y.id)[0].amount === share(y.h.guarantee.noShowCents) && sent(y.id)[0].destination === 'acct_fake1', JSON.stringify([conn.j, stripe.transfers]));
  check('…and nothing for the fee that was given back', sent(x.id).length === 0);

  // ---- Stripe took the money but the answer got lost
  const e = guest();
  const z = await guaranteed(e);
  await moveTo(z.start + HOUR);
  stripe.mode = 'drop';
  const lost = await status(z.id, 'no_show');
  check('no answer from Stripe: neither paid nor failed', lost.j.feeCharge?.status === 'pending', JSON.stringify(lost.j));
  check('…it cannot be waived while unclear', (await fee(z.id, 'waive')).j.error === 'in_progress');
  stripe.mode = 'ok';
  await moveTo(now() + 11 * 60e3);
  await until(async () => (await mine(e.dev, z.id)).feeCharge?.status === 'paid');
  check('…and only then the business gets its half', (await until(() => sent(z.id).length)) === 1 && sent(z.id)[0].amount === share(z.h.guarantee.noShowCents), JSON.stringify(sent(z.id)));
  const hits = [...stripe.intents.values()].filter((i) => i.metadata.bookingId === z.id);
  check('…the server asks again and finds the one charge', (await mine(e.dev, z.id)).feeCharge?.status === 'paid' && hits.length === 1, `${hits.length} charges`);
  stripe.mode = 'lost_reversal';
  await fee(z.id, 'waive');
  stripe.mode = 'ok';
  check('fee given back, Stripe takes the half back but its answer gets lost: not deducted a second time', stripe.reversals.some((r) => r.transfer === sent(z.id)[0].id) && (await owed()) === 0, String(await owed()));

  // ---- cancelling
  const f = guest();
  const c = await guaranteed(f);
  const cancel = (g, id, preview) => call(g.dev, `/api/bookings/${id}/cancel`, 'POST', { deviceId: g.dev, preview });
  const n0 = charges().length;
  const freeCancel = await cancel(f, c.id, false);
  check('cancelled in time: free, card deleted', freeCancel.ok && freeCancel.j.feeCents === 0 && charges().length === n0 && stripe.detached.includes(c.pm), JSON.stringify(freeCancel.j));
  const g = guest();
  const l = await guaranteed(g);
  await moveTo(l.start - HOUR);
  const pre = await cancel(g, l.id, true);
  check('cancelling late: the warning names fee and card, nothing charged yet', pre.j.feeCents === l.h.guarantee.lateCents && /4242/.test(pre.j.cardLabel) && charges().length === n0, JSON.stringify(pre.j));
  const late = await cancel(g, l.id, false);
  check('…then the late fee is charged', late.j.feeCharge?.status === 'paid' && Number(charges().at(-1).p.amount) === l.h.guarantee.lateCents, JSON.stringify(late.j));
  check('…and shared: half for the business', sent(l.id).length === 1 && sent(l.id)[0].amount === share(l.h.guarantee.lateCents), JSON.stringify(sent(l.id)));
  const r0 = stripe.refunds.length;
  await fee(l.id, 'waive');
  await fee(l.id, 'waive');
  const back = stripe.reversals.filter((v) => v.transfer === sent(l.id)[0]?.id);
  check('fee given back: the guest gets all of it, the business\'s half is taken back once', stripe.refunds.length === r0 + 1 && back.length === 1 && back[0].amount === sent(l.id)[0].amount && sent(l.id).length === 1, JSON.stringify(back));
  check('cancelled in time: nothing to share', sent(c.id).length === 0);
  const sc = guest();
  const o = await guaranteed(sc);
  const n1 = charges().length;
  await status(o.id, 'cancelled_by_shop');
  check('called off by the business: never a fee, card deleted', charges().length === n1 && stripe.detached.includes(o.pm));
  const v = guest();
  const q = await guaranteed(v);
  await moveTo(q.start + HOUR);
  await status(q.id, 'completed');
  check('visit happened: no fee, card deleted', charges().length === n1 && stripe.detached.includes(q.pm) && (await mine(v.dev, q.id)).cardLabel === null);

  // ---- two people, one card
  const p = guest();
  const slot = await freeSlot(p.dev, SHOP.id, SHOP.service, Math.ceil(offset / DAY) + 2);
  let duo = null;
  for (let day = Math.ceil(offset / DAY) + 2; day < Math.ceil(offset / DAY) + 25 && !duo; day++) {
    const av = await call(p.dev, `/api/availability?shopId=${SHOP.id}&serviceIds=${SHOP.service}&date=${new Date(Date.now() + day * DAY).toISOString().slice(0, 10)}`);
    const pair = (av.j.slots ?? []).find((t) => t.staffIds.length > 1);
    if (!pair) continue;
    const r = await call(p.dev, '/api/bookings/hold-duo', 'POST', { shopId: SHOP.id, serviceIds: [SHOP.service], staffId: null, startsAt: pair.start, deviceId: p.dev, guestName: 'Pia', guestEmail: p.email, friendName: 'Max' });
    if (r.ok) duo = r.j;
  }
  if (duo) {
    const ds = await setup(p, [duo.first.bookingId, duo.second.bookingId]);
    const pm = stripe.saveCard(ds.j.sessionId);
    await call(p.dev, `/api/stripe/session?id=${ds.j.sessionId}`);
    await cancel(p, duo.first.bookingId, false);
    check('two people on one card: one cancels, the card stays for the other', (await mine(p.dev, duo.second.bookingId))?.status === 'confirmed' && !stripe.detached.includes(pm));
    await cancel(p, duo.second.bookingId, false);
    check('…both cancelled: the card is deleted', stripe.detached.includes(pm));
  } else check('two people on one card (no pair of free chairs found)', false, String(slot.start));

  // ---- follow-up emails
  const ask = (m) => /^Wie war es/.test(m.subject);
  const miss = (m) => /wiederzusehen/.test(m.subject);
  const yes = guest(), no = guest();
  const r1 = await guaranteed(yes, { marketingOk: true });
  const r2 = await guaranteed(no);
  await moveTo(Math.max(r1.start, r2.start) + HOUR);
  await status(r1.id, 'completed');
  await status(r2.id, 'completed');
  await sleep(1000);
  check('review request: not right after the visit', !box.to(yes.email).some(ask));
  await moveTo(now() + 2.1 * HOUR);
  const rm = await until(() => box.to(yes.email).find(ask));
  check('…but two hours later', Boolean(rm), JSON.stringify(box.to(yes.email).map((m) => m.subject)));
  check('…with a link to that visit and a way out', rm?.text.includes(`/bookings?review=${encodeURIComponent(r1.id)}`) && /List-Unsubscribe-Post: List-Unsubscribe=One-Click/i.test(rm.head));
  await sleep(1200);
  check('…only once', box.to(yes.email).filter(ask).length === 1);
  check('no consent, no email', !box.to(no.email).some(ask));
  await settings({ autoMessages: { winback: true, winbackWeeks: 8 } });
  await moveTo(now() + 50 * DAY);
  await sleep(900);
  check('"we miss you": not after seven weeks', !box.to(yes.email).some(miss));
  await moveTo(now() + 8 * DAY);
  check('…but after eight', await until(() => box.to(yes.email).some(miss)));
  await sleep(900);
  check('…once, and never without consent', box.to(yes.email).filter(miss).length === 1 && !box.to(no.email).some(miss));

  // ---- unsubscribe
  const link = rm?.text.match(/http\S+\/api\/unsubscribe\?\S+/)?.[0] ?? '';
  check('a forged unsubscribe link does nothing', (await fetch(link.replace(/k=.{4}/, 'k=AAAA'), { method: 'POST' })).status === 400);
  const look = await fetch(link);
  check('opening the link shows a button', look.ok && (await look.text()).includes('<button'));
  const again = await guaranteed(yes, { marketingOk: true });
  await fetch(link, { method: 'POST' });
  await moveTo(again.start + HOUR);
  await status(again.id, 'completed');
  await moveTo(now() + 91 * DAY);
  await sleep(900);
  check('after unsubscribing: no more of these emails', box.to(yes.email).filter(ask).length === 1 && box.to(yes.email).filter(miss).length === 1);
  const n2 = box.to(yes.email).length;
  const last = await guaranteed(yes);
  check('…booking confirmations still arrive', await until(() => box.to(yes.email).length > n2));

  // ---- calendar
  const cal = (method, who = OWNER, staff = '') => call(who, `/api/shop/${SHOP.id}/calendar-feed${staff}`, method);
  check('no calendar link until someone creates it', (await cal('GET')).j.url === null);
  check('a stranger cannot create one', (await cal('POST', 'dev-stranger')).status >= 401);
  const url = (await cal('POST')).j.url;
  const ics = await fetch(url);
  const text = await ics.text();
  const flat = text.replace(/\r\n /g, '');
  check('the calendar shows the booking', ics.headers.get('content-type')?.startsWith('text/calendar') && flat.includes(`UID:${last.id}@stylenow`) && flat.includes('Gül Müller'), text.slice(0, 200));
  check('…at the right time', flat.includes(`DTSTART:${new Date(last.start).toISOString().replace(/[-:]|\.\d{3}/g, '')}`));
  check('…without cancelled ones', !flat.includes(`UID:${l.id}@`));
  check('…in a form every calendar can read', text.split('\r\n').every((ln) => Buffer.byteLength(ln) <= 75) && text.startsWith('BEGIN:VCALENDAR\r\n') && text.endsWith('END:VCALENDAR\r\n'));
  const url2 = (await cal('POST')).j.url;
  check('a new link ends the old one', url2 !== url && (await fetch(url)).status === 404 && (await fetch(url2)).ok);
  const seat = (await mine(yes.dev, last.id)).staffId;
  const other = (await call(OWNER, `/api/shop/${SHOP.id}/overview?date=${new Date(last.start).toISOString().slice(0, 10)}`)).j.staffRows.find((r) => r.staffId !== seat)?.staffId;
  const own1 = await (await fetch((await cal('POST', OWNER, `?staffId=${seat}`)).j.url)).text();
  const own2 = await (await fetch((await cal('POST', OWNER, `?staffId=${other}`)).j.url)).text();
  check('a team member sees only their own appointments', own1.includes(`UID:${last.id}@`) && !own2.includes(`UID:${last.id}@`));
  await cal('DELETE');
  check('switched off means off', (await fetch(url2)).status === 404 && (await cal('GET')).j.url === null);

  // ---- in the browser, with a stand-in for Stripe's form
  const br = await browser();
  const ui = guest();
  const pg = await pageAs(br, ui.dev, { locale: 'de-DE', viewport: { width: 390, height: 844 } });
  await pg.ctx.route('https://js.stripe.com/**', (r) => r.fulfill({
    contentType: 'application/javascript',
    body: `window.Stripe = () => ({ elements(){}, createToken(){}, createPaymentMethod(){}, confirmCardPayment(){}, _registerWrapper(){}, registerAppInfo(){},
      createEmbeddedCheckoutPage: async (o) => { const s = await o.fetchClientSecret(); return { mount(el){ (typeof el === 'string' ? document.querySelector(el) : el).innerHTML = '<p id="stripe-form">' + s + '</p>'; }, unmount(){}, destroy(){} }; } });`,
  }));
  await pg.ctx.addInitScript((o) => {
    const R = Date;
    window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + o); } static now() { return R.now() + o; } };
  }, offset);
  const us = await freeSlot(ui.dev, SHOP.id, SHOP.service, Math.ceil(offset / DAY) + 3);
  const day = new Date(us.start).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  await pg.page.goto(`${BASE}/shops/${SHOP.slug}/book?service=${SHOP.service}&date=${day}&at=${us.start}`, { waitUntil: 'networkidle' });
  const name = pg.page.getByPlaceholder('Dein Name');
  if (!(await name.isVisible().catch(() => false))) await pg.page.locator('.slot-chip').first().click().catch(() => {});
  await name.first().fill('Uli Browser');
  const optin = pg.page.getByText('darf mir per E-Mail');
  check('no advertising question without an email address', !(await optin.isVisible().catch(() => false)));
  await pg.page.locator('input[type=email]').fill(ui.email);
  check('…with one it is asked, and not ticked', (await optin.isVisible()) && !(await pg.page.locator('label', { hasText: 'darf mir per E-Mail' }).locator('input').isChecked()));
  await pg.page.locator('.bf-actions .btn-primary').click();
  await pg.page.locator('.seg button').nth(1).click();
  const terms = pg.page.locator('label', { hasText: 'Ich bin einverstanden, dass StyleNow diese Karte' });
  await terms.waitFor({ timeout: 8000 });
  check('checkout explains the guarantee before asking for a card', (await pg.page.getByText('Karte als Sicherheit').first().isVisible()) && !(await pg.page.locator('#stripe-form').isVisible().catch(() => false)));
  if (process.env.E2E_SHOTS) { await terms.scrollIntoViewIfNeeded(); await pg.page.waitForTimeout(900); }
  if (process.env.E2E_SHOTS) await pg.page.screenshot({ path: join(process.env.E2E_SHOTS, 'guarantee.png') });
  const wide = await pg.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check('…and fits a phone', wide <= 0, `${wide}px`);
  await terms.locator('input').check();
  await pg.page.locator('#stripe-form').waitFor({ timeout: 8000 });
  check('…and the countdown gives time to type the card', await until(async () => Number((await pg.page.locator('body').innerText()).match(/\b(\d+):[0-5]\d\s/g)?.map((x) => x.split(':')[0]).find((x) => Number(x) >= 30 && Number(x) <= 35)) >= 30));
  const secret = await pg.page.locator('#stripe-form').innerText();
  const sid = secret.replace(/_secret$/, '');
  stripe.saveCard(sid);
  await call(ui.dev, `/api/stripe/session?id=${sid}`);
  await pg.page.locator('.confirm-card').waitFor({ timeout: 8000 });
  check('card saved: the confirmation says nothing was charged', /nichts abgebucht/.test(await pg.page.locator('.confirm-card').innerText()));
  await pg.page.goto(BASE + '/bookings', { waitUntil: 'networkidle' });
  check('"My bookings" shows the card', await pg.page.getByText('4242').first().isVisible().catch(() => false));
  await pg.page.getByRole('button', { name: 'Stornieren' }).first().click().catch(() => {});
  check('cancelling in time says it is free', await pg.page.getByText('es wird nichts abgebucht').isVisible({ timeout: 4000 }).catch(() => false) || await until(() => pg.page.getByText('es wird nichts abgebucht').isVisible(), 3000));
  check('no page errors (guest)', pg.errors.length === 0, pg.errors.join(' | '));

  // ---- the business side in the browser
  const late2 = guest();
  const k = await guaranteed(late2, { guestName: `Nora Noshow ${stamp}` });
  await moveTo(k.start + 20 * 60e3);
  const op = await pageAs(br, OWNER, { locale: 'de-DE' });
  await op.ctx.addInitScript((o) => {
    const R = Date;
    window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + o); } static now() { return R.now() + o; } };
  }, offset);
  const pick = async () => {
    const sel = op.page.locator('select').first();
    await sel.waitFor({ timeout: 10000 }).catch(() => {});
    await sel.selectOption(SHOP.id).catch(() => {});
  };
  await op.page.goto(BASE + '/dashboard', { waitUntil: 'networkidle' });
  await pick();
  const row = op.page.locator('.dash-table tbody tr', { hasText: `Nora Noshow ${stamp}` });
  await row.waitFor({ timeout: 10000 });
  const nCharges = charges().length;
  await row.getByRole('button', { name: 'No-Show' }).click();
  const dlg = op.page.locator('.cd-backdrop');
  const said = await dlg.innerText().catch(() => '');
  check('marking a no-show asks first and names amount and card', said.includes('32,00') && said.includes('4242') && charges().length === nCharges, said.slice(0, 160));
  await dlg.locator('button').last().click();
  const feeBtn = row.getByRole('button', { name: /Gebühr von 32,00.*abgebucht/ });
  await feeBtn.waitFor({ timeout: 8000 }).catch(() => {});
  check('…then charges it and says so in the list', (await feeBtn.isVisible().catch(() => false)) && charges().length === nCharges + 1);
  check('…and names the half that belongs to the business', await row.getByText(/Deine Hälfte: 16,00/).isVisible().catch(() => false), await row.innerText().catch(() => ''));
  check('…which is on its way', (await until(() => sent(k.id).length)) === 1);
  await feeBtn.click();
  check('the open appointment names it too', await op.page.locator('.ap-note').getByText(/Deine Hälfte: 16,00/).isVisible().catch(() => false));
  if (process.env.E2E_SHOTS) await op.page.screenshot({ path: join(process.env.E2E_SHOTS, 'half.png') });
  stripe.mode = 'no_reversal'; // the business has already spent it
  await op.page.getByRole('button', { name: 'Gebühr zurückgeben' }).click();
  check('…and can give it back there', await until(async () => (await mine(late2.dev, k.id)).feeCharge?.status === 'refunded'));
  check('…its half cannot be taken back: it is deducted from the next payout', await until(async () => (await owed()) === sent(k.id)[0].amount), String(await owed()));
  stripe.mode = 'ok';

  await op.page.goto(BASE + '/dashboard/shop', { waitUntil: 'networkidle' });
  await pick();
  const tog = op.page.getByRole('checkbox', { name: 'Karte verlangen' });
  await tog.waitFor({ state: 'attached', timeout: 10000 });
  check('settings: the guarantee is on, with the fees spelled out', (await tog.isChecked()) && (await op.page.getByText('Nichterscheinen 100 %').isVisible()));
  const freeNote = op.page.locator('.po-now-free');
  await freeNote.waitFor({ timeout: 8000 }).catch(() => {});
  const nowText = (await freeNote.count()) ? await freeNote.innerText() : '';
  check('settings: the payout panel says free, with the 50/50 split', nowText.includes('keine Provision') && nowText.includes('50/50') && !nowText.includes('12'), nowText);
  if (process.env.E2E_SHOTS && nowText) await freeNote.locator('xpath=ancestor::section[1]').screenshot({ path: join(process.env.E2E_SHOTS, 'payout.png') });
  check('settings: the 50/50 split is written there', await op.page.getByText('Von jeder bezahlten Gebühr bekommst du die Hälfte').isVisible());
  await op.page.getByRole('checkbox', { name: 'Nach dem Besuch um eine Bewertung bitten' }).evaluate((el) => el.click());
  check('settings: the review email can be switched off', await until(async () => (await call(OWNER, `/api/shop/${SHOP.id}/policies/owner`)).j.autoMessages?.review === false));
  await op.page.getByRole('button', { name: 'Kalender-Link erstellen' }).click();
  const feedUrl = await op.page.getByRole('textbox', { name: 'Kalender auf dem Handy' }).inputValue({ timeout: 8000 }).catch(() => '');
  check('settings: the calendar link works', /\/api\/calendar\/[\w-]{40,}\.ics$/.test(feedUrl) && (await fetch(feedUrl)).ok, feedUrl);
  const code = await op.page.getByRole('textbox', { name: 'Buchungsknopf für deine Website' }).inputValue();
  for (const name of ['Karte verlangen', 'Zahlung vor Ort']) {
    const lab = op.page.locator('label', { hasText: name }).first();
    if (!(await lab.count())) continue;
    const box2 = await lab.boundingBox();
    check(`settings: the switch "${name}" is readable`, box2.width > 150 && box2.height < 60, JSON.stringify(box2));
  }
  if (process.env.E2E_SHOTS) await op.page.getByRole('heading', { name: 'Schutz vor Terminausfall' }).locator('xpath=..').screenshot({ path: join(process.env.E2E_SHOTS, 'settings.png') });
  if (process.env.E2E_SHOTS) await op.page.getByRole('textbox', { name: 'Buchungsknopf für deine Website' }).locator('xpath=..').screenshot({ path: join(process.env.E2E_SHOTS, 'website.png') });
  check('no page errors (business)', op.errors.length === 0, op.errors.join(' | '));

  // ---- the button on somebody else's website
  const site = await br.newPage();
  // Chrome keeps other sites away from "localhost", so the script is handed over by the test.
  const embed = await (await fetch(BASE + '/embed.js')).text();
  await site.route('**/embed.js', (r) => r.fulfill({ contentType: 'application/javascript', body: embed }));
  const tryCode = async (html) => {
    await site.route('http://salon.example/', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><h1>Mein Salon</h1>${html}` }));
    await site.goto('http://salon.example/', { waitUntil: 'networkidle' });
    const a = site.locator('a');
    return (await a.count()) ? { text: await a.first().innerText(), href: await a.first().getAttribute('href') } : null;
  };
  const btn = await tryCode(code);
  check("the copied code draws a button on the business's own website", btn?.text === 'Termin buchen' && btn.href.startsWith(`${BASE}/shops/${SHOP.slug}/book?`) && btn.href.includes('utm_source=salon'), JSON.stringify(btn));
  check('…that only ever leads to a web page', (await tryCode(code.replace(/data-url="[^"]*"/, 'data-url="javascript:alert(1)"'))) === null);
  await br.close();

  // ---- StyleNow's booking fee, through Stripe
  {
    const sessions = () => stripe.requests.filter((r) => r.path === '/v1/checkout/sessions');
    const lines = () => Object.entries(sessions().at(-1).p).filter(([k]) => k.endsWith('[unit_amount]')).map(([, v]) => Number(v));
    const feeBack = (sessionId) => stripe.refunds.filter((r) => r.payment_intent === stripe.sessions.get(sessionId).payment_intent?.id);
    const checkout = (g, ids, extra = {}) => call(g.dev, '/api/stripe/session', 'POST', { bookingIds: ids, lang: 'de', ...extra });
    const comeBack = (g, sessionId) => call(g.dev, `/api/stripe/session?id=${sessionId}`);
    await admin('/api/admin/settings', 'PATCH', { bookingFeeOn: true, bookingFeeCents: 150 });

    // with the card guarantee: one form that charges the fee and keeps the card
    const f1 = guest(), y1 = await hold(f1);
    check('fee + guarantee: the hold names both', y1.h.bookingFeeCents === 150 && y1.h.guarantee?.noShowCents > 0, JSON.stringify([y1.h.bookingFeeCents, y1.h.guarantee]));
    check('fee + guarantee: the fee-only form is not a way around the card', (await checkout(f1, [y1.id], { atSalon: true })).status === 402);
    const g1 = await setup(f1, [y1.id]);
    check('fee + guarantee: Stripe charges exactly the fee and may keep the card', g1.ok && sessions().at(-1).p.mode === 'payment' && lines().join() === '150' && sessions().at(-1).p['payment_intent_data[setup_future_usage]'] === 'off_session' && Boolean(sessions().at(-1).p.customer), JSON.stringify(sessions().at(-1).p));
    await comeBack(f1, g1.j.sessionId);
    check('…an unpaid form confirms nothing', (await mine(f1.dev, y1.id))?.status !== 'confirmed');
    stripe.saveCard(g1.j.sessionId);
    await comeBack(f1, g1.j.sessionId);
    let v = await mine(f1.dev, y1.id);
    check('…paid: the booking stands, the visit itself is unpaid, the card is on file', v?.status === 'confirmed' && v.paidCents === 0 && /4242/.test(v.cardLabel ?? '') && v.bookingFee?.cents === 150 && !v.bookingFee.refunded, JSON.stringify(v));
    const fm = await until(() => box.to(f1.email).find((m) => m.text.includes('Buchungsgebühr')));
    check('…and the confirmation email names the fee', /Buchungsgebühr \(online bezahlt\): 1,50/.test(fm?.text ?? ''), fm?.text);

    await settings({ cardHold: false });
    // paid at the salon: only the fee online
    const f2 = guest(), y2 = await hold(f2);
    const direct = await call(f2.dev, `/api/bookings/${y2.id}/confirm`, 'POST', { deviceId: f2.dev, payment: { method: 'at_salon', label: 'x' }, feeLabel: 'Visa ····1' });
    check('fee: no booking without paying it, and a made-up card does not count', direct.status === 402 && direct.j.error === 'booking_fee_required', JSON.stringify(direct.j));
    const g2 = await checkout(f2, [y2.id], { atSalon: true });
    check('pay at the salon: Stripe asks for the fee only', g2.ok && lines().join() === '150', JSON.stringify(g2.j));
    const g2b = await checkout(f2, [y2.id]);
    check('pay online: the visit and the fee are two lines', g2b.ok && lines().join() === `${y2.h.quote.totalCents},150`, lines().join());
    stripe.saveCard(g2.j.sessionId);
    await comeBack(f2, g2.j.sessionId);
    v = await mine(f2.dev, y2.id);
    check('…the booking stands, the visit is paid at the salon', v?.status === 'confirmed' && v.paidCents === 0 && v.payment?.method === 'at_salon' && v.bookingFee?.cents === 150, JSON.stringify(v));
    stripe.saveCard(g2b.j.sessionId);
    await comeBack(f2, g2b.j.sessionId);
    await comeBack(f2, g2b.j.sessionId);
    check('paid again in a second tab: that whole payment goes back, once', feeBack(g2b.j.sessionId).length === 1 && feeBack(g2b.j.sessionId)[0].amount === null && feeBack(g2.j.sessionId).length === 0, JSON.stringify(stripe.refunds.slice(-3)));

    // the salon cancels while Stripe does not answer: nothing is lost, and it goes back once
    stripe.mode = 'no_refund';
    await status(y2.id, 'cancelled_by_shop');
    await sleep(300);
    check('the salon cancels, Stripe is down: not refunded yet', feeBack(g2.j.sessionId).length === 0);
    stripe.mode = 'ok';
    await until(() => feeBack(g2.j.sessionId).length > 0, 15000);
    await sleep(900);
    const r2 = feeBack(g2.j.sessionId);
    check('…it is sent as soon as Stripe answers, exactly once', r2.length === 1 && r2[0].amount === 150, JSON.stringify(r2));
    check('…and the guest sees it', (await mine(f2.dev, y2.id)).bookingFee?.refunded === true);

    // paid online, the guest cancels in time: the visit is refunded, the fee is not
    const f3 = guest(), y3 = await hold(f3);
    const g3 = await checkout(f3, [y3.id]);
    stripe.saveCard(g3.j.sessionId);
    await comeBack(f3, g3.j.sessionId);
    v = await mine(f3.dev, y3.id);
    check('pay online: the salon sees its own price only', v?.status === 'confirmed' && v.paidCents === y3.h.quote.totalCents, JSON.stringify(v));
    await call(f3.dev, `/api/bookings/${y3.id}/cancel`, 'POST', { deviceId: f3.dev, preview: false });
    await until(() => feeBack(g3.j.sessionId).length > 0);
    check('the guest cancels: the visit goes back, the fee stays', feeBack(g3.j.sessionId).map((r) => r.amount).join() === String(y3.h.quote.totalCents) && (await mine(f3.dev, y3.id)).bookingFee?.refunded === false, JSON.stringify(feeBack(g3.j.sessionId)));
    const km = await until(() => box.to(f3.email).find((m) => m.text.includes('nicht erstattet')));
    check('…and the email says so', Boolean(km), JSON.stringify(box.to(f3.email).map((m) => m.subject)));

    // paid too late: no booking, all money back
    const f4 = guest(), y4 = await hold(f4);
    const g4 = await checkout(f4, [y4.id]);
    await moveTo(now() + 2 * HOUR);
    stripe.saveCard(g4.j.sessionId);
    await comeBack(f4, g4.j.sessionId);
    check('paid after the seat was gone: visit and fee both go back', (await mine(f4.dev, y4.id))?.status !== 'confirmed' && feeBack(g4.j.sessionId).reduce((n, r) => n + r.amount, 0) === y4.h.quote.totalCents + 150, JSON.stringify(feeBack(g4.j.sessionId)));

    // the salon's own link: nothing to pay to StyleNow
    const f5 = guest(), y5 = await hold(f5, { source: 'salon_link' });
    check("the salon's own link: no fee, and paying at the salon needs no card", y5.h.bookingFeeCents === 0 && (await call(f5.dev, `/api/bookings/${y5.id}/confirm`, 'POST', { deviceId: f5.dev, payment: { method: 'at_salon', label: 'x' } })).ok);
    await admin('/api/admin/settings', 'PATCH', { bookingFeeOn: false });
    check('switched off: new bookings carry no fee', (await hold(guest())).h.bookingFeeCents === 0);
  }

  if (process.env.STRIPE_MOCK_URL) check(`all ${stripe.requests.length} Stripe requests match Stripe's official API description`, stripe.invalid.length === 0, stripe.invalid.slice(0, 3).join(' || '));
  else console.log('NOTE Stripe requests not validated (set STRIPE_MOCK_URL to a running stripe-mock)');
}

try {
  await main();
} catch (e) {
  check('the suite ran to the end', false, `${e.stack?.split('\n').slice(0, 3).join(' ')} ${log.slice(-300)}`);
}
finish('guarantee');
try {
  process.kill(-server.pid);
} catch {
  /* already gone */
}
await stripe.close();
box.close();
rmSync(dir, { recursive: true, force: true });
process.exit();
