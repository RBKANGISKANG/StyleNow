'use client';
/**
 * My day — the first screen in this product built for the person doing the
 * work rather than the person who owns the shop.
 *
 * A stylist does not want the shop dashboard: they want their own chair, in
 * order, with the next customer at the top and the things they were told about
 * that customer visible before they walk in. Then, because people care how
 * their week is going: their own hours, bookings and takings.
 *
 * They pick their name once and the choice is remembered, so this is a
 * bookmarkable "my shift" page.
 */
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n, type MsgKey } from '@/lib/i18n';
import { money, timeOf, weekdayShort, dayNum, monthShort } from '@/lib/format';
import { StaffWeekGrid } from '@/components/StaffWeekGrid';
import { CalendarFeedPanel } from '@/components/CalendarFeedPanel';
import { noShowQuestion } from '@/components/AppointmentDialog';
import { useConfirm } from '@/components/ConfirmDialog';
import { apiOverview, apiHrOverview, apiSetStatus, apiSetCustomerNote, type HrRow, apiMyStaffSeats, type StaffSeat } from '@/lib/api';
import { apiStaffAbsences, apiRequestAbsence, type Absence, type AbsenceKind } from '@/lib/api';
import { todayIso, addDays } from '@/core/time';
import type { Overview } from '../dashboard/shell';

const PICK_KEY = 'stylenow.myday.staff';

