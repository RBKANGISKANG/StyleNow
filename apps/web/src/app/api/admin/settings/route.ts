import { NextRequest, NextResponse } from 'next/server';
import { platformSettings, setOwnCustomersFree, setRequireApproval } from '@/core/store';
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
  if (!hasApproval && !hasOwn) return badRequest();
  if (hasApproval) setRequireApproval(body.requireApproval);
  if (hasOwn) setOwnCustomersFree(body.ownCustomersFree);
  return NextResponse.json({ settings: platformSettings() });
}
