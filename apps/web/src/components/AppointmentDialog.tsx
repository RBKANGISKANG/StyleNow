'use client';
/**
 * One appointment, everything about it, and everything you can do to it.
 *
 * Before this, an appointment on the shop side was a coloured block with a
 * tooltip: to see the customer's phone number you went to the list view, to
 * move it you got a panel below the fold, to mark it done you went somewhere
 * else again. Clicking the thing you are looking at should tell you about the
 * thing you are looking at.
 */
import { useEffect, useState } from 'react';
import { useI18n, type MsgKey } from '@/lib/i18n';
import { useCashOn } from '@/lib/use-cash';
import { money, timeOf } from '@/lib/format';
import {
  apiAvailability,
  apiRescheduleBooking,
  apiSetStatus,
  apiFeeAction,
  apiSetCustomerNote,
  apiSetTechRecord,
  apiLatestTechRecord,
  apiRetailItems,
  apiAddRetail,
  apiRemoveRetail,
} from '@/lib/api';
import type { RetailItem as RetailItemT } from '@/core/store';
import { Modal } from './Modal';
import { useConfirm } from './ConfirmDialog';
import { isoDateOf } from '@/core/time';

export interface DialogBooking {
  id: string;
  reference: string;
  guestName: string;
  guestPhone: string;
  guestNote: string;
  customerKey: string;
  serviceIds: string[];
  serviceNames: string[];
  staffId: string;
  staffName: string;
  startsAt: number;
  status: string;
  totalCents: number;
  /** what has actually been paid so far, and how the online part was settled */
  paidCents?: number;
  payMethod?: string | null;
  /** card left as a guarantee, what a no-show would cost, and what became of the fee */
  cardLabel?: string | null;
  noShowFeeCents?: number;
  feeShareCents?: number;
  feeCharge?: { status: string; cents: number } | null;
  /** what the customer showed the stylist, and what was sold with the visit */
  refPhotos?: Array<{ id: string; dataUrl: string; caption: string }>;
  retail?: Array<{ itemId: string; name: string; priceCents: number; qty: number }>;
}

