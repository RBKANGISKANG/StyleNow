import type { Metadata, Viewport } from 'next';
import './globals.css';
import { I18nProvider } from '@/lib/i18n';
import { AuthProvider } from '@/lib/auth';
import { DesignProvider, THEME_BOOT } from '@/lib/design';
import { Header, BottomNav } from '@/components/Header';
import { Footer } from '@/components/Footer';
import { ServiceWorker } from '@/components/ServiceWorker';
import { NativePushTaps } from '@/components/PushSettings';
import { RefCapture } from '@/components/RefCapture';
import { METADATA_BASE, OG_IMAGE, SITE_NAME } from '@/lib/seo';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

const TITLE = 'StyleNow — beauty, booked in a minute';
const DESCRIPTION = 'Salons, barbers, nails & brows near you. Live availability, fair prices, instant booking.';

export const metadata: Metadata = {
  // Site URL + base path: every relative metadata URL below, and in the pages,
  // resolves from here (canonical links, og:url, og:image).
  metadataBase: METADATA_BASE,
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    locale: 'en_GB',
    title: TITLE,
    description: DESCRIPTION,
    // './' = the page being rendered, so a page that inherits this block
    // still reports its own address.
    url: './',
    images: [OG_IMAGE],
  },
  manifest: `${BASE}/manifest.webmanifest`,
  icons: {
    icon: `${BASE}/icons/icon-192.png`,
    apple: `${BASE}/icons/icon-180.png`,
  },
  appleWebApp: { capable: true, title: 'StyleNow', statusBarStyle: 'default' },
};

export const viewport: Viewport = { themeColor: '#f0566e' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-design="studio" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..800&family=Inter:wght@400;500;600;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        {/* First thing in <body>, not in <head>: it runs before any content is
            painted (no theme flash), and React 19 hydrates cleanly around it.
            Changing <html> from a script in <head> made React lose its place
            there and report hydration errors (#418). */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
        <I18nProvider>
          <AuthProvider>
            <DesignProvider>
              <Header />
              <main className="shell">{children}</main>
              <Footer />
              <BottomNav />
              <ServiceWorker />
              <RefCapture />
              <NativePushTaps />
            </DesignProvider>
          </AuthProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
