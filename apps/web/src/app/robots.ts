import type { MetadataRoute } from 'next';
import { absoluteUrl } from '@/lib/seo';

// Built once at build time. The static export requires this to be explicit
// for every route handler, and robots.ts is one.
export const dynamic = 'force-static';

// robots.txt paths are matched from the host root, so they carry the base path.
const BASE = (process.env.NEXT_PUBLIC_BASE_PATH ?? '').replace(/\/+$/, '');

/** Signed-in and operator areas: nothing there is meant for a search result. */
const PRIVATE = ['/admin', '/dashboard', '/api', '/account', '/bookings', '/messages', '/my-day'];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: `${BASE}/`,
      disallow: PRIVATE.map((p) => `${BASE}${p}`),
    },
    sitemap: absoluteUrl('/sitemap.xml'),
  };
}
