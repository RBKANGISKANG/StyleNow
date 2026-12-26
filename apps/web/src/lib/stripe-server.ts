/**
 * The real processor, when there is one.
 *
 * StyleNow runs in two shapes: a static export with no server at all, and a
 * Next.js server with `/api` routes. Only the server can hold a secret key,
 * so Stripe is wired there and the demo checkout stays the fallback in the
 * static export. Nothing in this module is imported by client code
 * — the secret key must never reach a browser bundle.
 *
 * Configure it by setting STRIPE_SECRET_KEY (and, for the client, the
 * publishable key in NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY). With neither set the
 * app behaves exactly as it did before: a demo form that charges nobody.
 */
import Stripe from 'stripe';
import {
  beginFeeCharge,
  bookingsWithStaleCards,
  feeChargesPending,
  finishFeeCharge,
  forgetCard,
  guaranteeFees,
  guaranteeOf,
  guaranteeText,
  recordCardOnFile,
  shopById,
  takeBackFeePayout,
  undoFeeRefund,
  waiveFee,
  confirmBooking,
  getBooking,
  HoldExpired,
  markStripeRefunded,
  recordStripeCharge,
  recordBookingFeePaid,
  releaseBookingFee,
  markBookingFeeRefunded,
  bookingFeeRefundsDue,
  setPayoutAccount,
  oweCommission,
  preparePayout,
  markPayout,
  waitingPayouts,
  payoutAccount,
  stripeRefundableCents,
  unmarkStripeRefunded,
  type PaymentMethod,
} from '@/core/store';
import { tellFee } from './booking-mail';

const METHODS: PaymentMethod[] = ['card', 'paypal', 'apple_pay', 'google_pay', 'sepa', 'at_salon'];

let client: Stripe | null = null;

export function stripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY && publishableKey());
}

export function publishableKey(): string {
  return process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';
}

/** The SDK, built once. Throws rather than half-working with no key. */
export function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('stripe_not_configured');
  // Tests point the SDK at a local stand-in; only ever with a test key, so a
  // stray setting can never send live payments anywhere but Stripe.
  const base = key.startsWith('sk_test_') && process.env.STRIPE_API_BASE ? new URL(process.env.STRIPE_API_BASE) : null;
  if (!client) client = new Stripe(key, { typescript: true, ...(base ? { host: base.hostname, port: Number(base.port) || undefined, protocol: base.protocol === 'http:' ? 'http' : 'https' } : {}) });
  return client;
}

/**
 * Where Stripe sends the guest back to. Behind a proxy the request's own host
 * is the only honest answer, but an explicitly configured origin wins so a
 * deployment can pin it.
 */
export function originFor(req: Request): string {
  const configured = process.env.NEXT_PUBLIC_SITE_ORIGIN;
  if (configured) return configured.replace(/\/$/, '');
  const proto = req.headers.get('x-forwarded-proto') ?? 'http';
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? 'localhost:3000';
  return `${proto}://${host}`;
}

/**
 * Push whatever the engine decided to give back out through Stripe.
 *
 * Called after a cancellation is committed, on the server, so the money moves
 * without anyone having to remember to press a second button. It never decides
 * an amount itself — `stripeRefundableCents` does, clamped to what the card
 * actually paid — and it never throws: a booking that was cancelled must stay
 * cancelled even if the processor is having a bad afternoon. What is left in
 * that case is a refund our books owe and Stripe has not sent, which the next
 * call will pick up because nothing was marked as refunded.
 *
 * This can legitimately be called twice for the same booking at once — a
 * customer's cancel racing a shop's no-show, or a plain double-click — and
 * Stripe's own idempotency key means only one real refund ever goes out. But
 * without reserving the amount first, both calls would read the same
 * starting balance, both succeed against Stripe's dedupe, and both then mark
 * the local ledger — double-counting one real refund. So the reservation
 * happens synchronously, before the `await`: nothing else can run against
 * this booking between reading `cents` and marking it reserved, because
 * that gap contains no `await` and Node is single-threaded. A failed Stripe
 * call releases the reservation again.
 */
