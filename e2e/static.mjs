// The browser-only (static) build: every page loads clean and a customer can book.
// Not part of run-all: it needs an exported build instead of the server.
//   STATIC_DIR=apps/web/out node e2e/static.mjs      (built with PAGES_BASE_PATH=/StyleNow)
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { SHOP, browser, check, finish, stamp } from './lib.mjs';

const ROOT = resolve(process.env.STATIC_DIR ?? 'apps/web/out');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.xml': 'application/xml', '.txt': 'text/plain', '.woff2': 'font/woff2' };
const server = http.createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!path.startsWith('/StyleNow')) return res.writeHead(404).end();
  let file = join(ROOT, normalize(path.slice('/StyleNow'.length) || '/'));
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((ok) => server.listen(0, ok));
const BASE = `http://localhost:${server.address().port}/StyleNow`;

const b = await browser();
const ROUTES = ['/', '/deals/', '/partner/', '/pricing/', '/help/', '/bookings/', '/messages/', '/account/', `/shops/${SHOP.slug}/`, `/shops/${SHOP.slug}/book/`, '/dashboard/', '/dashboard/customers/', '/dashboard/revenue/', '/dashboard/shop/', '/admin/', '/admin/growth/'];
const sweep = async ({ name, width, lang }) => {
  const ctx = await b.newContext({ viewport: { width, height: 860 }, locale: lang === 'de' ? 'de-DE' : 'en-GB' });
  await ctx.addInitScript((l) => localStorage.setItem('sn-lang', l), lang);
  const page = await ctx.newPage();
  let bad = [];
  page.on('pageerror', (e) => bad.push(e.message.slice(0, 120)));
  page.on('response', (r) => r.status() >= 400 && r.url().startsWith(BASE) && bad.push(`${r.status()} ${r.url().slice(BASE.length)}`));
  for (const r of ROUTES) {
    bad = [];
    await page.goto(BASE + r, { waitUntil: 'load' });
    await page.waitForTimeout(900);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (width < 500 && wide > 1) bad.push(`${wide}px too wide`);
    check(`${name} ${r}`, bad.length === 0, bad.join(' | '));
  }
  await ctx.close();
};
const journey = async () => {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-GB' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
  await page.goto(`${BASE}/shops/${SHOP.slug}/book/`, { waitUntil: 'load' });
  await page.locator('.pick-row', { hasText: 'Classic Cut' }).first().click();
  await page.getByRole('button', { name: /Continue/ }).click();
  const slots = page.locator('.slot-chip').filter({ hasText: /\d{2}:\d{2}/ });
  const days = page.locator('.date-pill');
  for (let d = 1; d < 8 && (await slots.count()) === 0; d++) {
    await days.nth(d).click();
    await page.waitForTimeout(700);
  }
  await slots.first().click();
  await page.getByPlaceholder('Your name').fill(`Static ${stamp}`);

  await page.getByRole('button', { name: /Continue/ }).click();
  await page.getByRole('button', { name: /Pay at the salon/ }).click();
  await page.getByRole('button', { name: /Book, pay at the salon/ }).click();
  await page.getByRole('link', { name: 'View my bookings' }).click();
  await page.getByRole('button', { name: 'Upcoming (1)' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('booking without a server appears under My bookings', await page.getByRole('button', { name: 'Upcoming (1)' }).isVisible().catch(() => false));
  await page.reload({ waitUntil: 'load' });
  await page.getByRole('button', { name: 'Upcoming (1)' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('…and is still there after a reload', await page.getByRole('button', { name: 'Upcoming (1)' }).isVisible().catch(() => false));
  check('no page errors while booking', errors.length === 0, errors.join(' | '));
  await ctx.close();
};
await Promise.all([sweep({ name: 'desktop/en', width: 1280, lang: 'en-GB' }), sweep({ name: 'phone/de', width: 390, lang: 'de' }), journey().catch((e) => check('booking journey', false, e.message.slice(0, 200)))]);
await b.close();
server.close();
finish('static');
