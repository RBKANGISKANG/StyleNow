'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useI18n } from '@/lib/i18n';
import { useAuth, emptyProfile, type Profile, requestPasswordReset, confirmPasswordReset, confirmEmail, usesServerAccounts, serverProviders } from '@/lib/auth';
import { apiMyBookings, apiRecordExitFeedback, apiExportMyData, apiEraseMyData, apiCareProfile, apiSetBirthday, apiSetAccessNeeds, apiSetAllergies } from '@/lib/api';
import { ReferralPanel } from '@/components/ReferralPanel';
import { PushSettings } from '@/components/PushSettings';
import { useTheme, type ThemePref } from '@/lib/design';
import { UI_LANGUAGES } from '@/lib/languages';
import { useConfirm } from '@/components/ConfirmDialog';

const SOCIALS = [
  { id: 'google' as const, label: 'Google', icon: 'G', bg: '#fff', fg: '#1a1a1a', border: true },
  { id: 'apple' as const, label: 'Apple', icon: '', bg: '#000', fg: '#fff', border: false },
  { id: 'facebook' as const, label: 'Facebook', icon: 'f', bg: '#1877f2', fg: '#fff', border: false },
];

export default function AccountPage() {
  const { t } = useI18n();
  const { user, loading } = useAuth();

  if (loading) return <div className="spinner" />;
  return (
    <div style={{ maxWidth: 560, margin: '0 auto' }}>
      <div className="page-title">
        <h1>👤 {t('acc_title')}</h1>
      </div>
      <EmailLinks />
      {user ? <ProfileView /> : <AuthForms />}
      <Preferences />
      {/* Device data exists with or without an account — so do its rights. */}
      {!user && <GuestPrivacy />}
      <CarePanel />
      <div className="panel" style={{ marginTop: 16, textAlign: 'center' }}>
        <p style={{ fontSize: '0.88rem', color: 'var(--ink-soft)' }}>💼 {t('partner_title')}</p>
        <Link href="/partner" className="btn btn-dark" style={{ marginTop: 10 }}>
          {t('partner_nav')} →
        </Link>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

/** Links from our emails land here: ?reset=<token> (new password) or ?verify=<token>. */
function EmailLinks() {
  const { t } = useI18n();
  const [reset, setReset] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('reset');
    const v = q.get('verify');
    if (r) setReset(r);
    if (v) void confirmEmail(v).then((ok) => setMsg(ok ? { kind: 'ok', text: t('acc_verified') } : { kind: 'err', text: t('acc_bad_token') }));
    if (r || v) window.history.replaceState(null, '', window.location.pathname);
  }, [t]);
  if (!reset && !msg) return null;
  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      {reset && (
        <>
          <h3 style={{ marginBottom: 8 }}>🔑 {t('acc_reset_title')}</h3>
          <input className="input" type="password" placeholder={t('acc_new_password')} value={pw} onChange={(e) => setPw(e.target.value)} />
          <p style={{ fontSize: '0.72rem', color: 'var(--ink-soft)', marginTop: 4 }}>{t('acc_pw_rule')}</p>
          <button
            className="btn btn-primary"
            style={{ marginTop: 10 }}
            disabled={pw.length < 8}
            onClick={async () => {
              const r = await confirmPasswordReset(reset, pw);
              if (r.ok) {
                setReset(null);
                setMsg({ kind: 'ok', text: t('acc_reset_done') });
                setTimeout(() => window.location.reload(), 900);
              } else setMsg({ kind: 'err', text: r.error === 'weak_password' ? t('acc_pw_rule') : t('acc_bad_token') });
            }}
          >
            {t('acc_reset_submit')}
          </button>
        </>
      )}
      {msg && <div className="alert" style={{ marginTop: reset ? 12 : 0, ...(msg.kind === 'ok' ? { background: 'var(--teal-soft)', borderColor: 'var(--teal)', color: 'var(--teal)' } : {}) }}>{msg.text}</div>}
    </div>
  );
}

