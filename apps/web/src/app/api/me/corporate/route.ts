import { customerDevice } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { companyStatement, myCorporateBatches } from '@/core/store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const deviceId = (customerDevice(req.nextUrl.searchParams.get('deviceId')) ?? '');
  if (req.nextUrl.searchParams.get('statement') === '1') {
    return NextResponse.json({ statement: companyStatement(deviceId) });
  }
  return NextResponse.json({ batches: deviceId ? myCorporateBatches(deviceId) : [] });
}
