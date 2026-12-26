import { requireShopAccess } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { setBookingStatus } from '@/core/store';
import { chargeFee, refundThroughStripe, sendPayout } from '@/lib/stripe-server';
import { errStatus } from '@/app/api/_lib/guards';

export const dynamic = 'force-dynamic';

const ALLOWED = ['completed', 'no_show', 'cancelled_by_shop'] as const;

export async function POST(req: NextRequest, props: { params: Promise<{ id: string; bid: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id, { staff: true });
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  if (!ALLOWED.includes(body.status)) {
    return NextResponse.json({ error: 'invalid_status' }, { status: 400 });
  }
  try {
    const settledBy = body.settledBy === 'cash' || body.settledBy === 'card' ? body.settledBy : undefined;
    const b = setBookingStatus(params.id, params.bid, body.status, settledBy);
    // A shop calling a visit off owes the money back — send it, don't just
    // write it down. No-ops when the visit was never paid by card.
    const sent = b.status === 'completed' ? 0 : await refundThroughStripe(params.bid);
    // The visit happened: now the salon is paid. A no-show fee stays with the platform.
    if (b.status === 'completed') await sendPayout(params.bid);
    // A no-show with a card on file: take the agreed fee. In every other case the card is deleted.
    await chargeFee(params.bid);
    return NextResponse.json({
      id: b.id,
      status: b.status,
      cancellation: b.cancellation ?? null,
      stripeRefundedCents: sent,
      feeCharge: b.feeCharge ? { status: b.feeCharge.status, cents: b.feeCharge.cents } : null,
    });
  } catch (e) {
    const msg = (e as Error).message;
    return NextResponse.json({ error: msg }, { status: errStatus(msg) });
  }
}