function authError(t: (k: never) => string, code: string): string {
  const map: Record<string, string> = {
    email_taken: 'acc_email_taken',
    bad_credentials: 'acc_bad_credentials',
    weak_password: 'acc_pw_rule',
    too_many_attempts: 'acc_too_many',
    bad_email: 'acc_bad_email',
    social_not_available: 'acc_social_off',
  };
  return map[code] ? t(map[code] as never) : code;
}

function SocialRow() {
  const { t } = useI18n();
  const { loginSocial } = useAuth();
  const [hint, setHint] = useState<string | null>(null);
  // On a real server only the providers it is configured for are shown.
  const [allowed, setAllowed] = useState<string[] | null>(usesServerAccounts() ? null : ['google', 'apple', 'facebook']);
  useEffect(() => {
    if (usesServerAccounts()) void serverProviders().then((p) => setAllowed(p.google ? ['google'] : []));
  }, []);
  if (!allowed || allowed.length === 0) return null;
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '16px 0 10px' }}>
        <span style={{ flex: 1, height: 1, background: 'var(--line)' }} />
        <span style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', fontWeight: 600 }}>{t('acc_or_social')}</span>
        <span style={{ flex: 1, height: 1, background: 'var(--line)' }} />
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {SOCIALS.filter((s) => allowed.includes(s.id)).map((s) => (
          <button
            key={s.id}
            className="btn"
            style={{
              flex: 1,
              background: s.bg,
              color: s.fg,
              border: s.border ? '1.5px solid var(--line)' : 'none',
              boxShadow: 'var(--shadow-sm)',
            }}
            onClick={() =>
              void (async () => {
                const r = await loginSocial(s.id);
                if (!r.ok) setHint(r.error);
              })()
            }
          >
            <strong style={{ fontFamily: 'var(--font-display)' }}>{s.icon}</strong> {s.label}
          </button>
        ))}
      </div>
      {hint && (
        <p style={{ marginTop: 8, fontSize: '0.78rem', color: 'var(--danger)', fontWeight: 600 }}>{hint}</p>
      )}
      {!usesServerAccounts() && <p style={{ marginTop: 8, fontSize: '0.72rem', color: 'var(--ink-soft)' }}>{t('acc_social_hint_demo')}</p>}
    </>
  );
}

