import { requireShopAccess, customerDevice } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { consultDone, ensureConsultService } from '@/core/store';
import { badRequest, fail, isDevice } from '@/app/api/_lib/guards';

export const dynamic = 'force-dynamic';

/** Has this device already had its consultation here? */
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const deviceId = customerDevice(req.nextUrl.searchParams.get('deviceId'));
  if (!isDevice(deviceId)) return badRequest();
  return NextResponse.json({ done: consultDone(deviceId, params.id) });
}

/** Make sure the free consultation service exists; returns it. */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id);
  if (denied) return denied;
  try {
    return NextResponse.json({ service: ensureConsultService(params.id) });
  } catch (e) {
    return fail(e);
  }
}
