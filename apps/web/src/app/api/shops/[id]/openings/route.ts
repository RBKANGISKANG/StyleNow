import { customerDevice } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { nextOpenings } from '@/core/store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const q = req.nextUrl.searchParams;
  const serviceIds = (q.get('serviceIds') ?? '').split(',').filter(Boolean);
  if (serviceIds.length === 0) return NextResponse.json({ error: 'service_required' }, { status: 400 });
  const limit = Number(q.get('limit') ?? 6);
  return NextResponse.json({
    openings: nextOpenings(params.id, serviceIds, (customerDevice(q.get('deviceId')) ?? ''), { limit }),
  });
}
