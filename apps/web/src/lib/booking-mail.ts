/**
 * What people hear about a booking: confirmation, day-before reminder,
 * cancellation and moves for the guest; a "new booking" alert for the salon.
 * Server only. Started once from instrumentation.ts.
 */
import {
  accountByEmail,
  bookingsDueReminder,
  markReminded,
  onBookingEvent,
  shopById,
  shopContactEmail,
  type Booking,
  type BookingEvent,
} from '@/core/store';
import { sendEmail, sendSms, siteOrigin } from './notify';
import { pushBookingEvent } from './push-events';

const REMINDER_EVERY_MS = Number(process.env.STYLENOW_REMINDER_TICK_MS) || 5 * 60e3;
/** How long before the visit the reminder goes out (default 24 h). */
const REMINDER_HOURS = Number(process.env.STYLENOW_REMINDER_HOURS) || 24;

function lang(b: Booking): 'de' | 'en' {
  const pref = b.guestEmail ? accountByEmail(b.guestEmail)?.profile.preferredLanguage : undefined;
  return pref === 'en' ? 'en' : 'de';
}

function when(b: Booking, l: 'de' | 'en'): string {
  return new Date(b.startsAt).toLocaleString(l === 'de' ? 'de-DE' : 'en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin',
  });
}

const eur = (c: number, l: 'de' | 'en') => new Intl.NumberFormat(l === 'de' ? 'de-DE' : 'en-GB', { style: 'currency', currency: 'EUR' }).format(c / 100);

