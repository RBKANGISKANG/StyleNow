import { NextRequest, NextResponse } from 'next/server';
import { bookingFeeFor } from '@/core/store';
import { customerDevice } from '@/app/api/_lib/guards';

export const dynamic = 'force-dynamic';

/**
 * StyleNow's booking fee, so every page can name it before anybody books:
 * the general amount, or with a business and the caller's own device what
 * this person would pay there. The amount that counts is fixed with the hold.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const shopId = q.get('shopId');
  const deviceId = customerDevice(q.get('deviceId'));
  return NextResponse.json({
    cents: shopId && deviceId ? bookingFeeFor({ shopId, deviceId, source: q.get('source') === 'salon_link' ? 'salon_link' : 'marketplace' }) : bookingFeeFor(),
  });
}
