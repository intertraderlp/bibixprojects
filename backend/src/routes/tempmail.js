// Temp Mail API — disposable inboxes on our domain (see services/tempmail.js).
// Admin-only: this is a personal tool, not a module for workspace users.
const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('../db/database');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');

// Temp Mail is opt-in (like VideoVue): admins/super_admins always pass; any
// other user needs the `tempmail` permission flag granted in User Management.
function requireAdmin(req, res, next) {
  const u = db.prepare('SELECT role, permissions FROM users WHERE id = ?').get(req.user.id);
  if (!u) return res.status(401).json({ error: 'Unauthorized' });
  if (u.role === 'admin' || u.role === 'super_admin') return next();
  let perms = {};
  try { perms = JSON.parse(u.permissions || '{}'); } catch {}
  if (perms.tempmail === true) return next();
  return res.status(403).json({ error: 'Temp Mail access required' });
}
const svc = require('../services/tempmail');

const router = express.Router();

const MAILBOX_RE = /^[a-z0-9._+\-]{1,64}$/;
const normMailbox = (s) => String(s || '').trim().toLowerCase().replace(/@.*$/, '');

function rowSummary(r) {
  return {
    id: r.id, mailbox: r.mailbox, to: r.to_addr, from: r.from_addr, from_name: r.from_name,
    subject: r.subject, preview: (r.text || '').replace(/\s+/g, ' ').trim().slice(0, 140),
    attachments: safeJson(r.attachments).length, received_at: r.received_at, read: !!r.read,
  };
}
function safeJson(s) { try { return JSON.parse(s || '[]'); } catch { return []; } }

// ── Status & settings ────────────────────────────────────────────────────────
router.get('/status', authenticate, requireAdmin, (req, res) => res.json(svc.status()));

router.get('/settings', authenticate, requireSuperAdmin, (req, res) => {
  const cfg = svc.getConfig();
  res.json({ ...cfg, imap_pass: undefined, has_password: !!cfg.imap_pass });
});

router.put('/settings', authenticate, requireSuperAdmin, (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const k of svc.SETTING_KEYS) if (k in body) patch[k] = body[k];
  if ('domain' in patch && !/^[a-z0-9.\-]+\.[a-z]{2,}$/i.test(String(patch.domain || '').trim())) return res.status(400).json({ error: 'Domain must look like videovue.net' });
  svc.saveConfig(patch);
  const cfg = svc.getConfig();
  res.json({ ...cfg, imap_pass: undefined, has_password: !!cfg.imap_pass });
});

router.post('/settings/test', authenticate, requireSuperAdmin, async (req, res) => {
  try { res.json(await svc.testConnection(req.body || {})); }
  catch (e) { res.status(400).json({ ok: false, error: e.message || String(e) }); }
});

// ── Polling ──────────────────────────────────────────────────────────────────
router.post('/check', authenticate, requireAdmin, async (req, res) => {
  const imported = await svc.pollOnce();
  res.json({ imported, ...svc.status() });
});

// ── Inboxes & messages ───────────────────────────────────────────────────────
router.get('/inboxes', authenticate, requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT mailbox, COUNT(*) AS count, SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread, MAX(received_at) AS last_at
    FROM tempmail_messages GROUP BY mailbox ORDER BY last_at DESC LIMIT 200`).all();
  res.json({ domain: svc.getConfig().domain, inboxes: rows });
});

router.get('/inbox/:mailbox', authenticate, requireAdmin, async (req, res) => {
  const mailbox = normMailbox(req.params.mailbox);
  if (!MAILBOX_RE.test(mailbox)) return res.status(400).json({ error: 'Invalid inbox name' });
  if (req.query.check === '1') { try { await svc.pollOnce(); } catch {} }
  const rows = db.prepare('SELECT * FROM tempmail_messages WHERE mailbox = ? ORDER BY received_at DESC LIMIT 500').all(mailbox);
  res.json({ mailbox, address: `${mailbox}@${svc.getConfig().domain}`, messages: rows.map(rowSummary), status: svc.status() });
});

router.delete('/inbox/:mailbox', authenticate, requireAdmin, (req, res) => {
  const mailbox = normMailbox(req.params.mailbox);
  const rows = db.prepare('SELECT id FROM tempmail_messages WHERE mailbox = ?').all(mailbox);
  for (const r of rows) svc.removeFiles(r.id);
  db.prepare('DELETE FROM tempmail_messages WHERE mailbox = ?').run(mailbox);
  res.json({ deleted: rows.length });
});

router.get('/messages/:id', authenticate, requireAdmin, (req, res) => {
  const r = db.prepare('SELECT * FROM tempmail_messages WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  if (!r.read) db.prepare('UPDATE tempmail_messages SET read = 1 WHERE id = ?').run(r.id);
  res.json({ ...rowSummary(r), read: true, text: r.text, html: r.html, attachments: safeJson(r.attachments), message_id: r.message_id });
});

router.delete('/messages/:id', authenticate, requireAdmin, (req, res) => {
  const r = db.prepare('SELECT id FROM tempmail_messages WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  svc.removeFiles(r.id);
  db.prepare('DELETE FROM tempmail_messages WHERE id = ?').run(r.id);
  res.json({ ok: true });
});

// Attachments (and cid: inline images) are loaded by <img>/<a> tags inside the
// sandboxed iframe, which cannot send the Authorization header, so these accept
// the JWT as ?token= too.
function authQueryOrHeader(req, res, next) {
  if (!req.headers.authorization && req.query.token) req.headers.authorization = `Bearer ${req.query.token}`;
  return authenticate(req, res, next);
}
router.get('/messages/:id/attachments/:idx', authQueryOrHeader, requireAdmin, (req, res) => {
  const r = db.prepare('SELECT attachments FROM tempmail_messages WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).end();
  const atts = safeJson(r.attachments);
  const idx = parseInt(req.params.idx, 10);
  const a = atts.find(x => x.index === idx);
  const file = path.join(svc.DATA_DIR, req.params.id, String(idx));
  if (!a || !fs.existsSync(file)) return res.status(404).end();
  res.setHeader('Content-Type', a.contentType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${a.filename}"`);
  res.sendFile(file);
});

router.boot = () => svc.restartPoller();

module.exports = router;
