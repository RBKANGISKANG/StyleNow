'use client';
/**
 * Shop tab — the company's own settings: logo, photos, branches, and the exit
 * door.
 * Nothing here is part of running today, which is why it is not on the Today
 * tab getting in the way.
 */
import { shareImage, stickerPng, storyPng } from '@/lib/share-images';
import { PushSettings } from '@/components/PushSettings';
import { CalendarFeedPanel } from '@/components/CalendarFeedPanel';
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { shopHref } from '@/lib/shop-href';
import {
  apiSetShopLogo,
  apiFollowUps,
  apiSetFollowUps,
  type ShopFollowUps,
  apiPayoutStatus,
  apiShopSlug,
  apiSalonReferralStats,
  type SalonReferralStats,
  apiSavePayoutDetails,
  apiUploadPayoutDocument,
  type PayoutStatus,
  type PayoutDetailsInput,
  apiAddLocation,
  apiPatchLocation,
  apiDeleteLocation,
  apiReleaseShop,
  apiRecordExitFeedback,
  apiClosures,
  apiAddClosure,
  apiDeleteClosure,
  apiShopBackup,
  apiShopRestore,
  apiShopAnnouncement,
  apiSetShopAnnouncement,
  apiStampStatus,
  apiSetStampSettings,
  apiQuietDiscount,
  apiSetQuietDiscount,
  apiQuietWindows,
  apiChecklists,
  apiSaveChecklist,
  apiDeleteChecklist,
  apiResources,
  apiSetResources,
  apiPackageOffers,
  apiSavePackageOffer,
  apiDeletePackageOffer,
  apiPackagesForShop,
  apiMembershipOffer,
  apiSetMembershipOffer,
  apiMembersOfShop,
  apiAccessFacts,
  apiSetAccessFacts,
  apiBirthdayPerk,
  apiBundleDiscount,
  apiSetBundleDiscount,
  apiPayAtSalon,
  apiSetPayAtSalon,
  apiArrivalNoteOwn,
  apiSetArrivalNote,
  apiConsentText,
  apiSetConsentText,
  apiRetailItems,
  apiSaveRetailItem,
  apiDeleteRetailItem,
  apiSetBirthdayPerk,
  apiStockItems,
  apiSaveStockItem,
  apiAdjustStock,
  apiDeleteStockItem,
  apiColourServicesThisWeek,
  type ShopClosure,
} from '@/lib/api';
import { useCashOn } from '@/lib/use-cash';
import type { ChecklistTemplate as ChecklistTemplateT, PackageOffer as PackageOfferT, StockItem as StockItemT, RetailItem as RetailItemT } from '@/core/store';
import { weekdayShort, money } from '@/lib/format';
import { fileToLogoDataUrl } from '@/lib/image';
import { PhotoManager } from '@/components/PhotoManager';
import { BillingSettings } from '@/components/BillingSettings';
import { useConfirm } from '@/components/ConfirmDialog';
import { ConflictGuard } from '@/components/ConflictGuard';
import { useToast } from '../toast';
import { OperatorShell, useOverview, type Overview } from '../shell';
import type { ShopRef } from '@/lib/owned-shops';
import { todayIso, addDays } from '@/core/time';

export function ShopScreen({ shops }: { shops: ShopRef[] }) {
  return (
    <OperatorShell shops={shops} active="/dashboard/shop">
      {({ shopId, ownerKey, refresh }) => <ShopTab shopId={shopId} ownerKey={ownerKey} refresh={refresh} />}
    </OperatorShell>
  );
}

function ShopTab({
  shopId,
  ownerKey,
  refresh,
}: {
  shopId: string;
  ownerKey: string | null;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const { data, reload: load } = useOverview(shopId);
  const { setToast, toastEl } = useToast();
  const { ask, dialog } = useConfirm();

  const uploadLogo = async (file: File) => {
    try {
      const dataUrl = await fileToLogoDataUrl(file);
      await apiSetShopLogo(shopId, dataUrl);
      setToast('✅ ' + t('logo_saved'));
      void load();
    } catch {
      // unreadable image — ignore
    }
  };

  if (data === null) return <div className="spinner" />;

  const logoSection = (
    <section className="section">
      <h2>{t('logo_title')}</h2>
      <div className="panel" style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        {data.shop.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={data.shop.logoUrl} alt="" className="logo-preview" />
        ) : (
          <div className="logo-preview" style={{ display: 'grid', placeItems: 'center', fontSize: '1.6rem' }}>
            {data.shop.emoji}
          </div>
        )}
        <div style={{ flex: 1, minWidth: 200 }}>
          <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)' }}>{t('logo_hint')}</p>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <label className="btn btn-soft sm" style={{ cursor: 'pointer' }}>
              🖼 {t('logo_upload')}
              <input
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void uploadLogo(f);
                  e.target.value = '';
                }}
              />
            </label>
            {data.shop.logoUrl && (
              <button
                className="btn btn-ghost sm"
                onClick={() => {
                  void apiSetShopLogo(shopId, null).then(() => load());
                }}
              >
                {t('logo_remove')}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>

  );

  const locationsSection = (
    <section className="section">
      <h2>📍 {t('loc_title')}</h2>
      <LocationManager
        shopId={shopId}
        locations={data.shop.locations}
        onChanged={(msg) => {
          setToast(msg);
          void load();
        }}
      />
    </section>

  );


  return (
    <>
      {logoSection}

      <section className="section">
        <h2>{t('ph_title')}</h2>
        <PhotoManager shopId={shopId} onToast={setToast} />
      </section>

      <section className="section">
        <h2>🧾 {t('bl_title')}</h2>
        <BillingSettings shopId={shopId} onToast={setToast} />
      </section>

      {locationsSection}

      <section className="section">
        <h2>🚫 {t('cls_title')}</h2>
        <ClosureManager shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>💮 {t('st_title')}</h2>
        <StampPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🌙 {t('qd_title')}</h2>
        <QuietDiscountPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🚿 {t('rs_title')}</h2>
        <ResourcesPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🎟 {t('pk_title')}</h2>
        <PackagesPanel
          shopId={shopId}
          services={data.shop.services.map((s) => ({ id: s.id, name: s.name, basePriceCents: s.basePriceCents }))}
          onChanged={(msg) => setToast(msg)}
        />
      </section>

      <section className="section">
        <h2>💜 {t('mb_title')}</h2>
        <MembershipPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>♿ {t('af_title')}</h2>
        <AccessFactsPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🎂 {t('bp_title')}</h2>
        <BirthdayPerkPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🧺 {t('bn_title')}</h2>
        <BundlePanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🏪 {t('pl_title')}</h2>
        <PayAtSalonPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>💳 {t('gk_set_title')}</h2>
        <CardHoldPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>💌 {t('fo_title')}</h2>
        <FollowUpPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>📆 {t('kf_title')}</h2>
        <CalendarFeedPanel shopId={shopId} staffId={null} />
      </section>

      <section className="section">
        <h2>📍 {t('ar_title')}</h2>
        <ArrivalPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>✍️ {t('cs_title')}</h2>
        <ConsentPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🧴 {t('rt_title')}</h2>
        <RetailPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🧴 {t('sk_title')}</h2>
        <StockPanel shopId={shopId} />
      </section>

      <section className="section">
        <h2>🧽 {t('cl_title')}</h2>
        <ChecklistEditor shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <PushSettings forBusiness />
      </section>

      <section className="section">
        <h2>📣 {t('an_title')}</h2>
        <AnnouncementPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>📣 {t('gr_title')}</h2>
        <BookingLinkPanel shopId={shopId} shopName={data.shop.name} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>🤝 {t('sref_title')}</h2>
        <InviteSalonPanel shopId={shopId} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>💸 {t('po_title')}</h2>
        <PayoutsPanel shopId={shopId} ownerKey={ownerKey ?? ''} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>💾 {t('bk_title')}</h2>
        <BackupPanel shopId={shopId} ownerKey={ownerKey ?? ""} onChanged={(msg) => setToast(msg)} />
      </section>

      <section className="section">
        <h2>{t('own_disconnect')}</h2>
        <div className="panel">
          <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('co_del_body')}</p>
          <button
            className="btn btn-ghost sm"
            style={{ color: 'var(--danger)' }}
            onClick={() => {
              if (!ownerKey) return;
              const shopName = data.shop.name;
              const upcoming = data.bookings.filter(
                (b) => b.startsAt > Date.now() && ['confirmed', 'pending_payment'].includes(b.status),
              ).length;
              ask({
                title: t('co_del_title', { name: shopName }),
                body: t('co_del_body'),
                consequences: [
                  ...(upcoming > 0 ? [t('co_del_open', { n: String(upcoming) })] : []),
                  t('co_del_c1'),
                  t('co_del_c2'),
                  t('co_del_c3'),
                ],
                questions: [
                  {
                    id: 'reason',
                    label: t('co_del_q_reason'),
                    required: true,
                    options: [
                      t('co_del_r_closed'),
                      t('co_del_r_moved'),
                      t('co_del_r_duplicate'),
                      t('co_del_r_temp'),
                      t('cd_reason_other'),
                    ],
                  },
                  { id: 'handover', label: t('co_del_q_handover'), placeholder: t('co_del_handover_ph') },
                ],
                typeToConfirm: shopName,
                confirmLabel: t('co_del_confirm'),
                run: async (answers) => {
                  await apiRecordExitFeedback('shop', shopId, answers);
                  await apiReleaseShop(shopId, ownerKey);
                  refresh();
                },
              });
            }}
          >
            {t('own_disconnect')}
          </button>
        </div>
      </section>

      {toastEl}
      {dialog}
    </>
  );
}

