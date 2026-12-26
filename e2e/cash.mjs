// Cash functions of German salons: off by default, refused by the server, gone from the screens —
// and back again when the platform owner switches them on.
import { BASE, OWNER, SHOP, admin, book, browser, call, check, finish, inDays, own, pageAs, stamp, today } from './lib.mjs';

const guest = `dev-e2e-cash-${stamp}`;
await own(OWNER, SHOP.id);
const cash = (method, body, q = '') => call(OWNER, `/api/shop/${SHOP.id}/cash${q}`, method, body);
const entry = { iso: today(), kind: 'float', amountCents: 1000 };
const settings = async (germanCash) => (await admin('/api/admin/settings', 'PATCH', { germanCash })).j.settings;

const before = (await admin('/api/admin/settings')).j.settings;
check('only the admin may switch it', (await call(OWNER, '/api/admin/settings', 'PATCH', { germanCash: true })).status === 401);
const off = await settings(false);
check('switched off; the other switches are untouched', off?.germanCash === false && off.ownCustomersFree === before.ownCustomersFree && off.requireApproval === before.requireApproval, JSON.stringify(off));

const r1 = await cash('POST', entry);
check('off: cash book refuses entries', r1.status === 409 && r1.j.error === 'cash_off', JSON.stringify(r1.j));
const r2 = await call(OWNER, `/api/shop/${SHOP.id}/giftcards`, 'PUT', { amountCents: 5000 });
check('off: no gift card at the counter', !r2.ok && r2.j.error === 'cash_off', JSON.stringify(r2.j));
const r3 = await call(guest, `/api/shop/${SHOP.id}/giftcards`, 'POST', { deviceId: guest, amountCents: 50000 });
check('off: no gift card without a payment', !r3.ok && !r3.j.card, JSON.stringify(r3.j));
const r4 = await call(guest, `/api/shop/${SHOP.id}/giftcards`, 'POST', { deviceId: guest, amountCents: 5000, payment: { method: 'card', label: 'Visa ····4242' } });
check('off: a gift card paid online still works', Boolean(r4.j.card?.code), JSON.stringify(r4.j));

const offer = (await call(OWNER, `/api/shop/${SHOP.id}/packages`, 'PATCH', { offer: { serviceId: SHOP.service, count: 5, priceCents: 10000 } })).j.offer;
const buyCard = () => call(guest, `/api/shop/${SHOP.id}/packages`, 'POST', { offerId: offer?.id, deviceId: guest, payment: { method: 'at_salon', label: 'x' } });
const r7 = await buyCard();
check('off: a prepaid card cannot be bought "at the salon"', Boolean(offer?.id) && !r7.ok && r7.j.error === 'cash_off', JSON.stringify(r7.j));

const visit = await book(guest, SHOP.id, SHOP.service, { guestName: `Cash ${stamp}` }, 40);
const visitDay = inDays(visit.day);
const z0 = (await call(OWNER, `/api/shop/${SHOP.id}/revenue?close=${visitDay}`)).j; // other suites may have visits on this day
const done = await call(OWNER, `/api/shop/${SHOP.id}/bookings/${visit.id}/status`, 'POST', { status: 'completed', settledBy: 'cash' });
check('off: the visit still completes', done.ok && done.j.status === 'completed', JSON.stringify(done.j));
const mine = (await call(guest, `/api/me/bookings?deviceId=${guest}`)).j.bookings?.find((x) => x.id === visit.id);
check('off: a visit paid at the salon is completed but not marked as paid', mine?.status === 'completed' && mine.paidCents === 0, JSON.stringify({ s: mine?.status, p: mine?.paidCents }));
const z = (await call(OWNER, `/api/shop/${SHOP.id}/revenue?close=${visitDay}`)).j;
check('off: the daily summary puts it in the salon’s own till', z.ownTillCents - z0.ownTillCents === mine?.totalCents && z.byMethod?.length === z0.byMethod?.length && z.completedCount === z0.completedCount + 1, JSON.stringify([z0, z]));

const b = await browser();
const { page, errors } = await pageAs(b, OWNER);
const revenue = async () => {
  await page.goto(BASE + '/dashboard/revenue', { waitUntil: 'networkidle' });
  const picker = page.locator('select').first();
  await picker.selectOption(SHOP.id, { timeout: 3000 }).catch(() => {}); // only there with more than one business
  await page.getByRole('heading', { name: /Daily summary/ }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  return page.locator('main').innerText();
};
const shopPage = async () => {
  await page.goto(`${BASE}/shops/${SHOP.slug}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  return page.locator('main').innerText();
};
const t1 = await revenue();
check('off: cash book and counter sale are gone, the note explains it', !t1.includes('Cash book') && !t1.includes('Sell a gift card at the counter') && t1.includes('belong in your salon’s own till'));
check('off: the business page does not offer the prepaid card', !(await shopPage()).includes('5× '));
await page.goto(BASE + '/dashboard/shop', { waitUntil: 'networkidle' });
check('off: the owner sees why', await page.getByText('Not on sale right now').first().waitFor({ timeout: 8000 }).then(() => true, () => false));

const on = await settings(true);
check('switched on again', on?.germanCash === true);
const r5 = await cash('POST', entry);
check('on: cash book takes entries', r5.status === 201, JSON.stringify(r5.j));
const t2 = await revenue();
check('on: cash book and counter sale are back', t2.includes('Cash book') && t2.includes('Sell a gift card at the counter') && !t2.includes('belong in your salon’s own till'));

check('on: the business page offers the prepaid card again', (await shopPage()).includes('5× '));
const r8 = await buyCard();
check('on: it can be bought', r8.status === 201, JSON.stringify(r8.j));

await settings(false);
const r6 = await cash('DELETE', undefined, `?iso=${today()}&entryId=${r5.j.entry?.id}`);
check('off again: old entries cannot be deleted', r6.status === 409 && r6.j.error === 'cash_off', JSON.stringify(r6.j));
check('…and are still readable', ((await cash('GET', undefined, `?iso=${today()}`)).j.entries ?? []).some((e) => e.id === r5.j.entry?.id));
check('no page errors', errors.length === 0, errors.join(' | '));
await call(OWNER, `/api/shop/${SHOP.id}/packages?offerId=${offer?.id}`, 'DELETE');
await settings(before?.germanCash === true);
await b.close();
finish('cash');
