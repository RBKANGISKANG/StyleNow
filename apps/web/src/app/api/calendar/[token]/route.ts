import { NextRequest, NextResponse } from 'next/server';
import { calendarFeedEvents } from '@/core/store';
import { icsFeed } from '@/lib/ics-feed';

export const dynamic = 'force-dynamic';

/** GET /api/calendar/<secret>.ics — the address itself is the key; resetting it in the dashboard ends access. */
export async function GET(_req: NextRequest, props: { params: Promise<{ token: string }> }) {
  const token = (await props.params).token.replace(/\.ics$/, '');
  const feed = calendarFeedEvents(token);
  if (!feed) return new NextResponse('not found', { status: 404 });
  return new NextResponse(icsFeed(feed.name, feed.events, !feed.staffId), {
    headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'content-disposition': 'inline; filename="stylenow.ics"' },
  });
}