function AuthForms() {
  const { t, lang } = useI18n();
  const { register, login } = useAuth();
  const [tab, setTab] = useState<'signin' | 'register'>('register');
  const [profile, setProfile] = useState<Profile>(() => emptyProfile(lang));
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (patch: Partial<Profile>) => setProfile((p) => ({ ...p, ...patch }));
  const setConsent = (key: keyof Profile['consents'], value: boolean) =>
    setProfile((p) => ({ ...p, consents: { ...p.consents, [key]: value } }));

  const canRegister =
    profile.name.trim() &&
    /.+@.+\..+/.test(profile.email) &&
    password.length >= 8 &&
    /[A-Za-z]/.test(password) &&
    /\d/.test(password) &&
    profile.phone.trim() &&
    profile.consents.terms;

  const submitRegister = async () => {
    setBusy(true);
    setMsg(null);
    const r = await register(profile, password);
    setBusy(false);
    if (!r.ok) {
      setMsg({ kind: 'err', text: authError(t as never, r.error) });
    } else if (r.needsEmailConfirm) {
      setMsg({ kind: 'ok', text: t('acc_check_inbox') });
    }
  };

  const submitLogin = async () => {
    setBusy(true);
    setMsg(null);
    const r = await login(profile.email, password);
    setBusy(false);
    if (!r.ok) setMsg({ kind: 'err', text: authError(t as never, r.error) });
  };

  return (
    <div className="panel">
      <div className="seg" style={{ marginBottom: 16 }}>
        <button className={tab === 'register' ? 'on' : ''} onClick={() => setTab('register')}>
          {t('acc_register')}
        </button>
        <button className={tab === 'signin' ? 'on' : ''} onClick={() => setTab('signin')}>
          {t('acc_signin')}
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {tab === 'register' && (
          <input className="input" placeholder={`${t('your_name')} *`} value={profile.name} onChange={(e) => set({ name: e.target.value })} maxLength={80} />
        )}
        <input className="input" type="email" placeholder={`${t('acc_email')} *`} value={profile.email} onChange={(e) => set({ email: e.target.value })} maxLength={120} />
        <input className="input" type="password" placeholder={`${t('acc_password')} *`} value={password} onChange={(e) => setPassword(e.target.value)} maxLength={100} />
        {tab === 'register' && (
          <>
            <div>
              <input className="input" type="tel" placeholder={`${t('acc_phone')} * (+49 …)`} value={profile.phone} onChange={(e) => set({ phone: e.target.value })} maxLength={20} />
              <p style={{ fontSize: '0.72rem', color: 'var(--ink-soft)', marginTop: 4 }}>{t('acc_phone_hint')}</p>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input className="input" style={{ flex: 1 }} placeholder={t('acc_zip')} value={profile.postalCode} onChange={(e) => set({ postalCode: e.target.value })} maxLength={10} />
              <input className="input" style={{ flex: 2 }} placeholder={t('acc_city')} value={profile.city} onChange={(e) => set({ city: e.target.value })} maxLength={60} />
            </div>
            <div>
              <label style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', fontWeight: 600 }}>{t('acc_birthday')}</label>
              <input className="input" type="date" value={profile.birthday} onChange={(e) => set({ birthday: e.target.value })} />
            </div>
            <label className="chip" style={{ justifyContent: 'space-between' }}>
              {t('acc_lang')}
              <select value={profile.preferredLanguage} onChange={(e) => set({ preferredLanguage: e.target.value as 'de' | 'en' })}>
                <option value="de">Deutsch</option>
                <option value="en">English</option>
              </select>
            </label>
            <ConsentBox checked={profile.consents.terms} onChange={(v) => setConsent('terms', v)} label={t('acc_terms')} required />
            <ConsentBox checked={profile.consents.marketing} onChange={(v) => setConsent('marketing', v)} label={t('acc_marketing')} />
            <ConsentBox checked={profile.consents.personalisation} onChange={(v) => setConsent('personalisation', v)} label={t('acc_personalise')} />
          </>
        )}
      </div>

      {msg && (
        <div className="alert" style={{ marginTop: 12, ...(msg.kind === 'ok' ? { background: 'var(--teal-soft)', borderColor: 'var(--teal)', color: 'var(--teal)' } : {}) }}>
          {msg.text}
        </div>
      )}

      <button
        className="btn btn-primary"
        style={{ width: '100%', marginTop: 14 }}
        disabled={busy || (tab === 'register' ? !canRegister : !profile.email || !password)}
        onClick={() => void (tab === 'register' ? submitRegister() : submitLogin())}
      >
        {busy ? '…' : tab === 'register' ? t('acc_submit_reg') : t('acc_signin')}
      </button>

      {tab === 'signin' && (
        <button
          className="btn btn-ghost sm"
          style={{ marginTop: 8 }}
          onClick={async () => {
            if (!/.+@.+\..+/.test(profile.email)) return setMsg({ kind: 'err', text: t('acc_bad_email') });
            await requestPasswordReset(profile.email);
            setMsg({ kind: 'ok', text: t('acc_forgot_sent') });
          }}
        >
          {t('acc_forgot')}
        </button>
      )}
      {tab === 'register' && <p style={{ fontSize: '0.72rem', color: 'var(--ink-soft)', marginTop: 6 }}>{t('acc_pw_rule')}</p>}

      <SocialRow />
    </div>
  );
}

function ConsentBox({
  checked,
  onChange,
  label,
  required,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  required?: boolean;
}) {
  return (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', fontSize: '0.83rem' }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: 'var(--primary)' }} />
      <span style={required && !checked ? { color: 'var(--danger)' } : undefined}>{label}</span>
    </label>
  );
}

// ---------------------------------------------------------------------------

