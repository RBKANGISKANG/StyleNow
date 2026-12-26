import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireShopAccess } from '@/app/api/_lib/guards';
import { calendarFeedOf, removeCalendarFeed, setCalendarFeed } from '@/core/store';
import { siteOrigin } from '@/lib/notify';
import { originFor } from '@/lib/stripe-server';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string }> };

/** The whole business: owner only. One team member's own appointments: that member too. */
async function open(req: NextRequest, props: Props) {
  const { id } = await props.params;
  const staffId = req.nextUrl.searchParams.get('staffId') || null;
  const denied = requireShopAccess(req, id, staffId ? { staff: true, ownStaffId: staffId } : {});
  return { id, staffId, denied, view: () => {
    const token = calendarFeedOf(id, staffId);
    return NextResponse.json({ url: token ? `${siteOrigin(originFor(req))}/api/calendar/${token}.ics` : null });
  } };
}

export async function GET(req: NextRequest, props: Props) {
  const x = await open(req, props);
  return x.denied ?? x.view();
}

/** Create the address, or replace it with a new one (the old one stops working). */
export async function POST(req: NextRequest, props: Props) {
  const x = await open(req, props);
  if (x.denied) return x.denied;
  try {
    setCalendarFeed(x.id, x.staffId, randomBytes(32).toString('base64url'));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 404 });
  }
  return x.view();
}

export async function DELETE(req: NextRequest, props: Props) {
  const x = await open(req, props);
  if (x.denied) return x.denied;
  removeCalendarFeed(x.id, x.staffId);
  return x.view();
}