export async function refundThroughStripe(bookingId: string): Promise<number> {
  if (!stripeConfigured()) return 0;
  await refundBookingFee(bookingId);
  const b = getBooking(bookingId);
  if (!b?.stripe?.paymentIntentId) return 0;
  const cents = stripeRefundableCents(bookingId);
  if (cents <= 0) return 0;
  const before = b.stripe.refundedCents;
  markStripeRefunded(bookingId, cents);
  try {
    await stripe().refunds.create(
      { payment_intent: b.stripe.paymentIntentId, amount: cents, metadata: { bookingId }, ...(await reversal(b.stripe.paymentIntentId)) },
      { idempotencyKey: `refund-${bookingId}-${before}-${cents}` },
    );
    return cents;
  } catch {
    unmarkStripeRefunded(bookingId, cents);
    return 0;
  }
}

/**
 * Send StyleNow's booking fee back when the engine released it. Never throws:
 * without an answer it stays "refund_due" and the sweep asks again with the
 * same key, so it goes out exactly once.
 */
async function refundBookingFee(bookingId: string): Promise<void> {
  const f = getBooking(bookingId)?.bookingFee;
  if (f?.status !== 'refund_due' || !f.paymentIntentId) return;
  try {
    await stripe().refunds.create(
      { payment_intent: f.paymentIntentId, amount: f.cents, metadata: { bookingId, kind: 'booking_fee' } },
      { idempotencyKey: `booking-fee-refund-${bookingId}` },
    );
    markBookingFeeRefunded(bookingId);
  } catch {
    // stays due
  }
}

/** The same basket was paid in a second checkout (two tabs): give that whole payment back. Throws, so Stripe's webhook asks again. */
async function refundDuplicate(session: Stripe.Checkout.Session, paymentIntentId: string): Promise<void> {
  await stripe().refunds.create({ payment_intent: paymentIntentId, metadata: { kind: 'duplicate' } }, { idempotencyKey: `refund-duplicate-${session.id}` });
}

/** StyleNow's booking fee as its own line in Stripe's form. */
export function bookingFeeLine(cents: number, lang: 'de' | 'en'): Stripe.Checkout.SessionCreateParams.LineItem {
  const de = lang === 'de';
  return {
    quantity: 1,
    price_data: {
      currency: 'eur',
      unit_amount: cents,
      product_data: { name: de ? 'StyleNow Buchungsgebühr' : 'StyleNow booking fee', description: de ? 'inkl. MwSt.' : 'incl. VAT' },
    },
  };
}

/** A finished Checkout Session, whichever kind it was. */
export function settleSession(session: Stripe.Checkout.Session) {
  return session.mode === 'setup' || session.metadata?.kind === 'card_hold' ? settleCardHold(session) : settle(session);
}

/**
 * A human-readable, storable label for what was actually used — the same shape
 * the demo checkout produces ("Visa ····4242"), so everything downstream that
 * groups revenue by method keeps working unchanged.
 */
export function labelForCharge(pm: Stripe.PaymentMethod | null): { method: string; label: string } {
  if (!pm) return { method: 'card', label: 'Card' };
  switch (pm.type) {
    case 'card': {
      const brand = pm.card?.brand ?? 'card';
      const name = brand.charAt(0).toUpperCase() + brand.slice(1);
      const wallet = pm.card?.wallet?.type;
      if (wallet === 'apple_pay') return { method: 'apple_pay', label: `Apple Pay ····${pm.card?.last4 ?? ''}` };
      if (wallet === 'google_pay') return { method: 'google_pay', label: `Google Pay ····${pm.card?.last4 ?? ''}` };
      return { method: 'card', label: `${name} ····${pm.card?.last4 ?? ''}` };
    }
    case 'sepa_debit':
      return { method: 'sepa', label: `SEPA ··${pm.sepa_debit?.last4 ?? ''}` };
    case 'paypal':
      return { method: 'paypal', label: 'PayPal' };
    default:
      return { method: 'card', label: pm.type.replace(/_/g, ' ') };
  }
}

