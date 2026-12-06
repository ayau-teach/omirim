'use strict';
/*
 * «Менің өмірім» — Web Push сервері.
 *  - статикалық файлдарды береді (public/): index.html, service-worker.js, manifest.json, icons/
 *  - құрылғылардың push-жазылымдарын және ескерту кестесін сақтайды
 *  - жоспарлаушы (әр 20 секунд) уақыты келген хабарландыруларды жібереді
 *
 * Серверге тек {жасырын id, уақыт, қысқа мәтін} келеді. Қаржы/күнделік/цикл мазмұны жіберілмейді.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------- .env оқу (қосымша тәуелділіксіз) ---------- */
(function loadEnv() {
  const f = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const express = require('express');
const webpush = require('web-push');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const DATA_FILE = path.join(DATA_DIR, 'devices.json');
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';
const ACCESS_CODE = process.env.APP_ACCESS_CODE || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || ''; // планер басқа доменде тұрса ғана
const MAX_DEVICES = Number(process.env.MAX_DEVICES) || 50;
const MAX_ITEMS = 600;
const TICK_MS = Number(process.env.TICK_MS) || 20000;
const STALE_MS = 3 * 3600 * 1000;       // 3 сағаттан ескі хабарландыру жіберілмейді
const SENT_KEEP_MS = 30 * 864e5;
const ALLOW_ANY_ENDPOINT = process.env.PUSH_ALLOW_ANY_ENDPOINT === '1'; // тек тест үшін

if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
  console.error('VAPID кілттері жоқ. «npm run keys» командасын орындап, нәтижені .env файлына жазыңыз.');
  process.exit(1);
}
webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

/* ---------- Сақтау (JSON файл, атомарлы жазу) ---------- */
let db = { devices: {} };
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (!db.devices) db.devices = {};
} catch (e) {
  console.error('Деректер файлын оқу қатесі:', e.message);
}
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 400);
}
function saveNow() {
  saveTimer = null;
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('Сақтау қатесі:', e.message);
  }
}
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/* ---------- Валидация ---------- */
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/i;
function validSubscription(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 1000) return false;
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  if (s.keys.p256dh.length > 200 || s.keys.auth.length > 100) return false;
  let u;
  try { u = new URL(s.endpoint); } catch (e) { return false; }
  if (ALLOW_ANY_ENDPOINT) return /^https?:$/.test(u.protocol);
  return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname); // SSRF-тен қорғау
}
const cut = (v, n) => String(v == null ? '' : v).slice(0, n);
function cleanItem(x, now) {
  if (!x || typeof x !== 'object') return null;
  const id = String(x.id || '');
  if (!/^[A-Za-z0-9_-]{4,60}$/.test(id)) return null;
  const at = Number(x.at);
  if (!Number.isFinite(at) || at < now - 864e5 || at > now + 31 * 864e5) return null;
  const sm = [10, 15, 30, 60].includes(Number(x.sm)) ? Number(x.sm) : 15;
  return { id, at: Math.round(at), title: cut(x.title, 80) || 'Жеке еске салу', body: cut(x.body, 200) || 'Ашу үшін басыңыз.', sm };
}

/* ---------- Express ---------- */
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : process.env.TRUST_PROXY);
app.use(express.json({ limit: '300kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (ALLOWED_ORIGIN && req.path.startsWith('/api/')) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Access-Code');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

/* қарапайым rate limit (IP бойынша) */
const hits = new Map();
function limit(max, windowMs, keyFn) {
  return (req, res, next) => {
    const k = keyFn(req), now = Date.now();
    let h = hits.get(k);
    if (!h || h.reset < now) h = { n: 0, reset: now + windowMs };
    h.n++;
    hits.set(k, h);
    if (h.n > max) return res.status(429).json({ error: 'Тым көп сұраныс. Біраздан кейін қайталаңыз.' });
    next();
  };
}
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (h.reset < n) hits.delete(k); }, 60000).unref();
app.use('/api/', limit(240, 60000, (req) => 'ip:' + req.ip));

function auth(req, res, next) {
  const m = /^Bearer ([A-Za-z0-9]{16,128})$/.exec(req.get('authorization') || '');
  if (!m) return res.status(401).json({ error: 'Авторизация қажет' });
  req.devId = sha(m[1]);
  req.dev = db.devices[req.devId] || null;
  next();
}
const needDevice = (req, res, next) => (req.dev ? next() : res.status(404).json({ error: 'Құрылғы тіркелмеген. Алдымен хабарландыруды қосыңыз.' }));

app.get('/api/health', (req, res) => res.json({ ok: true, devices: Object.keys(db.devices).length }));
app.get('/api/vapid-public-key', (req, res) => res.json({ key: VAPID_PUBLIC }));

app.post('/api/subscribe', auth, (req, res) => {
  if (ACCESS_CODE && !safeEq(req.get('x-access-code') || '', ACCESS_CODE)) return res.status(403).json({ error: 'Қолжетімділік коды дұрыс емес' });
  const sub = req.body && req.body.subscription;
  if (!validSubscription(sub)) return res.status(400).json({ error: 'Жазылым жарамсыз' });
  if (!req.dev && Object.keys(db.devices).length >= MAX_DEVICES) return res.status(429).json({ error: 'Құрылғы саны шегіне жетті' });
  const d = req.dev || { created: Date.now(), schedule: [], sent: {}, snoozed: [] };
  d.sub = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  d.updated = Date.now();
  db.devices[req.devId] = d;
  saveSoon();
  res.json({ ok: true });
});

app.delete('/api/subscribe', auth, (req, res) => {
  delete db.devices[req.devId];
  saveSoon();
  res.json({ ok: true });
});

