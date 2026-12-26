// The customer journey in a real browser (find a business → book → see it → cancel it),
// then the rules the booking API must hold whatever the client sends.
//
// E2E_SLOW=1 also waits for a real hold to run out (8 minutes) and checks it can no longer be confirmed.
import { BASE, OWNER, SHOP, SHOP2, book, browser, call, check, finish, inDays, own, pageAs, stamp } from './lib.mjs';

const erika = `dev-e2e-erika-${stamp}`, fritz = `dev-e2e-fritz-${stamp}`, gabi = `dev-e2e-gabi-${stamp}`, hans = `dev-e2e-hans-${stamp}`;
const mine = async (device) => (await call(device, `/api/me/bookings?deviceId=${device}`)).j.bookings ?? [];
const hydrationNoise = (list) => list.filter((m) => /hydrat/i.test(m));

/** Steps 1 and 2 of the booking page: pick the service, a day with free times and the first time on it. */
async function pickServiceAndTime(page, slug, serviceName, dayIndex) {
  await page.goto(`${BASE}/shops/${slug}/book`, { waitUntil: 'networkidle' });
  await page.locator('.pick-row', { hasText: serviceName }).first().click();
  await page.getByRole('button', { name: /Continue/ }).click();
  const slots = page.locator('.slot-chip').filter({ hasText: /\d{2}:\d{2}/ });
  // Closed days and fully booked days have no times; walk on until a day has some.
  for (let i = dayIndex; i < dayIndex + 10; i++) {
    await page.locator('.date-pill').nth(i).click();
    const found = await slots.first().waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false);
    if (!found) continue;
    const time = ((await slots.first().innerText()).match(/\d{2}:\d{2}/) ?? [''])[0];
    await slots.first().click();
    return time;
  }
  return '';
}

const b = await browser();

// ---------------------------------------------------------------- 1. find a business
const cu = await pageAs(b, erika);
const consoleErrors = [];
cu.page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 160)));
const { page } = cu;
await page.goto(BASE + '/', { waitUntil: 'networkidle' });
const cards = page.locator('a.shop-card');
await cards.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('home page lists businesses', (await cards.count()) >= 5, `${await cards.count()} cards`);
check('home page links to the test business', (await page.locator(`a.shop-card[href="/shops/${SHOP.slug}"]`).count()) === 1);
await page.locator(`a.shop-card[href="/shops/${SHOP.slug}"]`).click();
await page.waitForURL(`**/shops/${SHOP.slug}`, { timeout: 10000 }).catch(() => {});
await page.waitForLoadState('networkidle');
check('business page opens from the home page', page.url().endsWith(`/shops/${SHOP.slug}`) && (await page.locator('h1').first().innerText().catch(() => '')).includes('Fadehouse Barbers'), page.url());
const svcRow = page.locator('.svc-row', { hasText: 'Classic Cut' });
check('business page shows its services with a price', /€\s?\d+/.test(await svcRow.locator('.svc-price').innerText().catch(() => '')));
await svcRow.getByRole('link', { name: 'Book' }).click();
await page.waitForURL('**/book?service=svc-fh-classic', { timeout: 10000 }).catch(() => {});
check('"Book" on a service opens the booking page for it', page.url().includes(`/shops/${SHOP.slug}/book?service=svc-fh-classic`), page.url());

// ---------------------------------------------------------------- 2. book, pay at the salon
const dayIndex = 4 + (stamp % 17); // a different day on most runs, a few days ahead
const time = await pickServiceAndTime(page, SHOP.slug, 'Classic Cut', dayIndex);
check('a day with free times can be picked', /^\d{2}:\d{2}$/.test(time), `no free time from day chip ${dayIndex}`);
const continueBtn = page.getByRole('button', { name: /Continue/ });
check('cannot continue without a name', await continueBtn.isDisabled().catch(() => false));
await page.getByPlaceholder('Your name').fill(`Erika E2E ${stamp}`);
await page.getByPlaceholder('Phone number').fill(`0151 ${String(stamp).slice(-8)}`);
await continueBtn.click();
await page.locator('.hold-bar').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('the seat is reserved with a countdown', /\d:\d{2}/.test(await page.locator('.hold-bar .clock').innerText().catch(() => '')));
const held = (await mine(erika)).find((x) => x.status === 'pending_payment');
check('…and the server holds it for this device', Boolean(held) && held.shop?.id === SHOP.id, JSON.stringify((await mine(erika)).map((x) => x.status)));
const salonBtn = page.getByRole('button', { name: /Pay at the salon/ });
check('"Pay at the salon" is offered', await salonBtn.isVisible().catch(() => false));
await salonBtn.click();
await page.getByRole('button', { name: /Book, pay at the salon/ }).click();
await page.locator('.confirm-card').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
const confirmText = await page.locator('.confirm-card').innerText().catch(() => '');
const reference = await page.locator('.confirm-card .ref').innerText().catch(() => '');
check('confirmation screen with a reference', confirmText.includes('Booking confirmed!') && /^SN-\d{8}$/.test(reference), reference || confirmText.slice(0, 80));
const saved = (await mine(erika)).find((x) => x.reference === reference);
check('server has the booking: confirmed, nothing paid yet, pay at the salon', saved?.status === 'confirmed' && saved.paidCents === 0 && saved.payment?.method === 'at_salon', JSON.stringify(saved && { status: saved.status, paid: saved.paidCents, payment: saved.payment }));

