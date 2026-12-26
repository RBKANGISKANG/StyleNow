// The business side: the Today screen with its getting-started checklist, the customer list
// with CSV import, who may see it, and "an imported customer stays yours" down to the ledger.
import { SHOP, SHOP2, OWNER, BASE, admin, book, browser, call, check, complete, finish, inDays, own, pageAs, stamp, today } from './lib.mjs';

const berlinDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(ms));
const mine = async (device) => (await call(device, `/api/me/bookings?deviceId=${device}`)).j.bookings ?? [];
const tail = String(stamp).slice(-7);
const customers = async () => (await call(OWNER, `/api/shop/${SHOP.id}/customers`)).j;

const claim = await own(OWNER, SHOP.id);
await own(OWNER, SHOP2.id); // the picker only shows with a second business
check('owner is connected to the business', claim.ok, JSON.stringify(claim.j));
await admin('/api/admin/settings', 'PATCH', { ownCustomersFree: true, requireApproval: false, commission: true }); // starts in 30 days: the visits it matters for are booked after that

// A visit for the Today screen: the earliest free time (today, or the next open day).
const guest = `dev-e2e-ines-${stamp}`, guestName = `Ines E2E ${stamp}`;
const visit = await book(guest, SHOP.id, SHOP.service, { guestName }, 0);
const visitRow = (await mine(guest)).find((x) => x.id === visit.id);
const visitDay = berlinDay(visitRow?.startsAt ?? Date.now());
const daysAhead = Math.round((Date.parse(visitDay) - Date.parse(berlinDay(Date.now()))) / 864e5);

const b = await browser();
const op = await pageAs(b, OWNER);
const { page } = op;
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 160)));

// ---------------------------------------------------------------- Today
await page.goto(BASE + '/dashboard', { waitUntil: 'networkidle' });
const picker = page.locator('select').first(); // the owner has more than one business: pick this one
await picker.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
await picker.selectOption(SHOP.id).catch(() => {});
await page.locator('.date-strip .date-pill.sel').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('dashboard opens on the chosen business', (await picker.inputValue().catch(() => '')) === SHOP.id && (await page.locator('main').innerText()).includes('Fadehouse Barbers'));
if (daysAhead > 0) {
  // Nothing free today any more (closed or full): look at the day the visit is on.
  const pills = page.locator('.date-strip .date-pill');
  const at = await pills.evaluateAll((els) => els.findIndex((e) => e.classList.contains('sel')));
  await pills.nth(at + daysAhead).click();
}
const row = page.locator('.dash-table tbody tr', { hasText: guestName });
await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
const rowText = await row.innerText().catch(() => '');
check(`Today screen lists the day's bookings (the new one${daysAhead ? `, ${daysAhead} day(s) ahead` : ''})`, rowText.includes(visitRow?.reference ?? '—') && rowText.includes('Classic Cut'), rowText.slice(0, 160) || 'row not found');
const tiles = await page.locator('.stat-row').first().innerText().catch(() => '');
check('…and counts them', /BOOKINGS\s+[1-9]\d*/i.test(tiles), tiles.replace(/\n/g, ' ').slice(0, 160));

const list = page.locator('.setup-checklist');
await list.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('"Get your business ready" checklist is shown', (await list.innerText().catch(() => '')).includes('Get your business ready'));
const countText = await list.locator('.setup-count').innerText().catch(() => '');
const [, doneN, totalN] = countText.match(/^(\d+) of (\d+) done$/) ?? [];
const ticks = await list.locator('li[data-step]').evaluateAll((els) => els.map((e) => e.dataset.done));
check('checklist shows a progress count that matches its ticks', Boolean(totalN) && Number(totalN) === ticks.length && Number(doneN) === ticks.filter((d) => d === '1').length && (await list.locator('[role=progressbar]').getAttribute('aria-valuenow').catch(() => '')) === doneN, `"${countText}" vs ${JSON.stringify(ticks)}`);
const setup = (await call(OWNER, `/api/shop/${SHOP.id}/reports?view=setup`)).j.data;
check('…and what the server derived', setup?.done === Number(doneN) && setup?.total === Number(totalN), JSON.stringify(setup));
check('a visit was completed here before, so that step is ticked', (await list.locator('li[data-step="first_visit"]').getAttribute('data-done').catch(() => '')) === (setup?.steps.find((s) => s.id === 'first_visit')?.done ? '1' : '0'));