app.put('/api/schedule', auth, needDevice, (req, res) => {
  const arr = req.body && req.body.items;
  if (!Array.isArray(arr) || arr.length > MAX_ITEMS) return res.status(400).json({ error: 'Кесте жарамсыз' });
  const now = Date.now(), seen = new Set(), items = [];
  for (const x of arr) {
    const it = cleanItem(x, now);
    if (it && !seen.has(it.id)) { seen.add(it.id); items.push(it); }
  }
  req.dev.schedule = items;   // кесте толық ауыстырылады: орындалған/өшірілген істер өздігінен кетеді
  req.dev.updated = now;      // sent тізімі сақталады: бұрын жіберілгені қайта жіберілмейді
  saveSoon();
  res.json({ ok: true, count: items.length });
});

app.post('/api/snooze', auth, needDevice, (req, res) => {
  const b = req.body || {}, minutes = Number(b.minutes);
  if (!/^[A-Za-z0-9_-]{4,60}$/.test(String(b.id || '')) || ![10, 15, 30, 60].includes(minutes)) return res.status(400).json({ error: 'Сұраныс жарамсыз' });
  const d = req.dev, now = Date.now();
  const known = d.sent[b.id] || d.schedule.find((x) => x.id === b.id) || {};
  d.snoozed = (d.snoozed || []).filter((x) => x.root !== b.id).slice(-100);
  d.snoozed.push({
    id: ('z' + sha(b.id + ':' + now).slice(0, 20)),
    root: b.id,
    at: now + minutes * 60000,
    title: cut(known.title || b.title, 80) || 'Жеке еске салу',
    body: cut(known.body || b.body, 200) || 'Ашу үшін басыңыз.',
    sm: [10, 15, 30, 60].includes(Number(known.sm)) ? Number(known.sm) : minutes,
    openId: b.id
  });
  saveSoon();
  res.json({ ok: true, at: now + minutes * 60000 });
});

app.post('/api/test', limit(6, 60000, (req) => 'test:' + (req.get('authorization') || req.ip)), auth, needDevice, async (req, res) => {
  const r = await deliver(req.devId, req.dev, { id: 'test' + Date.now().toString(36), title: 'Сынақ хабарландыру', body: 'Push жүйесі жұмыс істейді.', sm: 15 });
  if (r === 'ok') return res.json({ ok: true });
  res.status(r === 'gone' ? 410 : 502).json({ error: r === 'gone' ? 'Жазылым жарамсыз болды, хабарландыруды қайта қосыңыз' : 'Push-сервис қабылдамады' });
});

/* ---------- Жіберу ---------- */
async function deliver(devId, dev, item) {
  const openId = item.openId || item.id;
  const payload = JSON.stringify({ id: openId, title: item.title, body: item.body, sm: item.sm });
  try {
    await webpush.sendNotification(dev.sub, payload, { TTL: 3600, urgency: 'normal', topic: sha(item.id).slice(0, 32).replace(/[^A-Za-z0-9_-]/g, 'x') });
    return 'ok';
  } catch (e) {
    if (e && (e.statusCode === 404 || e.statusCode === 410)) {
      if (devId && db.devices[devId]) { delete db.devices[devId]; saveSoon(); }
      return 'gone';
    }
    console.warn('Push қатесі:', e && (e.statusCode || e.message));
    return 'error';
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    for (const [devId, dev] of Object.entries(db.devices)) {
      dev.sent = dev.sent || {};
      const due = [];
      for (const it of dev.schedule || []) if (it.at <= now && !dev.sent[it.id]) due.push(it);
      for (const it of dev.snoozed || []) if (it.at <= now && !dev.sent[it.id]) due.push(it);
      due.sort((a, b) => a.at - b.at);
      for (const it of due) {
        if (!db.devices[devId]) break; // жазылым өшірілді
        // «ең көбі бір рет»: жіберер алдында белгілейміз, сондықтан қайталанбайды
        dev.sent[it.id] = { ts: now, title: it.title, body: it.body, sm: it.sm };
        saveSoon();
        if (now - it.at > STALE_MS) continue; // тым ескірген — өткізіп жібереміз
        const r = await deliver(devId, dev, it);
        if (r === 'error') {
          // уақытша қате: 5 минутқа дейін қайта көреміз (дубль болмайды — сәтсіз болғанда ғана)
          if (now - it.at < 5 * 60000) delete dev.sent[it.id];
        }
      }
      // тазалау
      dev.snoozed = (dev.snoozed || []).filter((x) => !dev.sent[x.id] && x.at > now - STALE_MS);
      for (const k of Object.keys(dev.sent)) if (now - dev.sent[k].ts > SENT_KEEP_MS) delete dev.sent[k];
    }
  } catch (e) {
    console.error('Жоспарлаушы қатесі:', e);
  } finally {
    running = false;
  }
}
const timer = setInterval(tick, TICK_MS);
timer.unref();

/* ---------- Статикалық файлдар ---------- */
const PUB = path.join(__dirname, '..', 'public');
app.use(express.static(PUB, {
  index: 'index.html',
  setHeaders(res, file) {
    const base = path.basename(file);
    if (base === 'service-worker.js') {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
    } else if (base === 'index.html' || base === 'manifest.json') {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (base === 'manifest.json') res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  }
}));
app.use((req, res) => res.status(404).json({ error: 'Табылмады' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON қате' });
  console.error(err);
  res.status(500).json({ error: 'Сервер қатесі' });
});

const server = app.listen(PORT, () => console.log(`Менің өмірім: http://localhost:${PORT}  (құрылғылар: ${Object.keys(db.devices).length})`));
function shutdown() { clearInterval(timer); saveNow(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
module.exports = { app, tick, db }; // тест үшін