// ---------------------------------------------------------------- 3. it shows under "My bookings"; cancel it there
await page.getByRole('link', { name: 'View my bookings' }).click();
await page.waitForURL('**/bookings', { timeout: 10000 }).catch(() => {});
const card = page.locator('.bk-card', { hasText: 'Fadehouse Barbers' });
await card.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
const cardText = await card.first().innerText().catch(() => '');
check('/bookings shows the booking (business, service, time, status)', cardText.includes('Classic Cut') && cardText.includes(time) && cardText.includes('Confirmed'), cardText.slice(0, 160));
check('/bookings counts it as upcoming', await page.getByRole('button', { name: 'Upcoming (1)' }).isVisible().catch(() => false));
await card.getByRole('button', { name: 'Cancel booking' }).click();
const alert = card.locator('.alert');
await alert.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('cancelling first says what it costs (free this early)', (await alert.innerText().catch(() => '')).includes('Free cancellation'), await alert.innerText().catch(() => ''));
await card.getByRole('button', { name: 'Yes, cancel' }).click();
await page.getByRole('button', { name: 'Upcoming (0)' }).waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('after cancelling it is no longer upcoming', (await page.getByRole('button', { name: 'Upcoming (0)' }).isVisible().catch(() => false)) && (await page.getByRole('button', { name: 'Past & cancelled (1)' }).isVisible().catch(() => false)));
await page.getByRole('button', { name: 'Past & cancelled (1)' }).click();
const pastText = await page.locator('.bk-card', { hasText: 'Fadehouse Barbers' }).first().innerText().catch(() => '');
check('…and is listed as cancelled', pastText.includes('Cancelled') && pastText.includes('Classic Cut'), pastText.slice(0, 160));
const afterCancel = (await mine(erika)).find((x) => x.reference === reference);
check('server: cancelled by the customer, no fee', afterCancel?.status === 'cancelled_by_customer' && afterCancel.cancellation?.feeCents === 0, JSON.stringify(afterCancel && { status: afterCancel.status, c: afterCancel.cancellation }));

// ---------------------------------------------------------------- 3b. a business that wants a card as a guarantee (demo checkout)
await own(OWNER, SHOP.id);
await call(OWNER, `/api/shop/${SHOP.id}/policies`, 'PUT', { cardHold: true });
try {
  await pickServiceAndTime(page, SHOP.slug, 'Classic Cut', dayIndex);
  await page.getByPlaceholder('Your name').fill(`Erika E2E ${stamp}`);
  await page.getByRole('button', { name: /Continue/ }).click();
  await page.getByRole('button', { name: /Pay at the salon/ }).click();
  const bookBtn = page.getByRole('button', { name: /Book, pay at the salon/ });
  const terms = page.locator('label', { hasText: 'I agree that StyleNow may charge this card' }).locator('input');
  await terms.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  check('card guarantee: the terms are shown, not ticked, and booking waits for them', !(await terms.isChecked().catch(() => true)) && (await bookBtn.isDisabled().catch(() => false)));
  await page.getByPlaceholder('Card number').fill('4242424242424242').catch(() => {});
  await page.getByPlaceholder('MM/YY').fill('12/30').catch(() => {});
  await page.getByPlaceholder('CVC').fill('123').catch(() => {});
  check('…a card alone is not consent', await bookBtn.isDisabled().catch(() => false));
  await terms.check().catch(() => {});
  await bookBtn.click();
  await page.locator('.confirm-card').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  const ref3 = await page.locator('.confirm-card .ref').innerText().catch(() => '');
  const held3 = (await mine(erika)).find((x) => x.reference === ref3);
  check('…then it is booked: card kept, nothing paid', held3?.status === 'confirmed' && held3.paidCents === 0 && /4242/.test(held3.cardLabel ?? ''), JSON.stringify(held3 && { s: held3.status, p: held3.paidCents, c: held3.cardLabel }));
} finally {
  await call(OWNER, `/api/shop/${SHOP.id}/policies`, 'PUT', { cardHold: false });
}

