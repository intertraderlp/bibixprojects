# videovue-proxy

A tiny, **stateless** reverse proxy that lets `videovue.net` serve the VideoVue
watch pages from the Bibix app — **keeping `videovue.net` in the address bar** —
without starting a second copy of Bibix and without touching its in-memory
database.

```
browser ──► https://videovue.net/watch/<token>  ──►  videovue-proxy  ──►  https://bibix.ailabstech.com
         (address bar stays videovue.net)          (no DB, no state)        (the one real Bibix app)
```

It only forwards these paths; any other path (including a bare visit to
`videovue.net`) gets a small self-contained VideoVue landing page and never
exposes Bibix:

- `/watch/*` — the watch page (Bibix injects the per-video Open Graph preview)
- `/watch-assets/*` — `hls.min.js`, `install.html`
- `/api/videos/*` — metadata, thumbnail, play-token, and the HLS stream

## Why a separate process is safe here

The Bibix app keeps its database **in memory inside one process**, so only one
copy may ever run. This proxy has **no database** — it just forwards HTTP — so
running it as its own process cannot corrupt anything.

## Deploy on NameHero (cPanel “Setup Node.js App”)

1. On the server, update the repo so this folder exists:
   ```
   cd ~/bibixprojects && git fetch origin main && git checkout main && git pull
   ```
2. cPanel → **Setup Node.js App** → **Create Application**:
   - **Node.js version:** 20
   - **Application mode:** Production
   - **Application root:** `bibixprojects/videovue-proxy`
   - **Application URL:** `videovue.net`
   - **Application startup file:** `server.js`
   - (No “Run NPM Install” needed — there are zero dependencies.)
3. Click **Create**, then **Start** (or **Restart**) the app.
4. Make sure `videovue.net` has a valid SSL certificate (cPanel → **SSL/TLS
   Status** → run AutoSSL for `videovue.net` if it isn't already covered).

### Optional environment variables
- `VIDEOVUE_TARGET_HOST` (default `bibix.ailabstech.com`) — the Bibix origin.
- `VIDEOVUE_TARGET_PORT` (default `443`).
- `PORT` — set automatically by Passenger/cPanel.

## Flip the links to videovue.net

Once the proxy is serving (see verification below), set the link domain on the
**Bibix** app so every share link and preview card uses the new domain:

```
cd ~/bibixprojects/backend && grep -q '^VIDEOVUE_PUBLIC_URL=' .env || echo 'VIDEOVUE_PUBLIC_URL=https://videovue.net' >> .env
```
then restart the Bibix app the usual way.

## Verify

```
# Should be 200 and the watch HTML (NOT a 301/302 to bibix):
curl -s -I https://videovue.net/watch/<any-real-share-token> | head -6

# Same app answering on the new domain:
curl -s https://videovue.net/api/videos/watch/<any-real-share-token> | head -c 200; echo
```
