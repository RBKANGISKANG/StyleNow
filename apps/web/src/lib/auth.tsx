'use client';
/**
 * Accounts & sessions, two transports like the rest of the app:
 *
 *  - server mode: real accounts on this deployment's own /api/auth routes,
 *    carried by a session cookie. Google sign-in when the server offers it.
 *
 *  - local mode (the static demo): accounts live in this browser's
 *    localStorage with a SHA-256'd password — good enough to demonstrate the
 *    full registration UX, clearly not a security boundary, and nothing
 *    leaves the device. Social buttons create a labelled demo session so the
 *    flow stays walkable.
 *
 * Collected profile data is the superset a marketplace actually needs; the
 * consents mirror the GDPR posture of the scaffold (terms required,
 * marketing & personalisation opt-in, export + delete self-service).
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import * as store from '@/core/store';
import { adoptDeviceId, deviceId } from '@/lib/device';
import { backendMode } from '@/lib/api';

export interface Profile {
  name: string;
  email: string;
  phone: string;
  city: string;
  postalCode: string;
  birthday: string; // YYYY-MM-DD or ''
  preferredLanguage: 'de' | 'en';
  consents: {
    terms: boolean;
    marketing: boolean;
    personalisation: boolean;
  };
}

export interface SessionUser extends Profile {
  id: string;
  provider: 'email' | 'google' | 'apple' | 'facebook';
  demo: boolean;
}

export type AuthResult = { ok: true; needsEmailConfirm?: boolean } | { ok: false; error: string };

interface AuthCtx {
  user: SessionUser | null;
  loading: boolean;
  register: (profile: Profile, password: string) => Promise<AuthResult>;
  login: (email: string, password: string) => Promise<AuthResult>;
  loginSocial: (provider: 'google' | 'apple' | 'facebook') => Promise<AuthResult>;
  updateProfile: (patch: Partial<Profile>) => Promise<void>;
  exportData: () => string;
  deleteAccount: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

const ACCOUNTS_KEY = 'sn-accounts';

/** Server mode (the app's own /api): real accounts on our own server, session cookie. */
const serverAuth = () => backendMode() === 'server';