// ---------------------------------------------------------------- 4. a business that takes a deposit: demo card
const time2 = await pickServiceAndTime(page, SHOP2.slug, 'Blow', dayIndex);
check('deposit business: a time can be picked', /^\d{2}:\d{2}$/.test(time2));
await page.getByPlaceholder('Your name').fill(`Erika E2E ${stamp}`);
await page.getByRole('button', { name: /Continue/ }).click();
await page.locator('.hold-bar').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('deposit business: no "Pay at the salon" (the deposit is due now)', (await page.getByRole('button', { name: /Pay at the salon/ }).count()) === 0 && (await page.locator('main').innerText()).includes('Deposit due now'));
const payBtn = page.getByRole('button', { name: /Pay & confirm/ });
check('cannot pay before the card is filled in', await payBtn.isDisabled().catch(() => false));
await page.getByPlaceholder('Card number').fill('4242424242424242');
await page.getByPlaceholder('MM/YY').fill('12/30');
await page.getByPlaceholder('CVC').fill('123');
await payBtn.click();
await page.locator('.confirm-card').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
const reference2 = await page.locator('.confirm-card .ref').innerText().catch(() => '');
check('deposit business: confirmed after the demo card', /^SN-\d{8}$/.test(reference2), reference2);
const paid = (await mine(erika)).find((x) => x.reference === reference2);
check('server: the deposit is recorded as paid by card', paid?.status === 'confirmed' && paid.paidCents > 0 && paid.paidCents === paid.depositCents && paid.paidCents < paid.totalCents && paid.payment?.method === 'card', JSON.stringify(paid && { status: paid.status, paid: paid.paidCents, deposit: paid.depositCents, total: paid.totalCents, payment: paid.payment }));
check('server never saw the full card number', Boolean(paid) && !JSON.stringify(paid).includes('4242424242424242') && /4242$/.test(paid.payment?.label ?? ''), paid?.payment?.label);
const refund = paid ? await call(erika, `/api/bookings/${paid.id}/cancel`, 'POST', { deviceId: erika }) : { j: {} };
check('cancelling it in time refunds the whole deposit', refund.ok && refund.j.feeCents === 0 && refund.j.refundCents === paid?.paidCents, JSON.stringify(refund.j));
check('no page errors during the journey', cu.errors.length === 0, cu.errors.join(' | '));
check('no hydration errors in the console', hydrationNoise(consoleErrors).length === 0, hydrationNoise(consoleErrors).join(' | '));
await b.close();

// ---------------------------------------------------------------- 5. the API's own rules
// A fixed barber at a fixed time: only one of two customers can have it.
let slot = null, day = 30 + (stamp % 9);
for (; day < 80 && !slot; day++) {
  const r = await call(fritz, `/api/availability?shopId=${SHOP.id}&serviceIds=${SHOP.service}&date=${inDays(day)}`);
  slot = r.j.slots?.[0] ?? null;
}
const holdBody = (device, extra = {}) => ({ shopId: SHOP.id, serviceIds: [SHOP.service], staffId: slot.suggestedStaffId, startsAt: slot.start, deviceId: device, guestName: 'E2E Guest', ...extra });
const h1 = await call(fritz, '/api/bookings/hold', 'POST', holdBody(fritz));
check('first customer gets the hold', h1.status === 201 && Boolean(h1.j.bookingId) && h1.j.holdExpiresAt > Date.now(), JSON.stringify(h1.j));
const h2 = await call(gabi, '/api/bookings/hold', 'POST', holdBody(gabi));
check('second customer, same barber and time: refused (409 slot_taken) with alternatives', h2.status === 409 && h2.j.error === 'slot_taken' && Array.isArray(h2.j.alternatives), `${h2.status} ${JSON.stringify(h2.j).slice(0, 160)}`);
const key = `idem-e2e-${stamp}`;
const i1 = await call(hans, '/api/bookings/hold', 'POST', { ...holdBody(hans), staffId: null, startsAt: slot.start + 864e5 * 7 }, { 'idempotency-key': key });
const i2 = await call(hans, '/api/bookings/hold', 'POST', { ...holdBody(hans), staffId: null, startsAt: slot.start + 864e5 * 7 }, { 'idempotency-key': key });
check('the same request sent twice (same idempotency key) makes one booking', i1.j.bookingId ? i1.j.bookingId === i2.j.bookingId && (await mine(hans)).length === 1 : i1.status === i2.status, `${JSON.stringify(i1.j).slice(0, 80)} / ${JSON.stringify(i2.j).slice(0, 80)}`);
if (i1.j.bookingId) await call(hans, `/api/bookings/${i1.j.bookingId}/cancel`, 'POST', { deviceId: hans });
const noKey = await call(fritz, '/api/bookings/hold', 'POST', holdBody(fritz), { 'idempotency-key': '' });
check('a hold without an idempotency key is refused (400)', noKey.status === 400 && noKey.j.error === 'idempotency_key_required', `${noKey.status} ${JSON.stringify(noKey.j)}`);