function ProfileView() {
  const { t } = useI18n();
  const { user, updateProfile, exportData, deleteAccount, logout } = useAuth();
  const [draft, setDraft] = useState<Profile | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [upcoming, setUpcoming] = useState(0);
  const { ask, dialog } = useConfirm();

  // Shown inside the deletion dialog: leaving does not cancel appointments,
  // and the person deserves to know before, not after.
  useEffect(() => {
    void apiMyBookings().then((bs) =>
      setUpcoming(
        bs.filter((b) => b.startsAt > Date.now() && ['confirmed', 'pending_payment'].includes(b.status)).length,
      ),
    );
  }, []);

  if (!user) return null;
  const p = draft ?? user;

  const askDelete = () =>
    ask({
      title: t('acc_del_title'),
      body: t('acc_del_body'),
      consequences: [
        ...(upcoming > 0 ? [t('acc_del_upcoming', { n: String(upcoming) })] : []),
        t('acc_del_c1'),
        t('acc_del_c2'),
        t('acc_del_c3'),
        t('acc_del_c4'),
      ],
      questions: [
        {
          id: 'reason',
          label: t('acc_del_q_reason'),
          required: true,
          options: [
            t('acc_del_r_unused'),
            t('acc_del_r_shops'),
            t('acc_del_r_price'),
            t('acc_del_r_privacy'),
            t('acc_del_r_bad'),
            t('cd_reason_other'),
          ],
        },
        { id: 'note', label: t('acc_del_q_note'), placeholder: t('acc_del_note_ph') },
      ],
      typeToConfirm: user.email,
      confirmLabel: t('acc_delete'),
      extra: (
        <a className="btn btn-soft sm" href={exportData()} download="stylenow-my-data.json">
          📦 {t('acc_export')}
        </a>
      ),
      run: async (answers) => {
        // Ask first, delete second — afterwards there is nobody left to ask.
        await apiRecordExitFeedback('account', user.email, answers);
        await deleteAccount();
      },
    });

  const save = async () => {
    if (draft) await updateProfile(draft);
    setDraft(null);
    setToast(t('acc_saved'));
    setTimeout(() => setToast(null), 2000);
  };

  return (
    <>
      <div className="acc-hero">
        <div className="acc-avatar" aria-hidden>{user.name[0]?.toUpperCase() ?? '?'}</div>
        <div className="acc-hero-txt">
          <b>{t('acc_welcome', { name: user.name })}</b>
          <span>
            {user.email} · {t('acc_via')} {user.provider}
          </span>
          {user.demo && <span className="acc-demo">{t('acc_demo_badge')}</span>}
        </div>
        <button className="btn acc-signout sm" onClick={() => void logout()}>{t('acc_signout')}</button>
      </div>
      <div className="acc-quick">
        <Link href="/bookings"><span>📅</span>{t('nav_bookings')}</Link>
        <Link href="/favourites"><span>❤️</span>{t('fav_title')}</Link>
        <Link href="/company"><span>🏢</span>{t('co_title')}</Link>
        <Link href="/messages"><span>💬</span>{t('mg_title')}</Link>
        <Link href="/deals"><span>⚡</span>{t('dl_title')}</Link>
      </div>

      <div className="panel" style={{ marginTop: 14 }}>
        <h3>{t('acc_profile')}</h3>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input className="input" value={p.name} onChange={(e) => setDraft({ ...p, name: e.target.value })} placeholder={t('your_name')} />
          <input className="input" value={p.phone} onChange={(e) => setDraft({ ...p, phone: e.target.value })} placeholder={t('acc_phone')} />
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input" style={{ flex: 1 }} value={p.postalCode} onChange={(e) => setDraft({ ...p, postalCode: e.target.value })} placeholder={t('acc_zip')} />
            <input className="input" style={{ flex: 2 }} value={p.city} onChange={(e) => setDraft({ ...p, city: e.target.value })} placeholder={t('acc_city')} />
          </div>
          <input className="input" type="date" value={p.birthday} onChange={(e) => setDraft({ ...p, birthday: e.target.value })} />
        </div>
        <h3 style={{ marginTop: 18 }}>{t('acc_consents')}</h3>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <ConsentBox checked={p.consents.marketing} onChange={(v) => setDraft({ ...p, consents: { ...p.consents, marketing: v } })} label={t('acc_marketing')} />
          <ConsentBox checked={p.consents.personalisation} onChange={(v) => setDraft({ ...p, consents: { ...p.consents, personalisation: v } })} label={t('acc_personalise')} />
        </div>
        <button className="btn btn-primary" style={{ marginTop: 14 }} disabled={!draft} onClick={() => void save()}>
          {t('acc_save')}
        </button>
      </div>


      {/* Invite a friend: they save €5 on a first booking over €25; when it
          confirms, a €5 gift card lands on your account automatically. */}
      <ReferralPanel />
      <PushSettings />

      <div className="panel" style={{ marginTop: 14 }}>
        <h3 style={{ marginBottom: 4 }}>{t('pv_title')}</h3>
        <p style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('pv_hint')}</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <a className="btn btn-soft" href={exportData()} download="stylenow-my-data.json">
            📦 {t('acc_export')}
          </a>
          <PrivacyActions onDone={(n) => setToast(t('pv_erased', { n }))} />
        </div>
        <p style={{ fontSize: '0.72rem', color: 'var(--ink-soft)', marginTop: 6 }}>{t('acc_export_hint')}</p>
        <button className="btn btn-ghost sm" style={{ color: 'var(--danger)', marginTop: 10 }} onClick={askDelete}>
          🗑 {t('acc_delete')}
        </button>
      </div>
      {toast && <div className="toast" role="status">✅ {toast}</div>}
      {dialog}
    </>
  );
}

