// Free for businesses by default; then the commission rules once it is switched on, end to end over the
// real API: 30 days' notice, six free months, "your customers stay yours", the platform switch, the ledger.
import { SHOP, SHOP2, OWNER, admin, book, call, check, complete, finish, freeSlot, inDays, own, stamp, today, browser, pageAs, BASE } from './lib.mjs';

const anna = `dev-e2e-anna-${stamp}`, ben = `dev-e2e-ben-${stamp}`, dora = `dev-e2e-dora-${stamp}`;
await own(OWNER, SHOP.id);
await own(OWNER, SHOP2.id);
const s0 = await admin('/api/admin/settings', 'PATCH', { ownCustomersFree: true, requireApproval: false });
check('admin: rule is on', s0.j.settings?.ownCustomersFree === true, JSON.stringify(s0.j));
check('settings need the admin key', (await call(null, '/api/admin/settings', 'PATCH', { ownCustomersFree: false })).status === 401);

// StyleNow is free for businesses until the platform owner switches a commission on.
const f0 = await admin('/api/admin/settings', 'PATCH', { commission: false });
check('no commission by default', s0.j.settings?.commissionFrom === null && f0.j.settings?.commissionFrom === null, JSON.stringify(s0.j));
check('only the admin may switch it on', (await call(OWNER, '/api/admin/settings', 'PATCH', { commission: true })).status === 401);
const free1 = await book(`dev-e2e-free-${stamp}`, SHOP.id, SHOP.service, {}, 33);
const on = await admin('/api/admin/settings', 'PATCH', { commission: true });
check('switched on: it starts 30 days later; the other switches are untouched', on.j.settings?.commissionFrom === inDays(30) && on.j.settings.ownCustomersFree === true, JSON.stringify(on.j));
const soon = await book(`dev-e2e-soon-${stamp}`, SHOP.id, SHOP.service, {}, 2);

// Anna first comes through the business's own link, then rebooks inside the app.
const a1 = await book(anna, SHOP.id, SHOP.service, { source: 'salon_link' }, free1.day + 1);
const a2 = await book(anna, SHOP.id, SHOP.service, {}, a1.day + 1);
// Ben finds the business on StyleNow.
const b1 = await book(ben, SHOP.id, SHOP.service, {}, a2.day + 1);
// Anna also finds a second business on StyleNow.
const a3 = await book(anna, SHOP2.id, SHOP2.service, {}, 32, { method: 'card', label: 'Visa ····4242' }); // this business takes a deposit
// The business types in a walk-in with a phone number; the same person later books in the app.
const w = await freeSlot(OWNER, SHOP.id, SHOP.service, b1.day + 1);
const walk = await call(OWNER, `/api/shop/${SHOP.id}/bookings`, 'POST', { serviceIds: [SHOP.service], staffId: null, startsAt: w.start, guestName: 'Dora Walk-in', phone: `+49 170 ${String(stamp).slice(-7)}` });
check('business enters a walk-in', walk.status === 201, JSON.stringify(walk.j));
const d2 = await book(dora, SHOP.id, SHOP.service, { guestPhone: `0170 ${String(stamp).slice(-7)}` }, w.day + 1);

for (const [shop, id] of [[SHOP.id, free1.id], [SHOP.id, soon.id], [SHOP.id, a1.id], [SHOP.id, a2.id], [SHOP.id, b1.id], [SHOP2.id, a3.id], [SHOP.id, walk.j.id], [SHOP.id, d2.id]]) {
  const r = await complete(OWNER, shop, id);
  if (!r.ok) check(`complete ${id}`, false, JSON.stringify(r.j));
}
const ledger = async (shop) => (await call(OWNER, `/api/shop/${shop}/reports?view=ledger&from=${today()}&to=${inDays(120)}`)).j.data ?? [];
const rows1 = await ledger(SHOP.id);
const rows2 = await ledger(SHOP2.id);
const mine = async (device) => (await call(device, `/api/me/bookings?deviceId=${device}`)).j.bookings ?? [];
const refs = new Map();
for (const dev of [anna, ben, dora, `dev-e2e-free-${stamp}`, `dev-e2e-soon-${stamp}`]) for (const b of await mine(dev)) refs.set(b.id, b.reference);
const row = (rows, id) => rows.find((r) => r.reference === refs.get(id));