function LocationManager({
  shopId,
  locations,
  onChanged,
}: {
  shopId: string;
  locations: Overview['shop']['locations'];
  onChanged: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ label: '', street: '', zip: '', city: 'Berlin', district: '' });
  const [err, setErr] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();

  return (
    <div className="panel">
      {dialog}
      {err && <div className="alert" style={{ marginBottom: 10 }}>{err}</div>}
      {locations.map((l) => (
        <div key={l.id} className="loc-row">
          <input
            className="input"
            style={{ flex: 1, minWidth: 150, fontWeight: 700 }}
            defaultValue={l.label}
            key={`l-${l.id}-${l.label}`}
            placeholder={t('loc_label')}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== l.label) void apiPatchLocation(shopId, l.id, { label: v }).then(() => onChanged('💾 ' + t('team_saved')));
            }}
          />
          <input
            className="input"
            style={{ flex: 2, minWidth: 170 }}
            defaultValue={l.street}
            key={`s-${l.id}-${l.street}`}
            placeholder={t('loc_street')}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v !== l.street) void apiPatchLocation(shopId, l.id, { street: v }).then(() => onChanged('💾 ' + t('team_saved')));
            }}
          />
          <input
            className="input"
            style={{ width: 100 }}
            defaultValue={l.zip}
            key={`z-${l.id}-${l.zip}`}
            placeholder={t('loc_zip')}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v !== l.zip) void apiPatchLocation(shopId, l.id, { zip: v }).then(() => onChanged('💾 ' + t('team_saved')));
            }}
          />
          <input
            className="input"
            style={{ width: 140 }}
            defaultValue={l.city}
            key={`c-${l.id}-${l.city}`}
            placeholder={t('loc_city')}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== l.city) void apiPatchLocation(shopId, l.id, { city: v }).then(() => onChanged('💾 ' + t('team_saved')));
            }}
          />
          <button
            className="btn btn-ghost sm"
            style={{ color: 'var(--danger)' }}
            onClick={() =>
              ask({
                title: t('del_loc_title', { name: l.label }),
                body: t('del_loc_body'),
                typeToConfirm: l.label,
                confirmLabel: t('del_loc_confirm'),
                run: () =>
                  apiDeleteLocation(shopId, l.id).then((ok) => {
                    if (ok) onChanged('🗑 ' + t('loc_removed'));
                    else setErr(t('loc_last'));
                  }),
              })
            }
          >
            ✕
          </button>
        </div>
      ))}

      {adding ? (
        <div className="loc-row" style={{ marginTop: 10 }}>
          <input className="input" style={{ flex: 1, minWidth: 140 }} placeholder={`${t('loc_label')} *`} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
          <input className="input" style={{ flex: 2, minWidth: 160 }} placeholder={`${t('loc_street')} *`} value={draft.street} onChange={(e) => setDraft({ ...draft, street: e.target.value })} />
          <input className="input" style={{ width: 100 }} placeholder={t('loc_zip')} value={draft.zip} onChange={(e) => setDraft({ ...draft, zip: e.target.value })} />
          <input className="input" style={{ width: 140 }} placeholder={`${t('loc_city')} *`} value={draft.city} onChange={(e) => setDraft({ ...draft, city: e.target.value })} />
          <button className="btn btn-ghost sm" onClick={() => setAdding(false)}>✕</button>
          <button
            className="btn btn-primary sm"
            disabled={!draft.label.trim() || !draft.street.trim() || !draft.city.trim()}
            onClick={() => {
              void apiAddLocation(shopId, draft).then(() => {
                setDraft({ label: '', street: '', zip: '', city: draft.city, district: '' });
                setAdding(false);
                onChanged('✅ ' + t('loc_added'));
              });
            }}
          >
            {t('loc_add')}
          </button>
        </div>
      ) : (
        <button className="btn btn-soft sm" style={{ marginTop: 12 }} onClick={() => setAdding(true)}>
          {t('loc_add')}
        </button>
      )}
    </div>
  );
}