export function MyDay({ shops: seedShops }: { shops: Array<{ id: string; name: string; emoji: string }> }) {
  const { t, lang } = useI18n();
  const [shopId, setShopId] = useState('');
  const [staffId, setStaffId] = useState('');
  const [date, setDate] = useState(todayIso());
  const [data, setData] = useState<Overview | null>(null);
  const [hr, setHr] = useState<HrRow | null>(null);
  const [restored, setRestored] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();
  const [notice, setNotice] = useState('');
  // A signed-in team member: their salon and their own name, without picking.
  const [seats, setSeats] = useState<StaffSeat[]>([]);
  const shops = useMemo(
    () => [...seats.filter((x) => !seedShops.some((s) => s.id === x.shopId)).map((x) => ({ id: x.shopId, name: x.name, emoji: x.emoji })), ...seedShops],
    [seats, seedShops],
  );
  useEffect(() => {
    void apiMyStaffSeats().then((list) => {
      setSeats(list);
      if (list.length) {
        setShopId((cur) => (cur && list.some((x) => x.shopId === cur) ? cur : list[0].shopId));
        setStaffId((cur) => (cur && list.some((x) => x.staffId === cur) ? cur : list[0].staffId));
      }
    });
  }, []);

  const days = useMemo(() => Array.from({ length: 14 }, (_, i) => addDays(todayIso(), i)), []);

  // Remember who you are; nobody wants to pick themselves off a list daily.
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(PICK_KEY) ?? 'null');
      if (saved?.shopId && saved?.staffId) {
        setShopId(saved.shopId);
        setStaffId(saved.staffId);
      }
    } catch {
      // private mode — you just pick again
    }
    setRestored(true);
  }, []);

  useEffect(() => {
    if (!restored || !shopId) return;
    try {
      window.localStorage.setItem(PICK_KEY, JSON.stringify({ shopId, staffId }));
    } catch {
      // ignore
    }
  }, [restored, shopId, staffId]);

  const load = useCallback(() => {
    if (!shopId) {
      setData(null);
      return;
    }
    void apiOverview(shopId, date).then((o) => setData(o as Overview | null));
  }, [shopId, date]);

  useEffect(() => {
    load();
  }, [load]);

  // This week's own numbers, Monday to Sunday.
  useEffect(() => {
    if (!shopId || !staffId) {
      setHr(null);
      return;
    }
    const today = todayIso();
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay() || 7;
    const monday = addDays(today, 1 - dow);
    void apiHrOverview(shopId, monday, addDays(monday, 6)).then((rows) =>
      setHr(rows.find((r) => r.staffId === staffId) ?? null),
    );
  }, [shopId, staffId]);

  const me = data?.staffRows.find((r) => r.staffId === staffId) ?? null;
  const myBookings = (data?.bookings ?? [])
    .filter((b) => b.staffId === staffId && !b.status.startsWith('cancelled'))
    .sort((a, b) => a.startsAt - b.startsAt);
  const now = Date.now();
  const nextIdx = myBookings.findIndex((b) => b.startsAt > now);
  const workingMin = (me?.working ?? []).reduce((sum, w) => sum + (w.end - w.start) / 60_000, 0);
  const hours = (min: number) => `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} m` : ''}`;

  if (!restored) return <div className="spinner" />;

  return (
    <div>
      {dialog}
      <div className="page-title">
        <h1>🪄 {t('md_title')}</h1>
        <label className="chip">
          🏪
          <select
            value={shopId}
            onChange={(e) => {
              setShopId(e.target.value);
              setStaffId('');
            }}
          >
            <option value="">{t('md_pick_shop')}</option>
            {shops.map((s) => (
              <option key={s.id} value={s.id}>
                {s.emoji} {s.name}
              </option>
            ))}
          </select>
        </label>
        {data && (
          <label className="chip">
            👤
            <select value={staffId} onChange={(e) => setStaffId(e.target.value)}>
              <option value="">{t('md_pick_me')}</option>
              {data.staffRows.map((r) => (
                <option key={r.staffId} value={r.staffId}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {!shopId || !staffId ? (
        <div className="empty">
          <div className="big">🪄</div>
          <h3 style={{ marginBottom: 6 }}>{t('md_choose_title')}</h3>
          <p>{t('md_choose_body')}</p>
        </div>
      ) : (
        <>
          <div className="date-strip">
            {days.map((d, i) => (
              <span key={d} style={{ display: 'contents' }}>
                {(i === 0 || d.slice(5, 7) !== days[i - 1].slice(5, 7)) && (
                  <span className="month-label">{monthShort(d, lang)}</span>
                )}
                <button className={`date-pill ${d === date ? 'sel' : ''}`} onClick={() => setDate(d)}>
                  <div className="dow">{weekdayShort(d, lang)}</div>
                  <div className="num">{dayNum(d)}</div>
                </button>
              </span>
            ))}
          </div>

          {data === null ? (
            <div className="spinner" />
          ) : (
            <>
              {me && <div className="md-hero">
                <div className="md-hero-hi">
                  <span className="md-avatar" aria-hidden>{me.name[0]}</span>
                  <div>
                    <b>{t('md_hello', { name: me.name })}</b>
                    <span>
                      {t('md_appointments')}: {myBookings.length} · ✂️ {workingMin ? hours(workingMin) : '—'}
                    </span>
                  </div>
                </div>
                {date === todayIso() && nextIdx >= 0 && (() => {
                  const nb = myBookings[nextIdx];
                  const mins = Math.max(0, Math.round((nb.startsAt - now) / 60_000));
                  return (
                    <div className="md-next-card">
                      <span className="md-next-lbl">
                        <span className="live-dot" /> {t('md_next')} · {t('md_in', { t: mins >= 60 ? hours(mins) : `${mins} min` })}
                      </span>
                      <b>
                        {timeOf(nb.startsAt, lang)} · {nb.guestName}
                      </b>
                      <span>{nb.serviceNames.join(', ')}</span>
                      {nb.guestNote && <em>💬 {nb.guestNote}</em>}
                    </div>
                  );
                })()}
              </div>}

              <div className="stat-row">
                <div className="stat-tile">
                  <div className="lbl">{t('md_appointments')}</div>
                  <div className="val">{myBookings.length}</div>
                </div>
                <div className="stat-tile">
                  <div className="lbl">{t('md_on_chair')}</div>
                  <div className="val">{workingMin ? hours(workingMin) : '—'}</div>
                </div>
                <div className="stat-tile">
                  <div className="lbl">{t('md_week_hours')}</div>
                  <div className="val">{hr ? hours(hr.bookedMin) : '—'}</div>
                </div>
                <div className="stat-tile">
                  <div className="lbl">{t('md_week_util')}</div>
                  <div className="val">{hr ? `${hr.utilisationPct} %` : '—'}</div>
                  {hr && (
                    <div className="bar">
                      <div style={{ width: `${Math.min(hr.utilisationPct, 100)}%` }} />
                    </div>
                  )}
                </div>
              </div>

              <section className="section">
                <h2>{t('md_schedule')}</h2>
                {notice && <div className="alert" style={{ marginBottom: 10 }}>{notice}</div>}
                {workingMin === 0 ? (
                  <div className="empty">
                    <div className="big">🌴</div>
                    <p>{t('md_off_today')}</p>
                  </div>
                ) : myBookings.length === 0 ? (
                  <div className="empty">
                    <div className="big">☕</div>
                    <p>{t('md_free_day')}</p>
                  </div>
                ) : (
                  <div className="md-list">
                    {myBookings.map((b, i) => {
                      const done = b.startsAt <= now;
                      return (
                        <div key={b.id} className={`md-row ${i === nextIdx ? 'next' : ''} ${done ? 'done' : ''}`}>
                          <div className="md-time">
                            <strong>{timeOf(b.startsAt, lang)}</strong>
                            {i === nextIdx && <span className="md-badge">{t('md_next')}</span>}
                          </div>
                          <div className="md-body">
                            <div className="md-who">{b.guestName}</div>
                            <div className="md-what">{b.serviceNames.join(', ')}</div>
                            {b.guestNote && <div className="md-note">💬 {b.guestNote}</div>}
                          </div>
                          <div className="md-side">
                            <span className={`st-badge st-${b.status}`}>{t(`st_${b.status}` as MsgKey)}</span>
                            <span style={{ fontWeight: 800 }}>{money(b.totalCents, lang)}</span>
                            {b.guestPhone && (
                              <a className="bk-phone" href={`tel:${b.guestPhone.replace(/\s/g, '')}`}>
                                📞 {b.guestPhone}
                              </a>
                            )}
                            {b.status === 'confirmed' && (
                              <div className="md-acts">
                                <button
                                  className="btn btn-soft sm"
                                  onClick={() => {
                                    void apiSetStatus(shopId, b.id, 'completed').then(load);
                                  }}
                                >
                                  ✓ {t('mark_completed')}
                                </button>
                                <button
                                  className="btn btn-ghost sm"
                                  onClick={() => {
                                    const run = () =>
                                      apiSetStatus(shopId, b.id, 'no_show').then(
                                        () => { setNotice(''); load(); },
                                        (e: Error) => setNotice(t(e.message === 'too_early' ? 'gk_too_early' : 'gk_action_failed')),
                                      );
                                    if (b.cardLabel) ask(noShowQuestion(t, lang, b, run));
                                    else void run();
                                  }}
                                >
                                  {t('mark_no_show')}
                                </button>
                              </div>
                            )}
                          </div>

                          {/* What you learn at the chair is worth more than what
                              the booking form captured — and it belongs in the
                              customer's record, not in your head. */}
                          <label className="md-jot">
                            <span>🔒 {t('cus_private_note')}</span>
                            <input
                              className="input"
                              placeholder={t('md_jot_ph')}
                              defaultValue=""
                              onBlur={(e) => {
                                const v = e.target.value.trim();
                                if (!v) return;
                                void apiSetCustomerNote(shopId, b.customerKey, v).then(() => {
                                  e.target.value = '';
                                  setSaved(b.id);
                                  setTimeout(() => setSaved(null), 2200);
                                });
                              }}
                            />
                            {saved === b.id && <em>{t('md_jot_saved')}</em>}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {staffId && (
                <section className="section">
                  <h2>{t('sw_my_title')}</h2>
                  <div className="panel" style={{ padding: 14 }}>
                    <StaffWeekGrid shopId={shopId} staffId={staffId} />
                  </div>
                </section>
              )}

              <section className="section">
                <h2>📆 {t('kf_title')}</h2>
                <CalendarFeedPanel shopId={shopId} staffId={staffId} />
              </section>

              {hr && (
                <section className="section">
                  <h2>{t('md_my_week')}</h2>
                  <div className="panel md-week">
                    <div>
                      <span className="k">{t('hr_booked')}</span>
                      <span className="v">{hr.bookingCount}</span>
                    </div>
                    <div>
                      <span className="k">{t('hr_scheduled')}</span>
                      <span className="v">{hours(hr.scheduledMin)}</span>
                    </div>
                    <div>
                      <span className="k">{t('hr_revenue')}</span>
                      <span className="v">{money(hr.revenueCents, lang)}</span>
                    </div>
                    <div>
                      <span className="k">{t('hr_absent')}</span>
                      <span className="v">{hr.absentDays}</span>
                    </div>
                  </div>
                  <TimeOff shopId={shopId} staffId={staffId} />
                  <p style={{ fontSize: '0.74rem', color: 'var(--ink-soft)', marginTop: 10 }}>
                    💡 {t('md_hint')} <Link href="/dashboard/hr" style={{ fontWeight: 700 }}>{t('tab_hr')} →</Link>
                  </p>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Time off, from the person it belongs to.
 *
 * Until now absences only existed if the boss typed them in; the employee's
 * own view could not even ask. This is the other door onto the same list:
 * a request lands as *pending* — visible here with its status, visible to the
 * shop as a notice and an Approve button in HR — and blocks nothing until it
 * is approved, because a question must not empty the calendar.
 */
function TimeOff({ shopId, staffId }: { shopId: string; staffId: string }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<Absence[] | null>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ from: string; to: string; kind: AbsenceKind; note: string }>({
    from: todayIso(),
    to: todayIso(),
    kind: 'vacation',
    note: '',
  });

  const load = useCallback(() => {
    void apiStaffAbsences(shopId, staffId).then(setRows);
  }, [shopId, staffId]);

  useEffect(load, [load]);

  const upcoming = (rows ?? []).filter((a) => a.to >= todayIso());

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '0.82rem' }}>🌴 {t('hr_absences')}</strong>
        <button className="btn btn-soft sm" onClick={() => setOpen(!open)}>
          {open ? t('to_cancel') : `+ ${t('to_request')}`}
        </button>
      </div>

      {upcoming.length === 0 && !open && (
        <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', margin: '6px 0 0' }}>{t('to_none')}</p>
      )}
      {upcoming.map((a) => (
        <div key={a.id} className="hr-abs">
          <span className={`st-badge ${a.kind === 'sick' ? 'st-no_show' : 'st-completed'}`}>{t(`hr_${a.kind}` as MsgKey)}</span>
          <span style={{ fontSize: '0.82rem' }}>
            {a.from} → {a.to}
            {a.note ? ` · ${a.note}` : ''}
          </span>
          <span className={`st-badge ${a.status === 'pending' ? 'st-pending_payment' : 'st-confirmed'}`} style={{ marginLeft: 'auto' }}>
            {a.status === 'pending' ? t('to_pending') : t('to_approved')}
          </span>
        </div>
      ))}

      {open && (
        <div className="hr-abs-form">
          <label className="chip">
            {t('hr_kind')}
            <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as AbsenceKind })}>
              {(['vacation', 'sick', 'training', 'other'] as AbsenceKind[]).map((k) => (
                <option key={k} value={k}>{t(`hr_${k}` as MsgKey)}</option>
              ))}
            </select>
          </label>
          <input type="date" className="input" value={draft.from} min={todayIso()}
            onChange={(e) => setDraft({ ...draft, from: e.target.value, to: e.target.value > draft.to ? e.target.value : draft.to })} />
          <input type="date" className="input" value={draft.to} min={draft.from}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
          <input className="input" placeholder={t('to_note_ph')} value={draft.note} maxLength={120}
            onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
          <button
            className="btn btn-primary sm"
            disabled={!draft.from || !draft.to || draft.to < draft.from}
            onClick={() => {
              void apiRequestAbsence(shopId, staffId, { from: draft.from, to: draft.to, kind: draft.kind, note: draft.note || undefined }).then(() => {
                setOpen(false);
                load();
              });
            }}
          >
            {t('to_send')}
          </button>
        </div>
      )}
      <p style={{ fontSize: '0.72rem', color: 'var(--ink-soft)', marginTop: 8 }}>{t('to_hint')}</p>
    </div>
  );
}