function texts(event: BookingEvent | 'reminder', b: Booking) {
  const l = lang(b);
  const shop = shopById(b.shopId);
  const name = shop?.name ?? 'StyleNow';
  const at = when(b, l);
  const addr = shop?.address ?? '';
  const link = `${siteOrigin()}/bookings`;
  const de = l === 'de';
  const policy = de
    ? `Kostenlos stornieren bis ${b.policySnapshot.freeUntilHours} Std. vorher.`
    : `Free cancellation until ${b.policySnapshot.freeUntilHours} h before.`;
  // StyleNow's own fee is not part of the salon's price, so it gets its own line.
  const f = b.bookingFee && b.bookingFee.status !== 'due' ? b.bookingFee : null;
  const feePaid = f ? (de ? `\nStyleNow Buchungsgebühr (online bezahlt): ${eur(f.cents, l)}` : `\nStyleNow booking fee (paid online): ${eur(f.cents, l)}`) : '';
  const feeAfter = !f
    ? ''
    : f.status === 'paid'
      ? de ? `\nDie Buchungsgebühr von ${eur(f.cents, l)} wird nicht erstattet.` : `\nThe booking fee of ${eur(f.cents, l)} is not refunded.`
      : de ? `\nDie Buchungsgebühr von ${eur(f.cents, l)} bekommst du zurück.` : `\nYou get the booking fee of ${eur(f.cents, l)} back.`;
  switch (event) {
    case 'confirmed':
      return {
        subject: de ? `Termin bestätigt: ${name}, ${at}` : `Booking confirmed: ${name}, ${at}`,
        text: de
          ? `Hallo ${b.guestName},\n\ndein Termin ist bestätigt.\n\n${name}\n${at}\n${addr}\nBuchungsnummer: ${b.reference}\nGesamt: ${eur(b.quote.totalCents, l)}${feePaid}\n\n${policy}\n\nDeine Termine:\n${link}`
          : `Hi ${b.guestName},\n\nyour booking is confirmed.\n\n${name}\n${at}\n${addr}\nReference: ${b.reference}\nTotal: ${eur(b.quote.totalCents, l)}${feePaid}\n\n${policy}\n\nYour bookings:\n${link}`,
        sms: de ? `StyleNow: Termin bestätigt bei ${name}, ${at}. Nr. ${b.reference}` : `StyleNow: booked at ${name}, ${at}. Ref ${b.reference}`,
      };
    case 'reminder':
      return {
        subject: de ? `Erinnerung: morgen bei ${name}` : `Reminder: tomorrow at ${name}`,
        text: de
          ? `Hallo ${b.guestName},\n\nkleine Erinnerung an deinen Termin:\n\n${name}\n${at}\n${addr}\n\nDu schaffst es nicht? ${policy} Bitte sag rechtzeitig ab, damit jemand anderes den Platz bekommt:\n${link}`
          : `Hi ${b.guestName},\n\na quick reminder of your appointment:\n\n${name}\n${at}\n${addr}\n\nCan't make it? ${policy} Please cancel in time so someone else can have the slot:\n${link}`,
        sms: de ? `Erinnerung: ${name}, ${at}. Absagen: ${link}` : `Reminder: ${name}, ${at}. Cancel: ${link}`,
      };
    case 'cancelled': {
      if (b.status === 'no_show') {
        return {
          subject: de ? `Verpasster Termin: ${name}, ${at}` : `Missed appointment: ${name}, ${at}`,
          text: de
            ? `Hallo ${b.guestName},\n\ndu warst zu deinem Termin bei ${name} am ${at} nicht da. Falls das ein Irrtum ist, melde dich bitte direkt beim Betrieb.\n\nNeuen Termin buchen:\n${siteOrigin()}`
            : `Hi ${b.guestName},\n\nyou did not turn up for your appointment at ${name} on ${at}. If that is a mistake, please contact the business directly.\n\nBook again:\n${siteOrigin()}`,
          sms: de ? `StyleNow: Termin bei ${name} (${at}) verpasst.` : `StyleNow: missed appointment at ${name} (${at}).`,
        };
      }
      const refund = b.cancellation?.refundCents ?? 0;
      return {
        subject: de ? `Termin storniert: ${name}, ${at}` : `Booking cancelled: ${name}, ${at}`,
        text: de
          ? `Hallo ${b.guestName},\n\ndein Termin bei ${name} am ${at} wurde storniert.${refund > 0 ? `\nErstattung: ${eur(refund, l)} — sie erscheint in wenigen Tagen auf deiner Karte.` : ''}${feeAfter}\n\nNeuen Termin buchen:\n${siteOrigin()}`
          : `Hi ${b.guestName},\n\nyour booking at ${name} on ${at} was cancelled.${refund > 0 ? `\nRefund: ${eur(refund, l)} — it reaches your card within a few days.` : ''}${feeAfter}\n\nBook again:\n${siteOrigin()}`,
        sms: de ? `StyleNow: Termin bei ${name} (${at}) storniert.` : `StyleNow: your booking at ${name} (${at}) was cancelled.`,
      };
    }
    case 'moved':
      return {
        subject: de ? `Neue Zeit: ${name}, ${at}` : `New time: ${name}, ${at}`,
        text: de
          ? `Hallo ${b.guestName},\n\ndein Termin bei ${name} hat eine neue Zeit:\n${at}\n\nDeine Termine:\n${link}`
          : `Hi ${b.guestName},\n\nyour booking at ${name} has a new time:\n${at}\n\nYour bookings:\n${link}`,
        sms: de ? `StyleNow: neue Zeit bei ${name}: ${at}` : `StyleNow: new time at ${name}: ${at}`,
      };
  }
}

/** Every guest email carries a quiet "own a business? join free" line. */
function poweredBy(b: Booking): string {
  const de = lang(b) === 'de';
  const url = `${siteOrigin()}/partner?utm_source=email`;
  return de
    ? `\n\n—\nGebucht mit StyleNow. Eigenes Studio oder eigener Salon? Für Betriebe ist StyleNow kostenlos:\n${url}`
    : `\n\n—\nBooked with StyleNow. Own a salon or studio? StyleNow is free for businesses:\n${url}`;
}

