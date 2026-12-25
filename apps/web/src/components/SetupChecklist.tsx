'use client';
/**
 * Getting started: what a new business still has to do to get the most out of
 * StyleNow, with a progress bar. Every tick is derived from what has really
 * happened (a logo exists, a booking came through the own link, …) — nothing
 * to tick by hand, so it cannot lie. Disappears for good once hidden, or a
 * while after everything is done.
 */
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useI18n, type MsgKey } from '@/lib/i18n';
import { apiSetupProgress, backendMode } from '@/lib/api';
import type { SetupProgress, SetupStepId } from '@/core/store';

const WHERE: Record<SetupStepId, string | null> = {
  logo: '/dashboard/shop',
  photos: '/dashboard/shop',
  payout: '/dashboard/shop',
  link: '/dashboard/shop',
  customers: '/dashboard/customers',
  notify: '/dashboard/shop',
  first_visit: null,
  invite: '/dashboard/shop',
};

export function SetupChecklist({ shopId }: { shopId: string }) {
  const { t } = useI18n();
  const [p, setP] = useState<SetupProgress | null>(null);
  const [hidden, setHidden] = useState(true);
  const key = `sn-setup-hidden:${shopId}`;

  useEffect(() => {
    if (!shopId) return;
    let live = true;
    try {
      setHidden(localStorage.getItem(key) === '1');
    } catch {
      setHidden(false);
    }
    void apiSetupProgress(shopId).then((r) => {
      if (!live) return;
      // Payouts need the server; in the browser-only demo that step could never be ticked.
      const steps = backendMode() === 'server' ? r.steps : r.steps.filter((s) => s.id !== 'payout');
      setP({ steps, done: steps.filter((s) => s.done).length, total: steps.length });
    });
    return () => {
      live = false;
    };
  }, [shopId, key]);

  if (!p || hidden || p.total === 0) return null;
  const all = p.done === p.total;
  const pct = Math.round((p.done / p.total) * 100);
  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem(key, '1');
    } catch {
      /* it will simply show again next time */
    }
  };
  return (
    <section className="panel setup-checklist" style={{ marginBottom: 14 }} aria-label={t('su_title')}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>{all ? '🎉' : '🚀'} {t(all ? 'su_done_title' : 'su_title')}</h3>
        <button className="btn btn-soft sm" onClick={hide}>{t('su_hide')}</button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0' }}>
        <div role="progressbar" aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done} style={{ flex: 1, height: 8, borderRadius: 4, background: 'var(--line)' }}>
          <div style={{ width: `${pct}%`, height: 8, borderRadius: 4, background: 'var(--primary)' }} />
        </div>
        <b style={{ fontSize: '0.85rem' }} className="setup-count">{t('su_progress', { done: p.done, total: p.total })}</b>
      </div>
      {all ? (
        <p className="muted" style={{ margin: 0 }}>{t('su_done_body')}</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 6 }}>
          {p.steps.map((s) => {
            const label = (
              <>
                <b>{t(`su_${s.id}` as MsgKey)}</b>
                {!s.done && <span className="muted" style={{ fontSize: '0.8rem' }}> — {t(`su_${s.id}_d` as MsgKey)}</span>}
              </>
            );
            const href = WHERE[s.id];
            return (
              <li key={s.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline', opacity: s.done ? 0.6 : 1 }} data-step={s.id} data-done={s.done ? '1' : '0'}>
                <span aria-hidden>{s.done ? '✅' : '⬜'}</span>
                <span style={{ fontSize: '0.88rem', textDecoration: s.done ? 'line-through' : 'none' }}>
                  {!s.done && href ? <Link href={href} style={{ color: 'inherit' }}>{label}</Link> : label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