/** The shop's own loyalty program: on/off and how many visits earn the free one. */
function StampPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(true);
  const [required, setRequired] = useState(10);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!shopId) return;
    void apiStampStatus(shopId).then((st) => {
      setEnabled(st.enabled);
      setRequired(st.required);
      setLoaded(true);
    });
  }, [shopId]);

  const save = (nextEnabled: boolean, nextRequired: number) => {
    setEnabled(nextEnabled);
    setRequired(nextRequired);
    void apiSetStampSettings(shopId, { enabled: nextEnabled, required: nextRequired }).then(() =>
      onChanged('💮 ' + t('st_saved')),
    );
  };

  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>
        {t('st_hint', { n: String(required) })}
      </p>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
          <span className="switch">
            <input type="checkbox" checked={enabled} onChange={(e) => save(e.target.checked, required)} />
            <span className="knob" />
          </span>
          <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>{t('st_enabled')}</span>
        </label>
        {enabled && (
          <label className="chip">
            {t('st_required')}
            <select value={required} onChange={(e) => save(enabled, Number(e.target.value))}>
              {[5, 8, 10, 12, 15].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  );
}

/**
 * A flat percent off in the shop's two historically emptiest day-parts.
 * The engine decides *where* it applies (quietWindows), the shop only says
 * how much — so the discount always sits exactly where chairs stand empty.
 */
function QuietDiscountPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t, lang } = useI18n();
  const [pct, setPct] = useState(0);
  const [windows, setWindows] = useState<Array<{ dow: number; part: string }>>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!shopId) return;
    void apiQuietDiscount(shopId).then((p) => {
      setPct(p);
      setLoaded(true);
    });
    void apiQuietWindows(shopId).then((w) => setWindows(w.slice(0, 2)));
  }, [shopId]);

  const save = (next: number) => {
    setPct(next);
    void apiSetQuietDiscount(shopId, next).then(() => onChanged('🌙 ' + t('qd_saved')));
  };

  if (!loaded) return <div className="spinner" />;
  const partName = (p: string) => t(p === 'morning' ? 'qw_morning' : p === 'afternoon' ? 'qw_afternoon' : 'qw_evening');
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('qd_hint')}</p>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <label className="chip">
          {t('qd_pct')}
          <select value={pct} onChange={(e) => save(Number(e.target.value))}>
            {[0, 5, 10, 15, 20, 25, 30].map((n) => (
              <option key={n} value={n}>{n === 0 ? t('qd_off') : `−${n}%`}</option>
            ))}
          </select>
        </label>
        {pct > 0 && windows.length > 0 && (
          <span style={{ fontSize: '0.8rem', color: 'var(--ink-soft)' }}>
            {t('qd_where')}{' '}
            {windows
              .map((w) => `${weekdayShort(addDays(todayIso(), ((w.dow - isoDowToday() + 7) % 7)), lang)} ${partName(w.part)}`)
              .join(' · ')}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The physical bottlenecks: a salon with five chairs but two wash basins gets
 * impossible schedules unless the engine knows. 0 = not tracked (unlimited).
 * Which services occupy which resource is set per service on the Services tab.
 */
function ResourcesPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [res, setRes] = useState<{ basins: number; colourStations: number }>({ basins: 0, colourStations: 0 });
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!shopId) return;
    void apiResources(shopId).then((r) => {
      setRes(r ?? { basins: 0, colourStations: 0 });
      setLoaded(true);
    });
  }, [shopId]);

  const save = (next: { basins: number; colourStations: number }) => {
    setRes(next);
    void apiSetResources(shopId, next).then(() => onChanged('🚿 ' + t('rs_saved')));
  };

  if (!loaded) return <div className="spinner" />;
  const opts = [0, 1, 2, 3, 4, 5, 6];
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('rs_hint')}</p>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <label className="chip">
          🚿 {t('rs_basins')}
          <select value={res.basins} onChange={(e) => save({ ...res, basins: Number(e.target.value) })}>
            {opts.map((n) => (<option key={n} value={n}>{n === 0 ? '∞' : n}</option>))}
          </select>
        </label>
        <label className="chip">
          🎨 {t('rs_colour')}
          <select value={res.colourStations} onChange={(e) => save({ ...res, colourStations: Number(e.target.value) })}>
            {opts.map((n) => (<option key={n} value={n}>{n === 0 ? '∞' : n}</option>))}
          </select>
        </label>
      </div>
    </div>
  );
}

/**
 * The Putzplan editor: each routine is a kind and one line per item. The
 * ticking happens on the Today tab; this is only where the routine is written.
 */
function ChecklistEditor({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [lists, setLists] = useState<ChecklistTemplateT[]>([]);
  const [editing, setEditing] = useState<{ id?: string; kind: 'opening' | 'closing' | 'weekly'; text: string } | null>(null);

  const load = useCallback(() => {
    if (!shopId) return;
    void apiChecklists(shopId).then(setLists);
  }, [shopId]);
  useEffect(load, [load]);

  const kindLabel = (k: string) => t(k === 'opening' ? 'cl_opening' : k === 'closing' ? 'cl_closing' : 'cl_weekly');
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('cl_hint')}</p>
      {lists.map((tpl) => (
        <div key={tpl.id} className="wi-row">
          <span className="wi-name">{kindLabel(tpl.kind)}</span>
          <span className="wi-meta">{tpl.items.length} {t('cl_items')}</span>
          <span style={{ display: 'flex', gap: 6 }}>
            <button
              className="btn btn-soft sm"
              aria-label={t('a11y_edit')}
              onClick={() => setEditing({ id: tpl.id, kind: tpl.kind, text: tpl.items.map((i) => i.label).join('\n') })}
            >
              ✏️
            </button>
            <button className="btn btn-ghost sm" aria-label={t('a11y_delete')} onClick={() => void apiDeleteChecklist(shopId, tpl.id).then(load)}>
              ✕
            </button>
          </span>
        </div>
      ))}
      {editing ? (
        <div style={{ marginTop: 10 }}>
          <label className="chip" style={{ marginBottom: 8 }}>
            <select
              value={editing.kind}
              onChange={(e) => setEditing({ ...editing, kind: e.target.value as 'opening' | 'closing' | 'weekly' })}
            >
              <option value="opening">{t('cl_opening')}</option>
              <option value="closing">{t('cl_closing')}</option>
              <option value="weekly">{t('cl_weekly')}</option>
            </select>
          </label>
          <textarea
            className="input"
            rows={5}
            placeholder={t('cl_items_ph')}
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button
              className="btn btn-primary sm"
              disabled={!editing.text.trim()}
              onClick={() => {
                // Re-saving must not orphan today's ticks: an unchanged line
                // keeps its item id, only genuinely new lines get fresh ones.
                const prev = new Map(
                  (lists.find((l) => l.id === editing.id)?.items ?? []).map((i) => [i.label, i.id]),
                );
                void apiSaveChecklist(shopId, {
                  id: editing.id,
                  kind: editing.kind,
                  items: editing.text.split('\n').map((l) => ({ id: prev.get(l.trim()) ?? '', label: l })),
                }).then(() => {
                  setEditing(null);
                  onChanged('🧽 ' + t('cl_saved'));
                  load();
                });
              }}
            >
              💾 {t('loc_save')}
            </button>
            <button className="btn btn-ghost sm" onClick={() => setEditing(null)}>
              {t('cd_keep')}
            </button>
          </div>
        </div>
      ) : (
        <button className="btn btn-soft sm" style={{ marginTop: 8 }} onClick={() => setEditing({ kind: 'opening', text: '' })}>
          ＋ {t('cl_new')}
        </button>
      )}
    </div>
  );
}

/** iso weekday (1=Mon…7=Sun) of today, for turning a stored dow into a date. */
function isoDowToday(): number {
  const d = new Date().getDay();
  return d === 0 ? 7 : d;
}

/**
 * One sentence from the shop to everyone about to book — "we have AC",
 * "Christmas closing 24.–26.12.", "cash only today". Shown on the shop page
 * and at the top of checkout; empty means invisible.
 */
function AnnouncementPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!shopId) return;
    void apiShopAnnouncement(shopId).then((a) => {
      setText(a);
      setLoaded(true);
    });
  }, [shopId]);

  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('an_hint')}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          className="input"
          style={{ flex: 1, minWidth: 220 }}
          placeholder={t('an_ph')}
          value={text}
          maxLength={140}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          className="btn btn-primary sm"
          onClick={() => void apiSetShopAnnouncement(shopId, text).then(() => onChanged('📣 ' + t('an_saved')))}
        >
          {t('an_save')}
        </button>
        {text && (
          <button
            className="btn btn-ghost sm"
            onClick={() => {
              setText('');
              void apiSetShopAnnouncement(shopId, '').then(() => onChanged('📣 ' + t('an_cleared')));
            }}
          >
            {t('an_clear')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Backup and restore: the shop's whole configuration — team, hours, menu,
 * rules, photos, billing, notes — as one JSON file the operator OWNS. Ten
 * years from now the file still opens; a platform's database might not be
 * so obliging. Restore merges only this shop's slice, exactly like a sync
 * document, then pushes to the shop's other devices.
 */
function BackupPanel({ shopId, ownerKey, onChanged }: { shopId: string; ownerKey: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const { ask, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);

  const download = async () => {
    const doc = await apiShopBackup(shopId, ownerKey);
    if (!doc) return;
    const stamp = todayIso();
    const blob = new Blob([JSON.stringify({ shopId, exportedAt: new Date().toISOString(), config: doc }, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stylenow-backup-${shopId}-${stamp}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onChanged('💾 ' + t('bk_downloaded'));
  };

  const restore = (file: File) => {
    void file.text().then((text) => {
      let parsed: { shopId?: string; config?: unknown } | null = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        onChanged('⚠️ ' + t('bk_bad_file'));
        return;
      }
      if (!parsed?.config || typeof parsed.config !== 'object') {
        onChanged('⚠️ ' + t('bk_bad_file'));
        return;
      }
      if (parsed.shopId && parsed.shopId !== shopId) {
        onChanged('⚠️ ' + t('bk_wrong_shop'));
        return;
      }
      const config = parsed.config as Parameters<typeof apiShopRestore>[1];
      ask({
        title: t('bk_restore_title'),
        body: t('bk_restore_body'),
        consequences: [t('bk_restore_c1'), t('bk_restore_c2')],
        confirmLabel: t('bk_restore_confirm'),
        run: async () => {
          setBusy(true);
          const ok = await apiShopRestore(shopId, config, ownerKey);
          setBusy(false);
          onChanged(ok ? '✅ ' + t('bk_restored') : '⚠️ ' + t('bk_bad_file'));
        },
      });
    });
  };

  return (
    <div className="panel">
      {dialog}
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('bk_hint')}</p>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button className="btn btn-soft sm" onClick={() => void download()} disabled={busy}>
          ⬇️ {t('bk_download')}
        </button>
        <label className="btn btn-ghost sm" style={{ cursor: 'pointer' }}>
          ⬆️ {t('bk_restore')}
          <input
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) restore(f);
            }}
          />
        </label>
      </div>
    </div>
  );
}

/**
 * Shop-wide closures. An absence takes one person out; this takes the whole
 * shop out — public holidays, renovation, the summer break — and it feeds the
 * same availability path, so the days vanish from every booking surface at
 * once rather than having to be entered per stylist.
 */
function ClosureManager({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<ShopClosure[] | null>(null);
  const [draft, setDraft] = useState({ from: todayIso(), to: todayIso(), reason: '' });
  const { ask, dialog } = useConfirm();

  const load = useCallback(() => {
    if (!shopId) return;
    void apiClosures(shopId).then(setRows);
  }, [shopId]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="panel">
      {dialog}
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('cls_hint')}</p>

      {rows === null ? (
        <div className="spinner" />
      ) : rows.length === 0 ? (
        <p style={{ fontSize: '0.85rem', color: 'var(--ink-soft)' }}>{t('cls_none')}</p>
      ) : (
        rows.map((c) => (
          <div key={c.id}>
          <div className="hr-abs">
            <span className="st-badge st-cancelled_by_shop">{t('cls_closed')}</span>
            <span style={{ fontSize: '0.85rem' }}>
              {c.from}
              {c.to !== c.from && ` → ${c.to}`}
              {c.reason ? ` · ${c.reason}` : ''}
            </span>
            <button
              className="btn btn-ghost sm"
              style={{ color: 'var(--danger)', marginLeft: 'auto' }}
              onClick={() =>
                ask({
                  title: t('cls_del_title'),
                  body: t('cls_del_body'),
                  consequences: [`${c.from}${c.to !== c.from ? ` → ${c.to}` : ''}${c.reason ? ` · ${c.reason}` : ''}`],
                  confirmLabel: t('cls_del_confirm'),
                  run: () =>
                    apiDeleteClosure(shopId, c.id).then(() => {
                      load();
                      onChanged('🗑 ' + t('cls_removed'));
                    }),
                })
              }
            >
              ✕
            </button>
          </div>
          {/* Closing the shop does not un-sell the appointments inside those
              days. Every stylist is off, so there is nobody to reassign to —
              each one is cancelled with a full refund, or the closure moves. */}
          {c.to >= todayIso() && (
            <ConflictGuard shopId={shopId} staffId={null} from={c.from} to={c.to} onChanged={onChanged} />
          )}
          </div>
        ))
      )}

      <div className="hr-abs-form">
        <label className="chip">
          {t('hr_from')}
          <input
            type="date"
            value={draft.from}
            onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            style={{ border: 'none', background: 'transparent', outline: 'none', fontWeight: 600 }}
          />
        </label>
        <label className="chip">
          {t('hr_to')}
          <input
            type="date"
            value={draft.to}
            min={draft.from}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })}
            style={{ border: 'none', background: 'transparent', outline: 'none', fontWeight: 600 }}
          />
        </label>
        <input
          className="input"
          style={{ flex: 1, minWidth: 160 }}
          placeholder={t('cls_reason_ph')}
          value={draft.reason}
          onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
          maxLength={80}
        />
        <button
          className="btn btn-primary sm"
          onClick={() => {
            void apiAddClosure(shopId, {
              from: draft.from,
              to: draft.to < draft.from ? draft.from : draft.to,
              reason: draft.reason.trim(),
            }).then(() => {
              setDraft({ from: todayIso(), to: todayIso(), reason: '' });
              load();
              onChanged('✅ ' + t('cls_added'));
            });
          }}
        >
          {t('cls_add')}
        </button>
      </div>
    </div>
  );
}

/**
 * 5er-Karten: N of one service for a bundle price, money up front, redeemed
 * visit by visit through checkout. Uses are derived from bookings — a card
 * cannot be over-spent and a cancellation returns the use by itself.
 */