/** Guest bookings carry personal data too — export and erasure without login. */
function GuestPrivacy() {
  const { t } = useI18n();
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(timer);
  }, [toast]);
  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <h3 style={{ marginBottom: 4 }}>{t('pv_title')}</h3>
      <p style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('pv_hint')}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <PrivacyActions onDone={(n) => setToast(t('pv_erased', { n }))} />
      </div>
      {toast && <div className="toast" role="status">✅ {toast}</div>}
    </div>
  );
}

/**
 * The engine-level half of the privacy story: everything the device's data
 * amounts to as one JSON file, and an in-place anonymization that keeps the
 * salons' books adding up (amounts and dates stay, the person goes).
 */
function PrivacyActions({ onDone }: { onDone: (n: number) => void }) {
  const { t } = useI18n();
  const { ask, dialog } = useConfirm();

  const download = async () => {
    const data = await apiExportMyData();
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'stylenow-everything.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const erase = () =>
    ask({
      title: t('pv_erase'),
      body: t('pv_erase_hint'),
      confirmLabel: t('pv_erase'),
      run: async () => {
        const n = await apiEraseMyData();
        onDone(n);
      },
    });

  return (
    <>
      <button className="btn btn-soft" onClick={() => void download()}>
        {t('pv_export')}
      </button>
      <button className="btn btn-ghost" style={{ color: 'var(--danger)' }} onClick={erase}>
        🧹 {t('pv_erase')}
      </button>
      {dialog}
    </>
  );
}


/**
 * The care profile: birthday (day only — the year is nobody's business),
 * allergies, and what a visit needs to work. All of it travels with the
 * device, feeds the booking automatically, and dies with "erase my data".
 */
function CarePanel() {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const [birthday, setBirthdayV] = useState('');
  const [allergies, setAllergiesV] = useState('');
  const [wheelchair, setWheelchair] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const [extraTime, setExtraTime] = useState(false);
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState(false);
  const [bdError, setBdError] = useState(false);

  useEffect(() => {
    void apiCareProfile().then((cp) => {
      setBirthdayV(cp.birthday ?? '');
      setAllergiesV(cp.allergies.join(', '));
      setWheelchair(Boolean(cp.access?.wheelchair));
      setQuiet(Boolean(cp.access?.quiet));
      setExtraTime(Boolean(cp.access?.extraTime));
      setNote(cp.access?.note ?? '');
      setLoaded(true);
    });
  }, []);

  if (!loaded) return null;
  // Month first — and a German day-first "24-12" must bounce visibly, not
  // silently erase or corrupt a saved birthday.
  const bdValid = (v: string): boolean => {
    if (!/^\d{2}-\d{2}$/.test(v)) return false;
    const [mm, dd] = v.split('-').map(Number);
    return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
  };
  const save = async () => {
    if (birthday && !bdValid(birthday)) {
      setBdError(true);
      return;
    }
    setBdError(false);
    await apiSetBirthday(birthday || null);
    await apiSetAllergies(allergies.split(',').map((a) => a.trim()).filter(Boolean));
    await apiSetAccessNeeds({ wheelchair, quiet, extraTime, note });
    setSaved(true);
    setTimeout(() => setSaved(false), 2400);
  };
  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <h3 style={{ marginBottom: 4 }}>🌱 {t('care_title')}</h3>
      <p style={{ fontSize: '0.78rem', color: 'var(--ink-soft)', marginBottom: 10 }}>{t('care_hint')}</p>
      <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, marginBottom: 4 }}>
        🎂 {t('care_birthday')}
      </label>
      <input className="input" style={{ maxWidth: 140 }} placeholder={t('care_bd_ph')} aria-label={t('care_birthday')}
        aria-invalid={bdError || undefined} value={birthday} maxLength={5}
        onChange={(e) => { setBirthdayV(e.target.value.replace(/[^\d-]/g, '')); setBdError(false); }} />
      {bdError && (
        <div role="alert" style={{ color: 'var(--danger)', fontSize: '0.76rem', marginTop: 4 }}>
          {t('care_bd_err')}
        </div>
      )}
      <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, margin: '10px 0 4px' }}>
        🚫 {t('care_allergies')}
      </label>
      <input className="input" placeholder={t('care_allergies_ph')} value={allergies} maxLength={200}
        onChange={(e) => setAllergiesV(e.target.value)} />
      <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, margin: '10px 0 4px' }}>
        ♿ {t('care_access')}
      </label>
      <div className="addon-row">
        {([
          ['wheelchair', wheelchair, setWheelchair, '♿ ' + t('care_wheelchair')],
          ['quiet', quiet, setQuiet, '🤫 ' + t('care_quiet')],
          ['extra', extraTime, setExtraTime, '⏳ ' + t('care_extra')],
        ] as const).map(([key, on, set, label]) => (
          <button key={key} className={`chip ${on ? 'on-primary' : ''}`} onClick={() => set(!on)}>
            {label}
          </button>
        ))}
      </div>
      <input className="input" style={{ marginTop: 8 }} placeholder={t('care_note_ph')} value={note} maxLength={120}
        onChange={(e) => setNote(e.target.value)} />
      <button className="btn btn-primary sm" style={{ marginTop: 10 }} onClick={() => void save()}>
        💾 {t('acc_save')}
      </button>
      {saved && <span style={{ marginLeft: 10, color: 'var(--teal)', fontSize: '0.85rem' }}>✅</span>}
    </div>
  );
}
function Preferences() {
  const { t, uiLang, setUiLang } = useI18n();
  const { pref, setPref } = useTheme();
  const modes: Array<[ThemePref, string, string]> = [
    ['light', '☀️', t('theme_l')],
    ['dark', '🌙', t('theme_d')],
    ['system', '🖥️', t('theme_auto')],
  ];
  return (
    <div className="panel acc-prefs" style={{ marginTop: 14 }}>
      <h3>{t('acc_prefs')}</h3>
      <div className="acc-pref-row">
        <span>{t('acc_appearance')}</span>
        <div className="seg-x" role="radiogroup" aria-label={t('acc_appearance')}>
          {modes.map(([m, ico, label]) => (
            <button key={m} role="radio" aria-checked={pref === m} className={pref === m ? 'on' : ''} onClick={() => setPref(m)}>
              {ico} {label}
            </button>
          ))}
        </div>
      </div>
      <label className="acc-pref-row">
        <span>{t('lang_pick')}</span>
        <select className="input acc-lang" value={uiLang} onChange={(e) => setUiLang(e.target.value)}>
          {UI_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.flag} {l.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
