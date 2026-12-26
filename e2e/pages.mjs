// A sweep over every screen, twice: on a desktop in English and on a phone in German.
// Each page must load without script errors, without hydration complaints, without the
// server failing behind it — and on the phone nothing may stick out sideways.
// Then what search engines see: robots.txt, the sitemap, title and structured data.
import { SHOP, OWNER, BASE, book, browser, call, check, finish, own, pageAs, stamp } from './lib.mjs';

const ROUTES = ['/', '/deals', '/favourites', '/account', '/partner', '/contact', '/terms', '/partner-terms', '/dpa', '/privacy', '/imprint', '/about', '/pricing', '/help', '/bookings', '/messages', '/shops/fadehouse-barbers', '/shops/fadehouse-barbers/book', '/shops/chroma-studio-mitte', '/dashboard', '/dashboard/revenue', '/dashboard/team', '/dashboard/services', '/dashboard/customers', '/dashboard/shop', '/admin', '/admin/growth'];
const SETUPS = [
  { name: 'desktop/en', viewport: { width: 1280, height: 900 }, locale: 'en-GB', lang: 'en-GB', phone: false },
  { name: 'phone/de', viewport: { width: 390, height: 844 }, locale: 'de-DE', lang: 'de', phone: true },
];
// React reports a failed hydration in words in development and as a numbered error in a production build.
const HYDRATION = /hydrat|Minified React error #(418|419|421|422|423|425)\b/i;

// So the screens have something to show: the visitor is the owner of the test business
// (dashboard), holds the admin key (admin) and has one upcoming booking (/bookings).
await own(OWNER, SHOP.id);
const visit = await book(OWNER, SHOP.id, SHOP.service, { guestName: `Sweep E2E ${stamp}` }, 10 + (stamp % 9));

