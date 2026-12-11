// VideoVue banners — image ads shown under the player on the /watch page.
//
// Admins upload banner images (standard IAB sizes: 728×90 / 300×250 for
// desktop, 320×50 / 320×100 / 300×250 for phones), each with a description,
// a click-through link, a language, optional countries, a device target and
// an optional "set" name (a campaign grouping). Every video is assigned
// individual banners and/or whole sets; a video with no assignment of its own
// uses the global default assignment (stored under video_id '*').
//
// What a viewer sees (pickBanners):
//   • device: the watch page says whether it is a phone-width or desktop
//     viewport; banners target 'desktop', 'mobile' or 'both'.
//   • country: taken from the viewer's IP (CDN header if present, else the
//     optional geoip-country package). A banner limited to countries is only
//     shown to viewers located there; viewers of unknown location never see
//     country-limited banners.
//   • language: from the browser's Accept-Language (what the viewer reads),
//     not from the IP country. The first browser language that has banners
//     wins; otherwise the video's own language; otherwise the default
//     language (setting). Banners with no language are language-neutral and
//     always included.
//   The matching banners rotate in the slot every `rotate_sec` seconds.
//
// Files: data/banners/<uuid>.<ext>, served publicly at /api/videos/banners/img/<file>.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/database');
const { authenticate } = require('../middleware/auth');

const BANNERS_DIR = path.join(__dirname, '../../data/banners');
fs.mkdirSync(BANNERS_DIR, { recursive: true });
const MAX_BANNER_BYTES = parseInt(process.env.VIDEO_MAX_BANNER_MB || '5', 10) * 1024 * 1024;

db.exec(`CREATE TABLE IF NOT EXISTS videovue_banners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  mime TEXT,
  size INTEGER,
  link TEXT,
  lang TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT 'both',
  set_name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
// Which banners / sets a video shows. video_id '*' = the default for videos
// without an assignment of their own. kind: 'banner' (ref = banner id) or
// 'set' (ref = set name).
db.exec(`CREATE TABLE IF NOT EXISTS video_banner_refs (
  video_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (video_id, kind, ref)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS banner_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  banner_id TEXT NOT NULL,
  video_id TEXT,
  type TEXT NOT NULL,
  country TEXT,
  lang TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_banner_events_banner ON banner_events(banner_id, type)');
db.exec(`CREATE TABLE IF NOT EXISTS videovue_settings (key TEXT PRIMARY KEY, value TEXT)`);

// ── Settings ───────────────────────────────────────────────────────────────────
function getSetting(key, fallback) {
  const r = db.prepare('SELECT value FROM videovue_settings WHERE key = ?').get(key);
  return r ? r.value : fallback;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO videovue_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
function bannerSettings() {
  return {
    default_lang: getSetting('banner_default_lang', 'en'),
    rotate_sec: Math.max(3, Math.min(120, parseInt(getSetting('banner_rotate_sec', '8'), 10) || 8)),
  };
}

// ── Geo / language of the viewer ───────────────────────────────────────────────
let geoip = null;
try { geoip = require('geoip-country'); } catch { console.warn('[banners] geoip-country not installed — country targeting is off until `npm i geoip-country` (CDN country headers still work).'); }

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim().replace(/^::ffff:/, '');
}
function viewerCountry(req) {
  for (const h of ['cf-ipcountry', 'x-country-code', 'x-vercel-ip-country', 'cloudfront-viewer-country']) {
    const v = String(req.headers[h] || '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(v) && v !== 'XX' && v !== 'T1') return v;
  }
  if (geoip) {
    const ip = clientIp(req);
    if (ip) { try { const g = geoip.lookup(ip); if (g && g.country) return String(g.country).toUpperCase(); } catch {} }
  }
  return null;
}
// Browser languages, best first, as bare ISO 639 codes ("es-MX" → "es").
function viewerLangs(req) {
  const out = [];
  String(req.headers['accept-language'] || '').split(',').forEach((part, i) => {
    const [tag, ...rest] = part.trim().split(';');
    let q = 1;
    for (const r of rest) { const m = /q=([\d.]+)/.exec(r); if (m) q = parseFloat(m[1]) || 0; }
    const lang = tag.toLowerCase().split('-')[0];
    if (/^[a-z]{2,3}$/.test(lang) && q > 0) out.push({ lang, q, i });
  });
  out.sort((a, b) => b.q - a.q || a.i - b.i);
  return [...new Set(out.map(x => x.lang))];
}

// ── Image dimensions without an image library (PNG, GIF, JPEG, WebP) ───────────
function imageDims(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const b = buf.subarray(0, n);
    if (b.length >= 24 && b.readUInt32BE(0) === 0x89504E47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), mime: 'image/png' };
    if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8), mime: 'image/gif' };
    if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = b.toString('ascii', 12, 16);
      if (chunk === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, mime: 'image/webp' };
      if (chunk === 'VP8L') { const bits = b.readUInt32LE(21); return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1, mime: 'image/webp' }; }
      if (chunk === 'VP8X') return { w: (b.readUIntLE(24, 3)) + 1, h: (b.readUIntLE(27, 3)) + 1, mime: 'image/webp' };
    }
    if (b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8) {
      for (let i = 2; i + 9 < b.length;) {
        if (b[i] !== 0xFF) { i++; continue; }
        const marker = b[i + 1];
        if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
        const len = b.readUInt16BE(i + 2);
        if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7), mime: 'image/jpeg' };
        i += 2 + len;
      }
    }
  } catch {}
  return null;
}

