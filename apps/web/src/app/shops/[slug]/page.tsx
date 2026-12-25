import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { shopBySlug, allShops } from '@/core/store';
import { ShopDetail } from './ShopDetail';
import { shopDetailData } from '@/lib/shop-data';
import { OG_IMAGE, SITE_NAME, jsonLdScript, shopDescription, shopJsonLd, shopPath, shopTitle } from '@/lib/seo';

export function generateStaticParams() {
  return allShops().map((s) => ({ slug: s.slug }));
}

/** What an unknown slug gets: a title that is still true, and no index entry. */
const GENERIC_METADATA: Metadata = {
  title: `Salons, barbers & beauty studios · book online | ${SITE_NAME}`,
  robots: { index: false, follow: true },
};

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  try {
    const { slug } = await props.params;
    const shop = shopBySlug(slug);
    if (!shop) return GENERIC_METADATA;

    const title = shopTitle(shop);
    const description = shopDescription(shop);
    // Relative: resolved against the layout's metadataBase (site URL + base path).
    const url = shopPath(shop.slug);
    return {
      title,
      description,
      alternates: { canonical: url },
      openGraph: {
        type: 'website',
        siteName: SITE_NAME,
        locale: 'en_GB',
        title,
        description,
        url,
        images: [OG_IMAGE],
      },
    };
  } catch {
    // Metadata is never worth a failed page.
    return GENERIC_METADATA;
  }
}

export default async function ShopPage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const shop = shopBySlug(params.slug);
  if (!shop) notFound();

  // Serialize exactly what the client view needs.
  const data = shopDetailData(shop);

  return (
    <>
      <ShopDetail shop={data} />
      {/* Structured data for search engines; `<` is escaped by jsonLdScript. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(shopJsonLd(shop)) }} />
    </>
  );
}
