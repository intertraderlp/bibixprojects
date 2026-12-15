'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// videovue.net — standalone reverse proxy for the VideoVue watch pages, plus
// the static videovue.net marketing site.
//
// Its job: forward video-watch traffic to the Bibix app and stream the
// response back, so that opening https://videovue.net/watch/<token> serves the
// real watch page (and its video stream) while keeping "videovue.net" in the
// address bar — no redirect. Every other path is served from ./site (the
// public marketing pages: home, features, FAQ, privacy, terms …).
//
// It holds NO database and NO state. It never starts a second copy of the Bibix
// app, so the Bibix in-memory SQLite database is never opened twice. This runs
// as its own tiny Node process (e.g. a cPanel "Node.js App" on videovue.net),
// completely outside Bibix.
//
// Everything the watch page needs is same-origin and relative:
//   GET  /watch/<share>                         → HTML (Bibix injects OG tags)
//   GET  /watch-assets/*                        → hls.min.js, install.html
//   GET  /api/videos/watch/<share>              → public metadata
//   GET  /api/videos/watch/<share>/thumb.jpg    → poster
//   POST /api/videos/watch/<share>/play-token   → play token (extension only)
//   GET  /api/videos/<id>/hls/*                 → m3u8, seg_*.ts, key
// so a plain pass-through carries the whole flow. The extension's
// chrome-extension:// Origin header is forwarded untouched — that is what Bibix
// checks before issuing a play token.
//
// Google AdSense: set ADSENSE_CLIENT=ca-pub-XXXXXXXXXXXXXXXX in the app's
// environment (or commit site/ads.txt with the "google.com, pub-…" line) and
// every site page gets the AdSense loader + verification meta tag injected
// into <head>, and /ads.txt is served. Ads are NEVER injected into
// watch pages (adult content) — only into the marketing pages under ./site.
// ─────────────────────────────────────────────────────────────────────────────

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const TARGET_HOST = process.env.VIDEOVUE_TARGET_HOST || 'bibix.ailabstech.com';
const TARGET_PORT = Number(process.env.VIDEOVUE_TARGET_PORT || 443);
const PORT = process.env.PORT || 3002;
const BIBIX_BASE = `https://${TARGET_HOST}`;

const SITE_DIR = path.join(__dirname, 'site');

// Google AdSense publisher id, e.g. "ca-pub-1234567890123456". Empty = off.
// Comes from the ADSENSE_CLIENT env var, or — so a plain git deploy can turn
// it on without touching the cPanel app settings — from the FIRST "pub-…" id
// in the committed site/ads.txt. Used only for the meta tag + loader script.
const ADSENSE_CLIENT = (process.env.ADSENSE_CLIENT || '').trim() || adsenseClientFromFile();
function adsenseClientFromFile() {
  try {
    const m = /\bgoogle\.com\s*,\s*(?:ca-)?(pub-\d{6,20})\s*,/i.exec(fs.readFileSync(path.join(SITE_DIR, 'ads.txt'), 'utf8'));
    return m ? 'ca-' + m[1] : '';
  } catch { return ''; }
}

// Only these path prefixes are proxied to Bibix. Anything else is served from
// ./site, so the domain never exposes Bibix/login.
const ALLOW = [/^\/watch(\/|$)/, /^\/watch-assets\//, /^\/api\/videos\//];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// ── Static site ──────────────────────────────────────────────────────────────

function adsenseHead() {
  if (!ADSENSE_CLIENT) return '';
  const c = ADSENSE_CLIENT.replace(/"/g, '');
  return `<meta name="google-adsense-account" content="${c}">\n` +
    `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(c)}" crossorigin="anonymous"></script>\n`;
}

function send(res, status, type, body, extra) {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), ...(extra || {}) });
  res.end(body);
}

function sendFile(res, method, file, status, reqPath) {
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  fs.readFile(file, (err, buf) => {
    if (err) return notFound(res, method, reqPath);
    let body = buf;
    let cache = 'public, max-age=86400';
    if (ext === '.html') {
      cache = 'no-cache';
      const inject = adsenseHead();
      if (inject) body = Buffer.from(buf.toString('utf8').replace('</head>', inject + '</head>'));
    }
    res.writeHead(status || 200, {
      'content-type': type,
      'content-length': body.length,
      'cache-control': cache,
      'x-content-type-options': 'nosniff',
    });
    res.end(method === 'HEAD' ? undefined : body);
  });
}

// 404 in the visitor's language when the path starts with a language folder
// that has its own 404.html (site/es/404.html), else the English one.
function notFound(res, method, reqPath) {
  const seg = (reqPath || '').split('/')[1] || '';
  const candidates = /^[a-z]{2}$/.test(seg)
    ? [path.join(SITE_DIR, seg, '404.html'), path.join(SITE_DIR, '404.html')]
    : [path.join(SITE_DIR, '404.html')];
  const tryNext = (i) => {
    if (i >= candidates.length) return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    fs.access(candidates[i], (err) => err ? tryNext(i + 1) : sendFile(res, method, candidates[i], 404));
  };
  tryNext(0);
}

