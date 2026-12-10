// Bibix Videos — protected videos that only play when the Bibix Video Player
// browser extension is installed. Viewers do not sign in: each video has a
// secret share link (/watch/<share_token>) and the link only works with the
// extension.
//
// How the protection works:
//   1. An admin uploads a video (any format) from the Videos page in Bibix.
//      ffmpeg transcodes it to HLS and encrypts every segment with a per-video
//      AES-128 key. The raw upload is deleted; the key lives next to the
//      segments but is never served statically. A set of photos can be
//      uploaded instead: they are rendered into a slideshow video first
//      (buildSlideshow) and then go through exactly the same pipeline.
//   2. The /watch/<share> page asks the extension (via a content script) for a
//      *play token*. The extension's background worker requests it from this
//      server; that request is only honoured when it comes from a
//      chrome-extension:// origin (optionally pinned to VIDEO_EXTENSION_IDS).
//      The token is a short-lived JWT bound to the video.
//   3. The playlist, the segments and the decryption key are served only to
//      requests carrying a valid play token. Without the extension there is no
//      token, so the share link shows "install the extension" and any direct
//      URL yields 401. A token for one video does not open another.
//
// Files: data/videos/<id>/{hls/index.m3u8, hls/seg_*.ts, key.bin, thumb.jpg}
//
// This deters sharing; it is not DRM (a user with the extension can still
// screen-record). See extension-video/README.md.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/database');
const { authenticate, requireAdmin, JWT_SECRET } = require('../middleware/auth');
const banners = require('./videoBanners');

const router = express.Router();

// VideoVue management is opt-in: admins/super_admins always pass; every other
// user needs the `videovue` permission flag set explicitly to true. (Unlike the
// opt-out modules, absence here means "no access", so access is only ever
// granted deliberately from User Management.) Use after authenticate.
function requireVideoVue(req, res, next) {
  const u = db.prepare('SELECT role, permissions FROM users WHERE id = ?').get(req.user.id);
  if (!u) return res.status(401).json({ error: 'Unauthorized' });
  if (u.role === 'admin' || u.role === 'super_admin') return next();
  let perms = {};
  try { perms = JSON.parse(u.permissions || '{}'); } catch { /* malformed → no access */ }
  if (perms.videovue === true) return next();
  return res.status(403).json({ error: 'VideoVue access required' });
}

const VIDEOS_DIR = path.join(__dirname, '../../data/videos');
const INCOMING_DIR = path.join(VIDEOS_DIR, '_incoming');
fs.mkdirSync(INCOMING_DIR, { recursive: true });