function PackagesPanel({
  shopId,
  services,
  onChanged,
}: {
  shopId: string;
  services: Array<{ id: string; name: { en: string; de: string }; basePriceCents: number }>;
  onChanged: (msg: string) => void;
}) {
  const { t, lang } = useI18n();
  const cashOn = useCashOn(shopId);
  const [offers, setOffers] = useState<PackageOfferT[]>([]);
  const [liability, setLiability] = useState<{ soldCount: number; outstandingUses: number; outstandingCents: number } | null>(null);
  const [svcId, setSvcId] = useState(services[0]?.id ?? '');
  const [count, setCount] = useState(5);
  const [price, setPrice] = useState('');

  const load = useCallback(() => {
    if (!shopId) return;
    void apiPackageOffers(shopId).then(setOffers);
    void apiPackagesForShop(shopId).then(setLiability);
  }, [shopId]);
  useEffect(load, [load]);

  const nameOf = (id: string) => services.find((s) => s.id === id)?.name[lang] ?? id;
  const base = services.find((s) => s.id === svcId)?.basePriceCents ?? 0;
  const suggested = Math.round((base * (count - 1)) / 100); // N for the price of N−1
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('pk_hint')}</p>
      {cashOn === false && <p className="pk-off" style={{ fontSize: '0.8rem', fontWeight: 600, marginBottom: 10 }}>⏸ {t('pk_cash_off')}</p>}
      {offers.map((o) => (
        <div className="wi-row" key={o.id}>
          <span className="wi-name">{o.count}× {nameOf(o.serviceId)}</span>
          <span className="wi-meta">{money(o.priceCents, lang)}</span>
          <button className="btn btn-ghost sm" aria-label={t('a11y_delete')} onClick={() => void apiDeletePackageOffer(shopId, o.id).then(load)}>✕</button>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <label className="chip">
          <select value={svcId} onChange={(e) => setSvcId(e.target.value)}>
            {services.map((s) => (<option key={s.id} value={s.id}>{s.name[lang]}</option>))}
          </select>
        </label>
        <label className="chip">
          <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
            <option value={5}>5×</option>
            <option value={10}>10×</option>
          </select>
        </label>
        <input className="input" style={{ width: 110 }} inputMode="numeric" placeholder={`€ ${suggested || ''}`} value={price}
          onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, ''))} />
        <button
          className="btn btn-primary sm"
          disabled={!svcId}
          onClick={() => {
            const cents = Number(price || suggested) * 100;
            void apiSavePackageOffer(shopId, { serviceId: svcId, count, priceCents: cents }).then(() => {
              setPrice('');
              onChanged('🎟 ' + t('pk_saved'));
              load();
            });
          }}
        >
          ＋ {t('pk_add')}
        </button>
      </div>
      {liability && liability.soldCount > 0 && (
        <p style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', marginTop: 10 }}>
          {t('pk_liability', { sold: liability.soldCount, uses: liability.outstandingUses, eur: money(liability.outstandingCents, lang) })}
        </p>
      )}
    </div>
  );
}

/** The club: a flat monthly fee for a standing discount — recurring revenue. */
function MembershipPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t, lang } = useI18n();
  const [offer, setOffer] = useState<{ priceCents: number; discountPct: number } | null>(null);
  const [members, setMembers] = useState(0);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!shopId) return;
    void apiMembershipOffer(shopId).then((o) => {
      setOffer(o);
      setLoaded(true);
    });
    void apiMembersOfShop(shopId).then(setMembers);
  }, [shopId]);

  if (!loaded) return <div className="spinner" />;
  const save = (next: { priceCents: number; discountPct: number } | null) => {
    setOffer(next);
    void apiSetMembershipOffer(shopId, next).then(() => onChanged('💜 ' + t('mb_saved')));
  };
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('mb_hint')}</p>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <label className="chip">
          {t('mb_price')}
          <select
            value={offer?.priceCents ?? 0}
            onChange={(e) => {
              const cents = Number(e.target.value);
              save(cents === 0 ? null : { priceCents: cents, discountPct: offer?.discountPct || 10 });
            }}
          >
            <option value={0}>{t('qd_off')}</option>
            {[990, 1490, 1990, 2900].map((c) => (<option key={c} value={c}>{money(c, lang)}/{t('mb_month')}</option>))}
          </select>
        </label>
        {offer && (
          <label className="chip">
            {t('mb_pct')}
            <select value={offer.discountPct} onChange={(e) => save({ ...offer, discountPct: Number(e.target.value) })}>
              {[5, 10, 15, 20].map((n) => (<option key={n} value={n}>−{n}%</option>))}
            </select>
          </label>
        )}
        {members > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--ink-soft)' }}>{t('mb_members', { n: members })}</span>}
      </div>
    </div>
  );
}


/** What the premises can honestly promise — shown on the public shop page. */
function AccessFactsPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [facts, setFacts] = useState({ stepFree: false, wheelchairWC: false, quietCorner: false });
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiAccessFacts(shopId).then((f) => {
      if (f) setFacts(f);
      setLoaded(true);
    });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  const toggle = (key: 'stepFree' | 'wheelchairWC' | 'quietCorner') => {
    const next = { ...facts, [key]: !facts[key] };
    setFacts(next);
    void apiSetAccessFacts(shopId, next).then(() => onChanged('♿ ' + t('af_saved')));
  };
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('af_hint')}</p>
      <div className="addon-row">
        <button className={`chip ${facts.stepFree ? 'on-primary' : ''}`} onClick={() => toggle('stepFree')}>♿ {t('af_stepfree')}</button>
        <button className={`chip ${facts.wheelchairWC ? 'on-primary' : ''}`} onClick={() => toggle('wheelchairWC')}>🚻 {t('af_wc')}</button>
        <button className={`chip ${facts.quietCorner ? 'on-primary' : ''}`} onClick={() => toggle('quietCorner')}>🤫 {t('af_quiet')}</button>
      </div>
    </div>
  );
}

/** The birthday window: opt in with a percent, the checkout does the rest. */
function BirthdayPerkPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [pct, setPct] = useState(0);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiBirthdayPerk(shopId).then((n) => {
      setPct(n);
      setLoaded(true);
    });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('bp_hint')}</p>
      <label className="chip">
        {t('qd_pct')}
        <select
          value={pct}
          onChange={(e) => {
            const n = Number(e.target.value);
            setPct(n);
            void apiSetBirthdayPerk(shopId, n).then(() => onChanged('🎂 ' + t('bp_saved')));
          }}
        >
          {[0, 10, 15, 20].map((n) => (<option key={n} value={n}>{n === 0 ? t('qd_off') : `−${n}%`}</option>))}
        </select>
      </label>
    </div>
  );
}

/** Two-or-more services in one visit → this percent off the basket. */
/** May a guest settle at the counter instead of paying online? */
function PayAtSalonPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [on, setOn] = useState(true);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiPayAtSalon(shopId).then((v) => { setOn(v); setLoaded(true); });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('pl_shop_hint')}</p>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
        <span className="switch"><input
          type="checkbox"
          checked={on}
          aria-label={t('pl_shop_toggle')}
          onChange={(e) => {
            const next = e.target.checked;
            setOn(next);
            void apiSetPayAtSalon(shopId, next).then(() => onChanged('🏪 ' + t('pl_shop_saved')));
          }}
        />
        <span className="knob" /></span>
        <span style={{ fontSize: '0.86rem' }}>{t('pl_shop_toggle')}</span>
      </label>
    </div>
  );
}

