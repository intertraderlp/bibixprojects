'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// videovue.net — standalone reverse proxy for the VideoVue watch pages.
//
// Its ONLY job: forward video-watch traffic to the Bibix app and stream the
// response back, so that opening https://videovue.net/watch/<token> serves the
// real watch page (and its video stream) while keeping "videovue.net" in the
// address bar — no redirect.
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
// ─────────────────────────────────────────────────────────────────────────────

const http = require('http');
const https = require('https');

const TARGET_HOST = process.env.VIDEOVUE_TARGET_HOST || 'bibix.ailabstech.com';
const TARGET_PORT = Number(process.env.VIDEOVUE_TARGET_PORT || 443);
const PORT = process.env.PORT || 3002;
const BIBIX_BASE = `https://${TARGET_HOST}`;

// Only these path prefixes are served from videovue.net. Anything else (e.g. a
// bare visit to videovue.net) gets a small self-contained landing page, so the
// domain stays focused on the video section and NEVER exposes Bibix/login.
const ALLOW = [/^\/watch(\/|$)/, /^\/watch-assets\//, /^\/api\/videos\//];

// Minimal landing for non-video paths. No link to Bibix — videovue.net only
// ever serves the specific /watch link someone was sent.
const LANDING = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>VideoVue</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20100%20100%22%20fill%3D%22none%22%20role%3D%22img%22%20aria-label%3D%22VideoVue%22%3E%0A%20%20%3Crect%20width%3D%22100%22%20height%3D%22100%22%20rx%3D%2224%22%20fill%3D%22%23FFFFFF%22%2F%3E%0A%20%20%3Cg%20transform%3D%22translate(13%2C13)%20scale(0.74)%22%3E%0A%20%20%20%20%3Cg%20stroke%3D%22%2315161A%22%20stroke-width%3D%2212%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%0A%20%20%20%20%20%20%3Cpath%20d%3D%22M34%209%20H9%20V34%22%2F%3E%0A%20%20%20%20%20%20%3Cpath%20d%3D%22M66%209%20H91%20V34%22%2F%3E%0A%20%20%20%20%20%20%3Cpath%20d%3D%22M9%2066%20V91%20H34%22%2F%3E%0A%20%20%20%20%20%20%3Cpath%20d%3D%22M91%2066%20V91%20H66%22%2F%3E%0A%20%20%20%20%3C%2Fg%3E%0A%20%20%20%20%3Cpath%20d%3D%22M37.5%2031%20L50%2069%22%20stroke%3D%22%23FB5A5A%22%20stroke-width%3D%2213.5%22%20stroke-linecap%3D%22round%22%2F%3E%0A%20%20%20%20%3Cpath%20d%3D%22M62.5%2031%20L50%2069%22%20stroke%3D%22%2315161A%22%20stroke-width%3D%2213.5%22%20stroke-linecap%3D%22round%22%2F%3E%0A%20%20%3C%2Fg%3E%0A%3C%2Fsvg%3E%0A">
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;
background:#0f1117;color:#e8eaf0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.c{text-align:center;padding:24px;max-width:440px}
h1{font-size:20px;margin:0 0 8px;font-weight:600}p{color:#8b91a3;line-height:1.5;margin:0}</style></head>
<body><div class="c"><svg style="height:46px;width:auto;display:block;margin:0 auto 18px" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 120" fill="none" role="img" aria-label="VideoVue">
  <g transform="translate(10,10)">
    <g stroke="#FFFFFF" stroke-width="11" stroke-linecap="round" stroke-linejoin="round">
      <path d="M34 9 H9 V34"/>
      <path d="M66 9 H91 V34"/>
      <path d="M9 66 V91 H34"/>
      <path d="M91 66 V91 H66"/>
    </g>
    <path d="M37.5 31 L50 69" stroke="#FB5A5A" stroke-width="12.5" stroke-linecap="round"/>
    <path d="M62.5 31 L50 69" stroke="#FFFFFF" stroke-width="12.5" stroke-linecap="round"/>
  </g>
  <text x="138" y="80" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif" font-size="70" font-weight="800" letter-spacing="-3" fill="#FFFFFF">videovue</text>
</svg>
<p>Open the specific video link you were sent. It plays right here, no account needed.</p></div></body></html>`;

// Hop-by-hop headers must not be forwarded (RFC 7230 §6.1); let Node manage the
// connection and framing on each side.
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
             'te', 'trailer', 'transfer-encoding', 'upgrade'];
const stripHop = (h) => { for (const k of HOP) delete h[k]; return h; };

const server = http.createServer((req, res) => {
  const pathOnly = (req.url || '/').split('?')[0];

  if (!ALLOW.some((re) => re.test(pathOnly))) {
    res.writeHead(pathOnly === '/' ? 200 : 404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    return res.end(LANDING);
  }

  const headers = stripHop({ ...req.headers });
  headers.host = TARGET_HOST;                       // route to the Bibix vhost
  headers['x-forwarded-host'] = req.headers.host || 'videovue.net';
  headers['x-forwarded-proto'] = 'https';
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
  console.log(`[videovue-proxy] listening on :${PORT} → ${BIBIX_BASE}`);
});