export function AppointmentDialog({
  shopId,
  booking,
  staff,
  onClose,
  onChanged,
}: {
  shopId: string;
  booking: DialogBooking | null;
  staff: Array<{ id: string; name: string }>;
  onClose: () => void;
  onChanged: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const cashOn = useCashOn(shopId);
  const [moving, setMoving] = useState(false);
  const [moveStaff, setMoveStaff] = useState<string | null>(null);
  const [moveDate, setMoveDate] = useState('');
  const [slots, setSlots] = useState<Array<{ start: number; priceCents: number }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  // Live, unlike the rest of `booking`: a sale changes the total right under
  // this dialog, and the snapshot it opened with never catches up on its own.
  const [totalCents, setTotalCents] = useState(booking?.totalCents ?? 0);
  const { ask, dialog } = useConfirm();
  const [fee, setFee] = useState(booking?.feeCharge ?? null);

  // Reset every time a different appointment is opened.
  useEffect(() => {
    if (!booking) return;
    setMoving(false);
    setConflict(false);
    setMoveStaff(booking.staffId);
    setMoveDate(isoDateOf(booking.startsAt));
    setSlots(null);
    setTotalCents(booking.totalCents);
    setFee(booking.feeCharge ?? null);
  }, [booking]);

  useEffect(() => {
    if (!booking || !moving || !moveDate) return;
    setSlots(null);
    void apiAvailability(shopId, booking.serviceIds, moveDate, moveStaff).then((s) =>
      setSlots(s.map((x) => ({ start: x.start, priceCents: x.priceCents }))),
    );
  }, [shopId, booking, moving, moveDate, moveStaff]);

  if (!booking) return null;
  const live = ['confirmed', 'pending_payment'].includes(booking.status);

  const setStatus = async (status: 'completed' | 'no_show', settledBy?: 'cash' | 'card') => {
    setBusy(true);
    try {
      await apiSetStatus(shopId, booking.id, status, settledBy);
    } catch (e) {
      onChanged('⚠️ ' + t((e as Error).message === 'too_early' ? 'gk_too_early' : 'gk_action_failed'));
      return;
    } finally {
      setBusy(false);
    }
    onChanged(status === 'completed' ? '✅ ' + t('st_completed') : '🚫 ' + t('st_no_show'));
    onClose();
  };
  const noShow = () => {
    if (!booking.cardLabel) return void setStatus('no_show');
    ask(noShowQuestion(t, lang, booking, () => setStatus('no_show')));
  };
  const feeAction = async (action: 'retry' | 'waive') => {
    setBusy(true);
    try {
      const f = await apiFeeAction(shopId, booking.id, action);
      setFee(f);
      onChanged('💳 ' + t(`gk_shop_${f?.status ?? 'waived'}` as MsgKey, { fee: money(f?.cents ?? 0, lang) }));
    } catch {
      onChanged('⚠️ ' + t('gk_action_failed'));
    } finally {
      setBusy(false);
    }
  };
  // A visit with money still owed at the counter is settled here — nothing
  // paid online at all, pay-at-salon, or (just as common) a deposit taken
  // online with the remainder due at the till. All three need the floor to
  // say how the rest actually arrived, because drawerReport only expects the
  // cash ones: `paidCents === 0` alone missed the deposit case entirely, so
  // a card-settled remainder silently counted as cash in the till and the
  // drawer came up short by exactly that amount at close.
  const unpaid = (booking.paidCents ?? 0) < booking.totalCents || booking.payMethod === 'at_salon';

  return (
    <>
      {dialog}
      <Modal
        open
        wide={moving}
        onClose={onClose}
        title={`${booking.guestName}`}
        subtitle={
          <>
            {isoDateOf(booking.startsAt)} · {timeOf(booking.startsAt, lang)} · {booking.staffName} ·{' '}
            <span style={{ fontFamily: 'ui-monospace, monospace' }}>{booking.reference}</span>
          </>
        }
        footer={
          moving ? (
            <button className="btn btn-soft" onClick={() => setMoving(false)}>
              ← {t('back')}
            </button>
          ) : (
            <>
              {live && (
                <>
                  {unpaid && cashOn ? (
                    <>
                      <button className="btn btn-soft" disabled={busy} onClick={() => void setStatus('completed', 'cash')}>
                        💶 {t('sb_cash')}
                      </button>
                      <button className="btn btn-soft" disabled={busy} onClick={() => void setStatus('completed', 'card')}>
                        💳 {t('sb_card')}
                      </button>
                    </>
                  ) : (
                    <button className="btn btn-soft" disabled={busy || (unpaid && cashOn === null)} onClick={() => void setStatus('completed')}>
                      ✓ {t('mark_completed')}
                    </button>
                  )}
                  <button className="btn btn-ghost" disabled={busy} onClick={noShow}>
                    {t('mark_no_show')}
                  </button>
                  <button className="btn btn-soft" onClick={() => setMoving(true)}>
                    ↔ {t('dash_move')}
                  </button>
                  <button
                    className="btn cd-danger"
                    onClick={() =>
                      ask({
                        title: t('del_booking_title', { name: booking.guestName }),
                        body: t('del_booking_body'),
                        consequences: [
                          `${booking.serviceNames.join(', ')} · ${timeOf(booking.startsAt, lang)} · ${money(booking.totalCents, lang)}`,
                          t('del_booking_c1'),
                        ],
                        confirmLabel: t('del_booking_confirm'),
                        run: async () => {
                          await apiSetStatus(shopId, booking.id, 'cancelled_by_shop');
                          onChanged('🗑 ' + t('dash_cancelled'));
                          onClose();
                        },
                      })
                    }
                  >
                    ✕ {t('dash_cancel_bk')}
                  </button>
                </>
              )}
              {!live && (
                <span style={{ fontSize: '0.82rem', color: 'var(--ink-soft)' }}>{t('ap_closed_note')}</span>
              )}
            </>
          )
        }
      >
        {moving ? (
          <>
            {conflict && <div className="alert" style={{ marginBottom: 10 }}>{t('slot_taken_body')}</div>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
              <label className="chip">
                {t('dash_pick_date')}
                <input
                  type="date"
                  value={moveDate}
                  onChange={(e) => setMoveDate(e.target.value)}
                  style={{ border: 'none', background: 'transparent', outline: 'none', fontWeight: 600 }}
                />
              </label>
              <label className="chip">
                👤
                <select value={moveStaff ?? ''} onChange={(e) => setMoveStaff(e.target.value || null)}>
                  <option value="">{t('any_staff')}</option>
                  {staff.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {slots === null ? (
              <div className="spinner" />
            ) : slots.length === 0 ? (
              <div className="empty" style={{ padding: '20px 14px' }}>{t('no_slots')}</div>
            ) : (
              <div className="slot-grid">
                {slots.map((s) => (
                  <button
                    key={s.start}
                    className="slot-chip"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      const r = await apiRescheduleBooking(shopId, booking.id, s.start, moveStaff);
                      setBusy(false);
                      if (!r.ok) {
                        setConflict(true);
                        void apiAvailability(shopId, booking.serviceIds, moveDate, moveStaff).then((x) =>
                          setSlots(x.map((y) => ({ start: y.start, priceCents: y.priceCents }))),
                        );
                        return;
                      }
                      onChanged('✅ ' + t('dash_moved'));
                      onClose();
                    }}
                  >
                    <div className="t">{timeOf(s.start, lang)}</div>
                    <div className="p">{money(s.priceCents, lang)}</div>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="ap-body">
            <div className="ap-rows">
              <div>
                <span className="k">{t('services')}</span>
                <span className="v">{booking.serviceNames.join(', ')}</span>
              </div>
              <div>
                <span className="k">{t('total')}</span>
                <span className="v">{money(totalCents, lang)}</span>
              </div>
              <div>
                <span className="k">{t('ap_status')}</span>
                <span className="v">
                  <span className={`st-badge st-${booking.status}`}>{t(`st_${booking.status}` as MsgKey)}</span>
                </span>
              </div>
              <div>
                <span className="k">{t('hr_contact')}</span>
                <span className="v">
                  {booking.guestPhone ? (
                    <a href={`tel:${booking.guestPhone.replace(/\s/g, '')}`} style={{ fontWeight: 700, color: 'var(--teal)' }}>
                      📞 {booking.guestPhone}
                    </a>
                  ) : (
                    <span style={{ color: 'var(--ink-soft)' }}>{t('cus_no_phone')}</span>
                  )}
                </span>
              </div>
            </div>

            {fee ? (
              <div className="ap-note">
                <strong>💳 {t(`gk_shop_${fee.status}` as MsgKey, { fee: money(fee.cents, lang) })}</strong>
                {fee.status === 'paid' && (booking.feeShareCents ?? 0) > 0 && <p>{t('gk_shop_share', { amount: money(booking.feeShareCents!, lang) })}</p>}
                {(fee.status === 'failed' || fee.status === 'paid') && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                    {fee.status === 'failed' && (
                      <button className="btn btn-primary sm" disabled={busy} onClick={() => void feeAction('retry')}>{t('gk_retry')}</button>
                    )}
                    <button className="btn btn-soft sm" disabled={busy} onClick={() => void feeAction('waive')}>{t(fee.status === 'paid' ? 'gk_give_back' : 'gk_waive')}</button>
                  </div>
                )}
              </div>
            ) : (
              live && booking.cardLabel && (
                <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', margin: '8px 0 0' }}>
                  💳 {t('gk_shop_card', { card: booking.cardLabel, fee: money(booking.noShowFeeCents ?? 0, lang) })}
                </p>
              )
            )}

            {booking.guestNote && (
              <div className="ap-note">
                <strong>💬 {t('cus_said')}</strong>
                <p>“{booking.guestNote}”</p>
              </div>
            )}

            {/* What they actually want, in pictures — worth more than the note. */}
            {(booking.refPhotos?.length ?? 0) > 0 && (
              <div className="md-jot" style={{ marginTop: 12 }}>
                <span>🖼 {t('rp_title')}</span>
                <div className="tc-shots" style={{ marginTop: 6 }}>
                  {booking.refPhotos!.map((ph, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={ph.id}
                      src={ph.dataUrl}
                      alt={ph.caption || `${t('rp_title')} ${i + 1}/${booking.refPhotos!.length}`}
                    />
                  ))}
                </div>
              </div>
            )}

            <label className="md-jot" style={{ marginTop: 12 }}>
              <span>🔒 {t('cus_private_note')}</span>
              <input
                className="input"
                placeholder={t('cus_private_ph')}
                maxLength={280}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (!v) return;
                  void apiSetCustomerNote(shopId, booking.customerKey, v).then(() => {
                    e.target.value = '';
                    onChanged('💾 ' + t('team_saved'));
                  });
                }}
              />
            </label>

            {/* Rezeptkarte: the formula this visit used — written once, found
                by every stand-in who ever serves this customer again. */}
            {['confirmed', 'completed'].includes(booking.status) && (
              <TechRecordJot shopId={shopId} booking={booking} onChanged={onChanged} />
            )}

            {/* The shelf at the till: a product sold here lands on the bill
                and comes off the back bar in the same tap. */}
            {['confirmed', 'completed'].includes(booking.status) && (
              <RetailJot shopId={shopId} booking={booking} onChanged={onChanged} onTotalChanged={setTotalCents} />
            )}
          </div>
        )}
      </Modal>
    </>
  );
}

/** Marking a no-show takes money from somebody's card — so it is a question, not a button. */
export function noShowQuestion(
  t: (k: MsgKey, vars?: Record<string, string | number>) => string,
  lang: Parameters<typeof money>[1],
  b: { guestName: string; cardLabel?: string | null; noShowFeeCents?: number },
  run: () => Promise<void> | void,
) {
  return {
    title: t('gk_ns_title', { name: b.guestName }),
    body: t('gk_ns_body', { fee: money(b.noShowFeeCents ?? 0, lang), card: b.cardLabel ?? '' }),
    consequences: [t('gk_ns_c1'), t('gk_ns_c2')],
    confirmLabel: t('mark_no_show'),
    run,
  };
}

function TechRecordJot({
  shopId,
  booking,
  onChanged,
}: {
  shopId: string;
  booking: DialogBooking;
  onChanged: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [prev, setPrev] = useState<Awaited<ReturnType<typeof apiLatestTechRecord>>>(null);
  const [formula, setFormula] = useState('');
  useEffect(() => {
    void apiLatestTechRecord(shopId, booking.customerKey).then(setPrev);
  }, [shopId, booking.customerKey]);
  return (
    <div className="md-jot" style={{ marginTop: 12 }}>
      <span>🧪 {t('tc_title')}</span>
      {prev && (
        <p style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', margin: '2px 0 6px' }}>
          {t('tc_last')}: <b>{prev.record.formula}</b>
          {prev.record.developer ? ` · ${prev.record.developer}` : ''}
          {prev.record.processingMin ? ` · ${prev.record.processingMin} min` : ''}
        </p>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          className="input"
          placeholder={t('tc_ph')}
          value={formula}
          maxLength={120}
          onChange={(e) => setFormula(e.target.value)}
        />
        <button
          className="btn btn-soft sm"
          aria-label={t('tc_saved').replace('…', '')}
          disabled={!formula.trim()}
          onClick={() => {
            void apiSetTechRecord(shopId, booking.id, { formula, byStaffId: booking.staffId }).then(() => {
              setFormula('');
              onChanged('🧪 ' + t('tc_saved'));
              void apiLatestTechRecord(shopId, booking.customerKey).then(setPrev);
            });
          }}
        >
          💾
        </button>
      </div>
    </div>
  );
}


/** Sell a shelf product with the visit. */
function RetailJot({
  shopId,
  booking,
  onChanged,
  onTotalChanged,
}: {
  shopId: string;
  booking: DialogBooking;
  onChanged: (msg: string) => void;
  onTotalChanged: (totalCents: number) => void;
}) {
  const { t, lang } = useI18n();
  const [items, setItems] = useState<RetailItemT[]>([]);
  const [pick, setPick] = useState('');
  // Owned locally rather than read straight off the `booking` prop: that
  // object is a snapshot captured when the dialog opened, and reloading the
  // shop's overview behind it never re-derives it — a sale could render as
  // if it never happened and get rung up twice from the same stale list.
  const [sold, setSold] = useState(booking.retail ?? []);
  useEffect(() => {
    void apiRetailItems(shopId).then(setItems);
  }, [shopId]);
  useEffect(() => {
    setSold(booking.retail ?? []);
    // Only a different booking resets the list; a re-render of the same one
    // must not throw away sales rung up since the dialog opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking.id]);
  if (items.length === 0) return null;
  return (
    <div className="md-jot" style={{ marginTop: 12 }}>
      <span>🧴 {t('rt_sell')}</span>
      {sold.map((line, i) => (
        <p key={`${line.itemId}-${i}`} style={{ fontSize: '0.82rem', margin: '4px 0' }}>
          {line.name}{line.qty > 1 ? ` ×${line.qty}` : ''} · {money(line.priceCents * line.qty, lang)}
          <button
            className="btn btn-ghost sm"
            aria-label={t('a11y_delete')}
            style={{ marginLeft: 6 }}
            onClick={() =>
              void apiRemoveRetail(shopId, booking.id, i).then((r) => {
                if (r.ok) { setSold(r.retail); onTotalChanged(r.totalCents); onChanged('↩ ' + t('team_saved')); }
              })
            }
          >
            ✕
          </button>
        </p>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
        <label className="chip">
          🧴 {t('rt_title')}
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">—</option>
            {items.map((r) => (
              <option key={r.id} value={r.id}>{r.name} · {money(r.priceCents, lang)}</option>
            ))}
          </select>
        </label>
        <button
          className="btn btn-primary sm"
          disabled={!pick}
          onClick={() =>
            void apiAddRetail(shopId, booking.id, pick).then((r) => {
              if (r.ok) { setSold(r.retail); onTotalChanged(r.totalCents); setPick(''); onChanged('🧴 ' + t('rt_sold')); }
            })
          }
        >
          {t('rt_sell')}
        </button>
      </div>
    </div>
  );
}
