'use client';
import { useEffect, useState } from 'react';
import { apiCashFunctionsOn } from '@/lib/api';

/** Whether this salon may record cash in StyleNow; null until that is known. */
export function useCashOn(shopId: string): boolean | null {
  const [state, setState] = useState<{ shopId: string; on: boolean } | null>(null);
  useEffect(() => {
    if (!shopId) return;
    let live = true;
    void apiCashFunctionsOn(shopId)
      .catch(() => false)
      .then((on) => live && setState({ shopId, on }));
    return () => {
      live = false;
    };
  }, [shopId]);
  return state?.shopId === shopId ? state.on : null;
}