async function authCall(path: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const res = await fetch(`/api/auth/${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  } catch {
    return { ok: false, data: { error: 'network' } };
  }
}

function fromServer(u: Record<string, unknown>): SessionUser {
  const p = emptyProfile(u.preferredLanguage === 'en' ? 'en' : 'de');
  const user = { ...p, ...u, consents: { ...p.consents, ...((u.consents as object) ?? {}) }, provider: 'email', demo: false } as SessionUser;
  if (typeof u.deviceId === 'string') adoptDeviceId(u.deviceId);
  return user;
}

/** Ask for a reset link; the answer never says whether the email has an account. */
export async function requestPasswordReset(email: string): Promise<boolean> {
  return (await authCall('forgot', 'POST', { email })).ok;
}
export async function confirmPasswordReset(token: string, password: string): Promise<AuthResult> {
  const r = await authCall('reset', 'POST', { token, password });
  return r.ok ? { ok: true } : { ok: false, error: String(r.data.error ?? 'error') };
}
export async function confirmEmail(token: string): Promise<boolean> {
  return (await authCall('verify', 'POST', { token })).ok;
}
export const usesServerAccounts = () => serverAuth();
/** Social sign-ins this server offers (server mode). */
export async function serverProviders(): Promise<{ google: boolean }> {
  const r = await authCall('providers', 'GET');
  return { google: Boolean(r.data.google) };
}
const SESSION_KEY = 'sn-session';

interface StoredAccount extends Profile {
  id: string;
  passHash: string;
  provider: SessionUser['provider'];
}

async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function readAccounts(): StoredAccount[] {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? '[]');
  } catch {
    return [];
  }
}
function writeAccounts(list: StoredAccount[]): void {
  try {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list));
  } catch {
    // private mode
  }
}

export function emptyProfile(lang: 'de' | 'en'): Profile {
  return {
    name: '',
    email: '',
    phone: '',
    city: '',
    postalCode: '',
    birthday: '',
    preferredLanguage: lang,
    consents: { terms: false, marketing: false, personalisation: false },
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);

  // restore session
  useEffect(() => {
    void (async () => {
      if (serverAuth()) {
        const r = await authCall('me', 'GET');
        if (r.ok && r.data.user) setUser(fromServer(r.data.user as Record<string, unknown>));
        setLoading(false);
        return;
      }
      try {
        const raw = localStorage.getItem(SESSION_KEY);
        if (raw) {
          const { email } = JSON.parse(raw);
          const acc = readAccounts().find((a) => a.email === email);
          if (acc) {
            const { passHash, ...rest } = acc;
            setUser({ ...rest, demo: true });
          }
        }
      } catch {
        // no session
      }
      setLoading(false);
    })();
  }, []);

  const register = useCallback(async (profile: Profile, password: string): Promise<AuthResult> => {
    const email = profile.email.trim().toLowerCase();
    if (serverAuth()) {
      const r = await authCall('register', 'POST', { email, password, profile, deviceId: deviceId() });
      if (!r.ok) return { ok: false, error: String(r.data.error ?? 'error') };
      setUser(fromServer(r.data.user as Record<string, unknown>));
      return { ok: true };
    }
    const accounts = readAccounts();
    if (accounts.some((a) => a.email === email)) return { ok: false, error: 'email_taken' };
    const acc: StoredAccount = {
      ...profile,
      email,
      id: `acc-${crypto.randomUUID()}`,
      passHash: await sha256(password),
      provider: 'email',
    };
    writeAccounts([...accounts, acc]);
    localStorage.setItem(SESSION_KEY, JSON.stringify({ email }));
    const { passHash, ...rest } = acc;
    setUser({ ...rest, demo: true });
    return { ok: true };
  }, []);

  const login = useCallback(async (emailRaw: string, password: string): Promise<AuthResult> => {
    const email = emailRaw.trim().toLowerCase();
    if (serverAuth()) {
      const r = await authCall('login', 'POST', { email, password });
      if (!r.ok) return { ok: false, error: String(r.data.error ?? 'error') };
      setUser(fromServer(r.data.user as Record<string, unknown>));
      return { ok: true };
    }
    const acc = readAccounts().find((a) => a.email === email);
    if (!acc || acc.passHash !== (await sha256(password))) return { ok: false, error: 'bad_credentials' };
    localStorage.setItem(SESSION_KEY, JSON.stringify({ email }));
    const { passHash, ...rest } = acc;
    setUser({ ...rest, demo: true });
    return { ok: true };
  }, []);

  const loginSocial = useCallback(async (provider: 'google' | 'apple' | 'facebook'): Promise<AuthResult> => {
    if (serverAuth()) {
      if (provider !== 'google' || !(await authCall('providers', 'GET')).data.google) return { ok: false, error: 'social_not_available' };
      window.location.assign(`/api/auth/google/start?device=${encodeURIComponent(deviceId())}&back=${encodeURIComponent(window.location.pathname)}`);
      return { ok: true };
    }
    // demo social session
    const email = `demo.${provider}@stylenow.local`;
    const accounts = readAccounts();
    let acc = accounts.find((a) => a.email === email);
    if (!acc) {
      acc = {
        ...emptyProfile('en'),
        name: `${provider[0].toUpperCase()}${provider.slice(1)} User`,
        email,
        consents: { terms: true, marketing: false, personalisation: false },
        id: `acc-${crypto.randomUUID()}`,
        passHash: '',
        provider,
      };
      writeAccounts([...accounts, acc]);
    }
    localStorage.setItem(SESSION_KEY, JSON.stringify({ email }));
    const { passHash, ...rest } = acc;
    setUser({ ...rest, demo: true });
    return { ok: true };
  }, []);

  const updateProfile = useCallback(
    async (patch: Partial<Profile>) => {
      if (!user) return;
      const next = { ...user, ...patch, consents: { ...user.consents, ...(patch.consents ?? {}) } };
      setUser(next);
      if (serverAuth()) {
        await authCall('me', 'PATCH', { profile: next });
        return;
      }
      writeAccounts(
        readAccounts().map((a) => (a.email === user.email ? { ...a, ...next } : a)),
      );
    },
    [user],
  );

  const exportData = useCallback((): string => {
    if (serverAuth()) return '/api/auth/export';
    // GDPR Art. 20 — what this browser knows about THE PERSON, and only the
    // person. The old version dumped the whole engine snapshot, which is the
    // opposite of a personal export: it carried every other guest's bookings
    // and the shops' private notes along for the ride.
    const payload = {
      exportedAt: new Date().toISOString(),
      profile: user,
      bookings: store.bookingsForDeviceView(deviceId()),
      giftCards: store.giftCardsForDevice(deviceId()),
      waitlist: store.waitlistForDevice(deviceId()),
      loyaltyPoints: store.loyaltyBalance(deviceId()),
      conversations: store.threadsForDevice(deviceId()),
      favourites: JSON.parse(localStorage.getItem('sn-favs') ?? '[]'),
    };
    return `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(payload, null, 2))}`;
  }, [user]);

  const deleteAccount = useCallback(async () => {
    if (!user) return;
    if (serverAuth()) {
      await authCall('me', 'DELETE');
      localStorage.removeItem('sn-device');
      setUser(null);
      return;
    }
    writeAccounts(readAccounts().filter((a) => a.email !== user.email));
    localStorage.removeItem(SESSION_KEY);
    setUser(null);
  }, [user]);

  const logout = useCallback(async () => {
    if (serverAuth()) {
      await authCall('logout', 'POST');
      // A fresh anonymous id: the next person on this browser must not see this account's bookings.
      localStorage.removeItem('sn-device');
      setUser(null);
      return;
    }
    localStorage.removeItem(SESSION_KEY);
    setUser(null);
  }, []);

  return (
    <Ctx.Provider value={{ user, loading, register, login, loginSocial, updateProfile, exportData, deleteAccount, logout }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth(): AuthCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth outside provider');
  return ctx;
}
