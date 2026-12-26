'use client';
import { useEffect, useState } from 'react';
import { apiBookingFee } from './api';

/** Did this visit come through the business's own link? BookFlow remembers it for the browser session. */
function cameByLink(shopId: string): boolean {
  try {
    return window.sessionStorage.getItem(`sn-src-${shopId}`) === 'salon_link';
  } catch {
    return false;
  }
}

/** StyleNow's booking fee in cents: general, or at one business for this device. 0 = none (and until known). */
export function useBookingFee(shopId?: string, source?: 'salon_link' | 'marketplace'): number {
  const [cents, setCents] = useState(0);
  useEffect(() => {
    let alive = true;
    void apiBookingFee(shopId ? { shopId, source: source ?? (cameByLink(shopId) ? 'salon_link' : 'marketplace') } : undefined).then((c) => {
      if (alive) setCents(c);
    });
    return () => {
      alive = false;
    };
  }, [shopId, source]);
  return cents;
}
