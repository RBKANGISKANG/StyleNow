import { isDevice } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { setRunningLate } from '@/core/store';

export const dynamic = 'force-dynamic';

/** "Stuck on the U-Bahn" — the floor must hear it, so it lands server-side. */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  if (typeof body.min !== 'number' || !isDevice(body.deviceId)) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }
  try {
    const b = setRunningLate(params.id, body.deviceId, body.min);
    return NextResponse.json({ lateByMin: b.lateByMin ?? null });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