/** Turn a paid session into confirmed bookings. Safe to run more than once —
 *  called from both the signature-verified webhook and the return-page GET,
 *  which can race, and Stripe itself retries a webhook delivery for hours. */
export async function settle(session: Stripe.Checkout.Session): Promise<{
  status: string;
  paid: boolean;
  bookingIds: string[];
  reference: string;
}> {
  const ids = (session.metadata?.bookingIds ?? '').split(',').filter(Boolean);
  // Frozen at session-creation time (see session/route.ts), not recomputed
  // here — dueOnlineCents(b) can drift between when Stripe actually charged
  // the card and whenever settle() happens to run (a shelf item sold onto an
  // already-confirmed visit raises the live total), and this must record
  // what Stripe was actually asked for, not today's number. A seat with no
  // entry was fully covered by a voucher/points/stamp reward and had no line
  // item at all — it still needs confirming, just for zero.
  let amounts: Record<string, number> = {};
  try {
    amounts = JSON.parse(session.metadata?.bookingAmounts ?? '{}');
  } catch {
    amounts = {};
  }
  const paid = session.status === 'complete' && session.payment_status === 'paid';
  if (paid) {
    const pi = session.payment_intent;
    const intent = typeof pi === 'string' ? null : pi;
    const pm = intent && typeof intent.payment_method !== 'string' ? intent.payment_method : null;
    const { method, label } = labelForCharge(pm);
    // Only the booking fee was paid here; the visit itself is paid at the salon.
    const feeOnly = session.metadata?.kind === 'booking_fee';
    const payment = {
      method: (feeOnly ? 'at_salon' : METHODS.includes(method as PaymentMethod) ? method : 'card') as PaymentMethod,
      label: label.slice(0, 40),
    };
    const paymentIntentId = typeof pi === 'string' ? pi : (intent?.id ?? '');
    // First of all, whatever order the seats came in: a party's fee hangs on one of them.
    const duplicate = ids.map((id) => recordBookingFeePaid(id, { sessionId: session.id, paymentIntentId })).includes(false);
    if (duplicate) await refundDuplicate(session, paymentIntentId);
    for (const id of duplicate ? [] : ids) {
      const b = getBooking(id);
      if (!b) continue;
      const chargedCents = amounts[id] ?? 0;
      // Each seat carries its own share of the charge, so a later refund for
      // one chair cannot reach further than that chair's money. Idempotent
      // per session inside recordStripeCharge itself, so a redundant settle()
      // call for the same session cannot overwrite this with a live figure.
      if (!feeOnly) recordStripeCharge(id, { sessionId: session.id, paymentIntentId, chargedCents });
      try {
        confirmBooking(id, payment);
      } catch (e) {
        // One seat's hold lapsed between paying and settling — extending the
        // hold to cover the Checkout Session's own lifetime (session/route.ts)
        // makes this rare, but rare is not never, and Stripe was already
        // charged for it. A charge with no booking to show for it is real
        // money left stranded with no path back to the customer otherwise,
        // so give it straight back. Reserved before the `await`, the same way
        // refundThroughStripe reserves, because this same branch can run
        // twice for the same session (the return page racing the webhook).
        if (e instanceof HoldExpired && chargedCents > 0) {
          const fresh = getBooking(id);
          const already = fresh?.stripe?.refundedCents ?? chargedCents;
          const remaining = chargedCents - already;
          if (fresh?.stripe && remaining > 0) {
            markStripeRefunded(id, remaining);
            try {
              await stripe().refunds.create(
                { payment_intent: paymentIntentId, amount: remaining, metadata: { bookingId: id, reason: 'hold_expired_before_settle' }, ...(await reversal(paymentIntentId)) },
                { idempotencyKey: `refund-expired-${id}-${session.id}-${already}` },
              );
            } catch {
              unmarkStripeRefunded(id, remaining);
            }
          }
        }
        // No booking came of it, so StyleNow's own fee goes back too.
        releaseBookingFee(id);
        await refundBookingFee(id);
      }
    }
  }
  const first = ids.map((i) => getBooking(i)).find((b) => b?.status === 'confirmed');
  return {
    status: String(session.status ?? 'open'),
    paid,
    bookingIds: ids,
    reference: first?.reference ?? '',
  };
}

