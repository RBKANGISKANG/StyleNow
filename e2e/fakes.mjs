// Stand-ins for the outside world: a Stripe that remembers what it was asked, and a mailbox.
import http from 'node:http';
import net from 'node:net';

/**
 * A stateful fake Stripe. When STRIPE_MOCK_URL points at Stripe's own `stripe-mock`,
 * every request is first checked there against the official API description, so a
 * parameter Stripe would refuse is refused here too.
 */
export async function fakeStripe(port) {
  const s = { requests: [], invalid: [], sessions: new Map(), intents: new Map(), byKey: new Map(), detached: [], refunds: [], transfers: [], reversals: [], mode: 'ok', n: 0 };
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const url = new URL(req.url, 'http://x');
    const p = Object.fromEntries(new URLSearchParams(body));
    const key = req.headers['idempotency-key'];
    s.requests.push({ method: req.method, path: url.pathname, p, key });
    const send = (status, j) => {
      res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      res.end(JSON.stringify(j));
    };
    if (process.env.STRIPE_MOCK_URL) {
      const headers = { authorization: req.headers.authorization, 'content-type': req.headers['content-type'] ?? 'application/x-www-form-urlencoded', ...(req.headers['stripe-version'] ? { 'stripe-version': req.headers['stripe-version'] } : {}) };
      const m = await fetch(process.env.STRIPE_MOCK_URL + req.url, { method: req.method, headers, body: req.method === 'POST' ? body : undefined });
      const text = await m.text();
      if (!m.ok) {
        s.invalid.push(`${req.method} ${url.pathname}: ${text.slice(0, 300)}`);
        res.writeHead(m.status, { 'content-type': 'application/json' });
        return res.end(text);
      }
    }
    const id = (pre) => `${pre}_fake_${++s.n}`;
    let m;
    if (req.method === 'POST' && url.pathname === '/v1/customers') return send(200, { id: id('cus'), object: 'customer' });
    if (req.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const x = { id: id('cs_test'), object: 'checkout.session', mode: p.mode, status: 'open', payment_status: 'no_payment_required', customer: p.customer ?? null, setup_intent: null, payment_intent: null, metadata: Object.fromEntries(Object.entries(p).flatMap(([k, v]) => (k.startsWith('metadata[') ? [[k.slice(9, -1), v]] : []))) };
      if (p.mode === 'payment') Object.assign(x, { payment_status: 'unpaid', amount: Object.keys(p).filter((k) => k.endsWith('[unit_amount]')).reduce((n, k) => n + Number(p[k]), 0) });
      x.client_secret = `${x.id}_secret`;
      s.sessions.set(x.id, x);
      return send(200, x);
    }
    if ((m = url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)$/)) && req.method === 'GET') {
      const x = s.sessions.get(m[1]);
      return x ? send(200, x) : send(404, { error: { type: 'invalid_request_error', message: 'No such session' } });
    }
    if ((m = url.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/)) && req.method === 'GET') {
      const x = s.intents.get(m[1]);
      return x ? send(200, x) : send(404, { error: { type: 'invalid_request_error', message: 'No such payment_intent' } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/payment_intents') {
      if (s.mode === 'decline') return send(402, { error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.' } });
      let x = s.byKey.get(key);
      if (!x) {
        x = { id: id('pi'), object: 'payment_intent', status: 'succeeded', amount: Number(p.amount), customer: p.customer, payment_method: p.payment_method, metadata: { bookingId: p['metadata[bookingId]'] } };
        s.intents.set(x.id, x);
        s.byKey.set(key, x);
      }
      if (s.mode === 'drop') return req.socket.destroy(); // charged, but the answer never arrives
      return send(200, x);
    }
    if ((m = url.pathname.match(/^\/v1\/payment_methods\/([^/]+)\/detach$/))) {
      s.detached.push(m[1]);
      return send(200, { id: m[1], object: 'payment_method' });
    }
    if (req.method === 'POST' && url.pathname === '/v1/refunds') {
      if (s.mode === 'no_refund') return send(500, { error: { type: 'api_error', message: 'try later' } });
      const r = s.byKey.get(key) ?? { id: id('re'), object: 'refund', status: 'succeeded', payment_intent: p.payment_intent, amount: Number(p.amount) || null, kind: p['metadata[kind]'] };
      if (!key || !s.byKey.has(key)) s.refunds.push(r);
      if (key) s.byKey.set(key, r);
      return send(200, r);
    }
    // Every connected account is complete and may be paid at once.
    const account = (x) => ({ id: x, object: 'account', charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements: { currently_due: [], past_due: [] } });
    if (req.method === 'POST' && url.pathname === '/v1/accounts') return send(200, account('acct_fake1'));
    if ((m = url.pathname.match(/^\/v1\/accounts\/([^/]+)$/))) return send(200, account(m[1]));
    if (req.method === 'POST' && url.pathname === '/v1/transfers') {
      const r = s.byKey.get(key) ?? { id: id('tr'), object: 'transfer', amount: Number(p.amount), destination: p.destination, bookingId: p['metadata[bookingId]'] };
      if (!s.byKey.has(key)) s.transfers.push(r);
      s.byKey.set(key, r);
      return send(200, r);
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v1\/transfers\/([^/]+)\/reversals$/))) {
      if (s.mode === 'no_reversal') return send(400, { error: { type: 'invalid_request_error', code: 'balance_insufficient', message: 'Insufficient funds' } });
      const r = { id: id('trr'), object: 'transfer_reversal', amount: Number(p.amount), transfer: m[1] };
      s.reversals.push(r);
      // Done, but the answer never arrives (however often the same request is repeated).
      if (s.mode === 'lost_reversal') return send(500, { error: { type: 'api_error', message: 'lost' } });
      return send(200, r);
    }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v1\/transfers\/([^/]+)$/))) {
      const back = s.reversals.filter((r) => r.transfer === m[1]);
      return send(200, { id: m[1], object: 'transfer', amount_reversed: back.length ? back[0].amount : 0 });
    }
    return send(404, { error: { type: 'invalid_request_error', message: `not faked: ${req.method} ${url.pathname}` } });
  });
  await new Promise((ok) => srv.listen(port, '127.0.0.1', ok));
  /** The guest types a card into Stripe's form and presses "Save" (or "Pay"). */
  s.saveCard = (sessionId) => {
    const x = s.sessions.get(sessionId);
    const pm = { id: `pm_fake_${++s.n}`, object: 'payment_method', type: 'card', card: { brand: 'visa', last4: '4242', wallet: null } };
    x.status = 'complete';
    if (x.mode === 'payment') {
      x.payment_status = 'paid';
      x.payment_intent = { id: `pi_fake_${++s.n}`, object: 'payment_intent', status: 'succeeded', amount: x.amount, payment_method: pm };
      s.intents.set(x.payment_intent.id, x.payment_intent);
    } else x.setup_intent = { id: `seti_fake_${++s.n}`, object: 'setup_intent', status: 'succeeded', payment_method: pm };
    return pm.id;
  };
  s.close = () => new Promise((ok) => { srv.closeAllConnections(); srv.close(ok); });
  return s;
}

