const path = require('path');
// Use __dirname so dotenv always finds backend/.env regardless of cwd (Passenger quirk)
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const express = require('express');
const cors = require('cors');

const app = express();

// In production the Express server serves both API and the built React app,
// so CORS for the main frontend is only needed in local development (Vite dev server on a different port).
if (process.env.NODE_ENV !== 'production') {
  app.use(cors());
}

// CORS allowing chrome-extension://, linkedin.com and instagram.com origins,
// used by every endpoint the chrome extension calls.
const extensionCors = cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (origin.startsWith('chrome-extension://')) return cb(null, true);
    if (/^https?:\/\/([a-z0-9-]+\.)*linkedin\.com$/i.test(origin)) return cb(null, true);
    if (/^https?:\/\/([a-z0-9-]+\.)*instagram\.com$/i.test(origin)) return cb(null, true);
    if (process.env.NODE_ENV !== 'production') return cb(null, true);
    return cb(null, false);
  },
  credentials: false,
});
app.use('/api/auth',       extensionCors);
app.use('/api/instagram',  extensionCors);
app.use('/api/linkedin',   extensionCors);
app.use('/api/tiktok',     extensionCors);
app.use('/api/contacts',   extensionCors);
app.use('/api/outreach',   extensionCors);
app.use('/api/scraper',    extensionCors);
app.use('/api/workspaces', extensionCors); // browser scraper extension lists workspaces
app.use('/api/boards',     extensionCors); // browser scraper extension lists boards
app.use('/api/videos',     extensionCors); // VideoVue extension fetches play tokens

