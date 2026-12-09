// Avisos push de la app Hoy: cada minuto mira el calendario y manda las alarmas que tocan.
const CALID = '1a07c3f1ae04710a69ec8a4e2f1bf0057ced93331fe3d29249918b0dbd54d124@group.calendar.google.com';
const CLIENT_ID = '64940513910-t9h33jrd76m7s1i7fmh04h71lb6ofh7n.apps.googleusercontent.com';
const ORIGIN = 'https://f-o-x-i-o.github.io';
const TZ = 'America/Argentina/Buenos_Aires';

const te = new TextEncoder();
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'access-control-allow-origin': ORIGIN, 'access-control-allow-headers': 'content-type' } });

/* ---------- VAPID ---------- */
async function vapid(env) {
  let v = await env.KV.get('vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    await env.KV.put('vapid', JSON.stringify(v));
  }
  return v;
}
async function vapidHeader(v, endpoint) {
  const enc = o => b64u(te.encode(JSON.stringify(o)));
  const un = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: ORIGIN + '/hoy/' });
  const k = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, te.encode(un));
  return 'vapid t=' + un + '.' + b64u(sig) + ', k=' + v.pub;
}

/* ---------- cifrado aes128gcm (RFC 8291) ---------- */
export async function encrypt(sub, payload) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, kp.privateKey, 256));
  const prkKey = await hmac(auth, ecdh);
  const ikm = await hmac(prkKey, cat(te.encode('WebPush: info\0'), ua, as, [1]));
  const salt = rnd(16);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode('Content-Encoding: aes128gcm\0'), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode('Content-Encoding: nonce\0'), [1]))).slice(0, 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, cat(te.encode(payload), [2])));
  return cat(salt, [0, 0, 16, 0], [as.length], as, ct);
}
async function push(env, v, sub, data) {
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidHeader(v, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '900', Urgency: 'high' },
    body: await encrypt(sub, JSON.stringify(data)),
  });
  return r.status;
}
async function pushAll(env, data) {
  const v = await vapid(env), subs = (await env.KV.get('subs', 'json')) || [];
  const keep = [];
  for (const s of subs) {
    const st = await push(env, v, s, data).catch(() => 0);
    if (st !== 404 && st !== 410) keep.push(s);
    console.log('push', st, data.title);
  }
  if (keep.length !== subs.length) await env.KV.put('subs', JSON.stringify(keep));
}

/* ---------- Google Calendar ---------- */
async function token(env) {
  const c = await env.KV.get('gtok', 'json');
  if (c && c.exp > Date.now() + 120e3) return c.t;
  const rt = await env.KV.get('refresh');
  if (!rt) return null;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: rt, grant_type: 'refresh_token' }) });
  const d = await r.json();
  if (!d.access_token) { console.log('refresh fail', JSON.stringify(d)); return null }
  await env.KV.put('gtok', JSON.stringify({ t: d.access_token, exp: Date.now() + d.expires_in * 1000 }));
  return d.access_token;
}
async function gapi(t, path) {
  const r = await fetch('https://www.googleapis.com/calendar/v3/' + path, { headers: { Authorization: 'Bearer ' + t } });
  if (!r.ok) throw new Error('calendar ' + r.status);
  return r.json();
}
const hm = d => new Intl.DateTimeFormat('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
const dur = m => m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + m % 60 + ' min' : '');

export function due(items, def, from, to) {
  const out = [];
  for (const ev of items) {
    if (ev.status === 'cancelled' || !ev.start || !ev.start.dateTime) continue;
    const start = new Date(ev.start.dateTime).getTime();
    const r = ev.reminders || {};
    let mins = r.useDefault ? def : (r.overrides || []).filter(x => !x.method || x.method === 'popup').map(x => Number(x.minutes));
    for (const m of [...new Set(mins)]) {
      const at = start - m * 60e3;
      if (at >= from && at < to) out.push({
        title: String(ev.summary || '(sin título)'),
        body: (m ? 'Empieza en ' + dur(m) : 'Empieza ahora') + ' · ' + hm(new Date(start)),
        tag: ev.id + '|' + start + '|' + m,
      });
    }
  }
  return out;
}
async function tick(env, when) {
  const T = Math.floor(when / 60e3) * 60e3;
  const t = await token(env);
  if (!t) return;
  const q = new URLSearchParams({ timeMin: new Date(T).toISOString(), timeMax: new Date(T + 2 * 864e5).toISOString(), singleEvents: 'true', maxResults: '250' });
  const [cal, evs] = await Promise.all([
    gapi(t, 'users/me/calendarList/' + encodeURIComponent(CALID)).catch(() => ({})),
    gapi(t, 'calendars/' + encodeURIComponent(CALID) + '/events?' + q),
  ]);
  const def = (cal.defaultReminders || []).filter(x => x.method === 'popup').map(x => Number(x.minutes));
  for (const a of due(evs.items || [], def, T, T + 60e3)) await pushAll(env, a);
}

/* ---------- HTTP ---------- */
async function okKey(env, k) { return !!k && k === (await env.KV.get('key')) }
async function addSub(env, sub) {
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return false;
  const subs = ((await env.KV.get('subs', 'json')) || []).filter(s => s.endpoint !== sub.endpoint);
  subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  await env.KV.put('subs', JSON.stringify(subs.slice(-5)));
  return true;
}
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return json({});
    if (u.pathname === '/vapid') return json({ key: (await vapid(env)).pub });
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    const b = await req.json().catch(() => ({}));
    if (u.pathname === '/link') {
      // Canjea el código de Google por un permiso permanente de lectura del calendario.
      const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ code: String(b.code || ''), client_id: CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: ORIGIN + '/hoy/', grant_type: 'authorization_code' }) });
      const d = await r.json();
      if (!d.access_token || !d.refresh_token) return json({ error: 'google', detail: d.error || 'sin refresh_token' }, 400);
      try { await gapi(d.access_token, 'calendars/' + encodeURIComponent(CALID)) } catch (e) { return json({ error: 'calendario' }, 403) }
      await env.KV.put('refresh', d.refresh_token);
      await env.KV.put('gtok', JSON.stringify({ t: d.access_token, exp: Date.now() + d.expires_in * 1000 }));
      const key = b64u(rnd(24));
      await env.KV.put('key', key);
      if (await addSub(env, b.sub)) await pushAll(env, { title: 'Avisos activados', body: 'Las alarmas de Hoy van a sonar aunque la app esté cerrada.', tag: 'hoy-ok' });
      return json({ key });
    }
    if (u.pathname === '/sub') {
      if (!(await okKey(env, b.key))) return json({ error: 'key' }, 403);
      return json({ ok: await addSub(env, b.sub) });
    }
    return json({ error: 'not found' }, 404);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(tick(env, ev.scheduledTime)) },
};