const b = await browser();
for (const setup of SETUPS) {
  const { ctx } = await pageAs(b, OWNER, { viewport: setup.viewport, locale: setup.locale, adminKey: true });
  await ctx.addInitScript(
    ([lang, shop]) => {
      try {
        localStorage.setItem('sn-lang', lang);
        localStorage.setItem('stylenow.operator.shop', shop);
      } catch {
        /* storage blocked */
      }
    },
    [setup.lang, SHOP.id],
  );
  for (const route of ROUTES) {
    const page = await ctx.newPage();
    const pageErrors = [], hydration = [], failed = [];
    page.on('pageerror', (e) => (HYDRATION.test(e.message) ? hydration : pageErrors).push(e.message.slice(0, 110)));
    page.on('console', (m) => m.type() === 'error' && HYDRATION.test(m.text()) && hydration.push(m.text().slice(0, 160)));
    page.on('response', (r) => r.status() >= 500 && r.url().startsWith(BASE) && failed.push(`${r.status()} ${r.request().method()} ${r.url().slice(BASE.length)}`));
    let status = 0, loadError = '';
    try {
      const res = await page.goto(BASE + route, { waitUntil: 'networkidle', timeout: 30000 });
      status = res?.status() ?? 0;
      await page.waitForTimeout(600); // late effects: language catalogue, stored state, polling
    } catch (e) {
      loadError = e.message.split('\n')[0].slice(0, 120);
    }
    const problems = [
      loadError && `did not load: ${loadError}`,
      !loadError && status !== 200 && `HTTP ${status}`,
      pageErrors.length && `page errors: ${pageErrors.join(' | ')}`,
      hydration.length && `hydration: ${hydration.join(' | ')}`,
      failed.length && `server errors: ${failed.join(', ')}`,
    ].filter(Boolean);
    check(`${setup.name} ${route}: loads clean`, problems.length === 0, problems.join(' ; '));

    if (route === '/') {
      const langAttr = await page.evaluate(() => document.documentElement.lang).catch(() => '');
      const text = await page.locator('body').innerText().catch(() => '');
      const [want, other] = setup.lang === 'de' ? ['Meine Termine', 'My bookings'] : ['My bookings', 'Meine Termine'];
      check(`${setup.name}: the page speaks ${setup.lang}`, langAttr === setup.lang && text.includes(want) && !text.includes(other), `lang="${langAttr}", "${want}" ${text.includes(want) ? 'found' : 'missing'}`);
    }
    if (setup.phone && !loadError) {
      const m = await page.evaluate(() => {
        const vw = window.innerWidth;
        const doc = document.documentElement;
        // Things that reach past the right edge and are not inside a sideways-scrolling strip.
        const clipped = (el) => {
          for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
            const o = getComputedStyle(p).overflowX;
            if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return true;
          }
          return false;
        };
        const culprits = [];
        if (doc.scrollWidth > vw + 1) {
          for (const el of document.body.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.right > vw + 1 && !clipped(el)) culprits.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} → ${Math.round(r.right)}px`);
            if (culprits.length >= 4) break;
          }
        }
        return { scrollWidth: doc.scrollWidth, vw, culprits };
      });
      check(`${setup.name} ${route}: no sideways overflow`, m.scrollWidth <= m.vw + 1, `page is ${m.scrollWidth}px wide on a ${m.vw}px screen; ${m.culprits.join(' ; ')}`);
    }
    await page.close();
  }
  await ctx.close();
}
await b.close();
await call(OWNER, `/api/bookings/${visit.id}/cancel`, 'POST', { deviceId: OWNER });

// ---------------------------------------------------------------- what search engines see
const robots = await fetch(BASE + '/robots.txt');
const robotsText = await robots.text();
check('/robots.txt answers 200 and names the sitemap', robots.status === 200 && /^Sitemap: \S+\/sitemap\.xml$/m.test(robotsText), `${robots.status}`);
check('/robots.txt keeps crawlers out of the private areas', ['/admin', '/dashboard', '/api', '/account', '/bookings'].every((p) => robotsText.includes(`Disallow: ${p}`)), robotsText.replace(/\n/g, ' '));
const sitemap = await fetch(BASE + '/sitemap.xml');
const sitemapText = await sitemap.text();
check('/sitemap.xml answers 200 as XML and lists the business page', sitemap.status === 200 && /xml/.test(sitemap.headers.get('content-type') ?? '') && sitemapText.includes('<urlset') && sitemapText.includes(`/shops/${SHOP.slug}</loc>`), `${sitemap.status} ${sitemap.headers.get('content-type')}`);
check('/sitemap.xml lists no private pages', !/<loc>[^<]*\/(admin|dashboard|account|bookings|api)\b/.test(sitemapText));

const shopPage = await fetch(`${BASE}/shops/${SHOP.slug}`);
const html = await shopPage.text();
const title = (html.match(/<title>([^<]*)<\/title>/) ?? [])[1] ?? '';
check('business page: <title> carries the business name', shopPage.status === 200 && title.includes('Fadehouse Barbers'), title);
const blocks = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
let ld = null, ldError = '';
try {
  ld = blocks.map((t) => JSON.parse(t));
} catch (e) {
  ldError = e.message;
}
const business = (ld ?? []).flat().find((x) => x?.['@type'] && x.name === 'Fadehouse Barbers');
check('business page: application/ld+json block parses as JSON with "@type"', blocks.length > 0 && Boolean(ld) && ld.flat().every((x) => typeof x?.['@type'] === 'string' || Array.isArray(x?.['@type']) || Array.isArray(x?.['@graph'])), ldError || `${blocks.length} block(s)`);
check('…and describes this business (name, address)', Boolean(business) && Boolean(business.address?.streetAddress), JSON.stringify(business ?? null).slice(0, 160));
check('business page: has a meta description', /<meta name="description" content="[^"]{20,}"/.test(html));
const missing = await fetch(`${BASE}/shops/no-such-business-${stamp}`);
check('a business that does not exist answers 404, not a server error', missing.status === 404, `${missing.status}`);
finish('pages');
