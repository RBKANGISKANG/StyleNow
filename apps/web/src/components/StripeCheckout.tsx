'use client';
/**
 * The real checkout, when a processor is configured.
 *
 * Stripe's embedded form is mounted in an iframe on our own page rather than
 * as a redirect, because the seat is only held for eight minutes and sending
 * someone away to a different site mid-hold is how bookings get lost. Card
 * details go straight from that iframe to Stripe and never touch our server,
 * which is the entire point — we stay out of PCI scope.
 *
 * The booking is confirmed on the server, from the Checkout Session, not from
 * anything this component says. A browser is not a witness.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { loadStripe, type Stripe } from '@stripe/stripe-js';
import { EmbeddedCheckout, EmbeddedCheckoutProvider } from '@stripe/react-stripe-js';
import { useI18n } from '@/lib/i18n';
import { deviceId } from '@/lib/device';

let stripePromise: Promise<Stripe | null> | null = null;
function stripeFor(key: string): Promise<Stripe | null> {
  if (!stripePromise) {
    // loadStripe REJECTS (not resolves null) when js.stripe.com fails to
    // load — an ad blocker, a privacy extension, a restrictive network. Left
    // uncaught, the rejection is unhandled and @stripe/react-stripe-js's own
    // provider never initializes: no error, just a permanently blank panel.
    // Reset the cache on failure so a later retry (a re-mount, without a full
    // page reload) actually tries loading again instead of replaying the
    // same dead promise forever.
    stripePromise = loadStripe(key).catch((e) => {
      stripePromise = null;
      throw e;
    });
  }
  return stripePromise;
}

export function StripeCheckout({
  publishableKey,
  bookingIds,
  onPaid,
  onExpired,
  onHeld,
  guarantee = false,
  atSalon = false,
}: {
  publishableKey: string;
  /** Every seat in the basket — a pair or a party pays once, not per chair. */
  bookingIds: string[];
  /** The seat is confirmed on the server; this just moves the screen on. */
  onPaid: (reference: string) => void;
  onExpired: () => void;
  /** The server keeps the seat for as long as Stripe's form is open: the new end of the hold. */
  onHeld?: (holdExpiresAt: number) => void;
  /** Only save a card as a guarantee (the guest has ticked the terms); nothing is charged. */
  guarantee?: boolean;
  /** The visit is paid at the salon; only the booking fee is paid here. */
  atSalon?: boolean;
}) {
  const { t, lang } = useI18n();
  const [error, setError] = useState('');
  // The page around us redraws every second (the countdown) and hands in new
  // functions each time. Kept in a ref, they cannot restart the polling below —
  // which otherwise never got to its first question.
  const cb = useRef({ onPaid, onExpired, onHeld });
  useEffect(() => {
    cb.current = { onPaid, onExpired, onHeld };
  });

  // The provider swallows a rejected stripe promise silently (its own .then
  // has no .catch) — watch it ourselves so a failed script load becomes a
  // real message instead of an empty panel where the payment form should be.
  useEffect(() => {
    let alive = true;
    stripeFor(publishableKey).catch(() => { if (alive) setError('stripe_load_failed'); });
    return () => { alive = false; };
  }, [publishableKey]);

  // A stable key for the basket: the array is rebuilt on every render.
  const idsKey = bookingIds.join(',');
  const fetchClientSecret = useCallback(async () => {
    const res = await fetch(guarantee ? '/api/stripe/card-hold' : '/api/stripe/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(guarantee ? { bookingIds, deviceId: deviceId(), consent: true, lang: lang === 'de' ? 'de' : 'en' } : { bookingIds, atSalon, lang: lang === 'de' ? 'de' : 'en' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.error === 'hold_expired') cb.current.onExpired();
      else setError(String(data.error ?? 'stripe_error'));
      throw new Error(String(data.error ?? 'stripe_error'));
    }
    if (typeof data.holdExpiresAt === 'number') cb.current.onHeld?.(data.holdExpiresAt);
    return String(data.clientSecret ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  // Card payments finish inside the iframe without ever leaving the page, so
  // there is no redirect to learn from — poll the session until the server
  // says it is paid. Redirect-based methods come back through the return URL
  // and land on the same answer.
  useEffect(() => {
    let alive = true;
    let tries = 0;
    const tick = async () => {
      if (!alive || tries++ > 240) return;
      try {
        const res = await fetch(
          `/api/stripe/status?bookingIds=${encodeURIComponent(bookingIds.join(','))}&deviceId=${encodeURIComponent(deviceId())}`,
        );
        const data = await res.json().catch(() => ({}));
        if (alive && data.paid) { cb.current.onPaid(String(data.reference ?? '')); return; }
      } catch {
        // a blip between polls is not worth telling anyone about
      }
      if (alive) window.setTimeout(() => void tick(), 2000);
    };
    const id = window.setTimeout(() => void tick(), 2000);
    return () => { alive = false; window.clearTimeout(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  if (error) return <p className="panel" style={{ color: 'var(--danger)' }}>{t('st_error')}</p>;

  return (
    <div className="panel" style={{ padding: 0, overflow: 'hidden' }}>
      <EmbeddedCheckoutProvider stripe={stripeFor(publishableKey)} options={{ fetchClientSecret }}>
        <EmbeddedCheckout />
      </EmbeddedCheckoutProvider>
    </div>
  );
}
