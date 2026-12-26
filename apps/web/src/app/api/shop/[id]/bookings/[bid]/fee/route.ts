import { NextRequest, NextResponse } from 'next/server';
import { errStatus, requireShopAccess } from '@/app/api/_lib/guards';
import { getBooking } from '@/core/store';
import { chargeFee, giveFeeBack } from '@/lib/stripe-server';

export const dynamic = 'force-dynamic';

/** POST { action: 'retry' | 'waive' } — owner only: try a declined fee again, or give the fee back. */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string; bid: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const b = getBooking(params.bid);
  if (!b || b.shopId !== params.id) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  try {
    if (body.action === 'retry') await chargeFee(params.bid);
    else if (body.action === 'waive') await giveFeeBack(params.id, params.bid);
    else return NextResponse.json({ error: 'bad_request' }, { status: 400 });
    const f = getBooking(params.bid)?.feeCharge;
    return NextResponse.json({ feeCharge: f ? { status: f.status, cents: f.cents } : null });
  } catch (e) {
    const msg = (e as Error).message;
    return NextResponse.json({ error: msg }, { status: errStatus(msg) });
  }
}
