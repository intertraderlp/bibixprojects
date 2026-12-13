// Temp Mail — yopmail-style disposable inboxes on our own domain.
//
// How it works: the domain's mail server (cPanel/Exim on NameHero) has a
// catch-all that drops every <anything>@<domain> into ONE real mailbox. This
// service polls that mailbox over IMAP, parses each message, works out which
// alias it was sent to (Envelope-to / Delivered-To / To headers), stores it in
// SQLite (attachments on disk under data/tempmail/<id>/) and deletes it from
// the server. The page then shows an inbox per alias, like yopmail.
//
// Settings live in tempmail_settings (edited from the page by a super admin);
// env vars TEMPMAIL_* are used as fallbacks so a fresh install can be
// configured without the UI.

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/database');

const DATA_DIR = path.join(__dirname, '../../data/tempmail');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Every schema step is non-fatal: this is a side module and must never take
// the whole app down. In particular NO `DROP INDEX` here: the DB wrapper keeps
// prepared statements open for the process lifetime, and SQLite answers a DROP
// on a connection with active cursors with "database table is locked" (which
// crash-looped production on 2026-12-13).
function safeExec(sql) { try { db.exec(sql); } catch (e) { if (!/duplicate column/i.test(e.message)) console.warn('[tempmail] schema step skipped:', e.message); } }
safeExec(`CREATE TABLE IF NOT EXISTS tempmail_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
safeExec(`CREATE TABLE IF NOT EXISTS tempmail_messages (
  id TEXT PRIMARY KEY,
  folder TEXT,
  uidvalidity INTEGER,
  uid INTEGER,
  mailbox TEXT NOT NULL,
  to_addr TEXT,
  from_addr TEXT,
  from_name TEXT,
  subject TEXT,
  text TEXT,
  html TEXT,
  attachments TEXT,
  message_id TEXT,
  received_at DATETIME,
  read INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
safeExec('CREATE INDEX IF NOT EXISTS idx_tempmail_mailbox ON tempmail_messages(mailbox, received_at DESC)');
safeExec('ALTER TABLE tempmail_messages ADD COLUMN folder TEXT'); // installs older than the folder column
// Older installs also carry a UNIQUE(uidvalidity, uid) index; it is left in place
// (dropping it at boot is what crashed). Folder uidvalidities differ in practice,
// and INSERT OR IGNORE below tolerates the rare clash.
safeExec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tempmail_folder_uid ON tempmail_messages(folder, uidvalidity, uid)');

const getSetting = (k) => db.prepare('SELECT value FROM tempmail_settings WHERE key = ?').get(k)?.value ?? null;
const setSetting = (k, v) => db.prepare('INSERT INTO tempmail_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP').run(k, v == null ? null : String(v));

const DEFAULTS = {
  domain: process.env.TEMPMAIL_DOMAIN || 'videovue.net',
  imap_host: process.env.TEMPMAIL_IMAP_HOST || '',
  imap_port: process.env.TEMPMAIL_IMAP_PORT || '993',
  imap_secure: process.env.TEMPMAIL_IMAP_SECURE || '1',
  imap_user: process.env.TEMPMAIL_IMAP_USER || '',
  imap_pass: process.env.TEMPMAIL_IMAP_PASS || '',
  poll_seconds: process.env.TEMPMAIL_POLL_SECONDS || '30',
  retention_days: process.env.TEMPMAIL_RETENTION_DAYS || '7',
  delete_from_server: process.env.TEMPMAIL_DELETE_FROM_SERVER || '1',
};
const SETTING_KEYS = Object.keys(DEFAULTS);

function getConfig() {
  const cfg = {};
  for (const k of SETTING_KEYS) {
    const v = getSetting(k);
    cfg[k] = v == null || v === '' ? DEFAULTS[k] : v;
  }
  cfg.domain = String(cfg.domain || '').trim().toLowerCase();
  cfg.imap_port = parseInt(cfg.imap_port, 10) || 993;
  cfg.imap_secure = cfg.imap_secure === '1' || cfg.imap_secure === 'true';
  cfg.poll_seconds = Math.max(10, parseInt(cfg.poll_seconds, 10) || 30);
  cfg.retention_days = Math.max(0, parseInt(cfg.retention_days, 10) || 0);
  cfg.delete_from_server = cfg.delete_from_server === '1' || cfg.delete_from_server === 'true';
  cfg.configured = !!(cfg.imap_host && cfg.imap_user && cfg.imap_pass && cfg.domain);
  return cfg;
}

function saveConfig(patch) {
  for (const k of SETTING_KEYS) {
    if (!(k in patch)) continue;
    let v = patch[k];
    if (typeof v === 'boolean') v = v ? '1' : '0';
    if (k === 'imap_pass' && (v == null || v === '')) continue; // blank password = keep
    setSetting(k, v == null ? '' : String(v).trim());
  }
  restartPoller();
}

// ── Alias detection ──────────────────────────────────────────────────────────
function addrList(field) {
  if (!field) return [];
  const arr = Array.isArray(field) ? field : [field];
  const out = [];
  for (const f of arr) for (const a of (f.value || [])) if (a.address) out.push(a.address.toLowerCase());
  return out;
}
function pickMailbox(parsed, domain) {
  const suffix = '@' + domain;
  const headers = parsed.headers;
  const candidates = [];
  for (const h of ['envelope-to', 'delivered-to', 'x-original-to', 'x-envelope-to', 'x-delivered-to']) {
    const v = headers.get(h);
    if (!v) continue;
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) {
      const s = typeof item === 'string' ? item : (item?.text || JSON.stringify(item));
      for (const m of String(s).toLowerCase().matchAll(/[a-z0-9._%+\-]+@[a-z0-9.\-]+/g)) candidates.push(m[0]);
    }
  }
  candidates.push(...addrList(parsed.to), ...addrList(parsed.cc), ...addrList(parsed.bcc));
  const hit = candidates.find(a => a.endsWith(suffix));
  if (hit) return { mailbox: hit.slice(0, -suffix.length), to: hit };
  const first = candidates[0];
  return { mailbox: 'unknown', to: first || null };
}

// ── Poller ──────────────────────────────────────────────────────────────────
const state = { running: false, timer: null, lastPoll: null, lastError: null, lastCount: 0, polling: null };

async function pollOnce() {
  if (state.polling) return state.polling; // coalesce concurrent "check now" calls
  state.polling = (async () => {
    const cfg = getConfig();
    if (!cfg.configured) { state.lastError = 'Not configured'; return 0; }
    const { ImapFlow } = require('imapflow');
    const { simpleParser } = require('mailparser');
    const client = new ImapFlow({
      host: cfg.imap_host, port: cfg.imap_port, secure: cfg.imap_secure,
      auth: { user: cfg.imap_user, pass: cfg.imap_pass },
      logger: false, tls: { rejectUnauthorized: false },
    });
    // ImapFlow emits 'error' on connection trouble; with no listener Node
    // treats it as an uncaught exception and the whole app process dies.
    client.on('error', (e) => { state.lastError = e?.message || String(e); console.warn('[tempmail] imap error:', state.lastError); });
    let imported = 0;
    try {
      await client.connect();
      // Scan every selectable folder except Sent/Drafts/Trash, so mail that the
      // server's spam filter moved to Junk/spam still shows up (temp mail wants
      // everything). Each folder keeps its own uid watermark.
      const SKIP = /^(sent|drafts?|trash|deleted|archive)/i;
      let folders = [];
      try { folders = await client.list(); } catch { folders = [{ path: 'INBOX', name: 'INBOX', flags: new Set() }]; }
      folders = folders.filter(f => !(f.flags && f.flags.has('\\Noselect')) && !SKIP.test(f.name || f.path) && !/^\[Gmail\]/i.test(f.path));
      if (!folders.some(f => f.path === 'INBOX')) folders.unshift({ path: 'INBOX' });
      for (const f of folders) {
        const keyV = f.path === 'INBOX' ? 'last_uidvalidity' : `last_uidvalidity:${f.path}`;
        const keyU = f.path === 'INBOX' ? 'last_uid' : `last_uid:${f.path}`;
        let lock;
        try { lock = await client.getMailboxLock(f.path); } catch (e) { console.warn('[tempmail] cannot open folder', f.path, e.message); continue; }
        try {
          const uidvalidity = Number(client.mailbox.uidValidity || 0);
          const storedValidity = Number(getSetting(keyV) || 0);
          let lastUid = storedValidity === uidvalidity ? Number(getSetting(keyU) || 0) : 0;
          const uids = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
          const fresh = (uids || []).filter(u => u > lastUid).sort((a, b) => a - b);
          const done = [];
          for (const uid of fresh) {
            try {
              const msg = await client.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
              if (!msg || !msg.source) continue;
              const parsed = await simpleParser(msg.source);
              storeMessage(parsed, { uid, uidvalidity, internalDate: msg.internalDate, folder: f.path }, cfg);
              imported++;
              done.push(uid);
            } catch (e) {
              console.warn('[tempmail] failed to import uid', uid, 'in', f.path, e.message);
            }
            lastUid = Math.max(lastUid, uid);
          }
          if (done.length && cfg.delete_from_server) {
            try { await client.messageDelete(done, { uid: true }); } catch (e) { console.warn('[tempmail] delete failed:', e.message); }
          }
          setSetting(keyV, uidvalidity);
          setSetting(keyU, lastUid);
        } finally { lock.release(); }
      }
      state.lastError = null;
    } catch (e) {
      state.lastError = e.message || String(e);
      console.warn('[tempmail] poll error:', state.lastError);
    } finally {
      try { await client.logout(); } catch {}
      state.lastPoll = new Date().toISOString();
      state.lastCount = imported;
    }
    cleanup(cfg);
    return imported;
  })();
  try { return await state.polling; } finally { state.polling = null; }
}

function storeMessage(parsed, meta, cfg) {
  const id = uuidv4();
  const { mailbox, to } = pickMailbox(parsed, cfg.domain);
  const from = parsed.from?.value?.[0] || {};
  const atts = [];
  if (parsed.attachments?.length) {
    const dir = path.join(DATA_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    parsed.attachments.forEach((a, i) => {
      const safe = (a.filename || `attachment-${i + 1}`).replace(/[^\w.\-]+/g, '_').slice(0, 120);
      fs.writeFileSync(path.join(dir, `${i}`), a.content);
      atts.push({ index: i, filename: safe, contentType: a.contentType || 'application/octet-stream', size: a.size || a.content.length, cid: a.cid || null });
    });
  }
  let html = parsed.html || null;
  // Inline images referenced by cid: point them at our attachment endpoint.
  if (html && atts.length) {
    for (const a of atts) if (a.cid) html = html.split(`cid:${a.cid}`).join(`/api/tempmail/messages/${id}/attachments/${a.index}`);
  }
  const received = parsed.date || meta.internalDate || new Date();
  db.prepare(`INSERT OR IGNORE INTO tempmail_messages (id, folder, uidvalidity, uid, mailbox, to_addr, from_addr, from_name, subject, text, html, attachments, message_id, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, meta.folder || 'INBOX', meta.uidvalidity, meta.uid, mailbox, to, from.address || null, from.name || null,
    parsed.subject || '(no subject)', parsed.text || null, html, JSON.stringify(atts),
    parsed.messageId || null, new Date(received).toISOString());
}

function removeFiles(id) {
  try { fs.rmSync(path.join(DATA_DIR, id), { recursive: true, force: true }); } catch {}
}

function cleanup(cfg) {
  if (!cfg.retention_days) return;
  const cutoff = new Date(Date.now() - cfg.retention_days * 86400000).toISOString();
  const old = db.prepare('SELECT id FROM tempmail_messages WHERE received_at < ?').all(cutoff);
  if (!old.length) return;
  for (const r of old) removeFiles(r.id);
  db.prepare('DELETE FROM tempmail_messages WHERE received_at < ?').run(cutoff);
}

function restartPoller() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  const cfg = getConfig();
  if (!cfg.configured) { state.running = false; return; }
  state.running = true;
  state.timer = setInterval(() => { pollOnce().catch(() => {}); }, cfg.poll_seconds * 1000);
  if (state.timer.unref) state.timer.unref();
  setTimeout(() => pollOnce().catch(() => {}), 1500);
}

async function testConnection(overrides = {}) {
  const cfg = { ...getConfig(), ...overrides };
  if (overrides.imap_pass === '' || overrides.imap_pass == null) cfg.imap_pass = getConfig().imap_pass;
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: cfg.imap_host, port: parseInt(cfg.imap_port, 10) || 993,
    secure: cfg.imap_secure === true || cfg.imap_secure === '1' || cfg.imap_secure === 'true',
    auth: { user: cfg.imap_user, pass: cfg.imap_pass }, logger: false, tls: { rejectUnauthorized: false },
  });
  client.on('error', () => {});
  await client.connect();
  try {
    const box = await client.mailboxOpen('INBOX');
    return { ok: true, messagesOnServer: box.exists };
  } finally { try { await client.logout(); } catch {} }
}

function status() {
  const cfg = getConfig();
  const counts = db.prepare('SELECT COUNT(*) AS total, COUNT(DISTINCT mailbox) AS inboxes FROM tempmail_messages').get();
  return {
    configured: cfg.configured, domain: cfg.domain, running: state.running,
    poll_seconds: cfg.poll_seconds, retention_days: cfg.retention_days,
    last_poll: state.lastPoll, last_error: state.lastError, last_count: state.lastCount,
    polling: !!state.polling, total: counts.total, inboxes: counts.inboxes,
  };
}

module.exports = { getConfig, saveConfig, SETTING_KEYS, pollOnce, restartPoller, testConnection, status, removeFiles, DATA_DIR };
