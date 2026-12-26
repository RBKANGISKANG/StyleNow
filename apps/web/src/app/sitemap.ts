import type { MetadataRoute } from 'next';
import { SHOPS } from '@/core/seed';
import { absoluteUrl, shopPath } from '@/lib/seo';

// Built once at build time. The static export requires this to be explicit
// for every route handler, and sitemap.ts is one.
export const dynamic = 'force-static';

/** Public pages worth a crawler's time. Account, dashboard and admin stay out. */
const PAGES: Array<{ path: string; priority: number; changeFrequency: 'daily' | 'weekly' | 'monthly' | 'yearly' }> = [
  { path: '/', priority: 1, changeFrequency: 'daily' },
  { path: '/deals', priority: 0.8, changeFrequency: 'daily' },
  { path: '/pricing', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/partner', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/help', priority: 0.5, changeFrequency: 'monthly' },
  { path: '/about', priority: 0.5, changeFrequency: 'monthly' },
  { path: '/contact', priority: 0.4, changeFrequency: 'yearly' },
  { path: '/imprint', priority: 0.2, changeFrequency: 'yearly' },
  { path: '/privacy', priority: 0.2, changeFrequency: 'yearly' },
  { path: '/terms', priority: 0.2, changeFrequency: 'yearly' },
  { path: '/partner-terms', priority: 0.2, changeFrequency: 'yearly' },
  { path: '/dpa', priority: 0.2, changeFrequency: 'yearly' },
];

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    ...PAGES.map((p) => ({ url: absoluteUrl(p.path), changeFrequency: p.changeFrequency, priority: p.priority })),
    ...SHOPS.map((s) => ({
      url: absoluteUrl(shopPath(s.slug)),
      changeFrequency: 'weekly' as const,
      priority: 0.9,
    })),
  ];
}
