import { NextRequest, NextResponse } from 'next/server';
import { recordBookingFeePaid, confirmBooking, HoldExpired, type PaymentMethod, guaranteeFees, guaranteeOf, guaranteeText, recordCardOnFile, shopById } from '@/core/store';
import { stripeConfigured } from '@/lib/stripe-server';
import { ownBooking } from '@/app/api/_lib/guards';

const METHODS: PaymentMethod[] = ['card', 'paypal', 'apple_pay', 'google_pay', 'sepa', 'at_salon'];
// Confirming as paid by one of these was always trust-the-client — fine while
// the whole checkout was a demo with no processor behind it ("only a masked
// label is accepted here — the client never sends a full PAN"). Once Stripe
// is configured, that same trust becomes a real hole: anyone who knows a
// hold's booking id (which they always do, from their own apiHold call) can
// POST {method:'card'} here directly and walk away with a booking marked
// paid in full, with zero money ever reaching Stripe. Only at_salon — which
// confirmBooking gates for real, against the shop's own setting and any
// deposit requirement — is still this route's business once a real
// processor exists; everything else must go through the verified Stripe
// session/webhook path instead.
const ONLINE_METHODS: PaymentMethod[] = ['card', 'paypal', 'apple_pay', 'google_pay', 'sepa'];

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  if (stripeConfigured() && body?.payment && ONLINE_METHODS.includes(body.payment.method)) {
    return NextResponse.json({ error: 'use_stripe_checkout' }, { status: 403 });
  }
  // Only the device that placed the hold may confirm it.
  const own = ownBooking(params.id, body?.deviceId);
  if ('error' in own) return own.error;
  // only a masked label is accepted here — the client never sends a full PAN
  const payment =
    body?.payment && METHODS.includes(body.payment.method) && typeof body.payment.label === 'string'
      ? { method: body.payment.method as PaymentMethod, label: String(body.payment.label).slice(0, 40) }
      : undefined;
  // Demo checkout only (no processor): the masked label of the made-up card
  // stands in for a saved one. With Stripe, only Stripe can put a card on file.
  if (!stripeConfigured() && payment?.method === 'at_salon' && typeof body?.cardLabel === 'string' && body.cardConsent === true) {
    const lang = body.lang === 'en' ? 'en' : 'de';
    try {
      recordCardOnFile(params.id, { label: body.cardLabel, consentText: guaranteeText(lang, shopById(own.booking.shopId)?.name ?? 'StyleNow', guaranteeOf(params.id) ?? guaranteeFees(own.booking)) });
    } catch {
      return NextResponse.json({ error: 'hold_expired' }, { status: 410 });
    }
  }
  // Without this, a request that simply left the payment out was confirmed
  // and marked as paid in full. Only a booking with nothing left to pay
  // (a free stamp reward, a voucher or package that covers it) may skip it.
  if (!payment && own.booking.quote.totalCents > 0) {
    return NextResponse.json({ error: 'payment_required' }, { status: 400 });
  }
  // Demo checkout only, like the card above: the fee is part of the made-up payment.
  if (!stripeConfigured()) {
    const label = typeof body?.feeLabel === 'string' ? body.feeLabel : payment && ONLINE_METHODS.includes(payment.method) ? payment.label : '';
    if (label) recordBookingFeePaid(params.id, { label });
  }
  try {
    const b = confirmBooking(params.id, payment);
    return NextResponse.json({ id: b.id, reference: b.reference, status: b.status, paidCents: b.paidCents });
  } catch (e) {
    if (e instanceof HoldExpired) {
      return NextResponse.json({ error: 'hold_expired' }, { status: 410 });
    }
    const msg = (e as Error).message;
    return NextResponse.json({ error: msg }, { status: msg === 'card_required' || msg === 'booking_fee_required' ? 402 : 404 });
  }
}