/**
 * A refund on a split charge must also pull the salon's share back (and give
 * the platform's fee back), or the platform pays the guest out of its own
 * pocket while the salon keeps the money.
 */
async function reversal(paymentIntentId: string): Promise<{ reverse_transfer?: boolean; refund_application_fee?: boolean }> {
  try {
    const pi = await stripe().paymentIntents.retrieve(paymentIntentId);
    if (!pi.transfer_data?.destination) return {};
    return { reverse_transfer: true, ...(pi.application_fee_amount ? { refund_application_fee: true } : {}) };
  } catch {
    return {};
  }
}

/** Mirror a connected account's readiness onto the shop it belongs to. */
export function syncPayoutAccount(shopId: string, acct: Stripe.Account) {
  return setPayoutAccount(shopId, {
    accountId: acct.id,
    chargesEnabled: Boolean(acct.charges_enabled),
    payoutsEnabled: Boolean(acct.payouts_enabled),
    detailsSubmitted: Boolean(acct.details_submitted),
  });
}

/**
 * Send the salon its share of a visit that happened, or its half of a fee that
 * was paid. Never throws: a failed
 * transfer is marked 'failed' and retried when the salon's account next
 * updates (or the shop re-completes). Stripe's idempotency key makes a
 * double call harmless.
 */
export async function sendPayout(bookingId: string): Promise<void> {
  if (!process.env.STRIPE_SECRET_KEY) return;
  const p = preparePayout(bookingId);
  if (!p || p.status !== 'pending' || p.cents <= 0) {
    if (p && p.status === 'pending' && p.cents <= 0) markPayout(bookingId, { status: 'sent' });
    return;
  }
  const b = getBooking(bookingId);
  const acct = b ? payoutAccount(b.shopId) : null;
  if (!b || !acct) return markPayout(bookingId, { status: 'held' });
  try {
    const t = await stripe().transfers.create(
      {
        amount: p.cents,
        currency: 'eur',
        destination: acct.accountId,
        transfer_group: bookingId,
        metadata: { bookingId, reference: b.reference, platformCents: String(p.platformCents) },
      },
      { idempotencyKey: `payout-${bookingId}-${p.cents}` },
    );
    markPayout(bookingId, { status: 'sent', transferId: t.id });
  } catch {
    markPayout(bookingId, { status: 'failed' });
  }
}

/** A salon finished Stripe onboarding: release everything that waited for it. */
export async function releaseWaitingPayouts(shopId: string): Promise<void> {
  for (const b of waitingPayouts(shopId)) await sendPayout(b.id);
}

// ---- card on file: guarantee now, charge only a no-show or a late cancellation ----------

/**
 * A finished card guarantee: remember the card on every seat and confirm the
 * bookings as pay-at-the-salon. It is a "setup" session, or a "payment" one
 * when the booking fee is paid with the same card in the same step. Idempotent like settle(), for the same reasons.
 */