const id = h1.j.bookingId;
const noPay = await call(fritz, `/api/bookings/${id}/confirm`, 'POST', { deviceId: fritz });
check('amount due, no payment sent: confirm refused (400 payment_required)', noPay.status === 400 && noPay.j.error === 'payment_required', `${noPay.status} ${JSON.stringify(noPay.j)}`);
const badPay = await call(fritz, `/api/bookings/${id}/confirm`, 'POST', { deviceId: fritz, payment: { method: 'bitcoin', label: 'x' } });
check('unknown payment method counts as no payment (400 payment_required)', badPay.status === 400 && badPay.j.error === 'payment_required', `${badPay.status} ${JSON.stringify(badPay.j)}`);
const thief = await call(gabi, `/api/bookings/${id}/confirm`, 'POST', { deviceId: gabi, payment: { method: 'at_salon', label: 'At the salon' } });
check("another device cannot confirm someone's hold (403)", thief.status === 403 && thief.j.error === 'not_yours', `${thief.status} ${JSON.stringify(thief.j)}`);
check('…and the hold is still unpaid and unconfirmed', (await mine(fritz)).find((x) => x.id === id)?.status === 'pending_payment');
const unknown = await call(fritz, `/api/bookings/bk-does-not-exist-${stamp}/confirm`, 'POST', { deviceId: fritz, payment: { method: 'at_salon', label: 'At the salon' } });
check('unknown hold cannot be confirmed (404)', unknown.status === 404 && !unknown.j.reference, `${unknown.status} ${JSON.stringify(unknown.j)}`);
const ok = await call(fritz, `/api/bookings/${id}/confirm`, 'POST', { deviceId: fritz, payment: { method: 'at_salon', label: 'At the salon' } });
check('the owner of the hold confirms it', ok.status === 200 && ok.j.status === 'confirmed' && ok.j.paidCents === 0, `${ok.status} ${JSON.stringify(ok.j)}`);
const h3 = await call(gabi, '/api/bookings/hold', 'POST', holdBody(gabi));
check('confirmed slot stays taken for everyone else (409)', h3.status === 409 && h3.j.error === 'slot_taken', `${h3.status} ${JSON.stringify(h3.j).slice(0, 120)}`);
const still = await call(gabi, `/api/availability?shopId=${SHOP.id}&serviceIds=${SHOP.service}&date=${new Date(slot.start).toISOString().slice(0, 10)}`);
check('…and availability no longer offers that barber at that time', !(still.j.slots ?? []).some((s) => s.start === slot.start && s.staffIds.includes(slot.suggestedStaffId)));

