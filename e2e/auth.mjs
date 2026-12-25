// Accounts over the real API (/api/auth/*): register, session cookie, login, profile,
// password change, GDPR export and delete, forgotten password.
//
// The server allows 10 registrations per 15 minutes per IP (all runs share one IP).
// This suite sends AT MOST 4 register requests per run — in fact 3 that reach the limiter
// (the account, a duplicate, a bad address); weak passwords are refused before it counts.
// "Forgot password" has the same limit and is called twice. So ~3 runs fit in 15 minutes.
import { BASE, SHOP, admin, book, call, check, finish, stamp } from './lib.mjs';

const email = `e2e-acct-${stamp}@example.test`;
const device = `dev-e2e-acct-${stamp}`;
const pass1 = `first-Pass-${stamp}`, pass2 = `second-Pass-${stamp}`;

/** JSON request with an explicit session cookie; returns status, body and the cookie the server set (if any). */
async function req(path, method = 'GET', body, cookie = '') {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {};
  try {
    j = await res.json();
  } catch {
    /* empty body */
  }
  const raw = res.headers.getSetCookie().find((c) => c.startsWith('sn_session=')) ?? '';
  return { status: res.status, ok: res.ok, j, raw, cookie: raw.split(';')[0] };
}
const cleared = (r) => r.raw.startsWith('sn_session=;') && /max-age=0/i.test(r.raw);

// A booking made on this device before the account exists: it must follow the person into the export.
const visit = await book(device, SHOP.id, SHOP.service, { guestName: 'Acct E2E' }, 20 + (stamp % 9));

