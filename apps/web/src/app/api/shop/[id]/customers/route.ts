import { requireShopAccess } from '@/app/api/_lib/guards';
import { NextRequest, NextResponse } from 'next/server';
import { clearImportedCustomers, customersForShop, importCustomers, importedCustomerCount, setCustomerNote } from '@/core/store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id);
  if (denied) return denied;
  return NextResponse.json({ customers: customersForShop(params.id), imported: importedCustomerCount(params.id) });
}

export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id, { staff: true });
  if (denied) return denied;
  const body = await req.json().catch(() => null);
  if (typeof body?.key !== 'string') return NextResponse.json({ error: 'missing_key' }, { status: 400 });
  setCustomerNote(params.id, body.key, String(body.note ?? ''));
  return NextResponse.json({ ok: true });
}

/** POST { rows } — bring an existing customer list along (owner only; a row needs a name and a phone or email). */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id);
  if (denied) return denied;
  const body = await req.json().catch(() => null);
  if (!Array.isArray(body?.rows)) return NextResponse.json({ error: 'missing_rows' }, { status: 400 });
  try {
    return NextResponse.json(importCustomers(params.id, body.rows));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}

/** DELETE — throw the imported list away again; bookings are not touched. */
export async function DELETE(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const denied = requireShopAccess(req, params.id);
  if (denied) return denied;
  clearImportedCustomers(params.id);
  return NextResponse.json({ ok: true });
}