async function tellGuest(event: BookingEvent | 'reminder', b: Booking): Promise<boolean> {
  const t = texts(event, b);
  let sent = false;
  if (b.guestEmail) sent = (await sendEmail(b.guestEmail, t.subject, `${t.text}${poweredBy(b)}`)) || sent;
  // SMS only for the two that prevent no-shows, so the salon's SMS bill stays small.
  if (b.guestPhone && (event === 'reminder' || event === 'confirmed')) sent = (await sendSms(b.guestPhone, t.sms)) || sent;
  return sent;
}

/** Money left (or went back to) a card without the guest being there: always say so, with the reason. */
export async function tellFee(kind: 'paid' | 'failed' | 'refunded', b: Booking, cents: number, cardLabel: string): Promise<void> {
  if (!b.guestEmail) return;
  const l = lang(b);
  const de = l === 'de';
  const name = shopById(b.shopId)?.name ?? 'StyleNow';
  const why = b.status === 'no_show' ? (de ? 'nicht wahrgenommener Termin' : 'missed appointment') : de ? 'späte Absage' : 'late cancellation';
  const amount = eur(cents, l);
  const head = de ? `Hallo ${b.guestName},\n\n` : `Hi ${b.guestName},\n\n`;
  const facts = `${name}\n${when(b, l)}\n${de ? 'Buchungsnummer' : 'Reference'}: ${b.reference}`;
  const help = de ? `Ist das ein Irrtum? Dann melde dich bitte direkt bei ${name} – der Betrieb kann die Gebühr zurückgeben.` : `Is this a mistake? Please contact ${name} directly – they can give the fee back.`;
  if (kind === 'paid') {
    await sendEmail(b.guestEmail, de ? `Gebühr ${amount}: ${why}` : `Fee ${amount}: ${why}`, `${head}${de ? `wie bei der Buchung vereinbart, wurden ${amount} von deiner Karte ${cardLabel} abgebucht (${why}).` : `as agreed when you booked, ${amount} was charged to your card ${cardLabel} (${why}).`}\n\n${facts}\n\n${help}`);
  } else if (kind === 'refunded') {
    await sendEmail(b.guestEmail, de ? `Gebühr zurückerstattet: ${amount}` : `Fee refunded: ${amount}`, `${head}${de ? `${name} hat dir die Gebühr von ${amount} erlassen. Das Geld ist in wenigen Tagen wieder auf deiner Karte.` : `${name} has given the ${amount} fee back. It reaches your card within a few days.`}\n\n${facts}`);
  } else {
    await sendEmail(b.guestEmail, de ? `Offene Gebühr: ${amount}` : `Open fee: ${amount}`, `${head}${de ? `die vereinbarte Gebühr von ${amount} (${why}) konnte nicht von deiner Karte ${cardLabel} abgebucht werden. Bitte kläre das direkt mit ${name}.` : `the agreed fee of ${amount} (${why}) could not be charged to your card ${cardLabel}. Please settle this directly with ${name}.`}\n\n${facts}`);
  }
}

async function tellShop(event: BookingEvent, b: Booking): Promise<void> {
  const to = shopContactEmail(b.shopId);
  if (!to) return;
  const at = when(b, 'de');
  const subject =
    event === 'confirmed' ? `Neue Buchung: ${b.guestName}, ${at}` : event === 'cancelled' ? `Storniert: ${b.guestName}, ${at}` : `Verschoben: ${b.guestName}, ${at}`;
  await sendEmail(to, subject, `${subject}\nBuchungsnummer: ${b.reference}\n\nKalender öffnen:\n${siteOrigin()}/dashboard`);
}

let started = false;

export function startBookingMail(): void {
  if (started) return;
  started = true;
  onBookingEvent((event, b) => {
    void tellGuest(event, b);
    void tellShop(event, b);
  });
  const tick = async () => {
    for (const b of bookingsDueReminder(Date.now(), REMINDER_HOURS * 36e5)) {
      markReminded(b.id); // first, so a slow mail server can never cause a second reminder
      pushBookingEvent('reminder', b);
      await tellGuest('reminder', b);
    }
  };
  setInterval(() => void tick(), REMINDER_EVERY_MS).unref?.();
  void tick();
}