// ---------------------------------------------------------------- register
for (const [why, pw] of [['too short', 'ab1'], ['no digit', 'onlyletters'], ['no letter', '1234567890']]) {
  const r = await req('/api/auth/register', 'POST', { email: `e2e-weak-${stamp}@example.test`, password: pw });
  check(`register: weak password refused (${why})`, r.status === 400 && r.j.error === 'weak_password' && !r.cookie, `${r.status} ${JSON.stringify(r.j)}`);
}
const reg = await req('/api/auth/register', 'POST', { email: `  ${email.toUpperCase()} `, password: pass1, deviceId: device, profile: { name: 'Acct E2E', city: 'Berlin', preferredLanguage: 'en', consents: { terms: true, marketing: false }, role: 'admin' } }); // registration 1 of 3
check('register: account created (201) and signed in', reg.status === 201 && reg.j.user?.email === email && Boolean(reg.cookie), `${reg.status} ${JSON.stringify(reg.j)}`);
check('register: email is stored trimmed and lower-case', reg.j.user?.email === email, reg.j.user?.email);
check('register: profile kept, unknown fields dropped, not yet verified', reg.j.user?.name === 'Acct E2E' && reg.j.user?.city === 'Berlin' && reg.j.user?.role === undefined && reg.j.user?.emailVerified === false && reg.j.user?.consents?.terms === true, JSON.stringify(reg.j.user));
check('register: the account takes over this device', reg.j.user?.deviceId === device, reg.j.user?.deviceId);
check('register: session cookie is HttpOnly, SameSite=Lax, for the whole site', /httponly/i.test(reg.raw) && /samesite=lax/i.test(reg.raw) && /path=\//i.test(reg.raw) && /max-age=\d{5,}/i.test(reg.raw), reg.raw);
check('register: the answer carries no password or hash', !JSON.stringify(reg.j).includes(pass1) && !/passHash|scrypt/.test(JSON.stringify(reg.j)));
const dup = await req('/api/auth/register', 'POST', { email, password: pass2 }); // registration 2 of 3
check('register: the same email again is refused (409 email_taken)', dup.status === 409 && dup.j.error === 'email_taken' && !dup.cookie, `${dup.status} ${JSON.stringify(dup.j)}`);
const badMail = await req('/api/auth/register', 'POST', { email: `not-an-email-${stamp}`, password: pass1 }); // registration 3 of 3
check('register: a bad email address is refused (400)', badMail.status === 400 && badMail.j.error === 'bad_email', `${badMail.status} ${JSON.stringify(badMail.j)}`);
const session = reg.cookie;

// The welcome mail with the confirmation link is sent in the background.
let mail = null;
for (let i = 0; i < 20 && !mail; i++) {
  mail = ((await admin('/api/admin/outbox')).j.outbox ?? []).find((m) => m.to === email && m.channel === 'email') ?? null;
  if (!mail) await new Promise((r) => setTimeout(r, 250));
}
check('register: the server sends the confirmation mail', Boolean(mail) && /confirm your email/i.test(mail.subject), JSON.stringify(mail));
if (mail && mail.status !== 'sent') console.log(`NOTE confirmation mail status is "${mail.status}" (${mail.error ?? mail.provider}) — is the test mail server on :2525 running?`);

// ---------------------------------------------------------------- session
const me = await req('/api/auth/me', 'GET', undefined, session);
check('/me with the session cookie returns the account', me.status === 200 && me.j.user?.email === email && me.j.user?.name === 'Acct E2E', JSON.stringify(me.j));
check('/me without a cookie is null', (await req('/api/auth/me')).j.user === null);
const forgedCookie = session.slice(0, -3) + (session.endsWith('AAA') ? 'BBB' : 'AAA');
check('/me with a tampered cookie is null', (await req('/api/auth/me', 'GET', undefined, forgedCookie)).j.user === null);
const otherMail = Buffer.from(`someone-else-${stamp}@example.test`).toString('base64url');
check('/me with a cookie re-pointed at another email is null', (await req('/api/auth/me', 'GET', undefined, `sn_session=${otherMail}.${session.split('.').slice(1).join('.')}`)).j.user === null);

// ---------------------------------------------------------------- logout, login
const out = await req('/api/auth/logout', 'POST', {}, session);
check('logout clears the session cookie', out.ok && out.j.ok === true && cleared(out), out.raw);
const wrong = await req('/api/auth/login', 'POST', { email, password: pass2 });
check('login: wrong password → 401, no cookie', wrong.status === 401 && wrong.j.error === 'bad_credentials' && !wrong.cookie, `${wrong.status} ${JSON.stringify(wrong.j)}`);
const nobody = await req('/api/auth/login', 'POST', { email: `e2e-nobody-${stamp}@example.test`, password: pass1 });
check('login: unknown email gets the very same answer', nobody.status === 401 && JSON.stringify(nobody.j) === JSON.stringify(wrong.j), `${nobody.status} ${JSON.stringify(nobody.j)}`);
const login = await req('/api/auth/login', 'POST', { email: email.toUpperCase(), password: pass1 });
check('login: right password → signed in (any letter case of the email)', login.status === 200 && login.j.user?.email === email && Boolean(login.cookie), `${login.status} ${JSON.stringify(login.j)}`);
const s2 = login.cookie;
check('login: the new cookie works on /me', (await req('/api/auth/me', 'GET', undefined, s2)).j.user?.email === email);

// ---------------------------------------------------------------- profile
check('profile: PATCH without a session → 401', (await req('/api/auth/me', 'PATCH', { profile: { name: 'Hacker' } })).status === 401);
const patch = await req('/api/auth/me', 'PATCH', { profile: { name: 'Renamed E2E', phone: '+49 151 0000001', city: 'Hamburg', email: 'other@example.test', emailVerified: true, id: 'acc-1', consents: { terms: true, marketing: true } } }, s2);
check('profile: PATCH changes the allowed fields', patch.status === 200 && patch.j.user?.name === 'Renamed E2E' && patch.j.user?.city === 'Hamburg' && patch.j.user?.phone === '+49 151 0000001' && patch.j.user?.consents?.marketing === true, JSON.stringify(patch.j));
check('profile: PATCH cannot change email, id or "verified"', patch.j.user?.email === email && patch.j.user?.emailVerified === false && patch.j.user?.id === reg.j.user?.id, JSON.stringify(patch.j.user));
const me2 = await req('/api/auth/me', 'GET', undefined, s2);
check('profile: the change is there on the next /me; untouched fields stay', me2.j.user?.name === 'Renamed E2E' && me2.j.user?.preferredLanguage === 'en', JSON.stringify(me2.j));

// ---------------------------------------------------------------- password change
const pwWrong = await req('/api/auth/me', 'PATCH', { password: 'not-the-current-1', newPassword: pass2 }, s2);
check('password: wrong current password refused (401)', pwWrong.status === 401 && pwWrong.j.error === 'bad_credentials', `${pwWrong.status} ${JSON.stringify(pwWrong.j)}`);
const pwWeak = await req('/api/auth/me', 'PATCH', { password: pass1, newPassword: 'short1' }, s2);
check('password: weak new password refused (400)', pwWeak.status === 400 && pwWeak.j.error === 'weak_password', `${pwWeak.status} ${JSON.stringify(pwWeak.j)}`);
check('password: after the refusals the old one still signs in', (await req('/api/auth/login', 'POST', { email, password: pass1 })).status === 200);
const pwOk = await req('/api/auth/me', 'PATCH', { password: pass1, newPassword: pass2 }, s2);
check('password: changed with the right current password', pwOk.status === 200 && pwOk.j.user?.email === email, `${pwOk.status} ${JSON.stringify(pwOk.j)}`);
check('password: the old one no longer signs in (401)', (await req('/api/auth/login', 'POST', { email, password: pass1 })).status === 401);
const login2 = await req('/api/auth/login', 'POST', { email, password: pass2 });
check('password: the new one signs in', login2.status === 200 && Boolean(login2.cookie), `${login2.status}`);
check('password: changing it did not wipe the profile', login2.j.user?.name === 'Renamed E2E', JSON.stringify(login2.j.user));
// Someone who changes their password because a stranger got in expects the stranger to be out.
const stale = await req('/api/auth/me', 'GET', undefined, s2);
check('password: a session opened before the change is signed out by it', stale.j.user === null, `the old cookie still answers as ${stale.j.user?.email}`);
const s3 = login2.cookie;

// ---------------------------------------------------------------- GDPR export
check('export: without a session → 401', (await req('/api/auth/export')).status === 401);
const ex = await req('/api/auth/export', 'GET', undefined, s3);
check('export: contains the profile', ex.status === 200 && ex.j.profile?.email === email && ex.j.profile?.name === 'Renamed E2E' && ex.j.profile?.city === 'Hamburg' && Boolean(ex.j.exportedAt), JSON.stringify(ex.j).slice(0, 200));
check("export: contains the person's bookings", Array.isArray(ex.j.bookings) && ex.j.bookings.some((x) => x.id === visit.id) && Array.isArray(ex.j.giftCards), JSON.stringify((ex.j.bookings ?? []).map((x) => x.id)));
check('export: no password hash in it', !/passHash|scrypt\$/.test(JSON.stringify(ex.j)));

// ---------------------------------------------------------------- forgotten password, tokens
const f1 = await req('/api/auth/forgot', 'POST', { email: `e2e-nobody-${stamp}@example.test` });
check('forgot: unknown email is answered ok (never reveals who has an account)', f1.status === 200 && f1.j.ok === true, `${f1.status} ${JSON.stringify(f1.j)}`);
const f2 = await req('/api/auth/forgot', 'POST', { email });
check('forgot: a real account gets the very same answer', f2.status === f1.status && JSON.stringify(f2.j) === JSON.stringify(f1.j), `${f2.status} ${JSON.stringify(f2.j)}`);
const badReset = await req('/api/auth/reset', 'POST', { token: `made-up-${stamp}`, password: pass1 });
check('reset: a made-up token is refused (400 bad_token)', badReset.status === 400 && badReset.j.error === 'bad_token' && !badReset.cookie, `${badReset.status} ${JSON.stringify(badReset.j)}`);
const badVerify = await req('/api/auth/verify', 'POST', { token: `made-up-${stamp}` });
check('verify: a made-up token is refused (400 bad_token)', badVerify.status === 400 && badVerify.j.error === 'bad_token', `${badVerify.status} ${JSON.stringify(badVerify.j)}`);
check('reset attempts did not change the password', (await req('/api/auth/login', 'POST', { email, password: pass2 })).status === 200);
check('unknown auth action → 404', (await req('/api/auth/become-admin', 'POST', {}, s3)).status === 404);

// ---------------------------------------------------------------- delete the account
check('delete: without a session → 401', (await req('/api/auth/me', 'DELETE')).status === 401);
const del = await req('/api/auth/me', 'DELETE', undefined, s3);
check('delete: account removed, cookie cleared', del.status === 200 && del.j.ok === true && cleared(del), `${del.status} ${del.raw}`);
check('delete: /me is null afterwards, even with the old cookie', (await req('/api/auth/me', 'GET', undefined, s3)).j.user === null && (await req('/api/auth/me')).j.user === null);
check('delete: the old cookie opens nothing any more (export 401, PATCH 401)', (await req('/api/auth/export', 'GET', undefined, s3)).status === 401 && (await req('/api/auth/me', 'PATCH', { profile: { name: 'Ghost' } }, s3)).status === 401);
check('delete: login is gone (401)', (await req('/api/auth/login', 'POST', { email, password: pass2 })).status === 401);
await call(device, `/api/bookings/${visit.id}/cancel`, 'POST', { deviceId: device }); // give the slot back
finish('auth');
