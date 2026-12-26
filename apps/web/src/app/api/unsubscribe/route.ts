import { NextRequest, NextResponse } from 'next/server';
import { optOutOfMail, shopById } from '@/core/store';
import { linkSignatureOk } from '@/lib/session';

export const dynamic = 'force-dynamic';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const page = (body: string, status = 200) =>
  new NextResponse(
    `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>StyleNow</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:12vh auto;padding:0 20px;color:#1f1a24;line-height:1.5">${body}</body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } },
  );

function target(req: NextRequest): { shopId: string; email: string; name: string } | null {
  const q = req.nextUrl.searchParams;
  const shopId = q.get('s') ?? '';
  const email = (q.get('e') ?? '').toLowerCase();
  if (!shopId || !email || !linkSignatureOk(`unsub:${shopId}:${email}`, q.get('k') ?? '')) return null;
  return { shopId, email, name: shopById(shopId)?.name ?? 'StyleNow' };
}

/** A page with one button: mail scanners open every link, so opening it must not change anything. */
export async function GET(req: NextRequest) {
  const t = target(req);
  if (!t) return page('<h1>Link ungültig · Invalid link</h1>', 400);
  return page(`<h1>Keine E-Mails mehr von ${esc(t.name)}?</h1><p>${esc(t.email)} bekommt dann keine Bewertungsanfragen und Erinnerungen dieses Betriebs mehr. Buchungsbestätigungen kommen weiterhin.<br><small>No more review requests or reminders from this business. Booking confirmations still arrive.</small></p><form method="post"><button style="font:inherit;font-weight:700;padding:12px 22px;border:0;border-radius:999px;background:#e8445a;color:#fff;cursor:pointer">Abmelden · Unsubscribe</button></form>`);
}

/** The button above, and the one-click unsubscribe of mail programs (RFC 8058). */
export async function POST(req: NextRequest) {
  const t = target(req);
  if (!t) return page('<h1>Link ungültig · Invalid link</h1>', 400);
  optOutOfMail(t.shopId, t.email);
  return page(`<h1>Abgemeldet ✓</h1><p>${esc(t.name)} schreibt dir nicht mehr.<br><small>Unsubscribed. You will not hear from this business again.</small></p>`);
}