const decodePart = (head, body) => {
  if (/base64/i.test(head)) return Buffer.from(body.replace(/\s/g, ''), 'base64').toString('utf8');
  if (/quoted-printable/i.test(head)) return Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  return body;
};
const words = (h) =>
  h.replace(/\?=\s+=\?/g, '?==?').replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, k, v) => (k.toLowerCase() === 'b' ? Buffer.from(v, 'base64').toString('utf8') : decodePart('quoted-printable', v.replace(/_/g, ' '))));

/** A mail server that delivers into an array: { to, subject, text, head }. */
export async function mailbox(port) {
  const mails = [];
  const srv = net.createServer((c) => {
    let buf = '', data = false, to = '';
    c.on('error', () => {});
    c.write('220 test\r\n');
    c.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        if (data) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
          buf = buf.slice(end + 5);
          data = false;
          const cut = raw.indexOf('\r\n\r\n');
          const head = raw.slice(0, cut).replace(/\r\n[ \t]+/g, ' ');
          const rest = raw.slice(cut + 4);
          const bound = head.match(/boundary="?([^";\r\n]+)/)?.[1];
          const part = bound ? rest.split(`--${bound}`).find((x) => /text\/plain/i.test(x.slice(0, 300))) ?? '' : null;
          const pc = part === null ? -1 : part.indexOf('\r\n\r\n');
          mails.push({ to, head: words(head), subject: words(head.match(/^Subject: (.*)$/im)?.[1] ?? ''), text: part === null ? decodePart(head, rest) : decodePart(part.slice(0, pc), part.slice(pc + 4)) });
          c.write('250 ok\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (/^RCPT TO:/i.test(line)) to = line.match(/<([^>]*)>/)?.[1] ?? '';
        if (/^DATA/i.test(line)) {
          data = true;
          c.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) c.end('221 bye\r\n');
        else c.write('250 ok\r\n');
      }
    });
  });
  await new Promise((ok) => srv.listen(port, '127.0.0.1', ok));
  return { mails, to: (addr) => mails.filter((m) => m.to === addr), close: () => srv.close() };
}