export async function settleCardHold(session: Stripe.Checkout.Session): Promise<{ status: string; paid: boolean; bookingIds: string[]; reference: string }> {
  const ids = (session.metadata?.bookingIds ?? '').split(',').filter(Boolean);
  const lang = session.metadata?.lang === 'en' ? 'en' : 'de';
  const done = session.status === 'complete' && (session.mode === 'setup' || session.payment_status === 'paid');
  if (done && session.mode === 'payment') {
    const pi = typeof session.payment_intent === 'string' ? await stripe().paymentIntents.retrieve(session.payment_intent, { expand: ['payment_method'] }) : session.payment_intent;
    const pm = pi && typeof pi.payment_method === 'object' ? pi.payment_method : null;
    let mine = true;
    for (const id of ids) if (pi && !recordBookingFeePaid(id, { sessionId: session.id, paymentIntentId: pi.id })) mine = false;
    if (pi && !mine) await refundDuplicate(session, pi.id);
    else if (pi) await holdCard(session, ids, lang, pm);
    // Whatever did not become a booking gets its fee back.
    for (const id of ids) {
      if (getBooking(id)?.status !== 'confirmed') releaseBookingFee(id);
      await refundBookingFee(id);
    }
  } else if (done) {
    const si = typeof session.setup_intent === 'string' ? await stripe().setupIntents.retrieve(session.setup_intent, { expand: ['payment_method'] }) : session.setup_intent;
    const pm = si && typeof si.payment_method === 'object' ? si.payment_method : null;
    if (si?.status === 'succeeded') await holdCard(session, ids, lang, pm);
  }
  const first = ids.map((i) => getBooking(i)).find((b) => b?.status === 'confirmed');
  return { status: String(session.status ?? 'open'), paid: Boolean(first), bookingIds: ids, reference: first?.reference ?? '' };
}

/** Put the saved card on every seat and make the bookings firm; drop the card if none came about. */
async function holdCard(session: Stripe.Checkout.Session, ids: string[], lang: 'de' | 'en', pm: Stripe.PaymentMethod | null): Promise<void> {
  const customerId = typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? '');
  if (!pm || !customerId) return;
  const label = labelForCharge(pm).label;
  let used = false;
  for (const id of ids) {
    const b = getBooking(id);
    if (!b) continue;
    try {
      if (b.status !== 'confirmed') {
        const shopName = shopById(b.shopId)?.name ?? 'StyleNow';
        recordCardOnFile(id, { label, customerId, paymentMethodId: pm.id, consentText: guaranteeText(lang, shopName, guaranteeOf(id) ?? guaranteeFees(b)) });
        confirmBooking(id, { method: 'at_salon', label: label.slice(0, 40) });
      }
      if (getBooking(id)?.cardOnFile?.paymentMethodId === pm.id) used = true;
    } catch {
      // the hold lapsed in the meantime: no booking, and the card is dropped below
    }
  }
  if (!used && !ids.some((id) => getBooking(id)?.status === 'confirmed')) await deleteCard(pm.id);
}

async function deleteCard(paymentMethodId: string): Promise<void> {
  try {
    await stripe().paymentMethods.detach(paymentMethodId);
  } catch {
    // already gone, or Stripe is unreachable: our own reference is deleted either way
  }
}

/** Forget cards that no longer guarantee anything — here and at Stripe. */
export async function dropUnneededCard(bookingId: string): Promise<void> {
  const pm = forgetCard(bookingId);
  if (pm && stripeConfigured()) await deleteCard(pm);
}

/**
 * Take the agreed fee from the card on file, if one is due. Never throws: the
 * booking stays a no-show whatever the bank says, and the business sees
 * "failed" and can try again.
 */
export async function chargeFee(bookingId: string): Promise<void> {
  const r = beginFeeCharge(bookingId);
  if (r) await runFeeCharge(bookingId, r.cents, r.attempt, r.card);
  await dropUnneededCard(bookingId);
  // The salon's half of whatever was kept; a completed visit has been paid out already.
  if (getBooking(bookingId)?.status !== 'completed') await sendPayout(bookingId);
}

