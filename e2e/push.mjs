// Push notifications: registration, preferences, and real delivery to a local
// stand-in for the browser push service. Needs the server started with
// NODE_TLS_REJECT_UNAUTHORIZED=0 (the stand-in uses a throw-away certificate).
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { BASE, SHOP, OWNER, book, browser, call, check, finish, own, pageAs, stamp } from './lib.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-push-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
const got = [];
const sink = https
  .createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, (req, res) => {
    let n = 0;
    req.on('data', (c) => (n += c.length));
    req.on('end', () => {
      got.push({ path: req.url, enc: req.headers['content-encoding'], auth: String(req.headers.authorization ?? '').slice(0, 5), bytes: n });
      res.writeHead(201);
      res.end();
    });
  })
  .listen(0);
const PORT = sink.address().port;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const keys = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
};
const cust = `dev-e2e-pcust-${stamp}`;
const cEnd = `https://localhost:${PORT}/cust-${stamp}`, oEnd = `https://localhost:${PORT}/owner-${stamp}`;
const arrived = (from, who) => got.slice(from).some((x) => x.path === `/${who}-${stamp}`);

await own(OWNER, SHOP.id);
check('the server offers its public push key', ((await call(cust, '/api/push')).j.publicKey ?? '').length > 60);
check('customer registers this device', (await call(cust, '/api/push', 'POST', { kind: 'web', id: cEnd, keys: keys(), lang: 'en' })).status === 201);
check('business registers this device', (await call(OWNER, '/api/push', 'POST', { kind: 'web', id: oEnd, keys: keys(), lang: 'de' })).status === 201);
check('no identity: refused', (await call(null, '/api/push', 'POST', {})).status === 401);
check('an http (not https) address is refused', (await call(cust, '/api/push', 'POST', { kind: 'web', id: `http://localhost:${PORT}/x`, keys: keys() })).status === 400);
const mine = await call(cust, '/api/push?id=' + encodeURIComponent(cEnd));
check('defaults: service notifications on, news off', mine.j.sub?.prefs?.bookings === true && mine.j.sub.prefs.reminders === true && mine.j.sub.prefs.news === false);
check('a stranger cannot read the settings', (await call(`dev-e2e-stranger-${stamp}`, '/api/push?id=' + encodeURIComponent(cEnd))).j.sub === null);

await call(cust, '/api/push?test=1', 'POST', { id: cEnd });
await wait(1500);
check('test notification arrives encrypted and signed', got.some((x) => x.path === `/cust-${stamp}` && x.enc === 'aes128gcm' && /^vapid/i.test(x.auth)), JSON.stringify(got.slice(-1)));

let mark = got.length;
const bk = await book(cust, SHOP.id, SHOP.service, {}, 2);
await wait(2000);
check('new booking: the customer is notified', arrived(mark, 'cust'));
check('new booking: the business is notified', arrived(mark, 'owner'));
mark = got.length;
await call(cust, '/api/messages', 'POST', { shopId: SHOP.id, from: 'customer', resolveKeyForDevice: cust, text: 'Hi, can I bring my son?' });
await wait(1500);
check('customer message: the business is notified', arrived(mark, 'owner'));
mark = got.length;
await call(OWNER, '/api/messages', 'POST', { shopId: SHOP.id, from: 'shop', customerKey: `d:${cust}`, text: 'Sure!' });
await wait(1500);
check('business reply: the customer is notified', arrived(mark, 'cust'));
await call(cust, '/api/push', 'PATCH', { id: cEnd, prefs: { bookings: false } });
mark = got.length;
await call(cust, `/api/bookings/${bk.id}/cancel`, 'POST', { deviceId: cust, reason: 'other' });
await wait(1800);
check('bookings switched off: the customer hears nothing', !arrived(mark, 'cust'));
check('…the business still hears about the cancellation', arrived(mark, 'owner'));
await call(`dev-e2e-stranger-${stamp}`, '/api/push', 'DELETE', { id: oEnd });
check('a stranger cannot switch a device off', (await call(OWNER, '/api/push?id=' + encodeURIComponent(oEnd))).j.sub !== null);
await call(OWNER, '/api/push', 'DELETE', { id: oEnd });
check('the owner can', (await call(OWNER, '/api/push?id=' + encodeURIComponent(oEnd))).j.sub === null);

const b = await browser();
const c = await pageAs(b, cust);
await c.page.goto(BASE + '/bookings', { waitUntil: 'networkidle' });
await c.page.waitForTimeout(1500);
check('customers find the notification switch under My bookings', await c.page.getByRole('button', { name: /Turn on notifications/ }).isVisible().catch(() => false));
const o = await pageAs(b, OWNER);
await o.page.goto(BASE + `/dashboard/shop?shop=${SHOP.id}`, { waitUntil: 'networkidle' });
await o.page.waitForTimeout(2500);
check('businesses find it in the dashboard', await o.page.getByText(/every new booking, cancellation/).isVisible().catch(() => false));
check('no page errors', c.errors.length === 0 && o.errors.length === 0, [...c.errors, ...o.errors].join(' | '));
await b.close();
sink.close();
finish('push');