const PLAY_TOKEN_TTL_SEC = parseInt(process.env.VIDEO_PLAY_TOKEN_TTL || '900', 10); // 15 min, refreshed by the player
const MAX_UPLOAD_BYTES = parseInt(process.env.VIDEO_MAX_UPLOAD_MB || '2048', 10) * 1024 * 1024;
// Comma-separated extension IDs allowed to obtain play tokens. Empty = any chrome-extension:// origin.
const ALLOWED_EXTENSION_IDS = (process.env.VIDEO_EXTENSION_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

db.exec(`CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  original_name TEXT,
  size INTEGER,
  duration REAL,
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT,
  uploaded_by TEXT,
  share_token TEXT UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
// SQLite cannot ALTER-add a UNIQUE column, so add it plain and index it.
try { db.exec('ALTER TABLE videos ADD COLUMN share_token TEXT'); } catch {}
try { db.exec('ALTER TABLE videos ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1'); } catch {}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_share_token ON videos(share_token)');
// Play log. (An earlier local draft used a table "video_plays" tied to signed-in users; viewers are anonymous now.)
db.exec(`CREATE TABLE IF NOT EXISTS video_plays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  extension_id TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
// Which browser extension each video needs to play. Admins define a catalogue
// of {name, url}; the watch page shows the name and points its "Add to Chrome"
// button at the url. A video with no extension assigned falls back to the
// generic VideoVue install page.
db.exec(`CREATE TABLE IF NOT EXISTS videovue_extensions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  created_by TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
try { db.exec('ALTER TABLE videos ADD COLUMN extension_id TEXT'); } catch {}
// Optional detection for third-party extensions that don't talk to this
// server (e.g. Engine Switch): "<32-letter chrome extension id>/<file>" of a
// web-accessible image. The watch page loads chrome-extension://<id>/<file>;
// if it loads the extension is installed and the page asks for a play token
// directly. (Client-side gating, like the mobile path — not DRM.)
try { db.exec('ALTER TABLE videovue_extensions ADD COLUMN detect TEXT'); } catch {}
// 'video' (uploaded file) or 'photos' (slideshow rendered from a photo set).
try { db.exec("ALTER TABLE videos ADD COLUMN kind TEXT NOT NULL DEFAULT 'video'"); } catch {}
try { db.exec('ALTER TABLE videos ADD COLUMN photo_count INTEGER'); } catch {}
// Free-text category (e.g. the model's name) and the video's language (ISO 639-1, default English).
try { db.exec('ALTER TABLE videos ADD COLUMN category TEXT'); } catch {}
try { db.exec("ALTER TABLE videos ADD COLUMN lang TEXT NOT NULL DEFAULT 'en'"); } catch {}

// Older rows without a share link get one.
for (const row of db.prepare('SELECT id FROM videos WHERE share_token IS NULL').all()) {
  db.prepare('UPDATE videos SET share_token = ? WHERE id = ?').run(newShareToken(), row.id);
}

// Look up a video's required extension (null when none assigned or it was deleted).
function extensionFor(v) {
  if (!v || !v.extension_id) return null;
  const e = db.prepare('SELECT id, name, url, detect FROM videovue_extensions WHERE id = ?').get(v.extension_id);
  return e || null;
}
// Validate an incoming extension_id: must exist, else null.
function validExtensionId(raw) {
  const id = (raw == null ? '' : String(raw)).trim();
  if (!id) return null;
  return db.prepare('SELECT id FROM videovue_extensions WHERE id = ?').get(id) ? id : null;
}

function newShareToken() { return crypto.randomBytes(18).toString('base64url'); }
function cleanCategory(v) { return String(v == null ? '' : v).trim().slice(0, 120) || null; }
function cleanVideoLang(v) { const s = String(v == null ? '' : v).trim().toLowerCase(); return /^[a-z]{2,3}$/.test(s) ? s : 'en'; }
function categoryList() {
  return db.prepare("SELECT DISTINCT category FROM videos WHERE category IS NOT NULL AND category <> '' ORDER BY category COLLATE NOCASE").all().map(r => r.category);
}
// Links are built from the host the admin is using (behind LiteSpeed the host header is preserved).
// Base URL for VideoVue links. Set VIDEOVUE_PUBLIC_URL (e.g. https://videovue.net)
// to hand out share links on a dedicated domain — that domain must point to THIS
// same backend. Unset → fall back to whatever host the admin is on.
function publicBase(req) {
  const env = (process.env.VIDEOVUE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0];
  return `${proto}://${req.get('host')}`;
}
function shareUrl(req, v) { return `${publicBase(req)}/watch/${v.share_token}`; }

// ── ffmpeg resolution ──────────────────────────────────────────────────────────
function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const bin of ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg']) {
    try { execFileSync(bin, ['-version'], { stdio: 'ignore' }); return bin; } catch {}
  }
  try { return require('ffmpeg-static'); } catch {}
  return null;
}
const FFMPEG = resolveFfmpeg();
if (!FFMPEG) console.warn('[videos] ffmpeg not found — uploads will fail. Set FFMPEG_PATH or `npm i ffmpeg-static`.');