async function runFeeCharge(bookingId: string, cents: number, attempt: number, card: { label: string; customerId?: string; paymentMethodId?: string }): Promise<void> {
  const b = getBooking(bookingId);
  if (!b) return;
  if (!stripeConfigured() && !card.paymentMethodId) {
    finishFeeCharge(bookingId, { ok: true }); // the demo checkout: no processor, no money
  } else if (!stripeConfigured() || !card.paymentMethodId || !card.customerId) {
    finishFeeCharge(bookingId, { ok: false, error: 'no_card' });
  } else {
    try {
      const pi = await stripe().paymentIntents.create(
        {
          amount: cents,
          currency: 'eur',
          customer: card.customerId,
          payment_method: card.paymentMethodId,
          payment_method_types: ['card'],
          off_session: true,
          confirm: true,
          description: `${b.status === 'no_show' ? 'No-show fee' : 'Late cancellation fee'} · ${b.reference}`,
          metadata: { bookingId, kind: 'guarantee_fee' },
        },
        { idempotencyKey: `fee-${bookingId}-${attempt}` },
      );
      finishFeeCharge(bookingId, pi.status === 'succeeded' ? { ok: true, paymentIntentId: pi.id } : { ok: false, error: pi.status });
    } catch (e) {
      const err = e as { type?: string; code?: string; decline_code?: string; message?: string };
      // No answer is not a "no": leave it pending; the sweep asks again with the
      // same idempotency key, so a charge that did go through is found, not doubled.
      if (err.type === 'StripeConnectionError' || err.type === 'StripeAPIError') return;
      finishFeeCharge(bookingId, { ok: false, error: err.decline_code ?? err.code ?? err.message ?? 'failed' });
    }
  }
  const f = getBooking(bookingId)?.feeCharge;
  if (f?.status === 'paid' || f?.status === 'failed') await tellFee(f.status, b, cents, card.label);
}

/** The business gives the fee back (or drops one that was never collected). */
export async function giveFeeBack(shopId: string, bookingId: string): Promise<void> {
  const label = getBooking(bookingId)?.cardOnFile?.label ?? '';
  // A transfer that got no answer earlier is finished first (same idempotency key), so there is something to take back.
  if (getBooking(bookingId)?.shopId === shopId && getBooking(bookingId)?.payout?.status === 'pending') await sendPayout(bookingId);
  const { refundCents, paymentIntentId } = waiveFee(shopId, bookingId);
  if (refundCents > 0 && paymentIntentId) {
    try {
      await stripe().refunds.create({ payment_intent: paymentIntentId, metadata: { bookingId, kind: 'guarantee_fee' } }, { idempotencyKey: `fee-refund-${bookingId}` });
    } catch (e) {
      undoFeeRefund(bookingId);
      throw e;
    }
  }
  const b = getBooking(bookingId);
  if (b && refundCents > 0) {
    await takeBackSalonHalf(shopId, bookingId);
    await tellFee('refunded', b, refundCents, label);
  }
  await dropUnneededCard(bookingId);
  await sendPayout(bookingId); // a kept voucher part is still shared
}

/** The guest has the fee back, so the salon's half comes back too: from its Stripe account, or else from its next payout. */
async function takeBackSalonHalf(shopId: string, bookingId: string): Promise<void> {
  const t = takeBackFeePayout(bookingId);
  if (!t) return;
  try {
    await stripe().transfers.createReversal(t.transferId, { amount: t.cents, metadata: { bookingId, kind: 'guarantee_fee' } }, { idempotencyKey: `fee-reversal-${t.transferId}` });
  } catch {
    // The answer may have got lost after Stripe did it: look before deducting the same money again.
    const done = await stripe().transfers.retrieve(t.transferId).then((x) => x.amount_reversed >= t.cents, () => false);
    if (!done) oweCommission(shopId, t.cents);
  }
}

/** Every few minutes: finish charges that got no answer, and delete cards nobody needs any more. */
export async function sweepCards(): Promise<void> {
  for (const p of feeChargesPending(10 * 60e3)) {
    await runFeeCharge(p.bookingId, p.cents, p.attempt, p.card);
    await dropUnneededCard(p.bookingId);
    await sendPayout(p.bookingId);
  }
  for (const b of bookingsWithStaleCards()) await dropUnneededCard(b.id);
  for (const id of bookingFeeRefundsDue()) await refundBookingFee(id);
}