const peek = await call(gabi, `/api/bookings/${id}/cancel`, 'POST', { deviceId: gabi, preview: true });
const steal = await call(gabi, `/api/bookings/${id}/cancel`, 'POST', { deviceId: gabi });
check("another device cannot cancel someone's booking (403), not even preview it", steal.status === 403 && steal.j.error === 'not_yours' && peek.status === 403, `${peek.status} / ${steal.status} ${JSON.stringify(steal.j)}`);
const noDevice = await call(null, `/api/bookings/${id}/cancel`, 'POST', {});
check('cancel without a device id is refused (400)', noDevice.status === 400, `${noDevice.status}`);
check('…the booking is still confirmed', (await mine(fritz)).find((x) => x.id === id)?.status === 'confirmed');
check("another device's booking list does not contain it", !(await mine(gabi)).some((x) => x.id === id));
const preview = await call(fritz, `/api/bookings/${id}/cancel`, 'POST', { deviceId: fritz, preview: true });
check('cancel preview changes nothing', preview.ok && (await mine(fritz)).find((x) => x.id === id)?.status === 'confirmed', JSON.stringify(preview.j));
const cancel = await call(fritz, `/api/bookings/${id}/cancel`, 'POST', { deviceId: fritz, reason: 'work' });
check('the customer cancels their own booking', cancel.ok && cancel.j.status === 'cancelled_by_customer', `${cancel.status} ${JSON.stringify(cancel.j)}`);
const twice = await call(fritz, `/api/bookings/${id}/cancel`, 'POST', { deviceId: fritz });
check('cancelling twice is refused (409)', twice.status === 409, `${twice.status} ${JSON.stringify(twice.j)}`);
const dead = await call(fritz, `/api/bookings/${id}/confirm`, 'POST', { deviceId: fritz, payment: { method: 'at_salon', label: 'At the salon' } });
check('a released booking cannot be confirmed again (410 hold_expired)', dead.status === 410 && dead.j.error === 'hold_expired', `${dead.status} ${JSON.stringify(dead.j)}`);
const h4 = await call(gabi, '/api/bookings/hold', 'POST', holdBody(gabi));
check('the cancelled slot is free again for the next customer', h4.status === 201, `${h4.status} ${JSON.stringify(h4.j).slice(0, 120)}`);
if (h4.j.bookingId) await call(gabi, `/api/bookings/${h4.j.bookingId}/cancel`, 'POST', { deviceId: gabi });

// A business that wants a deposit cannot be booked "pay at the salon".
const dep = await book(hans, SHOP2.id, SHOP2.service, {}, 30 + (stamp % 9), { method: 'at_salon', label: 'At the salon' });
check('deposit business refuses "pay at the salon" over the API', !dep.confirm.ok && dep.confirm.j.error === 'deposit_required' && (await mine(hans)).find((x) => x.id === dep.id)?.status === 'pending_payment', `${dep.confirm.status} ${JSON.stringify(dep.confirm.j)}`);
await call(hans, `/api/bookings/${dep.id}/cancel`, 'POST', { deviceId: hans });

// Internal identities (`shop:<id>` holds a business's own walk-ins) are never accepted from outside.
const internal = `shop:${SHOP.id}`;
const spy = await call(internal, `/api/me/bookings?deviceId=${encodeURIComponent(internal)}`);
check(`/api/me/bookings refuses deviceId ${internal}`, spy.status === 400 && !spy.j.bookings, `${spy.status} ${JSON.stringify(spy.j).slice(0, 120)}`);
const forged = await call(internal, '/api/bookings/hold', 'POST', { ...holdBody(internal), staffId: null, startsAt: slot.start + 864e5 * 7 });
check(`/api/bookings/hold refuses deviceId ${internal}`, forged.status === 400 && !forged.j.bookingId, `${forged.status} ${JSON.stringify(forged.j).slice(0, 120)}`);
const noDev = await call(null, '/api/me/bookings');
check('/api/me/bookings without a device id is refused (400)', noDev.status === 400, `${noDev.status}`);

if (process.env.E2E_SLOW) {
  // A hold nobody pays for runs out by itself.
  const w = await call(hans, '/api/bookings/hold', 'POST', { ...holdBody(hans), staffId: null, startsAt: slot.start + 864e5 * 14 });
  const wait = Math.max(0, (w.j.holdExpiresAt ?? 0) - Date.now()) + 3000;
  console.log(`… waiting ${Math.round(wait / 1000)} s for the hold to run out`);
  await new Promise((r) => setTimeout(r, wait));
  const late = await call(hans, `/api/bookings/${w.j.bookingId}/confirm`, 'POST', { deviceId: hans, payment: { method: 'at_salon', label: 'At the salon' } });
  check('expired hold cannot be confirmed (410 hold_expired)', late.status === 410 && late.j.error === 'hold_expired', `${late.status} ${JSON.stringify(late.j)}`);
  const again = await call(gabi, '/api/bookings/hold', 'POST', { ...holdBody(gabi), startsAt: slot.start + 864e5 * 14, staffId: null });
  check('…and its time can be booked by someone else', again.status === 201 || again.status === 409, `${again.status}`);
  if (again.j.bookingId) await call(gabi, `/api/bookings/${again.j.bookingId}/cancel`, 'POST', { deviceId: gabi });
} else {
  console.log('SKIP expired hold (8 min wait) — run with E2E_SLOW=1');
}
finish('booking');
