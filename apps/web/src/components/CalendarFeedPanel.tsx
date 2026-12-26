'use client';
/**
 * Appointments in the calendar people already use: a secret address that
 * Apple, Google or Outlook subscribe to. One way only — StyleNow → calendar.
 */
import { useEffect, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { apiCalendarFeed } from '@/lib/api';
import { useConfirm } from './ConfirmDialog';

export function CalendarFeedPanel({ shopId, staffId }: { shopId: string; staffId: string | null }) {
  const { t } = useI18n();
  const [feed, setFeed] = useState<{ available: boolean; url: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const { ask, dialog } = useConfirm();
  useEffect(() => {
    if (!shopId) return;
    let live = true;
    setFeed(null);
    void apiCalendarFeed(shopId, staffId).then((f) => live && setFeed(f));
    return () => {
      live = false;
    };
  }, [shopId, staffId]);
  const act = async (action: 'create' | 'remove') => {
    setBusy(true);
    setCopied(false);
    setFeed(await apiCalendarFeed(shopId, staffId, action));
    setBusy(false);
  };
  if (!feed) return <div className="spinner" />;
  if (!feed.available) return <div className="panel"><p className="muted">{t('kf_unavailable')}</p></div>;
  const webcal = feed.url?.replace(/^https?:/, 'webcal:') ?? '';
  return (
    <div className="panel stack">
      {dialog}
      <p className="muted" style={{ fontSize: '0.84rem' }}>{t(staffId ? 'kf_sub_me' : 'kf_sub')}</p>
      {!feed.url ? (
        <div>
          <button className="btn btn-primary sm" disabled={busy} onClick={() => void act('create')}>{t('kf_create')}</button>
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <a className="btn btn-primary sm" href={webcal}>{t('kf_apple')}</a>
            <a className="btn btn-soft sm" href={`https://calendar.google.com/calendar/render?cid=${encodeURIComponent(webcal)}`} target="_blank" rel="noreferrer">{t('kf_google')}</a>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input" readOnly value={feed.url} aria-label={t('kf_title')} onFocus={(e) => e.target.select()} />
            <button
              className="btn btn-soft sm"
              onClick={() => {
                void navigator.clipboard?.writeText(feed.url!);
                setCopied(true);
              }}
            >
              {copied ? '✓ ' + t('gr_copied') : t('gr_copy')}
            </button>
          </div>
          <p className="muted" style={{ fontSize: '0.78rem' }}>{t('kf_note')}</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-ghost sm" disabled={busy} onClick={() => ask({ title: t('kf_reset'), body: t('kf_reset_body'), confirmLabel: t('kf_reset'), run: () => act('create') })}>{t('kf_reset')}</button>
            <button className="btn btn-ghost sm" disabled={busy} onClick={() => ask({ title: t('kf_off'), body: t('kf_off_body'), confirmLabel: t('kf_off'), run: () => act('remove') })}>{t('kf_off')}</button>
          </div>
        </>
      )}
    </div>
  );
}
