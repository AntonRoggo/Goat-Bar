// Goat Bar subscription portal API. One Netlify Function, no packages.
// Layout it serves: the IM8-style portal (no Skip, Order now, Next order date, Pause, Cancel).
//
// Netlify environment variables (Anton sets these in Netlify, never in a file):
//   STRIPE_SECRET_KEY   Stripe secret key. Test keys (sk_test_...) only, until PORTAL_ALLOW_LIVE=1.
//   PORTAL_SECRET       Any long random string. Signs login codes and sessions.
//   PORTAL_TEST_MODE    "1" returns the login code in the reply so it can be tested with no email. Test keys only.
//   KLAVIYO_PUBLIC_KEY  Goat Bar Klaviyo public key. Sends the "Goat Bar Portal Login Code" event that a flow emails.
//   PORTAL_ALLOW_LIVE   "1" lets a live Stripe key work. Leave unset until the real checkout is live.
import crypto from 'node:crypto';

const STRIPE = 'https://api.stripe.com/v1';
const API_VERSION = '2024-06-20';
const DAY = 86400;
const MAX_DAYS = 180;            // next order date can move at most 180 days out
const PAUSE_WEEKS = [1, 2, 4];
const SIZES = [12, 24, 48];
const FREE_SHIP_AT = 9900;       // cents. Same numbers as assets/config.js (placeholders)
const SHIP = 695;
const CODE_TTL = 600;            // login code lasts 10 minutes
const SESSION_TTL = 2 * 3600;

const env = (k) => (globalThis.Netlify && globalThis.Netlify.env && globalThis.Netlify.env.get(k)) || process.env[k] || '';
const now = () => Math.floor(Date.now() / 1000);
const b64 = (s) => Buffer.from(s).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString();
const sign = (s) => crypto.createHmac('sha256', env('PORTAL_SECRET')).update(s).digest('base64url');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const testMode = () => env('PORTAL_TEST_MODE') === '1' && env('STRIPE_SECRET_KEY').startsWith('sk_test_');

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (ok, msg, status = 400) => { if (!ok) throw new Fail(status, msg); };

// ---------- Stripe ----------
function flat(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') flat(v, key, out); else out.append(key, String(v));
  }
  return out;
}
async function stripe(method, path, params) {
  const opts = { method, headers: { Authorization: 'Bearer ' + env('STRIPE_SECRET_KEY'), 'Stripe-Version': API_VERSION } };
  let url = STRIPE + path;
  if (params) {
    const body = flat(params);
    if (method === 'GET') url += '?' + body;
    else { opts.body = body; opts.headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  }
  const r = await fetch(url, opts);
  const j = await r.json();
  if (!r.ok) {
    console.error('stripe', method, path, r.status, j && j.error && j.error.message);
    throw new Fail(502, 'Something went wrong. Please try again.');
  }
  return j;
}

// ---------- tokens ----------
function makeToken(payload, ttl) {
  const body = b64(JSON.stringify({ ...payload, exp: now() + ttl }));
  return body + '.' + sign(body);
}
function readToken(token) {
  const [body, sig] = String(token || '').split('.');
  need(body && sig && same(sig, sign(body)), 'Please log in again.', 401);
  const data = JSON.parse(unb64(body));
  need(data.exp > now(), 'Please log in again.', 401);
  return data;
}

// ---------- login: email, then a 6 digit code ----------
const cleanEmail = (e) => String(e || '').trim().toLowerCase();
// Retry limits live on the Stripe customer as "count:windowStart", so no database is needed.
const WINDOW = 900, MAX_FAILS = 5, MAX_SENDS = 5;   // 15 minutes, 5 wrong codes, 5 code emails
function tally(c, key) {
  const [n, start] = String((c.metadata && c.metadata[key]) || '').split(':').map(Number);
  return (start && now() - start < WINDOW) ? { n: n || 0, start } : { n: 0, start: now() };
}
const bump = (c, key, t) => stripe('POST', '/customers/' + c.id, { metadata: { [key]: (t.n + 1) + ':' + t.start } });
async function findCustomer(email) {
  const list = await stripe('GET', '/customers', { email, limit: 1 });
  return list.data[0] || null;
}
async function sendCode(email, code) {
  const key = env('KLAVIYO_PUBLIC_KEY');
  if (!key) return false;
  const r = await fetch('https://a.klaviyo.com/client/events/?company_id=' + encodeURIComponent(key), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', revision: '2024-10-15' },
    body: JSON.stringify({ data: { type: 'event', attributes: {
      properties: { code, minutes: CODE_TTL / 60 },
      metric: { data: { type: 'metric', attributes: { name: 'Goat Bar Portal Login Code' } } },
      profile: { data: { type: 'profile', attributes: { email } } },
    } } }),
  });
  return r.ok;
}
async function loginStart({ email }) {
  email = cleanEmail(email);
  need(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), 'Enter a valid email.');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const body = b64(JSON.stringify({ e: email, exp: now() + CODE_TTL }));
  const out = { ok: true, challenge: body + '.' + sign(body + '.' + code) };
  // Same reply whether or not the email has an account, so nobody can test who is a customer.
  const customer = await findCustomer(email);
  let sent = false;
  if (customer) {
    const t = tally(customer, 'gb_login_sends');
    if (t.n < MAX_SENDS) { await bump(customer, 'gb_login_sends', t); await sendCode(email, code); sent = true; }
  }
  if (testMode() && (sent || !customer)) out.dev_code = code;
  return out;
}
async function loginVerify({ challenge, code }) {
  const [body, sig] = String(challenge || '').split('.');
  const bad = 'That code did not work. Check it or ask for a new one.';
  need(body && sig && /^\d{6}$/.test(String(code || '')), bad, 401);
  let data; try { data = JSON.parse(unb64(body)); } catch { data = null; }
  need(data && typeof data.e === 'string', bad, 401);
  const customer = await findCustomer(cleanEmail(data.e));
  const fails = customer ? tally(customer, 'gb_login_fails') : null;
  need(!fails || fails.n < MAX_FAILS, 'Too many wrong codes. Wait 15 minutes, then ask for a new code.', 429);
  if (!same(sig, sign(body + '.' + code))) { if (customer) await bump(customer, 'gb_login_fails', fails); need(false, bad, 401); }
  need(data.exp > now(), 'That code is too old. Ask for a new one.', 401);
  need(customer, bad, 401);
  if (fails.n) await stripe('POST', '/customers/' + customer.id, { metadata: { gb_login_fails: '' } });
  return { ok: true, session: makeToken({ c: customer.id, e: data.e }, SESSION_TTL) };
}