// ── Validation ─────────────────────────────────────────────────────────────────
const DEVICES = ['desktop', 'mobile', 'both'];
function cleanLang(v) { const s = String(v == null ? '' : v).trim().toLowerCase(); return /^[a-z]{2,3}$/.test(s) ? s : ''; }
function cleanCountry(v) {
  const codes = String(v == null ? '' : v).toUpperCase().split(/[\s,;]+/).filter(c => /^[A-Z]{2}$/.test(c));
  return [...new Set(codes)].join(',');
}
function cleanLink(v) {
  let s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s.length > 2048 ? '' : s;
}
// 'auto' → from the image size: wide creatives are desktop, rectangles fit
// both, the small mobile strips are mobile only.
function cleanDevice(v, w, h) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (DEVICES.includes(s)) return s;
  if (!w) return 'both';
  if (w >= 468) return 'desktop';
  if (w <= 336 && h >= 200) return 'both';
  return 'mobile';
}
function bannerFields(body, w, h, current) {
  const name = String(body.name == null ? (current ? current.name : '') : body.name).trim().slice(0, 200);
  return {
    name: name || (current ? current.name : ''),
    link: body.link === undefined ? (current ? current.link : '') : cleanLink(body.link),
    lang: body.lang === undefined ? (current ? current.lang : '') : cleanLang(body.lang),
    country: body.country === undefined ? (current ? current.country : '') : cleanCountry(body.country),
    device: body.device === undefined ? (current ? current.device : cleanDevice('auto', w, h)) : cleanDevice(body.device, w, h),
    set_name: body.set_name === undefined ? (current ? current.set_name : '') : String(body.set_name).trim().slice(0, 80),
  };
}
function cleanRefs(raw) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(raw) ? raw : []) {
    const kind = r && r.kind === 'set' ? 'set' : r && r.kind === 'banner' ? 'banner' : null;
    const ref = r && r.ref != null ? String(r.ref).trim() : '';
    if (!kind || !ref) continue;
    if (kind === 'banner' && !db.prepare('SELECT id FROM videovue_banners WHERE id = ?').get(ref)) continue;
    const k = `${kind}:${ref}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind, ref });
  }
  return out;
}

function bannerRow(b) {
  return {
    id: b.id, name: b.name, file: b.file, url: `/api/videos/banners/img/${b.file}`,
    width: b.width, height: b.height, mime: b.mime, size: b.size, link: b.link || '',
    lang: b.lang || '', country: b.country || '', device: b.device || 'both', set_name: b.set_name || '',
    enabled: !!b.enabled, impressions: b.impressions || 0, clicks: b.clicks || 0, created_at: b.created_at,
  };
}
function refsFor(videoId) {
  return db.prepare('SELECT kind, ref FROM video_banner_refs WHERE video_id = ? ORDER BY position, rowid').all(videoId);
}
function saveRefs(videoId, refs) {
  // The node-sqlite3-wasm wrapper has no .transaction(); manual BEGIN/COMMIT.
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM video_banner_refs WHERE video_id = ?').run(videoId);
    refs.forEach((r, i) => db.prepare('INSERT INTO video_banner_refs (video_id, kind, ref, position) VALUES (?, ?, ?, ?)').run(videoId, r.kind, r.ref, i));
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
function setNames() {
  return db.prepare("SELECT DISTINCT set_name FROM videovue_banners WHERE set_name <> '' ORDER BY set_name COLLATE NOCASE").all().map(r => r.set_name);
}

// ── Selection for a viewer ─────────────────────────────────────────────────────
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function pickBanners(videoId, { device, country, langs, videoLang, defaultLang }) {
  let refs = refsFor(videoId);
  let source = 'video';
  if (!refs.length) { refs = refsFor('*'); source = 'default'; }
  if (!refs.length) return { banners: [], source: 'none' };
  const ids = new Set(refs.filter(r => r.kind === 'banner').map(r => r.ref));
  const sets = new Set(refs.filter(r => r.kind === 'set').map(r => r.ref));
  let c = db.prepare('SELECT * FROM videovue_banners WHERE enabled = 1').all()
    .filter(b => ids.has(b.id) || (b.set_name && sets.has(b.set_name)));
  c = c.filter(b => b.device === 'both' || b.device === device);
  c = c.filter(b => !b.country || (country && b.country.split(',').includes(country)));
  const neutral = c.filter(b => !b.lang);
  let chosen = [];
  for (const l of langs) { const m = c.filter(b => b.lang === l); if (m.length) { chosen = m; break; } }
  if (!chosen.length && videoLang) chosen = c.filter(b => b.lang === videoLang);
  if (!chosen.length && defaultLang) chosen = c.filter(b => b.lang === defaultLang);
  return { banners: shuffle([...chosen, ...neutral]), source };
}

// Public: GET /api/videos/watch/:share/banners?device=mobile|desktop[&lang=xx&country=XX]
// (lang/country query values are test overrides for the admin's own checks.)
function watchBanners(req, res, video) {
  const device = req.query.device === 'mobile' ? 'mobile' : 'desktop';
  const settings = bannerSettings();
  const langs = cleanLang(req.query.lang) ? [cleanLang(req.query.lang)] : viewerLangs(req);
  const country = cleanCountry(req.query.country) ? cleanCountry(req.query.country).split(',')[0] : viewerCountry(req);
  const { banners, source } = pickBanners(video.id, { device, country, langs, videoLang: video.lang || '', defaultLang: settings.default_lang });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    rotate: settings.rotate_sec,
    banners: banners.map(b => ({ id: b.id, url: `/api/videos/banners/img/${b.file}`, link: b.link || '', w: b.width, h: b.height, name: b.name })),
    // Diagnostics the admin can read in the browser's network tab.
    picked: { device, country: country || null, langs, video_lang: video.lang || null, default_lang: settings.default_lang, source },
  });
}
// Public: POST /api/videos/watch/:share/banners/:id/hit  { type: 'view' | 'click' }
function hitBanner(req, res, video) {
  const type = req.body && req.body.type === 'click' ? 'click' : 'view';
  const b = db.prepare('SELECT id FROM videovue_banners WHERE id = ?').get(String(req.params.id || ''));
  if (!b) return res.status(404).json({ error: 'Not found' });
  db.prepare(`UPDATE videovue_banners SET ${type === 'click' ? 'clicks = clicks + 1' : 'impressions = impressions + 1'} WHERE id = ?`).run(b.id);
  db.prepare('INSERT INTO banner_events (banner_id, video_id, type, country, lang) VALUES (?, ?, ?, ?, ?)')
    .run(b.id, video.id, type, viewerCountry(req), viewerLangs(req)[0] || null);
  res.json({ ok: true });
}

// ── Admin router (mounted at /api/videos/banners) ──────────────────────────────
function adminRouter(requireVideoVue) {
  const router = express.Router();

  // Public image (the watch page shows it without any login).
  router.get('/img/:file', (req, res) => {
    const f = String(req.params.file || '');
    if (!/^[A-Za-z0-9_-]+\.(png|jpe?g|gif|webp)$/i.test(f)) return res.status(404).end();
    const p = path.join(BANNERS_DIR, f);
    if (!fs.existsSync(p)) return res.status(404).end();
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(p);
  });

  router.use(authenticate, requireVideoVue);

  const upload = multer({
    storage: multer.diskStorage({
      destination: BANNERS_DIR,
      filename: (req, file, cb) => cb(null, `${uuidv4()}${(path.extname(file.originalname || '').toLowerCase() || '.png').replace(/\.jpeg$/, '.jpg')}`),
    }),
    limits: { fileSize: MAX_BANNER_BYTES, files: 40 },
    fileFilter: (req, file, cb) => cb(null, /^image\/(png|jpe?g|gif|webp)$/.test(file.mimetype) || /\.(png|jpe?g|gif|webp)$/i.test(file.originalname || '')),
  });

  router.get('/', (req, res) => {
    const banners = db.prepare('SELECT * FROM videovue_banners ORDER BY set_name COLLATE NOCASE, created_at DESC').all().map(bannerRow);
    res.json({ banners, sets: setNames(), settings: bannerSettings(), geoip: !!geoip, default_refs: refsFor('*'), max_mb: Math.round(MAX_BANNER_BYTES / 1048576) });
  });

  // POST /api/videos/banners — multipart "images" (one or more). Each file
  // becomes a banner; the other fields apply to all of them.
  router.post('/', (req, res) => {
    upload.array('images', 40)(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Image too large (max ${Math.round(MAX_BANNER_BYTES / 1048576)} MB)` : err.message });
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: 'No image uploaded (field "images")' });
      const created = [];
      for (const f of files) {
        const dims = imageDims(f.path);
        if (!dims || !dims.w || !dims.h) { try { fs.unlinkSync(f.path); } catch {} continue; }
        const id = uuidv4();
        const base = path.basename(f.originalname || 'banner', path.extname(f.originalname || ''));
        const fields = bannerFields({ ...req.body, name: files.length === 1 ? (req.body.name || base) : ((req.body.name || '').trim() ? `${req.body.name.trim()} – ${base}` : base) }, dims.w, dims.h, null);
        db.prepare(`INSERT INTO videovue_banners (id, name, file, width, height, mime, size, link, lang, country, device, set_name, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, fields.name, path.basename(f.path), dims.w, dims.h, dims.mime, f.size, fields.link, fields.lang, fields.country, fields.device, fields.set_name, req.user.id);
        created.push(bannerRow(db.prepare('SELECT * FROM videovue_banners WHERE id = ?').get(id)));
      }
      if (!created.length) return res.status(400).json({ error: 'Not a readable PNG, JPG, GIF or WebP image' });
      res.json({ banners: created, skipped: files.length - created.length });
    });
  });

  router.put('/settings', (req, res) => {
    const b = req.body || {};
    if (b.default_lang !== undefined) setSetting('banner_default_lang', cleanLang(b.default_lang) || 'en');
    if (b.rotate_sec !== undefined) setSetting('banner_rotate_sec', Math.max(3, Math.min(120, parseInt(b.rotate_sec, 10) || 8)));
    res.json(bannerSettings());
  });

  // Default assignment for videos that have none of their own.
  router.put('/default', (req, res) => {
    saveRefs('*', cleanRefs(req.body && req.body.refs));
    res.json({ refs: refsFor('*') });
  });

  // Totals of impressions and clicks per banner and per video (for the panel).
  router.get('/stats', (req, res) => {
    const perVideo = db.prepare(`SELECT e.banner_id, e.video_id, COALESCE(v.title, '(deleted video)') AS title,
        SUM(CASE WHEN e.type = 'view' THEN 1 ELSE 0 END) AS views, SUM(CASE WHEN e.type = 'click' THEN 1 ELSE 0 END) AS clicks
      FROM banner_events e LEFT JOIN videos v ON v.id = e.video_id GROUP BY e.banner_id, e.video_id ORDER BY views DESC`).all();
    const perCountry = db.prepare(`SELECT banner_id, COALESCE(country, '') AS country, COUNT(*) AS views FROM banner_events WHERE type = 'view' GROUP BY banner_id, country ORDER BY views DESC`).all();
    res.json({ per_video: perVideo, per_country: perCountry });
  });

  router.put('/:id', (req, res) => {
    const b = db.prepare('SELECT * FROM videovue_banners WHERE id = ?').get(req.params.id);
    if (!b) return res.status(404).json({ error: 'Not found' });
    const f = bannerFields(req.body || {}, b.width, b.height, b);
    const enabled = req.body && req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : b.enabled;
    db.prepare('UPDATE videovue_banners SET name = ?, link = ?, lang = ?, country = ?, device = ?, set_name = ?, enabled = ? WHERE id = ?')
      .run(f.name, f.link, f.lang, f.country, f.device, f.set_name, enabled, b.id);
    res.json(bannerRow(db.prepare('SELECT * FROM videovue_banners WHERE id = ?').get(b.id)));
  });

  router.delete('/:id', (req, res) => {
    const b = db.prepare('SELECT * FROM videovue_banners WHERE id = ?').get(req.params.id);
    if (!b) return res.status(404).json({ error: 'Not found' });
    db.prepare('DELETE FROM videovue_banners WHERE id = ?').run(b.id);
    db.prepare("DELETE FROM video_banner_refs WHERE kind = 'banner' AND ref = ?").run(b.id);
    db.prepare('DELETE FROM banner_events WHERE banner_id = ?').run(b.id);
    try { fs.unlinkSync(path.join(BANNERS_DIR, b.file)); } catch {}
    res.json({ success: true });
  });

  return router;
}

module.exports = { adminRouter, watchBanners, hitBanner, refsFor, saveRefs, cleanRefs, geoipAvailable: () => !!geoip };