// ── Upload ─────────────────────────────────────────────────────────────────────
const upload = multer({
  storage: multer.diskStorage({
    destination: INCOMING_DIR,
    filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname || '').toLowerCase()}`),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => cb(null, /^video\//.test(file.mimetype) || /\.(mp4|mov|mkv|webm|avi|m4v|mpg|mpeg)$/i.test(file.originalname || '')),
});

// Crash-recovery: anything left "processing" from a previous run is marked failed.
try { db.prepare("UPDATE videos SET status='error', error='Server restarted during processing' WHERE status='processing'").run(); } catch {}

function videoDir(id) { return path.join(VIDEOS_DIR, id); }

function probeDuration(src) {
  // Parse "Duration: HH:MM:SS.xx" from ffmpeg's stderr (no ffprobe dependency).
  try { execFileSync(FFMPEG, ['-i', src], { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) {
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(e.stderr || ''));
    if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
  }
  return null;
}

function transcode(id, srcPath) {
  const dir = videoDir(id);
  const hlsDir = path.join(dir, 'hls');
  fs.mkdirSync(hlsDir, { recursive: true });

  // Per-video AES-128 key. The key URI written into the playlist is relative
  // ("key"), so hls.js resolves it against the playlist URL and sends it through
  // the same token-gated route.
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16).toString('hex');
  const keyPath = path.join(dir, 'key.bin');
  fs.writeFileSync(keyPath, key);
  const keyInfoPath = path.join(dir, 'key.info');
  fs.writeFileSync(keyInfoPath, `key\n${keyPath}\n${iv}\n`);

  const duration = probeDuration(srcPath);
  if (duration) db.prepare('UPDATE videos SET duration = ? WHERE id = ?').run(duration, id);

  const args = [
    '-y', '-i', srcPath,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'main', '-level', '4.0',
    '-vf', "scale='min(1280,iw)':-2", '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_key_info_file', keyInfoPath,
    '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
    path.join(hlsDir, 'index.m3u8'),
  ];
  const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
  proc.on('error', (e) => finish(e.message));
  proc.on('close', (code) => {
    if (code !== 0) return finish(`ffmpeg exited ${code}: ${stderr.split('\n').filter(Boolean).slice(-3).join(' | ')}`);
    // Thumbnail at ~1s (best effort). Large enough for a chat-app link preview
    // card (Facebook wants at least 600px wide) and kept under ~300 KB for WhatsApp.
    try { execFileSync(FFMPEG, ['-y', '-ss', '1', '-i', srcPath, '-frames:v', '1', '-vf', "scale='min(1200,iw)':-2", '-q:v', '4', path.join(dir, 'thumb.jpg')], { stdio: 'ignore' }); } catch {}
    finish(null);
  });
  function finish(err) {
    try { fs.unlinkSync(keyInfoPath); } catch {}
    try { fs.unlinkSync(srcPath); } catch {}
    if (err) {
      db.prepare("UPDATE videos SET status='error', error=? WHERE id=?").run(String(err).slice(0, 500), id);
      console.error('[videos] transcode failed', id, err);
    } else {
      db.prepare("UPDATE videos SET status='ready', error=NULL WHERE id=?").run(id);
      console.log('[videos] ready', id);
    }
  }
}

// ── Photo sets → slideshow ─────────────────────────────────────────────────────
// A photo set is uploaded as multipart field "photos" (several files). Each
// photo is normalised with sharp (EXIF rotation applied, fitted on a common
// canvas with black bars), then ffmpeg plays the frames one after another,
// either with a crossfade (xfade) or with plain cuts, into an mp4 which then
// takes the normal transcode() path. Nothing downstream knows the difference.
let sharp = null;
try { sharp = require('sharp'); } catch { console.warn('[videos] sharp not installed — photo sets will fail. `npm i sharp`.'); }

const MAX_PHOTOS = parseInt(process.env.VIDEO_MAX_PHOTOS || '150', 10);
const MAX_PHOTO_BYTES = parseInt(process.env.VIDEO_MAX_PHOTO_MB || '40', 10) * 1024 * 1024;
const SLIDE_FPS = 25;
const FADE_SEC = 0.7;

const uploadPhotos = multer({
  storage: multer.diskStorage({
    destination: INCOMING_DIR,
    filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname || '').toLowerCase()}`),
  }),
  limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_PHOTOS },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype) || /\.(jpe?g|png|webp|gif|heic|heif|tiff?|bmp|avif)$/i.test(file.originalname || '')),
});

// Natural file-name order ("photo2" before "photo10") so a numbered export
// plays in the order the creator intended.
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function sortPhotos(files) {
  return [...files].sort((a, b) => naturalCollator.compare(a.originalname || '', b.originalname || ''));
}

function slideshowOptions(body) {
  let seconds = parseFloat(body.seconds);
  if (!Number.isFinite(seconds)) seconds = 4;
  seconds = Math.min(30, Math.max(1, seconds));
  const transition = body.transition === 'cut' ? 'cut' : 'fade';
  return { seconds, transition };
}

