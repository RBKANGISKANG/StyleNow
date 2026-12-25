import { customerDevice } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { giftCardsForDevice } from '@/core/store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const deviceId = (customerDevice(req.nextUrl.searchParams.get('deviceId')) ?? '');
  return NextResponse.json({ cards: deviceId ? giftCardsForDevice(deviceId) : [] });
}
