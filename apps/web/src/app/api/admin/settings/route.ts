import { NextRequest, NextResponse } from 'next/server';
import { platformSettings, setBookingFee, setCommission, setGermanCash, setOwnCustomersFree, setRequireApproval } from '@/core/store';
import { requireAdmin, badRequest } from '../../_lib/guards';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  return NextResponse.json({ settings: platformSettings() });
}

export async function PATCH(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const body = await req.json().catch(() => null);
  const hasApproval = typeof body?.requireApproval === 'boolean';
  const hasOwn = typeof body?.ownCustomersFree === 'boolean';
  const hasCash = typeof body?.germanCash === 'boolean';
  const hasCommission = typeof body?.commission === 'boolean';
  const hasFee = typeof body?.bookingFeeOn === 'boolean' || typeof body?.bookingFeeCents === 'number';
  if (!hasApproval && !hasOwn && !hasCash && !hasCommission && !hasFee) return badRequest();
  if (hasFee) {
    try {
      setBookingFee({ on: typeof body.bookingFeeOn === 'boolean' ? body.bookingFeeOn : undefined, cents: typeof body.bookingFeeCents === 'number' ? body.bookingFeeCents : undefined });
    } catch {
      return badRequest(); // outside the allowed amounts: nothing was changed
    }
  }
  if (hasApproval) setRequireApproval(body.requireApproval);
  if (hasOwn) setOwnCustomersFree(body.ownCustomersFree);
  if (hasCash) setGermanCash(body.germanCash);
  if (hasCommission) setCommission(body.commission);
  return NextResponse.json({ settings: platformSettings() });
}
