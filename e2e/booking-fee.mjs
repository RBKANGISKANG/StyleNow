// The customer's booking fee, from the admin switch to the booking screen (demo checkout, no Stripe).
// It changes a platform-wide setting, so do not run it beside other suites on the same server.
import { BASE, OWNER, SHOP, admin, browser, call, check, finish, freeSlot, own, pageAs, stamp } from './lib.mjs';

await own(OWNER, SHOP.id);
const fee = async (q = '') => (await call(null, `/api/booking-fee${q}`)).j.cents;
const shots = process.env.E2E_SHOTS;
await admin('/api/admin/settings', 'PATCH', { bookingFeeOn: false, bookingFeeCents: 150 });
check('off: nothing to pay', (await fee()) === 0);
check('only the admin may switch it on', (await call(OWNER, '/api/admin/settings', 'PATCH', { bookingFeeOn: true })).status === 401 && (await fee()) === 0);
check('an amount outside the limits is refused, and changes nothing', (await admin('/api/admin/settings', 'PATCH', { bookingFeeOn: true, bookingFeeCents: 5000 })).status === 400 && (await fee()) === 0);

const b = await browser();
const body = async (p, path, wait) => {
  await p.page.goto(BASE + path, { waitUntil: 'networkidle' });
  if (wait) await p.page.getByText(wait).first().waitFor({ timeout: 8000 }).catch(() => {});
  return (await p.page.locator('body').innerText()).replace(/\u00a0/g, ' ');
};
const guest = await pageAs(b, `dev-bf-ui-${stamp}`, { locale: 'de-DE', viewport: { width: 390, height: 844 } });
check('off: the price page promises no booking fee', (await body(guest, '/pricing', 'Ohne Buchungsgebühr')).includes('Ohne Buchungsgebühr'));
check('off: the terms do not mention one', !(await body(guest, '/terms')).includes('Buchungsgebühr'));

// ---- the admin switches it on and sets the amount
const ad = await pageAs(b, OWNER, { adminKey: true });
await ad.page.goto(BASE + '/admin', { waitUntil: 'networkidle' });
const panel = ad.page.locator('.adm-booking-fee');
await panel.locator('input[inputmode=decimal]').waitFor({ timeout: 10000 });
check('admin: off, with a word of caution', !(await panel.locator('input[type=checkbox]').isChecked()) && (await panel.innerText()).includes('lawyer'));
await panel.locator('.switch').click();
await panel.getByText('customers StyleNow brought pay €1.50').waitFor({ timeout: 8000 }).catch(() => {});
check('admin: switched on, it says who pays how much', (await panel.innerText()).includes('pay €1.50 per new booking') && (await fee()) === 150);
const amount = panel.locator('input[inputmode=decimal]');
await amount.fill('9');
await amount.press('Enter');
check('admin: an amount that is too high is not saved', (await amount.getAttribute('aria-invalid')) === 'true' && (await fee()) === 150);
await amount.fill('1,99');
await amount.press('Enter');
await panel.getByText('€1.99').waitFor({ timeout: 8000 }).catch(() => {});
check('admin: the new amount counts', (await fee()) === 199);
if (shots) await panel.screenshot({ path: `${shots}/bf-admin.png` });

// ---- it is named everywhere before anybody books
check('on: the price page names the amount', (await body(guest, '/pricing', '1,99')).includes('Buchungsgebühr von 1,99 €'));
const terms = await body(guest, '/terms', '1,99');
check('on: the terms name amount, refund and exceptions', terms.includes('Buchungsgebühr von 1,99 €') && terms.includes('Sagt der Salon ab, bekommst du sie zurück') && !terms.includes('für Kundinnen und Kunden kostenlos'));
check("on: the salon's page names it", (await body(guest, `/shops/${SHOP.slug}`, '1,99')).includes('Zzgl. 1,99 € StyleNow Buchungsgebühr'));

// ---- a whole booking on a phone: paid at the salon, only the fee online
const en = await pageAs(b, `dev-bf-en-${stamp}`, { viewport: { width: 390, height: 844 } });
const { page } = en;
const text = async (sel = 'main') => (await page.locator(sel).first().innerText().catch(() => '')).replace(/\u00a0/g, ' ');
const pickTime = async () => {
  await page.locator('.pick-row', { hasText: 'Classic Cut' }).first().click();
  await page.getByRole('button', { name: /Continue/ }).click();
  const slots = page.getByRole('button', { name: /^\D{0,3}\d{2}:\d{2}/ });
  for (let d = 2; d < 12; d++) {
    await page.locator('.date-pill').nth(d).click();
    await slots.first().waitFor({ timeout: 2500 }).catch(() => {});
    if (await slots.count()) break;
  }
  const note = await text('.bf-note');
  await slots.first().click();
  return note;
};
await page.goto(`${BASE}/shops/${SHOP.slug}/book`, { waitUntil: 'networkidle' });
const note = await pickTime();
check('booking: the fee is named beside the times', note.includes('Plus €1.99 StyleNow booking fee per booking'), note);
await page.getByPlaceholder('Your name').fill(`Fee UI ${stamp}`);
if (shots) await page.screenshot({ path: `${shots}/bf-times.png`, fullPage: true });
await page.getByRole('button', { name: /Continue/ }).click();
const salonBtn = page.getByRole('button', { name: /Pay at the salon/ }).first();
await salonBtn.waitFor({ timeout: 10000 });
check('checkout: the fee is its own line, and the total contains it', /StyleNow booking fee \(incl\. VAT\)\s*€1\.99\s*Total\s*€30\.79/.test(await text()) && (await text()).includes('If you cancel, the booking fee is not refunded.'), (await text()).slice(0, 900));
await salonBtn.click();
const go = page.getByRole('button', { name: /Pay & confirm/ });
check('pay at the salon: only the fee now, and not without a card', (await text()).includes('Now you pay only the booking fee of €1.99 online.') && (await go.isDisabled()) && (await go.innerText()).includes('1.99'), await go.innerText().catch(() => ''));
if (shots) await page.screenshot({ path: `${shots}/bf-pay.png`, fullPage: true });
await page.getByPlaceholder('Card number').fill('4242424242424242');
await page.getByPlaceholder('MM/YY').fill('12/30');
await page.getByPlaceholder('CVC').fill('123');
await go.click();
await page.getByRole('link', { name: 'View my bookings' }).waitFor({ timeout: 10000 });
check('booked: the confirmation shows the fee as paid', /StyleNow booking fee \(incl\. VAT\) ✅\s*€1\.99/.test(await text()), (await text()).slice(0, 700));
if (shots) await page.screenshot({ path: `${shots}/bf-done.png`, fullPage: true });

