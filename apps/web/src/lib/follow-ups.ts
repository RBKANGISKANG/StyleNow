/**
 * Follow-up emails a business sends by itself: a review request after the
 * visit and "we miss you" after a long break. Server only; the rules about
 * who may be written to live in the engine (consent, opt-out, once only).
 */
import { markFollowUpSent, reviewRequestsDue, shopById, winbacksDue, accountByEmail, type Booking } from '@/core/store';
import { emailConfigured, sendEmail, siteOrigin } from './notify';
import { signLink } from './session';
import { stripeConfigured, sweepCards } from './stripe-server';

const TICK_MS = Number(process.env.STYLENOW_FOLLOWUP_TICK_MS) || 10 * 60e3;
/** Nobody wants advertising at night. Berlin time, "from-to". */
const [FROM, TO] = (process.env.STYLENOW_FOLLOWUP_HOURS || '9-19').split('-').map(Number);
const REVIEW_AFTER_HOURS = process.env.STYLENOW_REVIEW_AFTER_HOURS ? Number(process.env.STYLENOW_REVIEW_AFTER_HOURS) : 2;

export function unsubscribeUrl(shopId: string, email: string): string {
  const q = new URLSearchParams({ s: shopId, e: email.toLowerCase(), k: signLink(`unsub:${shopId}:${email.toLowerCase()}`) });
  return `${siteOrigin()}/api/unsubscribe?${q}`;
}

function message(kind: 'review' | 'winback', b: Booking): { subject: string; text: string } {
  const shop = shopById(b.shopId)!;
  const de = accountByEmail(b.guestEmail!)?.profile.preferredLanguage !== 'en';
  const stop = unsubscribeUrl(b.shopId, b.guestEmail!);
  const foot = de
    ? `\n\n—\nDu bekommst diese E-Mail von ${shop.name} (${shop.address}) über StyleNow, weil du beim Buchen zugestimmt hast. Keine weiteren E-Mails dieser Art:\n${stop}`
    : `\n\n—\nYou receive this email from ${shop.name} (${shop.address}) via StyleNow because you agreed to it when booking. No more emails like this:\n${stop}`;
  if (kind === 'review') {
    const link = `${siteOrigin()}/bookings?review=${encodeURIComponent(b.id)}`;
    return de
      ? { subject: `Wie war es bei ${shop.name}?`, text: `Hallo ${b.guestName},\n\ndanke für deinen Besuch bei ${shop.name}! Magst du kurz sagen, wie es war? Das hilft dem Betrieb und allen, die noch suchen.\n${link}${foot}` }
      : { subject: `How was ${shop.name}?`, text: `Hi ${b.guestName},\n\nthank you for visiting ${shop.name}! Would you tell us how it was? It helps the business and everyone still looking.\n${link}${foot}` };
  }
  const link = `${siteOrigin()}/shops/${shop.slug}/book?service=${encodeURIComponent(b.serviceIds[0])}`;
  return de
    ? { subject: `${shop.name} würde sich freuen, dich wiederzusehen`, text: `Hallo ${b.guestName},\n\ndein letzter Besuch bei ${shop.name} ist eine Weile her. Lust auf einen neuen Termin? Hier siehst du die freien Zeiten:\n${link}${foot}` }
    : { subject: `${shop.name} would love to see you again`, text: `Hi ${b.guestName},\n\nit has been a while since your last visit to ${shop.name}. Fancy a new appointment? Here are the free times:\n${link}${foot}` };
}

async function send(kind: 'review' | 'winback', b: Booking): Promise<void> {
  markFollowUpSent(b.id, kind); // first: a slow mail server must never cause a second one
  const { subject, text } = message(kind, b);
  await sendEmail(b.guestEmail!, subject, text, {
    'List-Unsubscribe': `<${unsubscribeUrl(b.shopId, b.guestEmail!)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  });
}

export function startFollowUps(): void {
  const g = globalThis as typeof globalThis & { __stylenowFollowUps?: boolean };
  if (g.__stylenowFollowUps) return;
  g.__stylenowFollowUps = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (stripeConfigured()) await sweepCards();
      const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/Berlin' }).format(new Date())) % 24;
      if (!emailConfigured() || hour < FROM || hour >= TO) return;
      for (const b of reviewRequestsDue(Date.now(), REVIEW_AFTER_HOURS * 36e5)) await send('review', b);
      for (const b of winbacksDue()) await send('winback', b);
    } catch (e) {
      console.error('[stylenow] follow-ups:', (e as Error).message);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), TICK_MS).unref?.();
}