function serveSite(req, res, pathOnly) {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    return send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed', { allow: 'GET, HEAD' });
  }

  let p;
  try { p = decodeURIComponent(pathOnly); } catch { return notFound(res, method); }
  if (p.includes('\0') || p.split('/').includes('..')) return notFound(res, method);

  // ads.txt: the committed site/ads.txt verbatim (it may list several
  // publishers); with no file, a single line generated from ADSENSE_CLIENT.
  if (p === '/ads.txt') {
    let body = '';
    try { body = fs.readFileSync(path.join(SITE_DIR, 'ads.txt'), 'utf8').replace(/\r\n?/g, '\n').trim(); } catch {}
    if (!body && ADSENSE_CLIENT) body = `google.com, ${ADSENSE_CLIENT.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0`;
    if (!body) return notFound(res, method);
    return send(res, 200, 'text/plain; charset=utf-8', body + '\n', { 'cache-control': 'public, max-age=86400' });
  }

  // Canonical clean URLs: /index.html → /, /es/index.html → /es/, /features.html → /features.
  if (/\/index\.html$/i.test(p)) return redirect(res, p.replace(/index\.html$/i, ''));
  if (/\.html$/i.test(p)) return redirect(res, p.replace(/\.html$/i, ''));

  const rel = p === '/' ? '' : p.slice(1);
  const file = path.resolve(SITE_DIR, rel);
  if (file !== SITE_DIR && !file.startsWith(SITE_DIR + path.sep)) return notFound(res, method, p);

  // Hidden files (e.g. .DS_Store) are never served.
  if (path.basename(file).startsWith('.')) return notFound(res, method, p);

  fs.stat(file, (err, st) => {
    // A language folder: /es → /es/ → site/es/index.html
    if (!err && st.isDirectory()) {
      if (!p.endsWith('/')) return redirect(res, p + '/');
      return sendFile(res, method, path.join(file, 'index.html'), 200, p);
    }
    if (p.length > 1 && p.endsWith('/')) return redirect(res, p.replace(/\/+$/, ''));
    if (!err && st.isFile()) return sendFile(res, method, file, 200, p);
    // /features → site/features.html, /es/features → site/es/features.html
    const html = file + '.html';
    fs.stat(html, (err2, st2) => {
      if (!err2 && st2.isFile()) return sendFile(res, method, html, 200, p);
      notFound(res, method, p);
    });
  });
}

function redirect(res, to) {
  res.writeHead(301, { location: to, 'cache-control': 'no-cache' });
  res.end();
}

// ── Proxy ────────────────────────────────────────────────────────────────────

// Hop-by-hop headers must not be forwarded (RFC 7230 §6.1); let Node manage the
// connection and framing on each side.
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
             'te', 'trailer', 'transfer-encoding', 'upgrade'];
const stripHop = (h) => { for (const k of HOP) delete h[k]; return h; };

const server = http.createServer((req, res) => {
  const pathOnly = (req.url || '/').split('?')[0];

  if (!ALLOW.some((re) => re.test(pathOnly))) {
    return serveSite(req, res, pathOnly);
  }

  const headers = stripHop({ ...req.headers });
  headers.host = TARGET_HOST;                       // route to the Bibix vhost
  headers['x-forwarded-host'] = req.headers.host || 'videovue.net';
  headers['x-forwarded-proto'] = 'https';
  // Keep the viewer's IP first in X-Forwarded-For (view log, banner country targeting).
  headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.socket && req.socket.remoteAddress].filter(Boolean).join(', ');
  // (Origin / Authorization / Range are passed through unchanged.)

  const up = https.request(
    { host: TARGET_HOST, port: TARGET_PORT, servername: TARGET_HOST,
      method: req.method, path: req.url, headers },
    (r) => {
      const h = stripHop({ ...r.headers });
      // If Bibix ever answers with a redirect to itself, keep the user on
      // videovue.net by making the Location relative.
      if (typeof h.location === 'string') {
        h.location = h.location.replace(/^https?:\/\/bibix\.ailabstech\.com/i, '');
      }
      res.writeHead(r.statusCode || 502, h);
      r.pipe(res);
    }
  );

  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('VideoVue proxy error: ' + e.message);
  });

  // Fail fast if Bibix is unreachable.
  up.setTimeout(30000, () => up.destroy(new Error('upstream timeout')));

  req.pipe(up);
});

server.listen(PORT, () => {
  console.log(`[videovue-proxy] listening on :${PORT} → ${BIBIX_BASE}; site from ${SITE_DIR}; adsense ${ADSENSE_CLIENT ? 'on' : 'off'}`);
});