// ---------- reading the account ----------
const nextDate = (sub) => (sub.trial_end && sub.trial_end > now()) ? sub.trial_end
  : (sub.current_period_end || (sub.items.data[0] && sub.items.data[0].current_period_end) || 0);
function freqDays(price) {
  const r = price.recurring || {}, n = r.interval_count || 1;
  return r.interval === 'day' ? n : r.interval === 'week' ? n * 7 : r.interval === 'month' ? n * 30 : n * 365;
}
async function viewSub(sub) {
  const item = sub.items.data[0], price = item.price, qty = item.quantity || 1;
  const amount = (price.unit_amount || 0) * qty;
  const once = Number(price.metadata && price.metadata.once_amount) || 0;
  const paused = Number(sub.metadata && sub.metadata.gb_paused_until) || 0;
  // Count paid orders for the customer, not the subscription: a reactivated subscription is a new one in Stripe.
  const invoices = await stripe('GET', '/invoices', { customer: sub.customer, status: 'paid', limit: 100 });
  const orders = invoices.data.filter((i) => i.amount_paid > 0).length;
  const ship = amount >= FREE_SHIP_AT ? 0 : SHIP;
  return {
    id: sub.id,
    status: sub.status === 'canceled' ? 'cancelled' : (paused > now() ? 'paused' : 'active'),
    freq: freqDays(price),
    size: Number(price.metadata && price.metadata.bars) || 0,
    price: amount, ship, total: amount + ship,
    next: nextDate(sub), pausedUntil: paused,
    orders, saved: once > amount ? (once - amount) * orders : 0,
  };
}
async function load(customerId) {
  const c = await stripe('GET', '/customers/' + customerId, { expand: { 0: 'invoice_settings.default_payment_method' } });
  const list = await stripe('GET', '/subscriptions', { customer: customerId, status: 'all', limit: 10 });
  const sub = list.data.find((s) => s.status !== 'canceled') || list.data[0] || null;
  const [first, ...rest] = String(c.name || (c.shipping && c.shipping.name) || '').split(' ');
  const a = (c.shipping && c.shipping.address) || c.address || {};
  const pm = c.invoice_settings && c.invoice_settings.default_payment_method;
  const card = pm && pm.card ? { brand: pm.card.brand, last4: pm.card.last4, exp: String(pm.card.exp_month).padStart(2, '0') + '/' + String(pm.card.exp_year).slice(-2) } : null;
  return {
    customer: { first: first || '', last: rest.join(' '), email: c.email || '', phone: c.phone || '',
      shipName: (c.shipping && c.shipping.name) || c.name || '',
      address: { line1: a.line1 || '', line2: a.line2 || '', city: a.city || '', state: a.state || '', zip: a.postal_code || '' }, card },
    sub: sub ? await viewSub(sub) : null,
  };
}
async function ownSub(session, id) {
  need(/^sub_\w+$/.test(String(id || '')), 'Subscription not found.', 404);
  const sub = await stripe('GET', '/subscriptions/' + id);
  need(sub.customer === session.c, 'Subscription not found.', 404);
  return sub;
}
const live = (sub) => need(sub.status !== 'canceled', 'This subscription is cancelled.');