const freeRow = row(rows1, free1.id), soonRow = row(rows1, soon.id);
check('booked while free: stays free after the switch', freeRow?.origin === 'stylenow' && freeRow.commissionCents === 0, JSON.stringify(freeRow));
check('a visit inside the 30 days is free too', soonRow?.origin === 'stylenow' && soonRow.commissionCents === 0, JSON.stringify(soonRow));
check('link booking: own customer, no commission', row(rows1, a1.id)?.origin === 'own' && row(rows1, a1.id)?.commissionCents === 0, JSON.stringify(row(rows1, a1.id)));
check('same customer rebooks in the app: still own, no commission', row(rows1, a2.id)?.origin === 'own' && row(rows1, a2.id)?.commissionCents === 0, JSON.stringify(row(rows1, a2.id)));
const benRow = row(rows1, b1.id);
check('customer StyleNow brought: 12 % after the free months', benRow?.origin === 'stylenow' && benRow.commissionCents === Math.round(benRow.grossCents * 0.12), JSON.stringify(benRow));
check('own customer of one business is a StyleNow customer at another', row(rows2, a3.id)?.origin === 'stylenow' && row(rows2, a3.id)?.commissionCents > 0, JSON.stringify(row(rows2, a3.id)));
const walkRow = rows1.find((r) => r.reference === walk.j.reference);
check('walk-in entered by the business: no commission', walkRow?.origin === 'own' && walkRow.commissionCents === 0, JSON.stringify(walkRow));
check('walk-in later books in the app (same phone): still own', row(rows1, d2.id)?.origin === 'own' && row(rows1, d2.id)?.commissionCents === 0, JSON.stringify(row(rows1, d2.id)));

// The platform owner switches the rule off: only the link itself stays free.
await admin('/api/admin/settings', 'PATCH', { ownCustomersFree: false });
const a4 = await book(anna, SHOP.id, SHOP.service, {}, d2.day + 1);
const a5 = await book(anna, SHOP.id, SHOP.service, { source: 'salon_link' }, a4.day + 1);
await complete(OWNER, SHOP.id, a4.id);
await complete(OWNER, SHOP.id, a5.id);
for (const b of await mine(anna)) refs.set(b.id, b.reference);
const rows3 = await ledger(SHOP.id);
check('rule off: in-app rebooking pays commission', row(rows3, a4.id)?.origin === 'stylenow' && row(rows3, a4.id)?.commissionCents > 0, JSON.stringify(row(rows3, a4.id)));
check('rule off: the link is still free', row(rows3, a5.id)?.origin === 'own' && row(rows3, a5.id)?.commissionCents === 0);
check('rule off: earlier bookings keep what was agreed', row(rows3, a2.id)?.origin === 'own');
const back = await admin('/api/admin/settings', 'PATCH', { ownCustomersFree: true });
check('rule back on; approval switch untouched', back.j.settings?.ownCustomersFree === true && back.j.settings?.requireApproval === false);

// Cancel a StyleNow booking and type the guest in again yourself: still a StyleNow booking.
{
  const eva = `dev-e2e-eva-${stamp}`, tel = `176 ${String(stamp).slice(-7)}`;
  const e1 = await book(eva, SHOP.id, SHOP.service, { guestName: 'Eva Umgehung', guestPhone: `0${tel}` }, a5.day + 1);
  await call(OWNER, `/api/shop/${SHOP.id}/bookings/${e1.id}/status`, 'POST', { status: 'cancelled_by_shop' });
  const enter = async (guestName, phone) => {
    const at = await freeSlot(OWNER, SHOP.id, SHOP.service, e1.day);
    const r = await call(OWNER, `/api/shop/${SHOP.id}/bookings`, 'POST', { serviceIds: [SHOP.service], staffId: null, startsAt: at.start, guestName, phone });
    await complete(OWNER, SHOP.id, r.j.id);
    return r.j.reference;
  };
  const again = await enter('Eva U.', `+49 ${tel}`);
  const twice = await enter('Eva U.', `+49 ${tel}`);
  const someone = await enter('Zoe Neu', `+49 177 ${String(stamp).slice(-7)}`);
  const rows = await ledger(SHOP.id);
  const by = (ref) => rows.find((r) => r.reference === ref);
  check('cancelled and re-entered by the business: commission stays', by(again)?.origin === 'stylenow' && by(again).commissionCents === Math.round(by(again).grossCents * 0.12), JSON.stringify(by(again)));
  check('…once per cancelled booking, not for ever', by(twice)?.commissionCents === 0, JSON.stringify(by(twice)));
  check('…and a new walk-in stays free', by(someone)?.commissionCents === 0, JSON.stringify(by(someone)));
  const adminRow = ((await admin(`/api/admin/shops?from=${today()}&to=${inDays(120)}`)).j.rows ?? []).find((r) => r.shopId === SHOP.id);
  check('the platform owner sees bookings the business called off', adminRow?.cancelledByShop >= 1, JSON.stringify(adminRow?.cancelledByShop));
}

