/**
 * Search-engine helpers: the site's absolute URL, and what a salon page tells
 * a crawler (title, description, schema.org JSON-LD).
 *
 * Server-side only, and pure: it reads the salon it is handed and nothing
 * else, so the same code serves the pre-rendered pages (both build modes) and
 * salons that only exist at runtime in server mode.
 */
import type { SeedShop } from '@/core/seed';

const DEFAULT_SITE_URL = 'https://stylenow.app';
const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH ?? '').replace(/\/+$/, '');
// The static export is built with `trailingSlash: true` (next.config.mjs), so
// its pages live at /path/ — URLs we print ourselves have to say the same.
const TRAILING_SLASH = process.env.STATIC_EXPORT === '1';

function siteOrigin(): string {
  // NEXT_PUBLIC_SITE_ORIGIN is the address the rest of the app already uses (email links, Stripe redirects).
  const raw = (process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_SITE_ORIGIN || DEFAULT_SITE_URL).trim().replace(/\/+$/, '');
  try {
    new URL(raw);
    return raw;
  } catch {
    // A typo in the env var must not take the build down.
    return DEFAULT_SITE_URL;
  }
}

/** Absolute root of the site, base path included, no trailing slash. */
export const SITE_ROOT = (() => {
  const origin = siteOrigin();
  // Tolerate a site URL that already carries the base path.
  return BASE_PATH && !origin.endsWith(BASE_PATH) ? `${origin}${BASE_PATH}` : origin;
})();

/** `metadataBase` for the root layout: relative metadata URLs resolve from here. */
export const METADATA_BASE = new URL(`${SITE_ROOT}/`);

export const SITE_NAME = 'StyleNow';
/** Relative to `metadataBase`, so the base path is added for us. */
export const OG_IMAGE = { url: '/icons/icon-512.png', width: 512, height: 512, alt: SITE_NAME };

/** Absolute URL of a page (`/deals`) or file (`/sitemap.xml`) of this site. */
export function absoluteUrl(path = '/'): string {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (!clean) return `${SITE_ROOT}/`;
  const isFile = /\.\w+$/.test(clean);
  return `${SITE_ROOT}/${clean}${TRAILING_SLASH && !isFile ? '/' : ''}`;
}

export const shopPath = (slug: string) => `/shops/${slug}`;
export const shopBookPath = (slug: string) => `/shops/${slug}/book`;

// ---- salon pages ----------------------------------------------------------

const CATEGORY_LABEL: Record<string, string> = {
  hair: 'Hair salon',
  barber: 'Barber',
  nails: 'Nail studio',
  brows: 'Brow & lash studio',
  mobile: 'Mobile stylist',
  spa: 'Spa & massage',
  makeup: 'Make-up artist',
  tattoo: 'Tattoo studio',
  physio: 'Physiotherapy',
  kids: 'Kids’ hair salon',
};

const SCHEMA_TYPE: Record<string, 'HairSalon' | 'BeautySalon' | 'LocalBusiness'> = {
  hair: 'HairSalon',
  barber: 'HairSalon',
  kids: 'HairSalon',
  nails: 'BeautySalon',
  brows: 'BeautySalon',
  makeup: 'BeautySalon',
  spa: 'BeautySalon',
  mobile: 'BeautySalon',
  tattoo: 'LocalBusiness',
  physio: 'LocalBusiness',
};

const KNOWN_CITIES = ['Berlin', 'Hamburg'];

/** "Torstraße 112, 10119 Berlin" → its parts; anything else → what can be told. */
function parseAddress(shop: SeedShop): { street?: string; zip?: string; city?: string } {
  const address = shop.address ?? '';
  const m = address.match(/^(.*),\s*(\d{5})\s+([^,]+)$/);
  if (m) return { street: m[1].trim(), zip: m[2], city: m[3].trim() };
  const hay = `${address} ${shop.district ?? ''}`;
  return { city: KNOWN_CITIES.find((c) => hay.includes(c)) };
}

/** "Mitte, Berlin" — or just the city for a salon that serves all of it. */
function placeLabel(shop: SeedShop): string {
  const { city } = parseAddress(shop);
  const district = shop.district && !/^citywide$/i.test(shop.district) ? shop.district : '';
  if (district && city && district !== city) return `${district}, ${city}`;
  return city || district;
}