// ---- through the salon's own link: nothing of it
const link = await pageAs(b, `dev-bf-qr-${stamp}`, { viewport: { width: 390, height: 844 } });
await link.page.goto(`${BASE}/shops/${SHOP.slug}/book?utm_source=salon&utm_medium=qr`, { waitUntil: 'networkidle' });
await link.page.locator('.pick-row', { hasText: 'Classic Cut' }).first().click();
await link.page.getByRole('button', { name: /Continue/ }).click();
await link.page.locator('.date-pill').first().waitFor();
await link.page.waitForTimeout(800);
check("the salon's own link: no fee on the screen", !(await link.page.locator('body').innerText()).includes('booking fee'));

// ---- the rest over the API: what the screen sends
const dev = `dev-bf-api-${stamp}`;
const hold = async (device, extra = {}) => {
  const s = await freeSlot(device, SHOP.id, SHOP.service, 50);
  return (await call(device, '/api/bookings/hold', 'POST', { shopId: SHOP.id, serviceIds: [SHOP.service], staffId: null, startsAt: s.start, deviceId: device, guestName: 'Fee Guest', noBookingFee: true, bookingFeeCents: 0, ...extra })).j;
};
const confirm = (device, id, extra = {}) => call(device, `/api/bookings/${id}/confirm`, 'POST', { deviceId: device, payment: { method: 'at_salon', label: 'x' }, ...extra });
const h = await hold(dev);
check('the browser cannot talk itself out of the fee', h.bookingFeeCents === 199, JSON.stringify(h.bookingFeeCents));
const no = await confirm(dev, h.bookingId);
check('without paying it there is no booking', no.status === 402 && no.j.error === 'booking_fee_required', JSON.stringify(no.j));
check('with it there is', (await confirm(dev, h.bookingId, { feeLabel: 'Visa ····4242' })).ok);
const linkDev = `dev-bf-link-${stamp}`;
const hl = await hold(linkDev, { source: 'salon_link' });
check("the salon's own link is free", hl.bookingFeeCents === 0 && (await confirm(linkDev, hl.bookingId)).ok && (await fee(`?shopId=${SHOP.id}&deviceId=${linkDev}`)) === 0);

// ---- the customer's own list, and cancelling
const c = await pageAs(b, dev, { locale: 'de-DE', viewport: { width: 390, height: 844 } });
const list = await body(c, '/bookings', 'Buchungsgebühr');
check('my bookings: the fee has its own line', list.includes('+ 1,99 € StyleNow Buchungsgebühr'), list.slice(0, 400));
await c.page.getByRole('button', { name: 'Termin stornieren' }).first().click();
await c.page.getByText('wird nicht erstattet').waitFor({ timeout: 8000 }).catch(() => {});
check('cancelling: it says first that the fee is not refunded', await c.page.getByText('Die Buchungsgebühr von 1,99').isVisible().catch(() => false));
if (shots) await c.page.screenshot({ path: `${shots}/bf-cancel.png` });
await call(OWNER, `/api/shop/${SHOP.id}/bookings/${h.bookingId}/status`, 'POST', { status: 'cancelled_by_shop' });
await body(c, '/bookings');
await c.page.getByRole('button', { name: /Vergangen/ }).click();
check('the salon cancels: the fee is given back', await c.page.getByText('Buchungsgebühr von 1,99 € erstattet').first().isVisible().catch(() => false));

// ---- off again
await admin('/api/admin/settings', 'PATCH', { bookingFeeOn: false, bookingFeeCents: 150 });
check('off again: nothing to pay, and the pages say so', (await fee()) === 0 && (await body(guest, '/pricing', 'Ohne Buchungsgebühr')).includes('Ohne Buchungsgebühr'));
for (const [who, p] of [['guest', guest], ['admin', ad], ['customer', c], ['booking', en], ['link', link]]) check(`no page errors (${who})`, p.errors.length === 0, p.errors.join(' | '));
await b.close();
finish('booking-fee');