/** No card, no "pay at the salon" — the cure for no-shows, at the owner's choice. */
function CardHoldPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [s, setS] = useState<ShopFollowUps | null>(null);
  useEffect(() => {
    if (!shopId) return;
    void apiFollowUps(shopId).then(setS);
  }, [shopId]);
  if (!s) return <div className="spinner" />;
  const noFees = !s.policy || (s.policy.noShowFeePercent <= 0 && s.policy.lateFeePercent <= 0);
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('gk_set_hint')}</p>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
        <span className="switch"><input
          type="checkbox"
          checked={s.cardHold}
          aria-label={t('gk_set_toggle')}
          onChange={(e) => {
            const next = e.target.checked;
            setS({ ...s, cardHold: next });
            void apiSetFollowUps(shopId, { cardHold: next }).then(
              () => onChanged('💳 ' + t('team_saved')),
              () => { setS({ ...s, cardHold: !next }); onChanged('⚠️ ' + t('gk_action_failed')); },
            );
          }}
        />
        <span className="knob" /></span>
        <span style={{ fontSize: '0.86rem' }}>{t('gk_set_toggle')}</span>
      </label>
      <p style={{ fontSize: '0.8rem', marginTop: 10, color: noFees ? 'var(--danger)' : 'var(--ink-soft)' }}>
        {noFees ? t('gk_set_nofee') : t('gk_set_fees', { noshow: s.policy!.noShowFeePercent, late: s.policy!.lateFeePercent, h: s.policy!.freeUntilHours })}
      </p>
      <p style={{ fontSize: '0.8rem', marginTop: 6, color: 'var(--ink-soft)' }}>{t('gk_set_split')}</p>
    </div>
  );
}

/** Review requests and "we miss you" — sent by the server, only to guests who agreed. */
function FollowUpPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [s, setS] = useState<ShopFollowUps | null>(null);
  useEffect(() => {
    if (!shopId) return;
    void apiFollowUps(shopId).then(setS);
  }, [shopId]);
  if (!s) return <div className="spinner" />;
  const save = (patch: Partial<ShopFollowUps['autoMessages']>) => {
    const before = s;
    setS({ ...s, autoMessages: { ...s.autoMessages, ...patch } });
    void apiSetFollowUps(shopId, { autoMessages: patch }).then(
      () => onChanged('💌 ' + t('team_saved')),
      () => { setS(before); onChanged('⚠️ ' + t('gk_action_failed')); },
    );
  };
  return (
    <div className="panel stack">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)' }}>{t('fo_hint')}</p>
      {(['review', 'winback'] as const).map((k) => (
        <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="switch"><input type="checkbox" checked={s.autoMessages[k]} aria-label={t(`fo_${k}`)} onChange={(e) => save({ [k]: e.target.checked })} />
          <span className="knob" /></span>
          <span style={{ fontSize: '0.86rem' }}>{t(`fo_${k}`)}</span>
        </label>
      ))}
      {s.autoMessages.winback && (
        <label className="chip" style={{ alignSelf: 'flex-start' }}>
          {t('fo_weeks')}
          <select value={s.autoMessages.winbackWeeks} onChange={(e) => save({ winbackWeeks: Number(e.target.value) })}>
            {[...new Set([4, 6, 8, 10, 12, 16, 26, s.autoMessages.winbackWeeks])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>{t('fo_weeks_n', { n })}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

/** Where the door actually is — handed only to people who hold a booking. */
function ArrivalPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiArrivalNoteOwn(shopId).then((n) => { setNote(n); setLoaded(true); });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('ar_hint')}</p>
      <textarea className="input" style={{ minHeight: 68, resize: 'vertical' }} maxLength={300}
        placeholder={t('ar_ph')} aria-label={t('ar_title')} value={note} onChange={(e) => setNote(e.target.value)} />
      <button className="btn btn-primary sm" style={{ marginTop: 8 }}
        onClick={() => void apiSetArrivalNote(shopId, note).then(() => onChanged('📍 ' + t('ar_saved')))}>
        💾 {t('acc_save')}
      </button>
    </div>
  );
}

/** The wording a colour or needle treatment must have signed, in advance. */
function ConsentPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiConsentText(shopId).then((x) => { setText(x); setLoaded(true); });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('cs_hint')}</p>
      <textarea className="input" style={{ minHeight: 90, resize: 'vertical' }} maxLength={600}
        placeholder={t('cs_ph')} aria-label={t('cs_title')} value={text} onChange={(e) => setText(e.target.value)} />
      <button className="btn btn-primary sm" style={{ marginTop: 8 }}
        onClick={() => void apiSetConsentText(shopId, text).then(() => onChanged('✍️ ' + t('cs_saved')))}>
        💾 {t('acc_save')}
      </button>
    </div>
  );
}

/** The shelf, priced for the till — sold with a visit, taken off the stock. */
function RetailPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t, lang } = useI18n();
  const [items, setItems] = useState<RetailItemT[]>([]);
  const [stock, setStock] = useState<StockItemT[]>([]);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [link, setLink] = useState('');
  const load = useCallback(() => {
    if (!shopId) return;
    void apiRetailItems(shopId).then(setItems);
    void apiStockItems(shopId).then(setStock);
  }, [shopId]);
  useEffect(load, [load]);
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('rt_hint')}</p>
      {items.map((r) => (
        <div key={r.id} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
          <span style={{ flex: 1 }}>{r.name}</span>
          <span style={{ fontWeight: 700 }}>{money(r.priceCents, lang)}</span>
          {r.stockItemId && <span title={t('rt_linked')}>🔗</span>}
          <button className="btn btn-ghost sm" aria-label={t('a11y_delete')}
            onClick={() => void apiDeleteRetailItem(shopId, r.id).then(load)}>✕</button>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        <input className="input" style={{ flex: 1, minWidth: 150 }} placeholder={t('rt_name_ph')} aria-label={t('rt_name_ph')}
          value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        <input className="input" style={{ width: 90 }} inputMode="numeric" placeholder="€" aria-label={t('rt_price')}
          value={price} onChange={(e) => setPrice(e.target.value.replace(/[^\d.,]/g, ''))} />
        <label className="chip">
          🔗 {t('rt_link')}
          <select value={link} onChange={(e) => setLink(e.target.value)}>
            <option value="">{t('rt_link_none')}</option>
            {stock.map((sk) => (<option key={sk.id} value={sk.id}>{sk.name}</option>))}
          </select>
        </label>
        <button className="btn btn-primary sm" disabled={!name.trim() || !price}
          onClick={() => {
            const cents = Math.round(parseFloat(price.replace(',', '.')) * 100);
            if (!Number.isFinite(cents) || cents <= 0) return;
            void apiSaveRetailItem(shopId, { name, priceCents: cents, stockItemId: link || undefined }).then(() => {
              setName(''); setPrice(''); setLink(''); load(); onChanged('🧴 ' + t('rt_saved'));
            });
          }}>
          {t('rt_add')}
        </button>
      </div>
    </div>
  );
}

function BundlePanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [pct, setPct] = useState(0);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!shopId) return;
    void apiBundleDiscount(shopId).then((n) => {
      setPct(n);
      setLoaded(true);
    });
  }, [shopId]);
  if (!loaded) return <div className="spinner" />;
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('bn_hint')}</p>
      <label className="chip">
        {t('qd_pct')}
        <select
          value={pct}
          onChange={(e) => {
            const n = Number(e.target.value);
            setPct(n);
            void apiSetBundleDiscount(shopId, n).then(() => onChanged('🧺 ' + t('bn_saved')));
          }}
        >
          {[0, 5, 10, 15, 20].map((n) => (<option key={n} value={n}>{n === 0 ? t('qd_off') : `−${n}%`}</option>))}
        </select>
      </label>
    </div>
  );
}