app.use(express.json({ limit: '20mb' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/workspaces', require('./routes/workspaces'));
app.use('/api/boards', require('./routes/boards'));
app.use('/api/boards/:boardId/members', require('./routes/boardMembers'));
app.use('/api/boards/:boardId/import', require('./routes/boardImport'));
app.use('/api/columns', require('./routes/columns'));
app.use('/api/groups', require('./routes/groups'));
app.use('/api/items', require('./routes/items'));
app.use('/api/updates', require('./routes/updates'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/prefs', require('./routes/prefs'));
app.use('/api/reminders', require('./routes/reminders'));
app.use('/api/push', require('./routes/push'));
app.use('/api/automations', require('./routes/automations'));
app.use('/api/templates', require('./routes/templates'));
app.use('/api/search', require('./routes/search'));

const attachmentsRouter = require('./routes/attachments');
app.use('/api/items/:itemId/attachments', attachmentsRouter);
app.use('/api/uploads', express.static(attachmentsRouter.UPLOADS_DIR));

app.use('/api/telegram', require('./routes/telegramApi'));
app.use('/api/calendar', require('./routes/calendar'));
app.use('/api/bibixbot', require('./routes/bibixbot'));
app.use('/api/events',      require('./routes/events'));
app.use('/api/scheduling',  require('./routes/scheduling'));
app.use('/api/crm',         require('./routes/crm'));
app.use('/api/invoices',    require('./routes/invoices'));
app.use('/api/agreements',  require('./routes/agreements'));
app.use('/api/extensions',  require('./routes/extensions'));
const instagramRouter = require('./routes/instagram');
app.use('/api/instagram',      instagramRouter);
app.use('/api/linkedin',       require('./routes/linkedin'));
app.use('/api/tiktok',         require('./routes/tiktok'));
app.use('/api/contacts',       require('./routes/contacts'));
app.use('/api/outreach',       require('./routes/outreach'));
app.use('/api/ai',             require('./routes/ai'));
app.use('/api/scraper',        require('./routes/scraper'));
app.use('/api/videos',         require('./routes/videos'));
// Temp Mail is optional: if anything in it fails to load, log and carry on
// without it rather than taking the whole app down.
try {
  const tempmailRouter = require('./routes/tempmail');
  app.use('/api/tempmail',       tempmailRouter);
  tempmailRouter.boot();
} catch (e) { console.warn('[tempmail] disabled, failed to load:', e.message); }
const chatsRouter = require('./routes/chats');
app.use('/api/chats',          chatsRouter);
try { chatsRouter.boot(); } catch (e) { console.warn('[chats] boot failed:', e.message); }

// Start Telegram bot (only if TELEGRAM_BOT_TOKEN is set)
const tgBot = require('./bot/telegram');

// Webhook endpoint — only active in production (when TELEGRAM_WEBHOOK_URL is set)
if (tgBot.enabled && process.env.TELEGRAM_WEBHOOK_URL && process.env.TELEGRAM_BOT_TOKEN) {
  const whPath = `/api/tgwh/${process.env.TELEGRAM_BOT_TOKEN}`;
  app.post(whPath, (req, res) => {
    tgBot.bot.processUpdate(req.body);
    res.sendStatus(200);
  });
  console.log('[Telegram] Webhook endpoint active at', whPath);
}

const fetch = require('node-fetch');
const SETUP_SECRET = process.env.SETUP_SECRET || 'bibix-setup-2026';

app.get('/api/health', (req, res) => res.json({ status: 'ok', pid: process.pid, v: 6 }));

app.get('/api/ping', (req, res) => res.json({ ok: true, pid: process.pid }));

app.get('/api/wh-info', async (req, res) => {
  if (req.query.secret !== SETUP_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const webhookUrl = process.env.TELEGRAM_WEBHOOK_URL;
  if (!token) return res.json({ error: 'No token', webhookUrl, pid: process.pid });
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
    const data = await r.json();
    res.json({ pid: process.pid, webhookUrl, telegramInfo: data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ensure push_sent column exists (reminders are now sent via cron/send-reminders.js)
const db = require('./db/database');
try { db.exec('ALTER TABLE bot_reminders ADD COLUMN push_sent INTEGER DEFAULT 0'); } catch (_) {}

// ── User Groups (inline to guarantee registration) ────────────────────────────
const { v4: uuidv4 } = require('uuid');
const { authenticate, requireSuperAdmin, requireAdmin } = require('./middleware/auth');
try { db.exec("CREATE TABLE IF NOT EXISTS user_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT DEFAULT '#0073ea', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)"); } catch (_) {}
try { db.exec("CREATE TABLE IF NOT EXISTS user_group_members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id))"); } catch (_) {}
try { db.exec("ALTER TABLE user_groups ADD COLUMN color TEXT DEFAULT '#0073ea'"); } catch (_) {}
try { db.exec("ALTER TABLE user_groups ADD COLUMN created_at DATETIME DEFAULT CURRENT_TIMESTAMP"); } catch (_) {}

app.get('/api/admin/groups', authenticate, requireAdmin, (req, res) => {
  try {
    const groups = db.prepare("SELECT g.id, g.name, g.color, g.created_at, COUNT(ugm.user_id) as member_count FROM user_groups g LEFT JOIN user_group_members ugm ON ugm.group_id = g.id GROUP BY g.id ORDER BY g.name ASC").all();
    res.json(groups);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/groups', authenticate, requireSuperAdmin, (req, res) => {
  try {
    const { name, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'name required' });
    const id = uuidv4();
    db.prepare("INSERT INTO user_groups (id, name, color) VALUES (?, ?, ?)").run(id, name.trim(), color || '#0073ea');
    res.json(db.prepare("SELECT * FROM user_groups WHERE id = ?").get(id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/admin/groups/:id', authenticate, requireSuperAdmin, (req, res) => {
  try {
    const { name, color } = req.body;
    db.prepare("UPDATE user_groups SET name = COALESCE(?, name), color = COALESCE(?, color) WHERE id = ?").run(name?.trim() || null, color || null, req.params.id);
    res.json(db.prepare("SELECT * FROM user_groups WHERE id = ?").get(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/admin/groups/:id', authenticate, requireSuperAdmin, (req, res) => {
  try {
    db.prepare("DELETE FROM user_groups WHERE id = ?").run(req.params.id);
    db.prepare("DELETE FROM user_group_members WHERE group_id = ?").run(req.params.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/admin/users/:id/groups', authenticate, requireSuperAdmin, (req, res) => {
  try {
    const { group_ids } = req.body;
    if (!Array.isArray(group_ids)) return res.status(400).json({ error: 'group_ids array required' });
    db.prepare("DELETE FROM user_group_members WHERE user_id = ?").run(req.params.id);
    for (const gid of group_ids) {
      try { db.prepare("INSERT INTO user_group_members (group_id, user_id) VALUES (?, ?)").run(gid, req.params.id); } catch (_) {}
    }
    const groups = db.prepare("SELECT g.id, g.name, g.color FROM user_group_members ugm JOIN user_groups g ON g.id = ugm.group_id WHERE ugm.user_id = ?").all(req.params.id);
    res.json(groups);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Global JSON error handler — catches any unhandled route errors ────────────
app.use((err, req, res, _next) => {
  console.error('[Unhandled error]', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// ── Serve PWA mobile app ──────────────────────────────────────────────────────
const PWA_DIR = path.join(__dirname, '../../pwa');
app.use('/app', express.static(PWA_DIR));
app.get('/app', (req, res) => res.redirect('/app/'));

// ── Serve the Chats PWA (WhatsApp linked device + AI translation) ─────────────
const CHATS_DIR = path.join(__dirname, '../../chats');
// /chats/ (trailing slash) is the standalone PWA; bare /chats falls through to the SPA, which embeds it in the app shell.
app.use('/chats', express.static(CHATS_DIR, { redirect: false, setHeaders: (res, p) => { if (/\/(index\.html|sw\.js|app\.js|manifest\.json)$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); } }));

// ── VideoVue: public watch page for protected videos (plays only with the extension) ──
const fs = require('fs');
const VIDEOS_WATCH_DIR = path.join(__dirname, '../../videos-watch');
const VIDEOS_DATA_DIR = path.join(__dirname, '../data/videos');
app.use('/watch-assets', express.static(VIDEOS_WATCH_DIR, { maxAge: '1d' }));

// Cache the watch-page template once; per request we inject Open Graph / Twitter
// tags so the share link unfurls into a thumbnail preview card in chat apps
// (Telegram, WhatsApp, Messenger, iMessage, Slack, Discord, X, and — when it
// shows link previews at all — Instagram). Social crawlers don't run JS, so the
// tags must be in the server-rendered HTML. Tapping the card still opens the
// protected watch page, which only plays with the extension installed.
let WATCH_HTML = '';
try { WATCH_HTML = fs.readFileSync(path.join(VIDEOS_WATCH_DIR, 'index.html'), 'utf8'); } catch { /* read lazily per request below */ }
// JPEG pixel size from the SOF marker (no image library needed), cached by file mtime.
const JPEG_DIMS = new Map();
function jpegDims(file) {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = JPEG_DIMS.get(file);
    if (hit && hit.mtime === mtime) return hit.dims;
    const buf = fs.readFileSync(file);
    let dims = null;
    for (let i = 2; i + 9 < buf.length;) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        dims = { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        break;
      }
      i += 2 + len;
    }
    JPEG_DIMS.set(file, { mtime, dims });
    return dims;
  } catch { return null; }
}
function ogEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
app.get('/watch/:share', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  let html = WATCH_HTML;
  if (!html) {
    try { html = WATCH_HTML = fs.readFileSync(path.join(VIDEOS_WATCH_DIR, 'index.html'), 'utf8'); }
    catch { return res.sendFile(path.join(VIDEOS_WATCH_DIR, 'index.html')); }
  }
  try {
    const share = req.params.share;
    if (/^[A-Za-z0-9_-]{10,64}$/.test(share)) {
      const v = db.prepare('SELECT id, title, description, share_token, enabled FROM videos WHERE share_token = ?').get(share);
      if (v && v.enabled) {
        const envBase = (process.env.VIDEOVUE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
        const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0];
        const base = envBase || `${proto}://${req.get('host')}`;
        const pageUrl = `${base}/watch/${v.share_token}`;
        const title = v.title || 'Video';
        const desc = v.description || 'Tap to watch this video.';
        const tags = [
          `<meta property="og:type" content="video.other" />`,
          `<meta property="og:site_name" content="VideoVue" />`,
          `<meta property="og:title" content="${ogEscape(title)}" />`,
          `<meta property="og:description" content="${ogEscape(desc)}" />`,
          `<meta property="og:url" content="${ogEscape(pageUrl)}" />`,
          `<meta name="twitter:card" content="summary_large_image" />`,
          `<meta name="twitter:title" content="${ogEscape(title)}" />`,
          `<meta name="twitter:description" content="${ogEscape(desc)}" />`,
        ];
        // Only advertise a preview image once the thumbnail has been generated.
        const thumbPath = path.join(VIDEOS_DATA_DIR, v.id, 'thumb.jpg');
        if (fs.existsSync(thumbPath)) {
          const imgUrl = `${base}/api/videos/watch/${v.share_token}/thumb.jpg`;
          tags.push(
            `<meta property="og:image" content="${ogEscape(imgUrl)}" />`,
            `<meta property="og:image:secure_url" content="${ogEscape(imgUrl)}" />`,
            `<meta property="og:image:type" content="image/jpeg" />`,
            `<meta property="og:image:alt" content="${ogEscape(title)}" />`,
            `<meta name="twitter:image" content="${ogEscape(imgUrl)}" />`,
          );
          // Width/height let Facebook, WhatsApp and Telegram draw the card
          // before downloading the image. Read once per thumbnail file.
          const dims = jpegDims(thumbPath);
          if (dims) tags.push(`<meta property="og:image:width" content="${dims.w}" />`, `<meta property="og:image:height" content="${dims.h}" />`);
        }
        html = html.replace('</head>', tags.join('\n') + '\n</head>');
      }
    }
  } catch { /* fall back to the untouched template */ }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// ── Serve built React frontend in production ──────────────────────────────────
const FRONTEND_DIST = path.join(__dirname, '../public');
app.use(express.static(FRONTEND_DIST));
// SPA fallback — any non-API route returns index.html so React Router works
app.get('*', (req, res) => {
  res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT}`));