// ---------- actions ----------
// Stripe's own line reads "1 x Goat Bar ... (at $84.60 / every 30 days)". Say it the short way when we know the box.
function lineText(l) {
  const p = l.price, bars = p && p.metadata && Number(p.metadata.bars);
  return bars && p.recurring ? `${bars} bars every ${freqDays(p)} days` : (l.description || '');
}

const ACTIONS = {
  async get() {},
  async 'order-now'(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    const change = sub.status === 'trialing' ? { trial_end: 'now' } : { billing_cycle_anchor: 'now' };
    await stripe('POST', '/subscriptions/' + sub.id, { ...change, proration_behavior: 'none', metadata: { gb_paused_until: '' } });
  },
  async 'set-date'(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    const ts = Number(p.date);
    need(Number.isInteger(ts) && ts > now() + 3600, 'Pick a date after today.');
    need(ts <= now() + MAX_DAYS * DAY, 'Pick a date within ' + MAX_DAYS + ' days.');
    await stripe('POST', '/subscriptions/' + sub.id, { trial_end: ts, proration_behavior: 'none', metadata: { gb_paused_until: '' } });
  },
  async pause(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    const weeks = Number(p.weeks);
    need(PAUSE_WEEKS.includes(weeks), 'Pick 1, 2 or 4 weeks.');
    const until = now() + weeks * 7 * DAY;
    // No charge before the pause ends. An order already set for later keeps its date.
    await stripe('POST', '/subscriptions/' + sub.id, { trial_end: Math.max(until, nextDate(sub)), proration_behavior: 'none', metadata: { gb_paused_until: until } });
  },
  async unpause(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    await stripe('POST', '/subscriptions/' + sub.id, { metadata: { gb_paused_until: '' } });
  },
  async 'set-size'(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    const size = Number(p.size);
    need(SIZES.includes(size), 'Pick 12, 24 or 48 bars.');
    const item = sub.items.data[0];
    const key = `gb_${size}_${freqDays(item.price)}`;
    const prices = await stripe('GET', '/prices', { lookup_keys: { 0: key }, active: true, limit: 1 });
    need(prices.data[0], 'That box size is not available.', 404);
    await stripe('POST', '/subscriptions/' + sub.id, { items: { 0: { id: item.id, price: prices.data[0].id } }, proration_behavior: 'none' });
  },
  async cancel(s, p) {
    const sub = await ownSub(s, p.id); live(sub);
    const reason = String(p.reason || '').slice(0, 80), comment = String(p.comment || '').slice(0, 400);
    need(reason, 'Pick a reason.');
    const feedback = /expensive/i.test(reason) ? 'too_expensive' : /too much/i.test(reason) ? 'unused' : /issue/i.test(reason) ? 'low_quality' : 'other';
    await stripe('DELETE', '/subscriptions/' + sub.id, { cancellation_details: { feedback, comment: (reason + (comment ? ' | ' + comment : '')) } });
  },
  async reactivate(s, p) {
    const sub = await ownSub(s, p.id);
    need(sub.status === 'canceled', 'This subscription is still running.');
    const ts = Number(p.date);
    need(Number.isInteger(ts) && ts > now() + 3600 && ts <= now() + MAX_DAYS * DAY, 'Pick a date within ' + MAX_DAYS + ' days.');
    const item = sub.items.data[0];
    await stripe('POST', '/subscriptions', { customer: s.c, items: { 0: { price: item.price.id, quantity: item.quantity || 1 } },
      trial_end: ts, default_payment_method: sub.default_payment_method || undefined, metadata: { gb_reactivated_from: sub.id } });
  },
  async orders(s) {
    const inv = await stripe('GET', '/invoices', { customer: s.c, limit: 24 });
    return { orders: inv.data.filter((i) => i.status === 'paid' && i.amount_paid > 0).map((i) => ({
      number: i.number || i.id, date: i.created, total: i.amount_paid,
      items: ((i.lines && i.lines.data) || []).map(lineText).filter(Boolean).slice(0, 4),
      receipt: i.hosted_invoice_url || '' })) };
  },
  async 'set-account'(s, p) {
    const t = (v, n) => String(v || '').trim().slice(0, n);
    const name = (t(p.first, 60) + ' ' + t(p.last, 60)).trim(), phone = t(p.phone, 24);
    need(name, 'Enter your name.');
    need(!phone || /^[+\d][\d ().-]{6,}$/.test(phone), 'Enter a valid phone number, or leave it empty.');
    await stripe('POST', '/customers/' + s.c, { name, phone });
  },
  // Card changes happen on a page Stripe hosts. Our pages never show card fields.
  async 'card-start'(s, p, origin) {
    need(/^https:\/\/[\w.-]+$|^http:\/\/localhost:\d+$/.test(origin), 'Bad request.');
    const cs = await stripe('POST', '/checkout/sessions', { mode: 'setup', customer: s.c, payment_method_types: { 0: 'card' },
      success_url: origin + '/account/?card={CHECKOUT_SESSION_ID}', cancel_url: origin + '/account/' });
    return { url: cs.url };
  },
  async 'card-finish'(s, p) {
    need(/^cs_\w+$/.test(String(p.checkout || '')), 'Bad request.');
    const cs = await stripe('GET', '/checkout/sessions/' + p.checkout, { expand: { 0: 'setup_intent' } });
    const si = cs.setup_intent;
    need(cs.customer === s.c && cs.mode === 'setup' && cs.status === 'complete' && si && si.payment_method, 'That card was not saved. Please try again.');
    const pm = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method.id;
    await stripe('POST', '/customers/' + s.c, { invoice_settings: { default_payment_method: pm } });
    const subs = await stripe('GET', '/subscriptions', { customer: s.c, limit: 10 });
    for (const sub of subs.data) await stripe('POST', '/subscriptions/' + sub.id, { default_payment_method: pm });
  },
  async 'set-address'(s, p) {
    const a = p.address || {}, t = (v, n) => String(v || '').trim().slice(0, n);
    const name = (t(a.first, 60) + ' ' + t(a.last, 60)).trim();
    need(name && t(a.line1, 1) && t(a.city, 1) && t(a.state, 1) && /^\d{5}(-\d{4})?$/.test(t(a.zip, 10)), 'Fill in your name, street, city, state and ZIP.');
    await stripe('POST', '/customers/' + s.c, { shipping: { name, address: {
      line1: t(a.line1, 120), line2: t(a.line2, 120), city: t(a.city, 80), state: t(a.state, 40), postal_code: t(a.zip, 10), country: 'US' } } });
  },
};