// Moving an appointment must not change what it costs: this business's free months ended on
// 2026-09-01, so the front desk tries to move a StyleNow booking back into August.
const carl = `dev-e2e-carl-${stamp}`;
const c1 = await book(carl, SHOP.id, SHOP.service, {}, a5.day + 1);
let moved = null;
for (const hour of ['08', '09', '10', '11', '12', '13']) {
  const r = await call(OWNER, `/api/shop/${SHOP.id}/bookings/${c1.id}/reschedule`, 'POST', { startsAt: Date.parse(`2026-08-20T${hour}:00:00Z`), staffId: null });
  if (r.ok) {
    moved = hour;
    break;
  }
}
await complete(OWNER, SHOP.id, c1.id);
for (const b of await mine(carl)) refs.set(b.id, b.reference);
const wide = (await call(OWNER, `/api/shop/${SHOP.id}/reports?view=ledger&from=2026-08-01&to=${inDays(120)}`)).j.data ?? [];
const carlRow = wide.find((r) => r.reference === refs.get(c1.id));
check(`moving a booking into the free months does not remove the commission (${moved ? 'moved to 20 Aug ' + moved + ':00Z' : 'move refused'})`, carlRow?.origin === 'stylenow' && carlRow.commissionCents === Math.round(carlRow.grossCents * 0.12), JSON.stringify(carlRow));

// Free period: a brand-new business is commission-free for six months.
const g = await admin('/api/admin/shops?from=' + today() + '&to=' + today());
const sixMonths = (isoDay) => {
  const [y, m, d] = isoDay.split('-').map(Number);
  const t = m - 1 + 6;
  const ny = y + Math.floor(t / 12), nm = (t % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, new Date(Date.UTC(ny, nm, 0)).getUTCDate())).padStart(2, '0')}`;
};
const fresh = (g.j.rows ?? []).filter((r) => r.registered && r.liveSince && !r.bonusMonths);
const plain = fresh.find((r) => r.freeUntil === sixMonths(r.liveSince));
check('registered businesses: free until six months after going live', fresh.length === 0 || Boolean(plain) || fresh.every((r) => r.freeUntil >= sixMonths(r.liveSince)), JSON.stringify(fresh.slice(0, 2).map((r) => [r.liveSince, r.freeUntil])));

// UI: the switch in the admin, the promise in the business's payout settings, the value calculator.
const b = await browser();
const ad = await pageAs(b, OWNER, { adminKey: true });
await ad.page.goto(BASE + '/admin', { waitUntil: 'networkidle' });
await ad.page.waitForTimeout(1500);
check('admin shows the "Own customers stay free" switch', await ad.page.getByText('Own customers stay free').isVisible().catch(() => false));
const sw = ad.page.locator('label.adm-own input[type=checkbox]');
check('…and it is on', await sw.isChecked().catch(() => false));
const comm = ad.page.locator('label.adm-commission');
check('admin shows when the commission starts', (await comm.locator('input').isChecked()) && /12 % from/.test(await comm.innerText()), await comm.innerText().catch(() => ''));
await comm.locator('.switch').click();
await ad.page.waitForTimeout(1200);
check('…and the owner can make StyleNow free again', !(await comm.locator('input').isChecked()) && /free for businesses/.test(await comm.innerText()) && (await admin('/api/admin/settings')).j.settings?.commissionFrom === null, await comm.innerText().catch(() => ''));
await ad.page.goto(BASE + '/admin/growth', { waitUntil: 'networkidle' });
await ad.page.waitForTimeout(1200);
const freeInput = ad.page.locator('label', { hasText: 'Commission-free months' }).locator('input');
check('value calculator starts with 6 free months', (await freeInput.inputValue().catch(() => '')) === '6');
const before = await ad.page.locator('.gw-value').innerText().catch(() => '');
await freeInput.fill('12');
await ad.page.waitForTimeout(300);
const after = await ad.page.locator('.gw-value').innerText().catch(() => '');
check('…and a longer free period lowers the value', before && after && before !== after, `${before} → ${after}`);
check('no page errors (admin)', ad.errors.length === 0, ad.errors.join(' | '));
const pp = await pageAs(b, `dev-e2e-partner-${stamp}`);
await pp.page.goto(BASE + '/partner', { waitUntil: 'networkidle' });
const pitch = await pp.page.locator('body').innerText();
check('partner page says free, and promises no months or rate', pitch.includes('no monthly fee, no commission') && !/first \d+ months|12 %/.test(pitch));
check('no page errors (partner)', pp.errors.length === 0, pp.errors.join(' | '));
await b.close();
finish('money');
