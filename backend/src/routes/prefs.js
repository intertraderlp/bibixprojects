const express = require('express');
const db = require('../db/database');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

// Per-user UI preferences, stored server-side so they survive a browser cache
// clear and follow the user across devices. Only these keys are accepted, so the
// table can't be abused as arbitrary per-user storage.
const ALLOWED = new Set(['quick_links', 'world_clocks']);
const MAX_BYTES = 100 * 1024; // generous cap; a list of links/cities is tiny

function readPref(userId, key) {
  const row = db.prepare('SELECT value FROM user_prefs WHERE user_id = ? AND pref_key = ?').get(userId, key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

// All of the current user's prefs in one object: { quick_links: [...], world_clocks: [...] }.
router.get('/', authenticate, (req, res) => {
  const rows = db.prepare('SELECT pref_key, value FROM user_prefs WHERE user_id = ?').all(req.user.id);
  const out = {};
  for (const r of rows) { try { out[r.pref_key] = JSON.parse(r.value); } catch { out[r.pref_key] = null; } }
  res.json(out);
});

// One pref. Returns { value: <parsed JSON> | null } — null means "not set yet".
router.get('/:key', authenticate, (req, res) => {
  if (!ALLOWED.has(req.params.key)) return res.status(404).json({ error: 'Unknown preference' });
  res.json({ value: readPref(req.user.id, req.params.key) });
});

// Upsert one pref.
router.put('/:key', authenticate, (req, res) => {
  if (!ALLOWED.has(req.params.key)) return res.status(404).json({ error: 'Unknown preference' });
  const value = req.body ? req.body.value : undefined;
  if (value === undefined) return res.status(400).json({ error: 'value is required' });
  const json = JSON.stringify(value);
  if (json.length > MAX_BYTES) return res.status(413).json({ error: 'Preference too large' });
  db.prepare(
    `INSERT INTO user_prefs (user_id, pref_key, value, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id, pref_key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
  ).run(req.user.id, req.params.key, json);
  res.json({ success: true });
});

module.exports = router;