/** The back bar: shelf levels, the reorder line, and the shopping list. */
function StockPanel({ shopId }: { shopId: string }) {
  const { t } = useI18n();
  const [items, setItems] = useState<StockItemT[]>([]);
  const [colourWeek, setColourWeek] = useState(0);
  const [name, setName] = useState('');
  const load = useCallback(() => {
    if (!shopId) return;
    void apiStockItems(shopId).then(setItems);
    void apiColourServicesThisWeek(shopId).then(setColourWeek);
  }, [shopId]);
  useEffect(load, [load]);

  const low = items.filter((i) => i.level <= i.reorderAt);
  return (
    <div className="panel">
      <p style={{ fontSize: '0.8rem', color: 'var(--ink-soft)', marginBottom: 10 }}>
        {t('sk_hint')}
        {colourWeek > 0 && ` ${t('sk_colour_week', { n: colourWeek })}`}
      </p>
      {items.map((i) => (
        <div className="wi-row" key={i.id}>
          <span className={`wi-state ${i.level <= i.reorderAt ? 'queued' : 'serving'}`} />
          <span className="wi-name">{i.name}</span>
          <span className="wi-meta">{t('sk_reorder_at', { n: i.reorderAt })}</span>
          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button className="btn btn-ghost sm" aria-label="−1" onClick={() => void apiAdjustStock(shopId, i.id, -1).then(load)}>−</button>
            <strong style={{ minWidth: 22, textAlign: 'center' }}>{i.level}</strong>
            <button className="btn btn-ghost sm" aria-label="+1" onClick={() => void apiAdjustStock(shopId, i.id, 1).then(load)}>＋</button>
            <button className="btn btn-ghost sm" aria-label={t('a11y_delete')} onClick={() => void apiDeleteStockItem(shopId, i.id).then(load)}>✕</button>
          </span>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder={t('sk_name_ph')} value={name}
          maxLength={60} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn btn-primary sm"
          disabled={!name.trim()}
          onClick={() => void apiSaveStockItem(shopId, { name, level: 5, reorderAt: 2 }).then(() => { setName(''); load(); })}
        >
          ＋ {t('sk_add')}
        </button>
      </div>
      {low.length > 0 && (
        <p style={{ fontSize: '0.82rem', fontWeight: 700, marginTop: 10 }}>
          🛒 {t('sk_list')}: {low.map((i) => i.name).join(', ')}
        </p>
      )}
    </div>
  );
}
function PayoutsPanel({ shopId, ownerKey, onChanged }: { shopId: string; ownerKey: string; onChanged: (msg: string) => void }) {
  const { t, lang } = useI18n();
  const [st, setSt] = useState<PayoutStatus | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState<Record<string, string>>({});
  const [file, setFile] = useState<File | null>(null);
  useEffect(() => {
    let live = true;
    setSt(undefined);
    void apiPayoutStatus(shopId, ownerKey).then((r) => live && setSt(r));
    return () => {
      live = false;
    };
  }, [shopId, ownerKey]);
  if (st === undefined) return <p className="muted">…</p>;
  if (!st || !st.configured) return <p className="muted">{t('po_demo')}</p>;
  const ready = st.payoutsEnabled && st.needs.length === 0;
  const locale = lang === 'de' ? 'de-DE' : 'en-GB';
  const date = st.freeUntil && new Date(`${st.freeUntil}T12:00:00Z`).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
  const needs = new Set(st.connected ? st.needs : ['company', 'bank', 'person']);
  const inp = (k: string, label: string, type = 'text') => (
    <label className="stack" style={{ gap: 4 }}>
      <span className="muted" style={{ fontSize: '0.8rem' }}>{label}</span>
      <input className="input" type={type} value={f[k] ?? ''} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </label>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 } as const;
  const after = (r: PayoutStatus | { error: string }) => {
    if ('error' in r) onChanged('⚠️ ' + (r.error === 'bad_iban' ? t('po_iban') + ' ✗' : r.error));
    else {
      setSt(r);
      setF({});
      setFile(null);
      onChanged('✓ ' + t('po_saved'));
    }
  };
  const save = async () => {
    setBusy(true);
    const input: PayoutDetailsInput = {};
    if (needs.has('bank') && f.iban) {
      input.iban = f.iban;
      input.accountHolder = f.holder;
    }
    if (needs.has('company')) input.company = { legalName: f.legal, vatId: f.vat, street: f.cstreet, zip: f.czip, city: f.ccity, phone: f.cphone };
    if (needs.has('person')) input.person = { firstName: f.first, lastName: f.last, dob: f.dob, email: f.email, phone: f.phone, street: f.street, zip: f.zip, city: f.city };
    const r = await apiSavePayoutDetails(shopId, ownerKey, input);
    if (file && !('error' in r)) after(await apiUploadPayoutDocument(shopId, ownerKey, file));
    else after(r);
    setBusy(false);
  };
  return (
    <div className="stack">
      <p>
        <span className={`badge ${ready ? 'ok' : 'warn'}`}>{ready ? '✓' : '•'}</span>{' '}
        {ready ? t('po_ready') : st.connected ? t('po_pending') : t('po_none')}
      </p>
      {date ? (
        <>
          <p className="muted">{t('po_free', { date, pct: st.commissionPct })}</p>
          {st.ownCustomersFree && <p className="muted po-own">🤝 {t('po_own')}</p>}
          <p className="muted">🔁 {t('po_replace')}</p>
        </>
      ) : (
        <p className="muted po-now-free">🎉 {t('po_now_free')}</p>
      )}
      {st.waitingCents > 0 && !ready && <p><b>{t('po_waiting', { amount: money(st.waitingCents, lang) })}</b></p>}
      {st.deadline && !ready && <p className="muted">{t('po_deadline', { date: new Date(st.deadline).toLocaleDateString(locale) })}</p>}
      {!ready && (
        <>
          {needs.has('company') && (
            <fieldset className="stack" style={{ border: 0, padding: 0 }}>
              <b>{t('po_need_company')}</b>
              <div style={grid}>
                {inp('legal', t('po_legal'))}
                {inp('vat', t('po_vat'))}
                {inp('cstreet', t('po_street'))}
                {inp('czip', t('po_zip'))}
                {inp('ccity', t('po_city'))}
                {inp('cphone', t('po_phone'), 'tel')}
              </div>
            </fieldset>
          )}
          {needs.has('bank') && (
            <fieldset className="stack" style={{ border: 0, padding: 0 }}>
              <b>{t('po_need_bank')}</b>
              <div style={grid}>
                {inp('holder', t('po_holder'))}
                {inp('iban', t('po_iban'))}
              </div>
            </fieldset>
          )}
          {needs.has('person') && (
            <fieldset className="stack" style={{ border: 0, padding: 0 }}>
              <b>{t('po_need_person')}</b>
              <div style={grid}>
                {inp('first', t('po_first'))}
                {inp('last', t('po_last'))}
                {inp('dob', t('po_dob'), 'date')}
                {inp('email', t('po_email'), 'email')}
                {inp('phone', t('po_phone'), 'tel')}
                {inp('street', t('po_street'))}
                {inp('zip', t('po_zip'))}
                {inp('city', t('po_city'))}
              </div>
            </fieldset>
          )}
          {needs.has('document') && (
            <label className="stack" style={{ gap: 4 }}>
              <b>{t('po_need_document')}</b>
              <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
          )}
          {needs.has('other') && <p className="muted">{t('po_need_other')}</p>}
          <p className="muted" style={{ fontSize: '0.78rem' }}>🔒 {t('po_secure')}</p>
          <div>
            <button className="btn btn-primary" disabled={busy || !ownerKey} onClick={() => void save()}>
              {st.connected ? t('po_save') : t('po_connect')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The salon's own booking link + QR code: the free way to bring its existing
 * customers onto StyleNow — Google Business Profile "booking link", Instagram
 * bio, WhatsApp status, and a QR sign at the counter.
 */
function BookingLinkPanel({ shopId, shopName, onChanged }: { shopId: string; shopName: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [link, setLink] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void apiShopSlug(shopId).then(async (slug) => {
      if (!live || !slug) return;
      const base = `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}`;
      const url = `${base}${shopHref(slug, 'book', 'utm_source=salon&utm_medium=link')}`;
      setLink(url);
      const QR = await import('qrcode');
      const data = await QR.toDataURL(url.replace('utm_medium=link', 'utm_medium=qr'), { width: 512, margin: 2, color: { dark: '#1f1a24', light: '#ffffff' } });
      if (live) setQr(data);
    });
    return () => {
      live = false;
    };
  }, [shopId]);
  if (!link) return <p className="muted">…</p>;
  return (
    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      {qr && (
        <div style={{ textAlign: 'center' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={qr} alt={t('gr_qr_alt')} width={160} height={160} style={{ borderRadius: 12, background: '#fff' }} />
          <div>
            <a className="btn btn-soft sm" href={qr} download="stylenow-booking-qr.png" style={{ marginTop: 6 }}>⬇ {t('gr_qr_download')}</a>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
            <button
              className="btn btn-soft sm"
              onClick={async () => {
                const png = await stickerPng({ shopName, title: t('vr_sticker_title'), sub: t('vr_sticker_sub'), link: link.replace('utm_medium=link', 'utm_medium=sticker') });
                await shareImage(png, 'stylenow-sticker.png', shopName);
              }}
            >
              🖨 {t('vr_sticker_btn')}
            </button>
            <button
              className="btn btn-soft sm"
              onClick={async () => {
                const png = await storyPng({ shopName, title: t('vr_sticker_title'), sub: t('vr_story_sub'), link: link.replace('utm_medium=link', 'utm_medium=story') });
                await shareImage(png, 'stylenow-story.png', `${shopName} — ${link}`);
              }}
            >
              📱 {t('vr_story_btn')}
            </button>
          </div>
        </div>
      )}
      <div className="stack" style={{ flex: 1, minWidth: 220 }}>
        <p className="muted">{t('gr_sub')}</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
          <button
            className="btn btn-primary sm"
            onClick={() => {
              void navigator.clipboard?.writeText(link);
              onChanged('✓ ' + t('gr_copied'));
            }}
          >
            {t('gr_copy')}
          </button>
        </div>
        <ol style={{ margin: '6px 0 0 18px', fontSize: '0.85rem', lineHeight: 1.6 }}>
          <li>{t('gr_step_google')}</li>
          <li>{t('gr_step_insta')}</li>
          <li>{t('gr_step_counter')}</li>
          <li>{t('gr_step_whatsapp')}</li>
        </ol>
        <WebsiteButton link={link.replace('utm_medium=link', 'utm_medium=website')} onChanged={onChanged} />
      </div>
    </div>
  );
}

/** "Book now" for the business's own website: copy, paste, done. Bookings through it stay commission-free. */
function WebsiteButton({ link, onChanged }: { link: string; onChanged: (msg: string) => void }) {
  const { t } = useI18n();
  const [plain, setPlain] = useState(false);
  const [label, setLabel] = useState('');
  const [color, setColor] = useState('#e8445a');
  const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const text = label.trim() || t('wk_label');
  const base = `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}`;
  const style = `display:inline-block;padding:14px 26px;border-radius:999px;background:${color};color:#fff;font:700 16px system-ui,sans-serif;text-decoration:none`;
  const code = plain
    ? `<a href="${attr(link)}" target="_blank" rel="noopener" style="${style}">${attr(text)}</a>`
    : `<script async src="${base}/embed.js" data-url="${attr(link)}" data-text="${attr(text)}" data-color="${color}"></script>`;
  return (
    <div style={{ marginTop: 14 }}>
      <h3 style={{ fontSize: '0.95rem', marginBottom: 4 }}>🌐 {t('wk_title')}</h3>
      <p className="muted" style={{ fontSize: '0.82rem', marginBottom: 8 }}>{t('wk_sub')}</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
        <input className="input" style={{ flex: 1, minWidth: 150 }} maxLength={40} placeholder={t('wk_label')} aria-label={t('wk_label')} value={label} onChange={(e) => setLabel(e.target.value)} />
        <input type="color" aria-label={t('wk_color')} value={color} onChange={(e) => setColor(e.target.value)} style={{ width: 44, height: 40, border: 'none', background: 'none', padding: 0 }} />
        <a href={link} target="_blank" rel="noreferrer" style={{ display: 'inline-block', padding: '10px 18px', borderRadius: 999, background: color, color: '#fff', fontWeight: 700, textDecoration: 'none' }}>{text}</a>
      </div>
      <textarea className="input" readOnly rows={4} value={code} aria-label={t('wk_title')} onFocus={(e) => e.target.select()} style={{ fontFamily: 'ui-monospace, monospace', fontSize: '0.74rem', wordBreak: 'break-all' }} />
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
        <button
          className="btn btn-primary sm"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            onChanged('✓ ' + t('gr_copied'));
          }}
        >
          {t('wk_copy')}
        </button>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: '0.8rem' }}>
          <input type="checkbox" checked={plain} onChange={(e) => setPlain(e.target.checked)} /> {t('wk_plain')}
        </label>
      </div>
    </div>
  );
}

/** Salon invites salon: 1 more free month per salon that goes live, 1 for the newcomer. They count once a commission starts. */
function InviteSalonPanel({ shopId, onChanged }: { shopId: string; onChanged: (msg: string) => void }) {
  const { t, lang } = useI18n();
  const [st, setSt] = useState<SalonReferralStats | null>(null);
  useEffect(() => {
    let live = true;
    void apiSalonReferralStats(shopId).then((r) => live && setSt(r));
    return () => {
      live = false;
    };
  }, [shopId]);
  if (!st) return <p className="muted">…</p>;
  const link = `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/partner?salon_ref=${st.code}`;
  const until = st.freeUntil && new Date(`${st.freeUntil}T12:00:00Z`).toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const msg = t('sref_share_text', { link });
  return (
    <div className="stack">
      <p className="muted">{t('sref_sub')}</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
        <button
          className="btn btn-primary sm"
          onClick={() => {
            void navigator.clipboard?.writeText(link);
            onChanged('✓ ' + t('gr_copied'));
          }}
        >
          {t('gr_copy')}
        </button>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <a className="btn btn-soft sm" href={`https://wa.me/?text=${encodeURIComponent(msg)}`} target="_blank" rel="noreferrer">💬 WhatsApp</a>
        <a className="btn btn-soft sm" href={`mailto:?subject=${encodeURIComponent(t('sref_mail_subject'))}&body=${encodeURIComponent(msg)}`}>✉️ {t('po_email')}</a>
      </div>
      <p>
        <b>{t('sref_stats', { n: st.invited, months: st.bonusMonths })}</b>{until && ` · ${t('sref_free_until', { date: until })}`}
      </p>
    </div>
  );
}
