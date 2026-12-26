import { NextRequest, NextResponse } from 'next/server';
import { isDevice } from '@/app/api/_lib/guards';
import { cardHoldRequired, extendHold, getBooking, type Booking } from '@/core/store';
import { bookingFeeLine, originFor, stripe, stripeConfigured } from '@/lib/stripe-server';

export const dynamic = 'force-dynamic';

const SESSION_MINUTES = 30;
const HOLD_BUFFER_MINUTES = 5;

/**
 * Save a card as a guarantee for a pay-at-the-salon booking. Nothing is
 * charged: this is a Checkout Session in "setup" mode. Only when the booking
 * carries StyleNow's booking fee is it a "payment" of just that fee, which
 * saves the card in the same step. The fee amounts come
 * from the booking's own policy, never from the request, and the bookings are
 * confirmed by the server once Stripe says the card was saved.
 */
export async function POST(req: NextRequest) {
  if (!stripeConfigured()) return NextResponse.json({ error: 'stripe_not_configured' }, { status: 501 });
  const body = await req.json().catch(() => ({}));
  const ids = [...new Set((Array.isArray(body.bookingIds) ? body.bookingIds : []).map(String))].filter(Boolean).slice(0, 8) as string[];
  if (!ids.length || !isDevice(body.deviceId)) return NextResponse.json({ error: 'missing_booking' }, { status: 400 });
  if (body.consent !== true) return NextResponse.json({ error: 'consent_required' }, { status: 400 });
  const seats: Booking[] = [];
  for (const id of ids) {
    const b = getBooking(id);
    if (!b) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    if (b.deviceId !== body.deviceId) return NextResponse.json({ error: 'not_yours' }, { status: 403 });
    if (b.status !== 'hold' && b.status !== 'pending_payment') return NextResponse.json({ error: b.status === 'confirmed' ? 'already_confirmed' : 'hold_expired' }, { status: b.status === 'confirmed' ? 409 : 410 });
    if (b.holdExpiresAt && b.holdExpiresAt < Date.now()) return NextResponse.json({ error: 'hold_expired' }, { status: 410 });
    seats.push(b);
  }
  if (!seats.some(cardHoldRequired)) return NextResponse.json({ error: 'no_card_needed' }, { status: 400 });

  if (seats.some((b) => b.duoId && !ids.includes(b.duoId) && getBooking(b.duoId)?.bookingFee?.status === 'due')) return NextResponse.json({ error: 'missing_booking' }, { status: 400 });
  const feeCents = seats.reduce((n, b) => n + (b.bookingFee?.status === 'due' ? b.bookingFee.cents : 0), 0);

  const metadata = { kind: 'card_hold', bookingIds: ids.join(','), lang: body.lang === 'en' ? 'en' : 'de' };
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_MINUTES * 60;
  try {
    const customer = await stripe().customers.create({
      name: seats[0].guestName,
      ...(seats[0].guestEmail ? { email: seats[0].guestEmail } : {}),
      metadata: { bookingIds: ids.join(',') },
    });
    const session = await stripe().checkout.sessions.create({
      ...(feeCents
        ? { mode: 'payment' as const, line_items: [bookingFeeLine(feeCents, metadata.lang === 'en' ? 'en' : 'de')], payment_intent_data: { metadata, setup_future_usage: 'off_session' as const } }
        : { mode: 'setup' as const, setup_intent_data: { metadata } }),
      ui_mode: 'embedded_page',
      customer: customer.id,
      payment_method_types: ['card'],
      expires_at: expiresAt,
      metadata,
      return_url: `${originFor(req)}/api/stripe/session?id={CHECKOUT_SESSION_ID}&redirect=1`,
    });
    for (const id of ids) extendHold(id, (expiresAt + HOLD_BUFFER_MINUTES * 60) * 1000);
    return NextResponse.json({ clientSecret: session.client_secret, sessionId: session.id, holdExpiresAt: (expiresAt + HOLD_BUFFER_MINUTES * 60) * 1000 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
