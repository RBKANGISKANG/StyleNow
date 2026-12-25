// Customer levels: visits and friends. A friend counts after 3 completed visits within 3 months.
import { BASE, SHOP, OWNER, book, browser, call, check, complete, finish, own, pageAs, stamp } from './lib.mjs';

const inviter = `dev-e2e-inviter-${stamp}`, friend = `dev-e2e-friend-${stamp}`;
await own(OWNER, SHOP.id);
const life = async (d) => (await call(d, '/api/me/lifecycle', 'POST', { deviceId: d })).j;
const { code, level } = await life(inviter);
check('a new customer starts as Member with an invite code', level?.id === 'member' && /^REF-/.test(code ?? ''), code);

const v1 = await book(friend, SHOP.id, SHOP.service, { referralCode: code }, 2);
check('friend books with the invite: no discount, no money', v1.quote?.discountCents === 0);
check('a confirmed booking does not count yet', (await life(inviter)).level.points === 0);
await complete(OWNER, SHOP.id, v1.id);
let lv = (await life(inviter)).level;
check('after 1 visit: still Member, friend shows 1 of 3', lv.id === 'member' && lv.points === 0 && lv.pending?.[0]?.visits === 1, JSON.stringify(lv.pending));
const v2 = await book(friend, SHOP.id, SHOP.service, {}, v1.day + 1);
await complete(OWNER, SHOP.id, v2.id);
lv = (await life(inviter)).level;
check('after 2 visits: still pending (2 of 3)', lv.points === 0 && lv.pending?.[0]?.visits === 2, JSON.stringify(lv.pending));
const v3 = await book(friend, SHOP.id, SHOP.service, {}, v2.day + 1);
await complete(OWNER, SHOP.id, v3.id);
lv = (await life(inviter)).level;
check('after 3 visits: the inviter gets 3 points and is Silver', lv.id === 'silver' && lv.points === 3 && lv.referrals === 1 && (lv.pending ?? []).length === 0, `${lv.id} ${lv.points}`);
const fl = (await life(friend)).level;
check('the friend has 3 points from their own 3 visits', fl.visits === 3 && fl.points === 3 && fl.id === 'silver', `${fl.id} ${fl.points}`);
const again = await book(friend, SHOP.id, SHOP.service, { referralCode: code }, v3.day + 1);
await complete(OWNER, SHOP.id, again.id);
check('a friend counts once', (await life(inviter)).level.referrals === 1);
const selfUse = await book(inviter, SHOP.id, SHOP.service, { referralCode: code }, again.day + 1);
await complete(OWNER, SHOP.id, selfUse.id);
check('your own code earns nothing (1 point for the visit only)', (await life(inviter)).level.points === 4, String((await life(inviter)).level.points));

const b = await browser();
const { page, errors } = await pageAs(b, inviter);
await page.goto(BASE + '/bookings', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const panel = page.locator('.panel', { hasText: 'Your level' }).first();
check('level panel shows Silver and the points', /Silver/.test(await panel.innerText().catch(() => '')) && /4 points in the last 12 months/.test(await panel.innerText().catch(() => '')), (await panel.innerText().catch(() => '')).slice(0, 160));
const p2 = await pageAs(b, `dev-e2e-new-${stamp}`);
await p2.page.goto(BASE + '/?ref=' + code, { waitUntil: 'networkidle' });
await p2.page.waitForTimeout(500);
check('an invite link is remembered on the device', (await p2.page.evaluate(() => localStorage.getItem('sn-ref'))) === code);
check('no page errors', errors.length === 0 && p2.errors.length === 0, [...errors, ...p2.errors].join(' | '));
await b.close();
finish('levels');
