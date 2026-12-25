// Sharing loops: a customer brings a business, share after a visit, level card,
// "Booking by StyleNow" footer, counter sticker and story image.
import { BASE, SHOP, OWNER, book, browser, call, check, complete, finish, own, pageAs, stamp } from './lib.mjs';

const cust = `dev-e2e-vcust-${stamp}`, biz = `dev-e2e-vbiz-${stamp}`;
await own(OWNER, SHOP.id);
const { code } = (await call(cust, '/api/me/lifecycle', 'POST', { deviceId: cust })).j;
const form = {
  business: { legalName: `Viral ${stamp} GmbH`, displayName: `Viral Nails ${stamp}`, categories: ['nails'] },
  locations: [{ mobile: false, street: 'Wandsbeker Chaussee 5', zip: '22089', city: 'Hamburg', district: 'Wandsbek' }],
  offer: { openingHours: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((d) => [d, { open: '09:00', close: '18:00', closed: d === 7 }])), services: [{ name: 'Gel', priceCents: 3500, durationMin: 45 }], staffCount: 1, languages: ['de'] },
  payoutAndPolicy: { freeUntilHours: 24, lateFeePercent: 50, noShowFeePercent: 100, depositPercent: 0 },
  custRef: code,
  ownerKey: biz,
};
const ap = await call(biz, '/api/partner/apply', 'POST', { deviceId: biz, data: form });
check('a business signs up through a customer\'s link and goes live', (ap.j.application ?? ap.j).status === 'approved', JSON.stringify(ap.j).slice(0, 140));
const lv = (await call(cust, '/api/me/lifecycle', 'POST', { deviceId: cust })).j.level;
check('the customer earns 5 points and is Silver', lv.businesses === 1 && lv.points === 5 && lv.id === 'silver', `${lv.id} ${lv.points}`);
const own2 = await call(biz, '/api/partner/apply', 'POST', { deviceId: cust, data: { ...form, business: { ...form.business, displayName: `Own ${stamp}` }, ownerKey: cust } });
check('inviting your own business earns nothing', (await call(cust, '/api/me/lifecycle', 'POST', { deviceId: cust })).j.level.businesses === 1, JSON.stringify(own2.j).slice(0, 80));

const v = await book(cust, SHOP.id, SHOP.service, {}, 2);
await complete(OWNER, SHOP.id, v.id);

const b = await browser();
const c = await pageAs(b, cust);
await c.page.goto(BASE + '/bookings', { waitUntil: 'networkidle' });
await c.page.waitForTimeout(1500);
check('panel: invite your favourite business', await c.page.getByText('Invite your favourite business').isVisible().catch(() => false));
check('panel: shows how many were brought', await c.page.getByText('You brought 1 so far').isVisible().catch(() => false));
let dl = c.page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
await c.page.getByRole('button', { name: /Share my level card/ }).click();
dl = await dl;
check('level card image is generated', !!dl && /stylenow-silver\.png/.test(dl.suggestedFilename()), dl?.suggestedFilename());
await c.page.getByText(/Past & cancelled/).click();
await c.page.waitForTimeout(800);
check('share-after-visit buttons on a completed visit', (await c.page.getByRole('button', { name: /Share with photo/ }).count()) > 0);
await c.page.goto(BASE + '/shops/' + SHOP.slug, { waitUntil: 'networkidle' });
check('"Own a business? Join free" footer on the business page', await c.page.getByText('Own a business? Join free').isVisible().catch(() => false));
await c.page.goto(BASE + '/partner?cust_ref=' + code, { waitUntil: 'networkidle' });
await c.page.waitForTimeout(800);
check('sign-up page greets a business invited by a customer', await c.page.getByText('One of your customers invited you').isVisible().catch(() => false));

const o = await pageAs(b, OWNER);
await o.page.goto(BASE + `/dashboard/shop?shop=${SHOP.id}`, { waitUntil: 'networkidle' });
await o.page.waitForTimeout(2500);
const sticker = o.page.getByRole('button', { name: /Counter sticker/ });
check('dashboard offers the counter sticker', (await sticker.count()) > 0, o.page.url());
if (await sticker.count()) {
  let d2 = o.page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
  await sticker.first().click();
  d2 = await d2;
  check('sticker image is generated', !!d2, d2?.suggestedFilename());
  let d3 = o.page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
  await o.page.getByRole('button', { name: /Instagram story/ }).first().click();
  d3 = await d3;
  check('story image is generated', !!d3, d3?.suggestedFilename());
}
check('no page errors', c.errors.length === 0 && o.errors.length === 0, [...c.errors, ...o.errors].join(' | '));
await b.close();
finish('viral');