const categoryLabel = (shop: SeedShop) => CATEGORY_LABEL[shop.category] ?? 'Beauty studio';
const hasRating = (shop: SeedShop) => shop.ratingCount > 0 && shop.ratingAvg > 0;

export function shopTitle(shop: SeedShop): string {
  const place = placeLabel(shop);
  return `${shop.name} — ${categoryLabel(shop)}${place ? ` in ${place}` : ''} · book online | ${SITE_NAME}`;
}

const MAX_DESCRIPTION = 160;

/** At most 160 characters, built only from what the salon really offers. */
export function shopDescription(shop: SeedShop): string {
  const place = placeLabel(shop);
  const head = `${shop.name} — ${categoryLabel(shop)}${place ? ` in ${place}` : ''}.`;
  if (head.length > MAX_DESCRIPTION) return `${head.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…`;

  const services = shop.services ?? [];
  // The services a visitor most likely came for go first.
  const names = [...services.filter((s) => s.popular), ...services.filter((s) => !s.popular)].map((s) => s.name.en);
  const rating = hasRating(shop)
    ? `Rated ${shop.ratingAvg.toFixed(1)}/5 (${shop.ratingCount} ${shop.ratingCount === 1 ? 'review' : 'reviews'}).`
    : '';
  const tail = `Book online on ${SITE_NAME}.`;
  const join = (...parts: string[]) => parts.filter(Boolean).join(' ');

  // Richest version that fits wins: shed service names first, then the extras.
  for (let n = Math.min(3, names.length); n >= 0; n--) {
    const offer = n ? `${names.slice(0, n).join(', ')}.` : '';
    for (const candidate of [join(head, offer, rating, tail), join(head, offer, rating), join(head, offer, tail)]) {
      if (candidate.length <= MAX_DESCRIPTION) return candidate;
    }
  }
  return head;
}

/** "€25–€189" from the salon's own price list. */
function priceRange(shop: SeedShop): string | undefined {
  const prices = (shop.services ?? []).map((s) => s.basePriceCents).filter((c) => Number.isFinite(c) && c > 0);
  if (!prices.length) return undefined;
  const min = Math.floor(Math.min(...prices) / 100);
  const max = Math.ceil(Math.max(...prices) / 100);
  return min === max ? `€${min}` : `€${min}–€${max}`;
}

/** schema.org description of a salon, for `<script type="application/ld+json">`. */
export function shopJsonLd(shop: SeedShop): Record<string, unknown> {
  const url = absoluteUrl(shopPath(shop.slug));
  const { street, zip, city } = parseAddress(shop);
  const locality = city || shop.district || undefined;
  const hasGeo =
    !shop.isMobile && Number.isFinite(shop.lat) && Number.isFinite(shop.lng) && !(shop.lat === 0 && shop.lng === 0);

  return {
    '@context': 'https://schema.org',
    '@type': SCHEMA_TYPE[shop.category] ?? 'LocalBusiness',
    '@id': `${url}#business`,
    name: shop.name,
    description: shop.about?.en || shop.tagline?.en || undefined,
    url,
    address: {
      '@type': 'PostalAddress',
      // A mobile stylist has no shop front — only the city they serve.
      ...(street && zip && !shop.isMobile ? { streetAddress: street, postalCode: zip } : {}),
      ...(locality ? { addressLocality: locality } : {}),
      addressCountry: 'DE',
    },
    ...(shop.isMobile && locality ? { areaServed: locality } : {}),
    ...(hasGeo ? { geo: { '@type': 'GeoCoordinates', latitude: shop.lat, longitude: shop.lng } } : {}),
    priceRange: priceRange(shop),
    ...(hasRating(shop)
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: shop.ratingAvg,
            ratingCount: shop.ratingCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    potentialAction: {
      '@type': 'ReserveAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: absoluteUrl(shopBookPath(shop.slug)),
        actionPlatform: ['https://schema.org/DesktopWebPlatform', 'https://schema.org/MobileWebPlatform'],
      },
      result: { '@type': 'Reservation', name: `Appointment at ${shop.name}` },
    },
  };
}

/** JSON for an inline script: `<` escaped so no value can close the tag. */
export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