// ---------------------------------------------------------------- Customers: table and CSV import
await page.goto(BASE + '/dashboard/customers', { waitUntil: 'networkidle' });
await page.locator('.dtable tbody tr').first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
check('customers screen stays on the same business', (await page.locator('select').first().inputValue().catch(() => '')) === SHOP.id);
const before = await customers();
check('customers screen shows the customer table', (await page.locator('.dtable tbody tr').count()) > 0 && /CUSTOMER/i.test(await page.locator('.dtable thead').innerText().catch(() => '')));
check('…with as many people as the server knows', (await page.locator('.stat-row .stat-tile .val').first().innerText().catch(() => '')) === String(before.customers?.length), `${before.customers?.length}`);
const importBtn = page.locator('label', { hasText: 'Import customers (CSV)' });
check('"Import customers (CSV)" control is there', await importBtn.isVisible().catch(() => false));

const names = [`Imp Eins ${stamp}`, `Imp Zwei ${stamp}`, `Imp Drei ${stamp}`];
const csv = ['Name;Telefon;E-Mail', ...names.map((n, i) => `${n};016${i} ${tail};imp${i}-${stamp}@example.test`)].join('\n') + '\n';
await importBtn.locator('input[type=file]').setInputFiles({ name: 'kunden.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
const toast = page.locator('.toast');
await toast.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
const toastText = await toast.innerText().catch(() => '');
check('CSV upload: success message "Imported: 3 new"', toastText.includes('Imported: 3 new'), toastText || 'no toast');
const search = page.getByPlaceholder(/Search/i);
await search.fill(String(stamp)); // the table is paged; narrow it to this run's people
const rows = page.locator('.dtable tbody tr', { hasText: new RegExp(`Imp (Eins|Zwei|Drei) ${stamp}`) });
await rows.nth(2).waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
const rowTexts = await rows.allInnerTexts();
const imported = rowTexts.filter((t) => t.includes('imported'));
check('the three imported people are in the table', names.every((n) => rowTexts.some((t) => t.includes(n))), JSON.stringify(rowTexts.map((t) => t.slice(0, 40))));
check('…each with the "imported" tag and their phone number', imported.length === 3 && names.every((n, i) => imported.some((t) => t.includes(n) && t.includes(`016${i} ${tail}`))), JSON.stringify(imported.map((t) => t.replace(/\s+/g, ' ').slice(0, 70))));
const afterImport = await customers();
check('server: the import is stored for this business', afterImport.imported >= 3 && names.every((n) => afterImport.customers.some((c) => c.name === n && c.imported)), `imported=${afterImport.imported}`);

await toast.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {}); // the first message fades after two seconds
await importBtn.locator('input[type=file]').setInputFiles({ name: 'kunden.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
await toast.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
const again = await toast.innerText().catch(() => '');
check('the same file again adds nobody twice ("0 new, 3 updated")', again.includes('Imported: 0 new, 3 updated'), again || 'no toast');

await page.getByRole('button', { name: /Remove imported list/ }).click();
const dialog = page.locator('[role=dialog]', { hasText: 'Remove imported list' });
await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
check('removing the list asks first and says what is kept', /imported customers/.test(await dialog.innerText().catch(() => '')) && /not touched/.test(await dialog.innerText().catch(() => '')), (await dialog.innerText().catch(() => '')).slice(0, 160));
await dialog.getByRole('button', { name: 'Remove imported list' }).click();
await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
await rows.first().waitFor({ state: 'detached', timeout: 8000 }).catch(() => {});
check('after "Remove imported list" the three are gone from the table', (await rows.count()) === 0 && (await page.getByRole('button', { name: /Remove imported list/ }).count()) === 0, JSON.stringify(await rows.allInnerTexts()).slice(0, 200));
const afterClear = await customers();
check('server: the imported list is empty, everyone else is still there', afterClear.imported === 0 && !afterClear.customers.some((c) => names.includes(c.name)) && afterClear.customers.length === before.customers.length - before.customers.filter((c) => c.imported).length, `imported=${afterClear.imported}, ${afterClear.customers.length} vs ${before.customers.length}`);

// ---------------------------------------------------------------- Revenue and Shop screens
for (const [path, heading] of [['/dashboard/revenue', 'Revenue trend'], ['/dashboard/shop', 'Closing days']]) {
  const seen = op.errors.length;
  const res = await page.goto(BASE + path, { waitUntil: 'networkidle' });
  await page.locator('main h2', { hasText: heading }).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  check(`${path} renders for the business ("${heading}")`, res?.status() === 200 && (await page.locator('main h2', { hasText: heading }).count()) > 0 && (await page.locator('main').innerText()).includes('Fadehouse Barbers'));
  check(`${path}: no page errors`, op.errors.length === seen, op.errors.slice(seen).join(' | '));
}
check('no page errors anywhere in the back office', op.errors.length === 0, op.errors.join(' | '));
check('no hydration errors in the console', consoleErrors.filter((m) => /hydrat/i.test(m)).length === 0, consoleErrors.filter((m) => /hydrat/i.test(m)).join(' | '));

// A browser that is not connected to any business sees no business data.
const st = await pageAs(b, `dev-e2e-stranger-${stamp}`);
await st.page.goto(BASE + '/dashboard/customers', { waitUntil: 'networkidle' });
await st.page.waitForTimeout(800);
check('a stranger opening /dashboard/customers gets no customer table', (await st.page.locator('.dtable').count()) === 0 && !(await st.page.locator('body').innerText()).includes(guestName));
await b.close();

// ---------------------------------------------------------------- who may read and write the customer list
const stranger = `dev-e2e-stranger-${stamp}`;
const g1 = await call(stranger, `/api/shop/${SHOP.id}/customers`);
check('customers API: another device is refused (403)', g1.status === 403 && !g1.j.customers, `${g1.status} ${JSON.stringify(g1.j).slice(0, 80)}`);
const g0 = await call(null, `/api/shop/${SHOP.id}/customers`);
check('customers API: no identity at all is refused (401)', g0.status === 401 && !g0.j.customers, `${g0.status}`);
const forgedRows = [{ Name: `Forged ${stamp}`, Phone: `0169 ${tail}` }];
const p1 = await call(stranger, `/api/shop/${SHOP.id}/customers`, 'POST', { rows: forgedRows });
const p0 = await call(null, `/api/shop/${SHOP.id}/customers`, 'POST', { rows: forgedRows });
check('import API: refused for another device (403) and without identity (401)', p1.status === 403 && p0.status === 401, `${p1.status} / ${p0.status}`);
const d1 = await call(stranger, `/api/shop/${SHOP.id}/customers`, 'DELETE');
const n1 = await call(stranger, `/api/shop/${SHOP.id}/customers`, 'PATCH', { key: `d:${guest}`, note: 'forged note' });
check('…so are removing the list and writing notes (403)', d1.status === 403 && n1.status === 403, `${d1.status} / ${n1.status}`);
const l1 = await call(stranger, `/api/shop/${SHOP.id}/reports?view=ledger&from=${today()}&to=${inDays(30)}`);
check('ledger API: refused for another device (403)', l1.status === 403 && !l1.j.data, `${l1.status}`);
const untouched = await customers();
check('nothing a stranger sent was stored', untouched.imported === 0 && !untouched.customers.some((c) => c.name === `Forged ${stamp}` || c.shopNote === 'forged note'));
check('import API: the owner must send rows (400)', (await call(OWNER, `/api/shop/${SHOP.id}/customers`, 'POST', { rows: 'x' })).status === 400);

// ---------------------------------------------------------------- an imported customer stays the business's own
const jana = `dev-e2e-jana-${stamp}`, karl = `dev-e2e-karl-${stamp}`, lars = `dev-e2e-lars-${stamp}`;
const imp = await call(OWNER, `/api/shop/${SHOP.id}/customers`, 'POST', {
  rows: [
    { Name: `Jana Import ${stamp}`, Telefon: `0163 ${tail}` },
    { Kunde: `Karl Import ${stamp}`, 'E-Mail': `karl-${stamp}@example.test` },
    { Name: `No Contact ${stamp}` },
  ],
});
check('owner imports over the API: 2 added, the row without phone or email skipped', imp.ok && imp.j.added === 2 && imp.j.skipped === 1 && imp.j.total === 2, JSON.stringify(imp.j));
const j1 = await book(jana, SHOP.id, SHOP.service, { guestName: 'Jana', guestPhone: `+49 163 ${tail}` }, 32); // same number, written differently
const k1 = await book(karl, SHOP.id, SHOP.service, { guestName: 'Karl', guestEmail: `KARL-${stamp}@example.test` }, j1.day + 1);
const l2 = await book(lars, SHOP.id, SHOP.service, { guestName: 'Lars', guestPhone: `0164 ${tail}` }, k1.day + 1); // nobody the business knows
for (const x of [visit, j1, k1, l2]) {
  const r = await complete(OWNER, SHOP.id, x.id);
  if (!r.ok) check(`complete ${x.id}`, false, JSON.stringify(r.j));
}
const refs = new Map();
for (const dev of [guest, jana, karl, lars]) for (const x of await mine(dev)) refs.set(x.id, x.reference);
const ledger = async () => (await call(OWNER, `/api/shop/${SHOP.id}/reports?view=ledger&from=${berlinDay(Date.now())}&to=${inDays(120)}`)).j.data ?? [];
const rows1 = await ledger();
const line = (rws, x) => rws.find((r) => r.reference === refs.get(x.id));
check('imported customer books in the marketplace (same phone): own customer, no commission', line(rows1, j1)?.origin === 'own' && line(rows1, j1)?.commissionCents === 0 && line(rows1, j1)?.status === 'completed', JSON.stringify(line(rows1, j1)));
check('imported by email only, books with that email: own customer, no commission', line(rows1, k1)?.origin === 'own' && line(rows1, k1)?.commissionCents === 0, JSON.stringify(line(rows1, k1)));
const larsRow = line(rows1, l2);
check('control — an unknown customer from the marketplace does pay commission', larsRow?.origin === 'stylenow' && larsRow.commissionCents > 0 && larsRow.commissionCents === Math.round(larsRow.grossCents * 0.12), JSON.stringify(larsRow));
const janaRows = (await customers()).customers.filter((c) => c.phone.replace(/\D/g, '').endsWith(`163${tail}`));
check('in the customer list the imported person and their booking are one record, not two', janaRows.length === 1 && !janaRows[0].imported && janaRows[0].spentCents > 0, JSON.stringify(janaRows.map((c) => ({ name: c.name, phone: c.phone, imported: c.imported, spent: c.spentCents }))));
const clear = await call(OWNER, `/api/shop/${SHOP.id}/customers`, 'DELETE');
const rows2 = await ledger();
check('removing the list later does not change what was agreed for past bookings', clear.ok && line(rows2, j1)?.origin === 'own' && line(rows2, j1)?.commissionCents === 0 && (await customers()).imported === 0, JSON.stringify(line(rows2, j1)));
await admin('/api/admin/settings', 'PATCH', { commission: false }); // back to free for businesses
finish('dashboard');