export async function route(body, origin = '') {
  const key = env('STRIPE_SECRET_KEY');
  const seen = Object.keys(process.env).filter((k) => /stripe|portal|klaviyo/i.test(k)).sort().join(', ') || 'none';
  need(key, 'The portal is not set up yet: STRIPE_SECRET_KEY is missing. Related variable names the server can see: ' + seen + '.', 503);
  need(env('PORTAL_SECRET'), 'The portal is not set up yet: PORTAL_SECRET is missing.', 503);
  need(env('PORTAL_SECRET').length >= 24, 'The portal is not set up yet: PORTAL_SECRET is shorter than 24 characters.', 503);
  need(key.startsWith('sk_test_') || env('PORTAL_ALLOW_LIVE') === '1', 'The portal is in test mode only.', 503);
  const action = String(body.action || '');
  if (action === 'login-start') return loginStart(body);
  if (action === 'login-verify') return loginVerify(body);
  need(Object.hasOwn(ACTIONS, action), 'Unknown action.');
  const session = readToken(body.session);
  const extra = await ACTIONS[action](session, body, origin);
  return { ok: true, ...(await load(session.c)), ...(extra || {}) };   // every action answers with the fresh account
}

const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'POST only.' });
  let body;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request.' }); }
  try { return json(200, await route(body || {}, new URL(req.url).origin)); }
  catch (e) {
    if (e instanceof Fail) return json(e.status, { error: e.message });
    console.error('portal', e);
    return json(500, { error: 'Something went wrong. Please try again.' });
  }
};

export const config = { path: '/api/portal' };