// Build data/videos/_incoming/<id>-slideshow.mp4 from the uploaded photos, then
// hand it to transcode(). Errors land on the row like any transcode error.
async function buildSlideshow(id, files, opts) {
  const framesDir = path.join(INCOMING_DIR, `${id}-frames`);
  const outPath = path.join(INCOMING_DIR, `${id}-slideshow.mp4`);
  const cleanup = () => {
    for (const f of files) { try { fs.unlinkSync(f.path); } catch {} }
    try { fs.rmSync(framesDir, { recursive: true, force: true }); } catch {}
  };
  const fail = (msg) => {
    cleanup();
    try { fs.unlinkSync(outPath); } catch {}
    db.prepare("UPDATE videos SET status='error', error=? WHERE id=?").run(String(msg).slice(0, 500), id);
    console.error('[videos] slideshow failed', id, msg);
  };
  try {
    if (!sharp) throw new Error('sharp is not installed on the server');
    fs.mkdirSync(framesDir, { recursive: true });

    // Canvas orientation follows the majority of the photos. Everything is
    // fitted inside it; mixed sets get black bars rather than crops.
    let portrait = 0;
    const metas = [];
    for (const f of files) {
      const m = await sharp(f.path).metadata().catch(e => { throw new Error(`${f.originalname}: ${e.message}`); });
      const swap = (m.orientation || 1) >= 5;
      const w = swap ? m.height : m.width, h = swap ? m.width : m.height;
      if (!w || !h) throw new Error(`${f.originalname}: not a readable image`);
      if (h > w) portrait++;
      metas.push({ w, h });
    }
    const [W, H] = portrait > files.length / 2 ? [720, 1280] : [1280, 720];

    const frames = [];
    for (let i = 0; i < files.length; i++) {
      const out = path.join(framesDir, `f_${String(i).padStart(4, '0')}.jpg`);
      await sharp(files[i].path, { animated: false })
        .rotate()                                   // apply EXIF orientation
        .resize(W, H, { fit: 'contain', background: '#000' })
        .flatten({ background: '#000' })
        .jpeg({ quality: 90, chromaSubsampling: '4:2:0' })
        .toFile(out)
        .catch(e => { throw new Error(`${files[i].originalname}: ${e.message}`); });
      frames.push(out);
    }

    const D = opts.seconds;
    const args = ['-y'];
    let filter;
    if (opts.transition === 'fade' && frames.length > 1) {
      // One looped input per frame, chained with xfade. Each transition eats
      // FADE_SEC from the running total, so offset_k = k * (D - FADE_SEC).
      for (const f of frames) args.push('-framerate', String(SLIDE_FPS), '-loop', '1', '-t', String(D), '-i', f);
      const parts = frames.map((_, i) => `[${i}:v]format=yuv420p,setsar=1,settb=AVTB,fps=${SLIDE_FPS}[v${i}]`);
      let prev = 'v0';
      for (let i = 1; i < frames.length; i++) {
        const out = i === frames.length - 1 ? 'vout' : `x${i}`;
        const offset = (i * (D - FADE_SEC)).toFixed(3);
        parts.push(`[${prev}][v${i}]xfade=transition=fade:duration=${FADE_SEC}:offset=${offset}[${out}]`);
        prev = out;
      }
      filter = parts.join(';');
      args.push('-filter_complex', filter, '-map', '[vout]');
    } else {
      // Plain cuts: the concat demuxer with a duration per entry. Older ffmpeg
      // builds drop the last duration, so the last frame is listed again and
      // the output is capped at the intended length with -t.
      const list = path.join(framesDir, 'list.txt');
      const lines = [];
      for (const f of frames) lines.push(`file '${f}'`, `duration ${D}`);
      lines.push(`file '${frames[frames.length - 1]}'`);
      fs.writeFileSync(list, lines.join('\n') + '\n');
      args.push('-f', 'concat', '-safe', '0', '-i', list, '-vf', `format=yuv420p,setsar=1,fps=${SLIDE_FPS}`, '-t', String(frames.length * D));
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath);

    await new Promise((resolve, reject) => {
      const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
      proc.on('error', reject);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.split('\n').filter(Boolean).slice(-3).join(' | ')}`)));
    });
    cleanup();
    transcode(id, outPath);
  } catch (e) {
    fail(e.message || e);
  }
}

// ── Play tokens ────────────────────────────────────────────────────────────────
function extensionIdFromOrigin(origin) {
  const m = /^chrome-extension:\/\/([a-z]{32})$/.exec(origin || '');
  return m ? m[1] : null;
}
// Phones and tablets can't install a desktop browser extension, so they are
// allowed to play without one (detected by User-Agent). Desktop browsers still
// require the extension. NOTE: User-Agent is client-controlled, so this is
// gating, not DRM — a desktop could present a mobile UA. Accepted trade-off so
// real mobile viewers can watch. (Caveat: iPadOS reports a desktop UA, so an
// iPad may be treated as desktop.)
function isMobileUA(ua) {
  ua = String(ua || '');
  // Phones
  if (/\b(iPhone|iPod|Windows Phone|IEMobile|BlackBerry|BB10|Opera Mini)\b/i.test(ua)) return true;
  if (/Android.*\bMobile\b/i.test(ua)) return true;
  // Tablets (also can't run the extension)
  if (/\b(iPad|Android|Tablet|Kindle|Silk|PlayBook)\b/i.test(ua)) return true;
  return false;
}

// Gate for issuing a play token:
//   • a chrome-extension:// Origin (the desktop extension) — always allowed
//   • otherwise a phone/tablet User-Agent — allowed without the extension
//   • otherwise body.detected = "<id>/<file>" of a catalogue extension with
//     detection set up (the watch page saw its probe image load) — allowed;
//     the route then checks it is the extension that video requires
//   • otherwise (desktop without the extension) — refused
function requirePlaybackAllowed(req, res, next) {
  const extId = extensionIdFromOrigin(req.headers.origin);
  if (extId) {
    if (ALLOWED_EXTENSION_IDS.length && !ALLOWED_EXTENSION_IDS.includes(extId)) {
      return res.status(403).json({ error: 'This extension is not allowed to play videos', code: 'EXTENSION_NOT_ALLOWED' });
    }
    req.extensionId = extId; req.playSource = 'extension'; return next();
  }
  if (isMobileUA(req.headers['user-agent'])) { req.extensionId = 'mobile'; req.playSource = 'mobile'; return next(); }
  const detected = cleanDetect(req.body && req.body.detected);
  if (detected) {
    const e = db.prepare('SELECT id FROM videovue_extensions WHERE detect = ?').get(detected);
    if (e) { req.extensionId = detected.split('/')[0]; req.detectedExtension = e.id; req.playSource = 'detected'; return next(); }
  }
  // Local dev without an extension: allow when explicitly enabled.
  if (process.env.NODE_ENV !== 'production' && process.env.VIDEO_ALLOW_NO_EXTENSION === '1') { req.extensionId = 'dev'; req.playSource = 'dev'; return next(); }
  return res.status(403).json({ error: 'On desktop this video needs the browser extension. On a phone or tablet it plays without one.', code: 'EXTENSION_REQUIRED' });
}
function signPlayToken(videoId, extensionId) {
  return jwt.sign({ typ: 'play', vid: videoId, ext: extensionId }, JWT_SECRET, { expiresIn: PLAY_TOKEN_TTL_SEC });
}
function requirePlayToken(req, res, next) {
  const header = req.headers.authorization || '';
  let token = header.replace(/^Bearer\s+/i, '').trim() || String(req.query.t || '');
  // Native HLS players (iOS Safari) can't set an Authorization header per
  // segment, so the mobile flow also drops the token in a cookie scoped to this
  // video's stream; accept it here too.
  if (!token && req.headers.cookie) {
    const m = /(?:^|;\s*)vvplay=([^;]+)/.exec(req.headers.cookie);
    if (m) { try { token = decodeURIComponent(m[1]); } catch { token = m[1]; } }
  }
  if (!token) return res.status(401).json({ error: 'Play token required' });
  try {
    const p = jwt.verify(token, JWT_SECRET);
    if (p.typ !== 'play' || p.vid !== req.params.id) return res.status(403).json({ error: 'Token is not valid for this video' });
    req.play = p;
    next();
  } catch {
    res.status(401).json({ error: 'Play token expired or invalid', code: 'PLAY_TOKEN_INVALID' });
  }
}

function adminRow(req, v) {
  const views = db.prepare('SELECT COUNT(*) AS n FROM video_plays WHERE video_id = ?').get(v.id).n;
  const extension = extensionFor(v);
  return { id: v.id, title: v.title, description: v.description, duration: v.duration, size: v.size, status: v.status, error: v.error, created_at: v.created_at, original_name: v.original_name, enabled: !!v.enabled, share_url: shareUrl(req, v), views, extension_id: v.extension_id || null, extension, kind: v.kind || 'video', photo_count: v.photo_count || null,
    category: v.category || null, lang: v.lang || 'en', banner_refs: banners.refsFor(v.id) };
}

// ── Routes: public, used by the /watch page (no login) ─────────────────────────
function findByShare(share) {
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(share || '')) return null;
  return db.prepare('SELECT * FROM videos WHERE share_token = ?').get(share) || null;
}

router.get('/watch/:share', (req, res) => {
  const v = findByShare(req.params.share);
  if (!v || !v.enabled) return res.status(404).json({ error: 'This video link is not valid' });
  const e = extensionFor(v);
  res.json({ title: v.title, description: v.description, duration: v.duration, status: v.status, extension: e ? { name: e.name, url: e.url, detect: e.detect || null } : null });
});

router.get('/watch/:share/thumb.jpg', (req, res) => {
  const v = findByShare(req.params.share);
  if (!v || !v.enabled) return res.status(404).end();
  const p = path.join(videoDir(v.id), 'thumb.jpg');
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(p);
});

// Banners under the player: which to show this viewer, and view/click counting.
router.get('/watch/:share/banners', (req, res) => {
  const v = findByShare(req.params.share);
  if (!v || !v.enabled) return res.status(404).json({ error: 'This video link is not valid' });
  banners.watchBanners(req, res, v);
});
router.post('/watch/:share/banners/:id/hit', (req, res) => {
  const v = findByShare(req.params.share);
  if (!v || !v.enabled) return res.status(404).json({ error: 'This video link is not valid' });
  banners.hitBanner(req, res, v);
});

// POST /api/videos/watch/:share/play-token — issues a short-lived play token.
//   Desktop: called by the extension's background worker (chrome-extension origin).
//   Mobile (phones/tablets): called directly by the watch page — no extension.
router.post('/watch/:share/play-token', requirePlaybackAllowed, (req, res) => {
  const v = findByShare(req.params.share);
  if (!v || !v.enabled) return res.status(404).json({ error: 'This video link is not valid' });
  if (v.status !== 'ready') return res.status(409).json({ error: v.status === 'processing' ? 'Video is still processing' : 'Video failed to process' });
  // A detected third-party extension only unlocks the videos that require it.
  if (req.playSource === 'detected' && v.extension_id !== req.detectedExtension) {
    return res.status(403).json({ error: 'This video needs a different extension.', code: 'EXTENSION_REQUIRED' });
  }
  if (!req.body || !req.body.refresh) {
    db.prepare('INSERT INTO video_plays (video_id, extension_id, ip, user_agent) VALUES (?, ?, ?, ?)')
      .run(v.id, req.extensionId, (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim(), (req.headers['user-agent'] || '').slice(0, 200));
  }
  const token = signPlayToken(v.id, req.extensionId);
  // Mobile/native HLS can't send an Authorization header for every segment, so
  // also return the token as a cookie scoped to just this video's stream.
  if (req.playSource === 'mobile') {
    res.setHeader('Set-Cookie', `vvplay=${token}; Path=/api/videos/${v.id}/hls; Max-Age=${PLAY_TOKEN_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`);
  }
  res.json({ token, expiresIn: PLAY_TOKEN_TTL_SEC, playlist: `/api/videos/${v.id}/hls/index.m3u8` });
});

// ── Routes: admin library (Videos page in Bibix) ───────────────────────────────
router.get('/', authenticate, requireVideoVue, (req, res) => {
  const rows = db.prepare('SELECT * FROM videos ORDER BY created_at DESC').all();
  res.json({ videos: rows.map(v => adminRow(req, v)), ffmpeg: !!FFMPEG, sharp: !!sharp, categories: categoryList() });
});

// POST /api/videos — admin upload (multipart field "file", optional title/description)
router.post('/', authenticate, requireVideoVue, (req, res) => {
  if (!FFMPEG) return res.status(500).json({ error: 'ffmpeg is not installed on the server' });
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB)` : err.message });
    if (!req.file) return res.status(400).json({ error: 'No video file uploaded (field "file")' });
    const id = uuidv4();
    const title = (req.body.title || '').trim() || path.basename(req.file.originalname, path.extname(req.file.originalname));
    const extensionId = validExtensionId(req.body.extension_id);
    db.prepare('INSERT INTO videos (id, title, description, original_name, size, status, uploaded_by, share_token, extension_id, category, lang) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, (req.body.description || '').trim() || null, req.file.originalname, req.file.size, 'processing', req.user.id, newShareToken(), extensionId, cleanCategory(req.body.category), cleanVideoLang(req.body.lang));
    fs.mkdirSync(videoDir(id), { recursive: true });
    setImmediate(() => { try { transcode(id, req.file.path); } catch (e) { db.prepare("UPDATE videos SET status='error', error=? WHERE id=?").run(e.message, id); } });
    res.json(adminRow(req, db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
  });
});

// POST /api/videos/photos — admin upload of a photo set (multipart field
// "photos", several files; optional title/description/extension_id,
// seconds per photo 1–30 (default 4), transition "fade" | "cut").
router.post('/photos', authenticate, requireVideoVue, (req, res) => {
  if (!FFMPEG) return res.status(500).json({ error: 'ffmpeg is not installed on the server' });
  if (!sharp) return res.status(500).json({ error: 'sharp is not installed on the server' });
  uploadPhotos.array('photos', MAX_PHOTOS)(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `A photo is too large (max ${Math.round(MAX_PHOTO_BYTES / 1048576)} MB each)`
        : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `Too many photos (max ${MAX_PHOTOS})` : err.message;
      return res.status(400).json({ error: msg });
    }
    const files = sortPhotos(req.files || []);
    if (files.length === 0) return res.status(400).json({ error: 'No photos uploaded (field "photos")' });
    const opts = slideshowOptions(req.body);
    const id = uuidv4();
    const title = (req.body.title || '').trim() || `${files.length} photo${files.length === 1 ? '' : 's'}`;
    const extensionId = validExtensionId(req.body.extension_id);
    const size = files.reduce((n, f) => n + (f.size || 0), 0);
    db.prepare('INSERT INTO videos (id, title, description, original_name, size, status, uploaded_by, share_token, extension_id, kind, photo_count, category, lang) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, (req.body.description || '').trim() || null, `${files.length} photo${files.length === 1 ? '' : 's'}`, size, 'processing', req.user.id, newShareToken(), extensionId, 'photos', files.length, cleanCategory(req.body.category), cleanVideoLang(req.body.lang));
    fs.mkdirSync(videoDir(id), { recursive: true });
    setImmediate(() => { buildSlideshow(id, files, opts); });
    res.json(adminRow(req, db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
  });
});

// GET /api/videos/views — play log across all videos (admin), newest first.
// Filters: video_id, from / to as "YYYY-MM-DD HH:MM:SS" in UTC (the client turns
// its local day boundaries into UTC), tz = minutes to add when grouping by day.
// Declared before '/:id' so 'views' isn't captured as a video id.
router.get('/views', authenticate, requireVideoVue, (req, res) => {
  const where = [];
  const args = [];
  const videoId = String(req.query.video_id || '').trim();
  if (videoId) { where.push('p.video_id = ?'); args.push(videoId); }
  const stamp = (v) => { const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/.exec(String(v || '').trim()); return m ? `${m[1]} ${m[2] || '00:00:00'}` : null; };
  const from = stamp(req.query.from); if (from) { where.push('p.created_at >= ?'); args.push(from); }
  const toRaw = String(req.query.to || '').trim();
  const to = stamp(toRaw); if (to) { where.push('p.created_at <= ?'); args.push(/[ T]\d/.test(toRaw) ? to : `${to.slice(0, 10)} 23:59:59`); }
  const sql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const limit = Math.min(2000, Math.max(1, parseInt(req.query.limit, 10) || 500));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const tz = Math.max(-840, Math.min(840, parseInt(req.query.tz, 10) || 0));
  const rows = db.prepare(`SELECT p.created_at, p.video_id, COALESCE(v.title, '(deleted video)') AS title, p.extension_id, p.ip, p.user_agent
    FROM video_plays p LEFT JOIN videos v ON v.id = p.video_id${sql} ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const totals = db.prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT p.ip) AS ips FROM video_plays p${sql}`).get(...args);
  const perVideo = db.prepare(`SELECT p.video_id, COALESCE(v.title, '(deleted video)') AS title, COUNT(*) AS n
    FROM video_plays p LEFT JOIN videos v ON v.id = p.video_id${sql} GROUP BY p.video_id ORDER BY n DESC`).all(...args);
  const perDay = db.prepare(`SELECT date(p.created_at, ? || ' minutes') AS day, COUNT(*) AS n
    FROM video_plays p${sql} GROUP BY day ORDER BY day DESC LIMIT 90`).all(String(tz), ...args);
  res.json({ views: rows, total: totals.n, unique_ips: totals.ips, per_video: perVideo, per_day: perDay, limit, offset });
});

// ── Routes: extension catalogue (admin) — browser extensions a video can require ──
// Declared before '/:id' so '/ext' isn't captured as a video id.
router.get('/ext', authenticate, requireVideoVue, (req, res) => {
  const rows = db.prepare('SELECT id, name, url, detect, created_at FROM videovue_extensions ORDER BY name COLLATE NOCASE ASC').all();
  res.json({ extensions: rows });
});
// "chrome-extension://<id>/<file>", "<id>/<file>" or "" → "<id>/<file>" | '' | null (invalid).
function cleanDetect(raw) {
  let s = String(raw == null ? '' : raw).trim().replace(/^chrome-extension:\/\//i, '');
  if (!s) return '';
  const m = /^([a-p]{32})\/([A-Za-z0-9_./-]{1,200})$/.exec(s);
  return m && !m[2].includes('..') ? `${m[1]}/${m[2]}` : null;
}
function cleanExtInput(body) {
  const name = (body && body.name != null ? String(body.name) : '').trim();
  let url = (body && body.url != null ? String(body.url) : '').trim();
  if (!name) return { error: 'Name is required' };
  if (!url) return { error: 'Link is required' };
  if (name.length > 120 || url.length > 2048) return { error: 'Name or link is too long' };
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const detect = cleanDetect(body && body.detect);
  if (detect === null) return { error: 'Detection image must look like chrome-extension://<32-letter id>/<file>' };
  return { name, url, detect: detect || null };
}
router.post('/ext', authenticate, requireVideoVue, (req, res) => {
  const c = cleanExtInput(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  const id = uuidv4();
  db.prepare('INSERT INTO videovue_extensions (id, name, url, detect, created_by) VALUES (?, ?, ?, ?, ?)').run(id, c.name, c.url, c.detect, req.user.id);
  res.json(db.prepare('SELECT id, name, url, detect, created_at FROM videovue_extensions WHERE id = ?').get(id));
});
router.put('/ext/:id', authenticate, requireVideoVue, (req, res) => {
  if (!db.prepare('SELECT id FROM videovue_extensions WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const c = cleanExtInput(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  db.prepare('UPDATE videovue_extensions SET name = ?, url = ?, detect = ? WHERE id = ?').run(c.name, c.url, c.detect, req.params.id);
  res.json(db.prepare('SELECT id, name, url, detect, created_at FROM videovue_extensions WHERE id = ?').get(req.params.id));
});
router.delete('/ext/:id', authenticate, requireVideoVue, (req, res) => {
  if (!db.prepare('SELECT id FROM videovue_extensions WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE videos SET extension_id = NULL WHERE extension_id = ?').run(req.params.id);
  db.prepare('DELETE FROM videovue_extensions WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// ── Routes: banners (admin) — see videoBanners.js. Before '/:id'. ──────────────
router.use('/banners', banners.adminRouter(requireVideoVue));

router.get('/:id', authenticate, requireVideoVue, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  res.json(adminRow(req, v));
});

// Which banners / sets this video shows (empty = the default assignment).
router.get('/:id/banners', authenticate, requireVideoVue, (req, res) => {
  if (!db.prepare('SELECT id FROM videos WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ refs: banners.refsFor(req.params.id) });
});
router.put('/:id/banners', authenticate, requireVideoVue, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  banners.saveRefs(v.id, banners.cleanRefs(req.body && req.body.refs));
  res.json(adminRow(req, v));
});

// Regenerate the share link (old link stops working immediately).
router.post('/:id/share/rotate', authenticate, requireVideoVue, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE videos SET share_token = ? WHERE id = ?').run(newShareToken(), v.id);
  res.json(adminRow(req, db.prepare('SELECT * FROM videos WHERE id = ?').get(v.id)));
});

router.put('/:id', authenticate, requireVideoVue, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  const title = (req.body.title ?? v.title).toString().trim() || v.title;
  const description = req.body.description === undefined ? v.description : (String(req.body.description).trim() || null);
  const enabled = req.body.enabled === undefined ? v.enabled : (req.body.enabled ? 1 : 0);
  // extension_id: omitted → unchanged; '' or unknown → cleared (fallback install page).
  const extension_id = req.body.extension_id === undefined ? (v.extension_id || null) : validExtensionId(req.body.extension_id);
  const category = req.body.category === undefined ? (v.category || null) : cleanCategory(req.body.category);
  const lang = req.body.lang === undefined ? (v.lang || 'en') : cleanVideoLang(req.body.lang);
  db.prepare('UPDATE videos SET title = ?, description = ?, enabled = ?, extension_id = ?, category = ?, lang = ? WHERE id = ?').run(title, description, enabled, extension_id, category, lang, v.id);
  res.json(adminRow(req, db.prepare('SELECT * FROM videos WHERE id = ?').get(v.id)));
});

router.delete('/:id', authenticate, requireVideoVue, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM video_plays WHERE video_id = ?').run(v.id);
  db.prepare('DELETE FROM video_banner_refs WHERE video_id = ?').run(v.id);
  db.prepare('DELETE FROM videos WHERE id = ?').run(v.id);
  try { fs.rmSync(videoDir(v.id), { recursive: true, force: true }); } catch {}
  res.json({ success: true });
});

// Thumbnail for the admin list
router.get('/:id/thumb.jpg', authenticate, requireVideoVue, (req, res) => {
  const p = path.join(videoDir(req.params.id), 'thumb.jpg');
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(p);
});

// ── Routes: playback (play token required) ─────────────────────────────────────
const noStore = (res) => { res.setHeader('Cache-Control', 'no-store'); };

router.get('/:id/hls/index.m3u8', requirePlayToken, (req, res) => {
  const p = path.join(videoDir(req.params.id), 'hls', 'index.m3u8');
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'Not ready' });
  noStore(res);
  res.type('application/vnd.apple.mpegurl');
  res.sendFile(p);
});

router.get('/:id/hls/key', requirePlayToken, (req, res) => {
  const p = path.join(videoDir(req.params.id), 'key.bin');
  if (!fs.existsSync(p)) return res.status(404).end();
  noStore(res);
  res.type('application/octet-stream');
  res.sendFile(p);
});

router.get('/:id/hls/:seg', requirePlayToken, (req, res) => {
  if (!/^seg_\d{4}\.ts$/.test(req.params.seg)) return res.status(404).end();
  const p = path.join(videoDir(req.params.id), 'hls', req.params.seg);
  if (!fs.existsSync(p)) return res.status(404).end();
  noStore(res);
  res.type('video/mp2t');
  res.sendFile(p);
});

// Admin: who watched what
router.get('/:id/views', authenticate, requireVideoVue, (req, res) => {
  const rows = db.prepare('SELECT created_at, extension_id, ip, user_agent FROM video_plays WHERE video_id = ? ORDER BY created_at DESC LIMIT 200').all(req.params.id);
  res.json({ views: rows });
});

module.exports = router;
