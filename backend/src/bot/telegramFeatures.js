// ─────────────────────────────────────────────────────────────────────────────
// BibixBot — extra feature modules: Instagram batches, Invoices, Task browse/edit
//
// This module is loaded by bot/telegram.js and plugs into its existing
// session/keyboard machinery. It runs IN-PROCESS with direct DB access and
// resolves the acting user from the telegram_links row (chat_id → user_id),
// exactly like the built-in /task flow — so every user only ever touches their
// own data, scoped by the same canAccessBoard / created_by rules the REST
// routes use.
//
// Integration points (see bot/telegram.js):
//   • initCommands(bot, ctx)                  — registers /ig, /invoices, /tasks
//   • handleMessage(bot, msg, ctx, s, link)   — consumes free-text wizard steps
//   • handleCallback(bot, q, ctx, s, link)    — consumes inline-keyboard taps
//   • menu buttons menu:ig / menu:invoices / menu:tasks route into here
//
// ctx bundles shared helpers from telegram.js so we don't duplicate them:
//   db, uuidv4, getSession, clearSession, getWorkspacesForUser,
//   getBoardsForWorkspace, getGroupsForBoard, getColumnsForBoard,
//   setColumnValue, notifyBoardUpdated, getUserTimezone, sendColumnMenu
// ─────────────────────────────────────────────────────────────────────────────

// All feature messages are sent WITHOUT parse_mode: user data (invoice numbers,
// task names, URLs, client names) can contain _ * ` [ which would break legacy
// Markdown and make Telegram reject the message. Plain text never 400s.

const BACK = (cb) => [{ text: '⬅️ Back', callback_data: cb }];
const MENU = () => [{ text: '🏠 Menu', callback_data: 'menu:back' }];

// Render helper: edit the current message when msgId is given (callback),
// otherwise send a fresh one (command).
function render(bot, chatId, msgId, text, keyboard) {
  const opts = keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
  if (msgId) {
    return bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...opts })
      .catch(() => bot.sendMessage(chatId, text, opts));
  }
  return bot.sendMessage(chatId, text, opts);
}

function money(n, cur) {
  const v = Number(n || 0);
  return `${cur || ''} ${v.toFixed(2)}`.trim();
}

// ═════════════════════════════════════════════════════════════════════════════
// INSTAGRAM BATCHES
// ═════════════════════════════════════════════════════════════════════════════

function igAccounts(ctx, userId) {
  const { db } = ctx;
  const row = db.prepare('SELECT instagram_accounts FROM users WHERE id = ?').get(userId);
  let scanned = [];
  if (row && row.instagram_accounts) {
    try { scanned = JSON.parse(row.instagram_accounts) || []; } catch (_) {}
  }
  const seen = db.prepare(`
    SELECT DISTINCT my_profile FROM instagram_actions
      WHERE user_id = ? AND my_profile IS NOT NULL AND my_profile != ''
    UNION SELECT DISTINCT my_profile FROM instagram_follower_snapshots
      WHERE user_id = ? AND my_profile IS NOT NULL AND my_profile != ''
    UNION SELECT DISTINCT as_account FROM instagram_action_campaigns
      WHERE user_id = ? AND as_account IS NOT NULL AND as_account != ''
  `).all(userId, userId, userId).map(r => r.my_profile || r.as_account).filter(Boolean);
  return [...new Set([...scanned, ...seen])].sort();
}

function igHome(bot, chatId, msgId) {
  return render(bot, chatId, msgId,
    '📸 Instagram Batches\n\nCreate a batch of like/reply actions for the extension to run, or review your recent batches.',
    [
      [{ text: '➕ New batch', callback_data: 'ig:new' }],
      [{ text: '📋 Recent batches', callback_data: 'ig:list' }],
      MENU(),
    ]);
}

function igPickAccount(bot, chatId, msgId, ctx, link) {
  const accts = igAccounts(ctx, link.user_id);
  if (!accts.length) {
    return render(bot, chatId, msgId,
      '📸 No Instagram accounts found.\n\nAdd an account in the app (Instagram section) first, then come back.',
      [BACK('menu:ig')]);
  }
  const rows = accts.map(a => [{ text: `@${a}`, callback_data: `igacc:${a}` }]);
  rows.push(BACK('menu:ig'));
  return render(bot, chatId, msgId, '📸 New batch — which account should act?', rows);
}

function igBuilder(bot, chatId, msgId, session) {
  const b = session.ig;
  const lines = [`📸 Batch as @${b.account}`, ''];
  if (!b.items.length) {
    lines.push('No posts yet. Add up to 6.');
  } else {
    b.items.forEach((it, i) => {
      const act = it.action_type === 'reply'
        ? `💬 reply (${it.reply_source})`
        : '❤️ like';
      lines.push(`${i + 1}. ${act} ×${it.count}\n   ${it.post_url}`);
    });
  }
  const rows = [];
  if (b.items.length < 6) rows.push([{ text: '➕ Add post', callback_data: 'ig:add' }]);
  if (b.items.length > 0) rows.push([{ text: `✅ Send batch (${b.items.length})`, callback_data: 'ig:send' }]);
  rows.push([{ text: '🗑 Discard', callback_data: 'ig:discard' }]);
  return render(bot, chatId, msgId, lines.join('\n'), rows);
}

const igCountKeyboard = (backCb) => ([
  [1, 2, 3].map(n => ({ text: String(n), callback_data: `igcount:${n}` })),
  [5, 10, 20].map(n => ({ text: String(n), callback_data: `igcount:${n}` })),
  [{ text: '✏️ Custom', callback_data: 'igcount:custom' }],
  BACK(backCb),
]);

function igCreateAndSend(bot, chatId, msgId, ctx, session, link) {
  const { db, uuidv4 } = ctx;
  const b = session.ig;
  if (!b || !b.items.length) { igHome(bot, chatId, msgId); return; }
  const cid = uuidv4();
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const name = `@${b.account} ${stamp} — Telegram`;
  db.prepare(`
    INSERT INTO instagram_action_campaigns
      (id, user_id, name, as_account, status, total_requested, concurrency, start_at)
    VALUES (?, ?, ?, ?, 'draft', 0, 6, NULL)
  `).run(cid, link.user_id, name, b.account);
  const insertItem = db.prepare(`
    INSERT INTO instagram_action_queue
      (id, campaign_id, user_id, as_account, post_url, action_type, count_requested, reply_source, reply_texts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let total = 0;
  for (const it of b.items) {
    total += it.count;
    insertItem.run(
      uuidv4(), cid, link.user_id, b.account, it.post_url,
      it.action_type, it.count,
      it.action_type === 'reply' ? (it.reply_source || 'default') : null,
      it.action_type === 'reply' && Array.isArray(it.reply_texts) ? JSON.stringify(it.reply_texts) : null
    );
  }
  db.prepare('UPDATE instagram_action_campaigns SET total_requested = ? WHERE id = ?').run(total, cid);
  // Send = flip draft → pending so the extension picks it up.
  db.prepare("UPDATE instagram_action_campaigns SET status = 'pending' WHERE id = ?").run(cid);
  session.ig = null;
  render(bot, chatId, msgId,
    `✅ Batch sent!\n\n@${b.account} · ${b.items.length} post(s) · ${total} action(s) queued.\n\nThe browser extension will run it on its next poll.`,
    [[{ text: '➕ Another batch', callback_data: 'ig:new' }], MENU()]);
}

function igList(bot, chatId, msgId, ctx, link) {
  const { db } = ctx;
  const rows = db.prepare(`
    SELECT c.*,
           (SELECT COUNT(*) FROM instagram_action_queue q WHERE q.campaign_id = c.id) AS items_count
    FROM instagram_action_campaigns c
    WHERE c.user_id = ?
    ORDER BY c.created_at DESC LIMIT 12
  `).all(link.user_id);
  if (!rows.length) {
    return render(bot, chatId, msgId, '📋 No batches yet.', [[{ text: '➕ New batch', callback_data: 'ig:new' }], BACK('menu:ig')]);
  }
  const statusIcon = { draft: '📝', pending: '⏳', running: '▶️', completed: '✅', cancelled: '🚫', paused: '⏸' };
  const kb = rows.map(r => [{
    text: `${statusIcon[r.status] || '•'} ${r.name || r.id.slice(0, 8)} (${r.items_count})`,
    callback_data: `igc:${r.id}`,
  }]);
  kb.push(BACK('menu:ig'));
  return render(bot, chatId, msgId, '📋 Recent batches:', kb);
}

function igView(bot, chatId, msgId, ctx, link, cid) {
  const { db } = ctx;
  const c = db.prepare('SELECT * FROM instagram_action_campaigns WHERE id = ? AND user_id = ?').get(cid, link.user_id);
  if (!c) return render(bot, chatId, msgId, 'Batch not found.', [BACK('ig:list')]);
  const items = db.prepare('SELECT * FROM instagram_action_queue WHERE campaign_id = ? ORDER BY created_at').all(cid);
  const lines = [
    `📸 ${c.name || c.id.slice(0, 8)}`,
    `Account: @${c.as_account || '?'}`,
    `Status: ${c.status}`,
    `Progress: ${c.total_completed || 0}/${c.total_requested || 0}`,
    '',
  ];
  items.forEach((it, i) => {
    const act = it.action_type === 'reply' ? `💬 reply (${it.reply_source})` : '❤️ like';
    lines.push(`${i + 1}. ${act} ×${it.count_requested} — ${it.status}\n   ${it.post_url}`);
  });
  const kb = [[{ text: '🔁 Duplicate', callback_data: `igdup:${cid}` }]];
  if (c.status === 'draft') kb.push([{ text: '✅ Send', callback_data: `igsend:${cid}` }]);
  if (c.status === 'pending' || c.status === 'running') kb.push([{ text: '🚫 Cancel', callback_data: `igcancel:${cid}` }]);
  kb.push([{ text: '🗑 Delete', callback_data: `igdel:${cid}` }]);
  kb.push(BACK('ig:list'));
  return render(bot, chatId, msgId, lines.join('\n'), kb);
}

// ═════════════════════════════════════════════════════════════════════════════
// INVOICES
// ═════════════════════════════════════════════════════════════════════════════

const INV_STATUSES = ['draft', 'sent', 'paid', 'overdue', 'cancelled'];

function calcTotals(items, taxRate, discount) {
  const subtotal = items.reduce((s, it) => s + (Number(it.quantity) * Number(it.unit_price)), 0);
  const discounted = subtotal - (Number(discount) || 0);
  const tax_amount = discounted * ((Number(taxRate) || 0) / 100);
  return { subtotal, tax_amount, total: discounted + tax_amount };
}

function recalcInvoice(ctx, id) {
  const { db } = ctx;
  const inv = db.prepare('SELECT tax_rate, discount FROM invoices WHERE id = ?').get(id);
  if (!inv) return;
  const items = db.prepare('SELECT quantity, unit_price FROM invoice_items WHERE invoice_id = ?').all(id);
  const { subtotal, tax_amount, total } = calcTotals(items, inv.tax_rate, inv.discount);
  db.prepare('UPDATE invoices SET subtotal = ?, tax_amount = ?, total = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(subtotal, tax_amount, total, id);
}

function invHome(bot, chatId, msgId) {
  return render(bot, chatId, msgId, '🧾 Invoices', [
    [{ text: '📋 My invoices', callback_data: 'inv:list' }],
    [{ text: '➕ New invoice', callback_data: 'inv:new' }],
    MENU(),
  ]);
}

function invList(bot, chatId, msgId, ctx, link) {
  const { db } = ctx;
  const rows = db.prepare(`
    SELECT i.*, cl.name AS client_name
    FROM invoices i
    LEFT JOIN invoice_clients cl ON cl.id = i.client_id
    WHERE i.created_by = ?
    ORDER BY i.created_at DESC LIMIT 15
  `).all(link.user_id);
  if (!rows.length) {
    return render(bot, chatId, msgId, '🧾 No invoices yet.', [[{ text: '➕ New invoice', callback_data: 'inv:new' }], BACK('menu:invoices')]);
  }
  const icon = { draft: '📝', sent: '📤', paid: '✅', overdue: '⚠️', cancelled: '🚫' };
  const kb = rows.map(r => [{
    text: `${icon[r.status] || '•'} ${r.invoice_number} · ${r.client_name || '—'} · ${money(r.total, r.currency)}`,
    callback_data: `invv:${r.id}`,
  }]);
  kb.push(BACK('menu:invoices'));
  return render(bot, chatId, msgId, '📋 Your invoices:', kb);
}

function invView(bot, chatId, msgId, ctx, link, id) {
  const { db } = ctx;
  const inv = db.prepare(`
    SELECT i.*, c.name AS company_name, cl.name AS client_name
    FROM invoices i
    LEFT JOIN invoice_my_companies c ON c.id = i.my_company_id
    LEFT JOIN invoice_clients cl ON cl.id = i.client_id
    WHERE i.id = ? AND i.created_by = ?
  `).get(id, link.user_id);
  if (!inv) return render(bot, chatId, msgId, 'Invoice not found.', [BACK('inv:list')]);
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY position').all(id);
  const lines = [
    `🧾 ${inv.invoice_number}  [${inv.status}]`,
    `From: ${inv.company_name || '—'}`,
    `To:   ${inv.client_name || '—'}`,
    `Issue: ${inv.issue_date || '—'}${inv.due_date ? `   Due: ${inv.due_date}` : ''}`,
    '',
  ];
  items.forEach((it) => lines.push(`• ${it.description} — ${it.quantity} × ${money(it.unit_price, inv.currency)} = ${money(it.amount, inv.currency)}`));
  if (!items.length) lines.push('(no line items)');
  lines.push('');
  lines.push(`Subtotal: ${money(inv.subtotal, inv.currency)}`);
  if (inv.discount) lines.push(`Discount: -${money(inv.discount, inv.currency)}`);
  if (inv.tax_rate) lines.push(`Tax (${inv.tax_rate}%): ${money(inv.tax_amount, inv.currency)}`);
  lines.push(`TOTAL: ${money(inv.total, inv.currency)}`);
  const kb = [
    [{ text: '📊 Status', callback_data: `invst:${id}` }, { text: '✏️ Edit fields', callback_data: `inved:${id}` }],
    [{ text: '🧮 Line items', callback_data: `invitems:${id}` }],
    [{ text: '🔁 Duplicate', callback_data: `invdup:${id}` }, { text: '🗑 Delete', callback_data: `invdel:${id}` }],
    BACK('inv:list'),
  ];
  return render(bot, chatId, msgId, lines.join('\n'), kb);
}

function invStatusMenu(bot, chatId, msgId, id) {
  const kb = INV_STATUSES.map(s => [{ text: s, callback_data: `invsetst:${id}:${s}` }]);
  kb.push(BACK(`invv:${id}`));
  return render(bot, chatId, msgId, '📊 Set status:', kb);
}

function invEditMenu(bot, chatId, msgId, id) {
  return render(bot, chatId, msgId, '✏️ Edit which field?', [
    [{ text: 'Number', callback_data: `invedf:${id}:invoice_number` }, { text: 'Currency', callback_data: `invedf:${id}:currency` }],
    [{ text: 'Issue date', callback_data: `invedf:${id}:issue_date` }, { text: 'Due date', callback_data: `invedf:${id}:due_date` }],
    [{ text: 'Client', callback_data: `invedf:${id}:client_id` }, { text: 'Company', callback_data: `invedf:${id}:my_company_id` }],
    [{ text: 'Tax %', callback_data: `invedf:${id}:tax_rate` }, { text: 'Discount', callback_data: `invedf:${id}:discount` }],
    [{ text: 'Notes', callback_data: `invedf:${id}:notes` }],
    BACK(`invv:${id}`),
  ]);
}

function invItemsMenu(bot, chatId, msgId, ctx, link, id) {
  const { db } = ctx;
  const inv = db.prepare('SELECT currency FROM invoices WHERE id = ? AND created_by = ?').get(id, link.user_id);
  if (!inv) return render(bot, chatId, msgId, 'Invoice not found.', [BACK('inv:list')]);
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY position').all(id);
  const kb = items.map(it => [{
    text: `❌ ${it.description} (${money(it.amount, inv.currency)})`,
    callback_data: `invdelitem:${id}:${it.id}`,
  }]);
  kb.push([{ text: '➕ Add line item', callback_data: `invadditem:${id}` }]);
  kb.push(BACK(`invv:${id}`));
  const txt = items.length ? '🧮 Line items — tap to remove:' : '🧮 No line items yet.';
  return render(bot, chatId, msgId, txt, kb);
}

// ── Invoice full-create wizard ───────────────────────────────────────────────
function invNewStart(bot, chatId, msgId, ctx, session, link) {
  session.invNew = { items: [], currency: 'USD', tax_rate: 0, discount: 0 };
  invNewPickCompany(bot, chatId, msgId, ctx, link);
}

function invNewPickCompany(bot, chatId, msgId, ctx, link) {
  const { db } = ctx;
  const role = db.prepare('SELECT role FROM users WHERE id = ?').get(link.user_id) || {};
  const companies = role.role === 'super_admin'
    ? db.prepare('SELECT id, name FROM invoice_my_companies ORDER BY name').all()
    : db.prepare('SELECT id, name FROM invoice_my_companies WHERE created_by = ? ORDER BY name').all(link.user_id);
  const kb = companies.map(c => [{ text: `🏢 ${c.name}`, callback_data: `invnco:${c.id}` }]);
  kb.push([{ text: '➕ New company', callback_data: 'invnco:new' }]);
  kb.push(BACK('menu:invoices'));
  return render(bot, chatId, msgId, '🧾 New invoice — pick the issuer (your company):', kb);
}

function invNewPickClient(bot, chatId, msgId, ctx, link) {
  const { db } = ctx;
  const role = db.prepare('SELECT role FROM users WHERE id = ?').get(link.user_id) || {};
  const clients = role.role === 'super_admin'
    ? db.prepare('SELECT id, name FROM invoice_clients ORDER BY name').all()
    : db.prepare('SELECT id, name FROM invoice_clients WHERE created_by = ? ORDER BY name').all(link.user_id);
  const kb = clients.map(c => [{ text: `👤 ${c.name}`, callback_data: `invncl:${c.id}` }]);
  kb.push([{ text: '➕ New client', callback_data: 'invncl:new' }]);
  kb.push(BACK('menu:invoices'));
  return render(bot, chatId, msgId, '🧾 Who is the invoice for (client)?', kb);
}

function invNewBuilder(bot, chatId, msgId, session) {
  const n = session.invNew;
  const lines = ['🧾 New invoice', `Number: ${n.invoice_number || '(not set)'}`];
  if (n.items.length) {
    lines.push('', 'Items:');
    n.items.forEach((it, i) => lines.push(`${i + 1}. ${it.description} — ${it.quantity} × ${it.unit_price}`));
    const { subtotal, tax_amount, total } = calcTotals(n.items, n.tax_rate, n.discount);
    lines.push('', `Subtotal: ${money(subtotal, n.currency)}`);
    if (n.discount) lines.push(`Discount: -${money(n.discount, n.currency)}`);
    if (n.tax_rate) lines.push(`Tax (${n.tax_rate}%): ${money(tax_amount, n.currency)}`);
    lines.push(`Total: ${money(total, n.currency)}`);
  } else {
    lines.push('', 'No line items yet.');
  }
  const kb = [[{ text: '➕ Add line item', callback_data: 'invn:add' }]];
  kb.push([{ text: '⚙️ Tax / discount', callback_data: 'invn:taxdisc' }]);
  if (n.items.length) kb.push([{ text: '✅ Create invoice', callback_data: 'invn:create' }]);
  kb.push([{ text: '❌ Cancel', callback_data: 'menu:invoices' }]);
  return render(bot, chatId, msgId, lines.join('\n'), kb);
}

const invQtyKeyboard = () => ([
  [1, 2, 3, 5].map(n => ({ text: String(n), callback_data: `invnqty:${n}` })),
  [{ text: '✏️ Custom', callback_data: 'invnqty:custom' }],
]);

function invCreateFinal(bot, chatId, msgId, ctx, session, link) {
  const { db, uuidv4 } = ctx;
  const n = session.invNew;
  const { subtotal, tax_amount, total } = calcTotals(n.items, n.tax_rate, n.discount);
  const id = uuidv4();
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO invoices
    (id, invoice_number, my_company_id, client_id, issue_date, due_date, status, currency, notes,
     tax_rate, discount, subtotal, tax_amount, total, template_id, created_by)
    VALUES (?, ?, ?, ?, ?, NULL, 'draft', ?, NULL, ?, ?, ?, ?, ?, 1, ?)`)
    .run(id, n.invoice_number, n.my_company_id, n.client_id, today, n.currency,
         n.tax_rate || 0, n.discount || 0, subtotal, tax_amount, total, link.user_id);
  const ins = db.prepare(`INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, amount, position)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  n.items.forEach((it, idx) => ins.run(uuidv4(), id, it.description, it.quantity, it.unit_price, it.quantity * it.unit_price, idx));
  session.invNew = null;
  render(bot, chatId, msgId, `✅ Invoice ${n.invoice_number} created (draft).`, [
    [{ text: '👁 Open invoice', callback_data: `invv:${id}` }],
    MENU(),
  ]);
}

// ═════════════════════════════════════════════════════════════════════════════
// TASKS — browse & edit
// ═════════════════════════════════════════════════════════════════════════════

function taskPickWorkspace(bot, chatId, msgId, ctx, link) {
  const wss = ctx.getWorkspacesForUser(link.user_id);
  if (!wss.length) return render(bot, chatId, msgId, "You don't have any workspaces yet.", [MENU()]);
  if (wss.length === 1) return taskPickBoard(bot, chatId, msgId, ctx, link, wss[0].id);
  const kb = wss.map(w => [{ text: `🏢 ${w.name}`, callback_data: `twrk:${w.id}` }]);
  kb.push(MENU());
  return render(bot, chatId, msgId, '✏️ My Tasks — pick a workspace:', kb);
}

function taskPickBoard(bot, chatId, msgId, ctx, link, wsId) {
  const boards = ctx.getBoardsForWorkspace(link.user_id, wsId);
  if (!boards.length) return render(bot, chatId, msgId, 'No boards in this workspace.', [MENU()]);
  const kb = boards.map(b => [{ text: `${b.icon || '📋'} ${b.name}`, callback_data: `tbrd:${b.id}` }]);
  kb.push(MENU());
  return render(bot, chatId, msgId, '📋 Pick a board:', kb);
}

function taskList(bot, chatId, msgId, ctx, link, boardId) {
  const { db } = ctx;
  const board = db.prepare('SELECT id, name, icon FROM boards WHERE id = ?').get(boardId);
  const items = db.prepare(`
    SELECT i.id, i.name, g.name AS group_name
    FROM items i JOIN groups g ON g.id = i.group_id
    WHERE i.board_id = ? AND (i.parent_item_id IS NULL OR i.parent_item_id = '')
    ORDER BY g.position, i.position LIMIT 40
  `).all(boardId);
  if (!items.length) return render(bot, chatId, msgId, 'No tasks on this board yet.', [BACK('menu:tasks')]);
  const kb = items.map(it => [{ text: `• ${it.name}`.slice(0, 60), callback_data: `titem:${it.id}` }]);
  kb.push(BACK('menu:tasks'));
  const note = items.length >= 40 ? '\n(showing first 40)' : '';
  return render(bot, chatId, msgId, `${board ? (board.icon || '📋') + ' ' + board.name : 'Tasks'} — tap a task:${note}`, kb);
}

function taskView(bot, chatId, msgId, ctx, link, itemId) {
  const { db } = ctx;
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item || !ctx.canAccessBoard(item.board_id, link.user_id)) {
    return render(bot, chatId, msgId, 'Task not found.', [BACK('menu:tasks')]);
  }
  const cols = db.prepare(`
    SELECT bc.name, bc.type, iv.value
    FROM board_columns bc
    LEFT JOIN item_values iv ON iv.column_id = bc.id AND iv.item_id = ?
    WHERE bc.board_id = ? AND bc.type NOT IN ('attachments','timeline')
    ORDER BY bc.position
  `).all(itemId, item.board_id);
  const lines = [`📋 ${item.name}`, ''];
  const filled = cols.filter(c => c.value !== null && c.value !== undefined && c.value !== '');
  if (filled.length) filled.forEach(c => lines.push(`${c.name}: ${c.value}`));
  else lines.push('(no field values set)');
  const kb = [
    [{ text: '✏️ Edit fields', callback_data: `tedit:${itemId}` }, { text: '✏️ Rename', callback_data: `tren:${itemId}` }],
    [{ text: '🗑 Delete', callback_data: `tdel:${itemId}` }],
    [{ text: '⬅️ Back to tasks', callback_data: `tbrd:${item.board_id}` }],
  ];
  return render(bot, chatId, msgId, lines.join('\n'), kb);
}

// Load an existing task into the shared column-fill machinery for editing.
function taskEditFields(bot, chatId, msgId, ctx, link, session, itemId) {
  const { db } = ctx;
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item || !ctx.canAccessBoard(item.board_id, link.user_id)) {
    return render(bot, chatId, msgId, 'Task not found.', [BACK('menu:tasks')]);
  }
  const board = db.prepare('SELECT name, icon FROM boards WHERE id = ?').get(item.board_id);
  const group = db.prepare('SELECT name FROM groups WHERE id = ?').get(item.group_id);
  const columns = ctx.getColumnsForBoard(item.board_id);
  const filled = new Set(
    db.prepare(`SELECT column_id FROM item_values WHERE item_id = ? AND value IS NOT NULL AND value != ''`)
      .all(itemId).map(r => r.column_id)
  );
  Object.assign(session, {
    step: 'fill_columns',
    pendingTask: item.name,
    boardId: item.board_id,
    boardName: `${board ? (board.icon || '') + ' ' + board.name : ''}`.trim(),
    groupName: group ? group.name : '',
    itemId,
    columns,
    filled,
  });
  ctx.sendColumnMenu(bot, chatId, session, msgId);
}

// ═════════════════════════════════════════════════════════════════════════════
// CALENDAR (read-only — upcoming Bibix meetings)
// ═════════════════════════════════════════════════════════════════════════════

function fmtWhen(iso, tz) {
  try {
    return new Date(iso).toLocaleString('en-US', { timeZone: tz || 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch (_) { return iso; }
}

function calHome(bot, chatId, msgId, ctx, link) {
  const nowIso = new Date().toISOString();
  let rows = [];
  try {
    rows = ctx.db.prepare(
      'SELECT title, start, location FROM meetings WHERE user_id = ? AND end >= ? ORDER BY start LIMIT 10'
    ).all(link.user_id, nowIso);
  } catch (_) { /* meetings table not present yet */ }
  if (!rows.length) {
    return render(bot, chatId, msgId, '🗓️ No upcoming meetings.\n\n(Meetings you create in Bibix show here. Google/Microsoft calendars are viewable in the app.)', [MENU()]);
  }
  const tz = ctx.getUserTimezone ? ctx.getUserTimezone(link.user_id) : 'UTC';
  const lines = ['🗓️ Upcoming meetings', ''];
  rows.forEach(m => lines.push(`• ${m.title}\n   ${fmtWhen(m.start, tz)}${m.location ? ' · ' + m.location : ''}`));
  return render(bot, chatId, msgId, lines.join('\n'), [MENU()]);
}

// ═════════════════════════════════════════════════════════════════════════════
// CRM (your own contacts: list, view, add)
// ═════════════════════════════════════════════════════════════════════════════

function safeJson(s) { try { return JSON.parse(s) || {}; } catch (_) { return {}; } }
function crmName(d) {
  return d.name || d.full_name || [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || d.email || d.phone || '';
}

function crmHome(bot, chatId, msgId) {
  return render(bot, chatId, msgId, '👥 CRM — your contacts', [
    [{ text: '📇 Recent contacts', callback_data: 'crm:list' }],
    [{ text: '➕ Add contact', callback_data: 'crm:add' }],
    MENU(),
  ]);
}

function crmList(bot, chatId, msgId, ctx, link) {
  const rows = ctx.db.prepare(
    'SELECT id, contact_num, contact_data FROM crm_contacts WHERE created_by = ? ORDER BY created_at DESC LIMIT 10'
  ).all(link.user_id);
  if (!rows.length) return render(bot, chatId, msgId, '📇 No contacts yet.', [[{ text: '➕ Add contact', callback_data: 'crm:add' }], BACK('crm:home')]);
  const kb = rows.map(r => {
    const d = safeJson(r.contact_data);
    const label = crmName(d) || ('Contact #' + (r.contact_num || ''));
    return [{ text: ('👤 ' + label).slice(0, 60), callback_data: `crmv:${r.id}` }];
  });
  kb.push(BACK('crm:home'));
  return render(bot, chatId, msgId, '📇 Your recent contacts:', kb);
}

function crmView(bot, chatId, msgId, ctx, link, id) {
  const r = ctx.db.prepare('SELECT * FROM crm_contacts WHERE id = ? AND created_by = ?').get(id, link.user_id);
  if (!r) return render(bot, chatId, msgId, 'Contact not found.', [BACK('crm:list')]);
  const d = safeJson(r.contact_data);
  const lines = [`👤 ${crmName(d) || 'Contact #' + (r.contact_num || '')}`, ''];
  const entries = Object.entries(d).filter(([, v]) => v !== null && v !== '' && typeof v !== 'object');
  if (entries.length) entries.forEach(([k, v]) => lines.push(`${k}: ${v}`));
  else lines.push('(no details)');
  return render(bot, chatId, msgId, lines.join('\n'), [BACK('crm:list')]);
}

function crmAddStart(bot, chatId, msgId, ctx) {
  const s = ctx.getSession(chatId);
  s.crmNew = {};
  s.step = 'crm_name';
  return render(bot, chatId, msgId, '➕ New contact\n\nWhat is their name?', [[{ text: '❌ Cancel', callback_data: 'crm:home' }]]);
}

function crmSave(bot, chatId, ctx, link, data) {
  const id = ctx.uuidv4();
  const num = ctx.db.prepare('SELECT COALESCE(MAX(contact_num),0)+1 AS n FROM crm_contacts').get().n;
  ctx.db.prepare('INSERT INTO crm_contacts (id, contact_num, created_by, source, contact_data) VALUES (?,?,?,?,?)')
    .run(id, num, link.user_id, 'telegram', JSON.stringify(data));
  return render(bot, chatId, null, `✅ Contact saved: ${crmName(data)}`, [[{ text: '📇 View contacts', callback_data: 'crm:list' }], MENU()]);
}

// ═════════════════════════════════════════════════════════════════════════════
// SEARCH (tasks + your contacts)
// ═════════════════════════════════════════════════════════════════════════════

function srchStart(bot, chatId, msgId, ctx) {
  const s = ctx.getSession(chatId);
  s.step = 'srch_q';
  return render(bot, chatId, msgId, '🔍 Search\n\nType what you are looking for (tasks or contacts):', [[{ text: '❌ Cancel', callback_data: 'menu:work' }]]);
}

function srchRun(bot, chatId, ctx, link, raw) {
  const q = '%' + raw.replace(/[%_]/g, ' ').trim() + '%';
  // Boards the user can access
  const boardIds = [];
  for (const ws of ctx.getWorkspacesForUser(link.user_id)) {
    for (const b of ctx.getBoardsForWorkspace(link.user_id, ws.id)) boardIds.push(b.id);
  }
  const kb = [];
  if (boardIds.length) {
    const ph = boardIds.map(() => '?').join(',');
    const items = ctx.db.prepare(
      `SELECT i.id, i.name, b.name AS bname FROM items i JOIN boards b ON b.id = i.board_id
       WHERE i.board_id IN (${ph}) AND i.name LIKE ? ORDER BY i.name LIMIT 12`
    ).all(...boardIds, q);
    items.forEach(it => kb.push([{ text: `• ${it.name} — ${it.bname}`.slice(0, 60), callback_data: `titem:${it.id}` }]));
  }
  const contacts = ctx.db.prepare(
    'SELECT id, contact_num, contact_data FROM crm_contacts WHERE created_by = ? AND contact_data LIKE ? ORDER BY created_at DESC LIMIT 8'
  ).all(link.user_id, q);
  contacts.forEach(c => {
    const d = safeJson(c.contact_data);
    kb.push([{ text: `👤 ${crmName(d) || 'Contact #' + (c.contact_num || '')}`.slice(0, 60), callback_data: `crmv:${c.id}` }]);
  });
  kb.push(MENU());
  const header = kb.length > 1 ? `🔍 Results for "${raw}":` : `🔍 Nothing found for "${raw}".`;
  return render(bot, chatId, null, header, kb);
}

// ═════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS (recent, mark-all-read)
// ═════════════════════════════════════════════════════════════════════════════

function ntfHome(bot, chatId, msgId, ctx, link) {
  const rows = ctx.db.prepare(
    'SELECT title, body, read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 10'
  ).all(link.user_id);
  if (!rows.length) return render(bot, chatId, msgId, '🔕 No notifications yet.', [MENU()]);
  const unread = ctx.db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0').get(link.user_id).c;
  const lines = [`🔔 Notifications — ${unread} unread`, ''];
  rows.forEach(n => lines.push(`${n.read ? '• ' : '🔹 '}${n.title}${n.body ? ' — ' + n.body : ''}`));
  const kb = [];
  if (unread) kb.push([{ text: '✓ Mark all read', callback_data: 'ntf:readall' }]);
  kb.push(MENU());
  return render(bot, chatId, msgId, lines.join('\n'), kb);
}

// ═════════════════════════════════════════════════════════════════════════════
// PUBLIC: command registration
// ═════════════════════════════════════════════════════════════════════════════

function initCommands(bot, ctx) {
  const linkOf = (chatId) => ctx.db.prepare('SELECT * FROM telegram_links WHERE chat_id = ?').get(String(chatId));
  bot.onText(/^\/ig$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    igHome(bot, msg.chat.id, null);
  });
  bot.onText(/^\/invoices$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    invHome(bot, msg.chat.id, null);
  });
  bot.onText(/^\/tasks$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    taskPickWorkspace(bot, msg.chat.id, null, ctx, link);
  });
  bot.onText(/^\/calendar$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    calHome(bot, msg.chat.id, null, ctx, link);
  });
  bot.onText(/^\/crm$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    crmHome(bot, msg.chat.id, null);
  });
  bot.onText(/^\/search$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    srchStart(bot, msg.chat.id, null, ctx);
  });
  bot.onText(/^\/notifications$/, (msg) => {
    const link = linkOf(msg.chat.id);
    if (!link) return bot.sendMessage(msg.chat.id, '❌ Not linked. Use /start with your code from Settings.');
    ctx.clearSession(msg.chat.id);
    ntfHome(bot, msg.chat.id, null, ctx, link);
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// PUBLIC: free-text step handler. Returns true if it consumed the message.
// ═════════════════════════════════════════════════════════════════════════════

function handleMessage(bot, msg, ctx, session, link) {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const step = session.step;
  const skipped = (t) => !t || /^(-|skip|no|none)$/i.test(t);

  // ── Search ──
  if (step === 'srch_q') {
    if (!text) { bot.sendMessage(chatId, 'Type something to search for.'); return true; }
    session.step = null;
    srchRun(bot, chatId, ctx, link, text);
    return true;
  }

  // ── CRM: add contact ──
  if (step === 'crm_name') {
    if (!text) { bot.sendMessage(chatId, 'Enter a name.'); return true; }
    session.crmNew.name = text;
    session.step = 'crm_email';
    bot.sendMessage(chatId, 'Email? (or send "-" to skip)');
    return true;
  }
  if (step === 'crm_email') {
    if (!skipped(text)) session.crmNew.email = text;
    session.step = 'crm_phone';
    bot.sendMessage(chatId, 'Phone? (or send "-" to skip)');
    return true;
  }
  if (step === 'crm_phone') {
    if (!skipped(text)) session.crmNew.phone = text;
    const data = session.crmNew;
    session.crmNew = null;
    session.step = null;
    crmSave(bot, chatId, ctx, link, data);
    return true;
  }

  // ── Instagram ──
  if (step === 'ig_post_url') {
    if (!/https?:\/\//i.test(text)) { bot.sendMessage(chatId, '❌ That doesn\'t look like a URL. Paste the Instagram post link (https://…).'); return true; }
    session.igTmp = { post_url: text };
    session.step = 'ig_action';
    render(bot, chatId, null, 'Which action on this post?', [
      [{ text: '❤️ Like', callback_data: 'igact:like' }, { text: '💬 Reply', callback_data: 'igact:reply' }],
      [{ text: '⬅️ Back', callback_data: 'ig:add' }],
    ]);
    return true;
  }
  if (step === 'ig_reply_texts') {
    const replies = text.split('\n').map(s => s.trim()).filter(Boolean);
    if (!replies.length) { bot.sendMessage(chatId, '❌ Send at least one reply line.'); return true; }
    session.igTmp.reply_texts = replies;
    session.step = 'ig_count';
    render(bot, chatId, null, `Got ${replies.length} reply text(s). How many times should it act on this post?`, igCountKeyboard('ig:builder'));
    return true;
  }
  if (step === 'ig_count_custom') {
    const n = parseInt(text, 10);
    if (!n || n < 1) { bot.sendMessage(chatId, '❌ Enter a whole number ≥ 1.'); return true; }
    igPushItem(bot, chatId, null, session, n);
    return true;
  }

  // ── Invoice: full-create wizard ──
  if (step === 'inv_new_co_name') {
    if (!text) { bot.sendMessage(chatId, 'Enter a company name.'); return true; }
    const id = ctx.uuidv4();
    ctx.db.prepare('INSERT INTO invoice_my_companies (id, name, created_by) VALUES (?, ?, ?)').run(id, text, link.user_id);
    session.invNew.my_company_id = id;
    session.step = null;
    invNewPickClient(bot, chatId, null, ctx, link);
    return true;
  }
  if (step === 'inv_new_cl_name') {
    if (!text) { bot.sendMessage(chatId, 'Enter a client name.'); return true; }
    const id = ctx.uuidv4();
    ctx.db.prepare('INSERT INTO invoice_clients (id, name, created_by) VALUES (?, ?, ?)').run(id, text, link.user_id);
    session.invNew.client_id = id;
    session.step = 'inv_new_number';
    const suggest = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
    render(bot, chatId, null, `Invoice number? (e.g. ${suggest})`, [[{ text: `Use ${suggest}`, callback_data: `invnnum:${suggest}` }]]);
    return true;
  }
  if (step === 'inv_new_number') {
    if (!text) { bot.sendMessage(chatId, 'Enter an invoice number.'); return true; }
    session.invNew.invoice_number = text;
    session.step = null;
    invNewBuilder(bot, chatId, null, session);
    return true;
  }
  if (step === 'inv_new_item_desc') {
    if (!text) { bot.sendMessage(chatId, 'Enter a description.'); return true; }
    session.invTmp = { description: text };
    session.step = 'inv_new_item_qty';
    render(bot, chatId, null, `Quantity for "${text}"?`, invQtyKeyboard());
    return true;
  }
  if (step === 'inv_new_item_qty_custom') {
    const q = Number(text);
    if (!(q > 0)) { bot.sendMessage(chatId, '❌ Enter a positive number.'); return true; }
    session.invTmp.quantity = q;
    session.step = 'inv_new_item_price';
    bot.sendMessage(chatId, 'Unit price? (number)');
    return true;
  }
  if (step === 'inv_new_item_price') {
    const p = Number(text);
    if (!(p >= 0)) { bot.sendMessage(chatId, '❌ Enter a valid price.'); return true; }
    session.invTmp.unit_price = p;
    session.invNew.items.push(session.invTmp);
    session.invTmp = null;
    session.step = null;
    invNewBuilder(bot, chatId, null, session);
    return true;
  }
  if (step === 'inv_new_tax') {
    const v = Number(text);
    if (!(v >= 0)) { bot.sendMessage(chatId, '❌ Enter a number (percent).'); return true; }
    session.invNew.tax_rate = v;
    session.step = null;
    invNewBuilder(bot, chatId, null, session);
    return true;
  }
  if (step === 'inv_new_discount') {
    const v = Number(text);
    if (!(v >= 0)) { bot.sendMessage(chatId, '❌ Enter a number.'); return true; }
    session.invNew.discount = v;
    session.step = null;
    invNewBuilder(bot, chatId, null, session);
    return true;
  }

  // ── Invoice: edit an existing field ──
  if (step === 'inv_edit_text') {
    const { id, field } = session.invEdit || {};
    if (!id) { session.step = null; return true; }
    const numeric = field === 'tax_rate' || field === 'discount';
    let value = text;
    if (numeric) {
      const v = Number(text);
      if (!(v >= 0)) { bot.sendMessage(chatId, '❌ Enter a valid number.'); return true; }
      value = v;
    }
    ctx.db.prepare(`UPDATE invoices SET ${field} = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND created_by = ?`)
      .run(value, id, link.user_id);
    if (numeric) recalcInvoice(ctx, id);
    session.step = null; session.invEdit = null;
    invView(bot, chatId, null, ctx, link, id);
    return true;
  }
  if (step === 'inv_edit_item_desc') {
    if (!text) { bot.sendMessage(chatId, 'Enter a description.'); return true; }
    session.invTmp = { invoiceId: session.invEdit.id, description: text };
    session.step = 'inv_edit_item_qty';
    render(bot, chatId, null, `Quantity for "${text}"?`, invQtyKeyboard());
    return true;
  }
  if (step === 'inv_edit_item_qty_custom') {
    const q = Number(text);
    if (!(q > 0)) { bot.sendMessage(chatId, '❌ Enter a positive number.'); return true; }
    session.invTmp.quantity = q;
    session.step = 'inv_edit_item_price';
    bot.sendMessage(chatId, 'Unit price? (number)');
    return true;
  }
  if (step === 'inv_edit_item_price') {
    const p = Number(text);
    if (!(p >= 0)) { bot.sendMessage(chatId, '❌ Enter a valid price.'); return true; }
    const t = session.invTmp;
    const pos = ctx.db.prepare('SELECT COALESCE(MAX(position),-1)+1 AS p FROM invoice_items WHERE invoice_id = ?').get(t.invoiceId).p;
    ctx.db.prepare('INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, amount, position) VALUES (?,?,?,?,?,?,?)')
      .run(ctx.uuidv4(), t.invoiceId, t.description, t.quantity, p, t.quantity * p, pos);
    recalcInvoice(ctx, t.invoiceId);
    session.invTmp = null; session.step = null;
    invItemsMenu(bot, chatId, null, ctx, link, session.invEdit.id);
    return true;
  }

  // ── Task: rename ──
  if (step === 'task_rename') {
    if (!text) { bot.sendMessage(chatId, 'Enter a new name.'); return true; }
    const itemId = session.renameItemId;
    const item = ctx.db.prepare('SELECT board_id FROM items WHERE id = ?').get(itemId);
    if (item && ctx.canAccessBoard(item.board_id, link.user_id)) {
      ctx.db.prepare('UPDATE items SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(text, itemId);
      ctx.notifyBoardUpdated(link.user_id, item.board_id);
    }
    session.step = null; session.renameItemId = null;
    taskView(bot, chatId, null, ctx, link, itemId);
    return true;
  }

  return false;
}

function igPushItem(bot, chatId, msgId, session, count) {
  const t = session.igTmp || {};
  session.ig.items.push({
    post_url: t.post_url,
    action_type: t.action_type || 'like',
    reply_source: t.reply_source,
    reply_texts: t.reply_texts,
    count,
  });
  session.igTmp = null;
  session.step = null;
  igBuilder(bot, chatId, msgId, session);
}

// ═════════════════════════════════════════════════════════════════════════════
// PUBLIC: inline-keyboard handler. Returns true if it consumed the callback.
// (telegram.js already answered the callback query before calling us.)
// ═════════════════════════════════════════════════════════════════════════════

function handleCallback(bot, query, ctx, session, link) {
  const chatId = query.message.chat.id;
  const msgId = query.message.message_id;
  const data = query.data || '';

  // ── Menu entry points (all require a link) ──
  if (data === 'menu:ig' || data === 'menu:invoices' || data === 'menu:tasks') {
    if (!link) { render(bot, chatId, msgId, '❌ Not linked. Use /start with your code from Settings.', [MENU()]); return true; }
    ctx.clearSession(chatId);
    if (data === 'menu:ig') igHome(bot, chatId, msgId);
    else if (data === 'menu:invoices') invHome(bot, chatId, msgId);
    else taskPickWorkspace(bot, chatId, msgId, ctx, link);
    return true;
  }

  if (!link) return false;

  // ───────────────────────── Calendar / CRM / Search / Notifications ─────────
  if (data === 'cal:home') { calHome(bot, chatId, msgId, ctx, link); return true; }
  if (data === 'crm:home') { ctx.clearSession(chatId); crmHome(bot, chatId, msgId); return true; }
  if (data === 'crm:list') { crmList(bot, chatId, msgId, ctx, link); return true; }
  if (data === 'crm:add')  { ctx.clearSession(chatId); crmAddStart(bot, chatId, msgId, ctx); return true; }
  if (data.startsWith('crmv:')) { crmView(bot, chatId, msgId, ctx, link, data.slice(5)); return true; }
  if (data === 'srch:home') { ctx.clearSession(chatId); srchStart(bot, chatId, msgId, ctx); return true; }
  if (data === 'ntf:home') { ntfHome(bot, chatId, msgId, ctx, link); return true; }
  if (data === 'ntf:readall') { ctx.db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ?').run(link.user_id); ntfHome(bot, chatId, msgId, ctx, link); return true; }

  // ───────────────────────── Instagram ─────────────────────────
  if (data === 'ig:new') { ctx.clearSession(chatId); igPickAccount(bot, chatId, msgId, ctx, link); return true; }
  if (data === 'ig:list') { igList(bot, chatId, msgId, ctx, link); return true; }
  if (data.startsWith('igacc:')) {
    session.ig = { account: data.slice(6), items: [] };
    session.step = null;
    igBuilder(bot, chatId, msgId, session);
    return true;
  }
  if (data === 'ig:builder') {
    if (session.ig) igBuilder(bot, chatId, msgId, session); else igHome(bot, chatId, msgId);
    return true;
  }
  if (data === 'ig:add') {
    if (!session.ig) { igHome(bot, chatId, msgId); return true; }
    if (session.ig.items.length >= 6) { igBuilder(bot, chatId, msgId, session); return true; }
    session.step = 'ig_post_url';
    render(bot, chatId, msgId, 'Paste the Instagram post URL:', [[{ text: '⬅️ Back', callback_data: 'ig:builder' }]]);
    return true;
  }
  if (data.startsWith('igact:')) {
    if (!session.igTmp) { igBuilder(bot, chatId, msgId, session); return true; }
    const act = data.slice(6);
    session.igTmp.action_type = act;
    if (act === 'reply') {
      session.step = 'ig_reply_src';
      render(bot, chatId, msgId, 'How should replies be chosen?', [
        [{ text: '✍️ I\'ll type them', callback_data: 'igrsrc:custom' }],
        [{ text: '🤖 AI-generated', callback_data: 'igrsrc:ai' }],
        [{ text: '📄 Account default', callback_data: 'igrsrc:default' }],
      ]);
    } else {
      session.step = 'ig_count';
      render(bot, chatId, msgId, 'How many likes on this post?', igCountKeyboard('ig:builder'));
    }
    return true;
  }
  if (data.startsWith('igrsrc:')) {
    const src = data.slice(7);
    session.igTmp.reply_source = src;
    if (src === 'custom') {
      session.step = 'ig_reply_texts';
      render(bot, chatId, msgId, 'Send your reply text(s) — one per line. The bot rotates through them.', null);
    } else {
      session.step = 'ig_count';
      render(bot, chatId, msgId, 'How many replies on this post?', igCountKeyboard('ig:builder'));
    }
    return true;
  }
  if (data.startsWith('igcount:')) {
    const v = data.slice(8);
    if (v === 'custom') { session.step = 'ig_count_custom'; render(bot, chatId, msgId, 'Type a number (≥1):', null); return true; }
    igPushItem(bot, chatId, msgId, session, parseInt(v, 10));
    return true;
  }
  if (data === 'ig:send') { igCreateAndSend(bot, chatId, msgId, ctx, session, link); return true; }
  if (data === 'ig:discard') { session.ig = null; session.step = null; igHome(bot, chatId, msgId); return true; }
  if (data.startsWith('igc:')) { igView(bot, chatId, msgId, ctx, link, data.slice(4)); return true; }
  if (data.startsWith('igdup:')) {
    const cid = data.slice(6);
    const r = igDuplicate(ctx, link, cid);
    if (r) igView(bot, chatId, msgId, ctx, link, r);
    else render(bot, chatId, msgId, 'Could not duplicate.', [BACK('ig:list')]);
    return true;
  }
  if (data.startsWith('igsend:')) {
    const cid = data.slice(7);
    const c = ctx.db.prepare('SELECT status FROM instagram_action_campaigns WHERE id = ? AND user_id = ?').get(cid, link.user_id);
    const cnt = ctx.db.prepare('SELECT COUNT(*) n FROM instagram_action_queue WHERE campaign_id = ?').get(cid).n;
    if (c && c.status === 'draft' && cnt > 0) {
      ctx.db.prepare("UPDATE instagram_action_campaigns SET status = 'pending' WHERE id = ?").run(cid);
    }
    igView(bot, chatId, msgId, ctx, link, cid);
    return true;
  }
  if (data.startsWith('igcancel:')) {
    const cid = data.slice(9);
    ctx.db.prepare("UPDATE instagram_action_campaigns SET status='cancelled', ended_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?").run(cid, link.user_id);
    ctx.db.prepare("UPDATE instagram_action_queue SET status='cancelled' WHERE campaign_id=? AND status='pending'").run(cid);
    igView(bot, chatId, msgId, ctx, link, cid);
    return true;
  }
  if (data.startsWith('igdel:')) {
    const cid = data.slice(6);
    render(bot, chatId, msgId, 'Delete this batch permanently?', [
      [{ text: '🗑 Yes, delete', callback_data: `igdelok:${cid}` }, { text: '⬅️ No', callback_data: `igc:${cid}` }],
    ]);
    return true;
  }
  if (data.startsWith('igdelok:')) {
    const cid = data.slice(8);
    ctx.db.prepare('DELETE FROM instagram_action_campaigns WHERE id = ? AND user_id = ?').run(cid, link.user_id);
    ctx.db.prepare('DELETE FROM instagram_action_queue WHERE campaign_id = ? AND user_id = ?').run(cid, link.user_id);
    igList(bot, chatId, msgId, ctx, link);
    return true;
  }

  // ───────────────────────── Invoices ─────────────────────────
  if (data === 'inv:list') { invList(bot, chatId, msgId, ctx, link); return true; }
  if (data === 'inv:new') { ctx.clearSession(chatId); invNewStart(bot, chatId, msgId, ctx, ctx.getSession(chatId), link); return true; }
  if (data.startsWith('invv:')) { invView(bot, chatId, msgId, ctx, link, data.slice(5)); return true; }
  if (data.startsWith('invst:')) { invStatusMenu(bot, chatId, msgId, data.slice(6)); return true; }
  if (data.startsWith('invsetst:')) {
    const [, id, st] = data.split(':');
    ctx.db.prepare('UPDATE invoices SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND created_by = ?').run(st, id, link.user_id);
    invView(bot, chatId, msgId, ctx, link, id);
    return true;
  }
  if (data.startsWith('inved:')) { invEditMenu(bot, chatId, msgId, data.slice(6)); return true; }
  if (data.startsWith('invedf:')) {
    const parts = data.split(':');
    const id = parts[1], field = parts[2];
    if (field === 'client_id' || field === 'my_company_id') {
      const isClient = field === 'client_id';
      const role = ctx.db.prepare('SELECT role FROM users WHERE id = ?').get(link.user_id) || {};
      const table = isClient ? 'invoice_clients' : 'invoice_my_companies';
      const rows = role.role === 'super_admin'
        ? ctx.db.prepare(`SELECT id, name FROM ${table} ORDER BY name`).all()
        : ctx.db.prepare(`SELECT id, name FROM ${table} WHERE created_by = ? ORDER BY name`).all(link.user_id);
      const kb = rows.map(r => [{ text: r.name, callback_data: `invsetf:${id}:${field}:${r.id}` }]);
      kb.push(BACK(`inved:${id}`));
      render(bot, chatId, msgId, isClient ? 'Pick client:' : 'Pick company:', kb);
      return true;
    }
    session.invEdit = { id, field };
    session.step = 'inv_edit_text';
    const prompt = {
      invoice_number: 'New invoice number:',
      currency: 'Currency code (e.g. USD, EUR):',
      issue_date: 'Issue date (YYYY-MM-DD):',
      due_date: 'Due date (YYYY-MM-DD):',
      tax_rate: 'Tax rate (percent):',
      discount: 'Discount amount:',
      notes: 'Notes:',
    }[field] || 'New value:';
    render(bot, chatId, msgId, prompt, [BACK(`inved:${id}`)]);
    return true;
  }
  if (data.startsWith('invsetf:')) {
    const [, id, field, val] = data.split(':');
    ctx.db.prepare(`UPDATE invoices SET ${field} = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND created_by = ?`).run(val, id, link.user_id);
    invView(bot, chatId, msgId, ctx, link, id);
    return true;
  }
  if (data.startsWith('invitems:')) { invItemsMenu(bot, chatId, msgId, ctx, link, data.slice(9)); return true; }
  if (data.startsWith('invadditem:')) {
    const id = data.slice(11);
    session.invEdit = { id };
    session.step = 'inv_edit_item_desc';
    render(bot, chatId, msgId, 'Line item description:', [BACK(`invitems:${id}`)]);
    return true;
  }
  if (data.startsWith('invdelitem:')) {
    const [, id, itemId] = data.split(':');
    const inv = ctx.db.prepare('SELECT id FROM invoices WHERE id = ? AND created_by = ?').get(id, link.user_id);
    if (inv) {
      ctx.db.prepare('DELETE FROM invoice_items WHERE id = ? AND invoice_id = ?').run(itemId, id);
      recalcInvoice(ctx, id);
    }
    invItemsMenu(bot, chatId, msgId, ctx, link, id);
    return true;
  }
  if (data.startsWith('invdup:')) {
    const id = data.slice(7);
    const newId = invDuplicate(ctx, link, id);
    if (newId) invView(bot, chatId, msgId, ctx, link, newId);
    else render(bot, chatId, msgId, 'Could not duplicate.', [BACK('inv:list')]);
    return true;
  }
  if (data.startsWith('invdel:')) {
    const id = data.slice(7);
    render(bot, chatId, msgId, 'Delete this invoice permanently?', [
      [{ text: '🗑 Yes, delete', callback_data: `invdelok:${id}` }, { text: '⬅️ No', callback_data: `invv:${id}` }],
    ]);
    return true;
  }
  if (data.startsWith('invdelok:')) {
    const id = data.slice(9);
    const inv = ctx.db.prepare('SELECT id FROM invoices WHERE id = ? AND created_by = ?').get(id, link.user_id);
    if (inv) {
      ctx.db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
      ctx.db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
    }
    invList(bot, chatId, msgId, ctx, link);
    return true;
  }

  // Invoice create wizard callbacks
  if (data.startsWith('invnco:')) {
    const v = data.slice(7);
    if (v === 'new') { session.step = 'inv_new_co_name'; render(bot, chatId, msgId, 'New company name:', null); return true; }
    session.invNew.my_company_id = v;
    invNewPickClient(bot, chatId, msgId, ctx, link);
    return true;
  }
  if (data.startsWith('invncl:')) {
    const v = data.slice(7);
    if (v === 'new') { session.step = 'inv_new_cl_name'; render(bot, chatId, msgId, 'New client name:', null); return true; }
    session.invNew.client_id = v;
    session.step = 'inv_new_number';
    const suggest = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
    render(bot, chatId, msgId, `Invoice number? (e.g. ${suggest})`, [[{ text: `Use ${suggest}`, callback_data: `invnnum:${suggest}` }]]);
    return true;
  }
  if (data.startsWith('invnnum:')) {
    session.invNew.invoice_number = data.slice(8);
    session.step = null;
    invNewBuilder(bot, chatId, msgId, session);
    return true;
  }
  if (data === 'invn:add') {
    session.step = 'inv_new_item_desc';
    render(bot, chatId, msgId, 'Line item description:', null);
    return true;
  }
  if (data === 'invn:taxdisc') {
    render(bot, chatId, msgId, `Tax: ${session.invNew.tax_rate}%  ·  Discount: ${session.invNew.discount}`, [
      [{ text: 'Set tax %', callback_data: 'invn:tax' }, { text: 'Set discount', callback_data: 'invn:disc' }],
      [{ text: '⬅️ Back', callback_data: 'invn:builder' }],
    ]);
    return true;
  }
  if (data === 'invn:tax') { session.step = 'inv_new_tax'; render(bot, chatId, msgId, 'Tax rate (percent):', null); return true; }
  if (data === 'invn:disc') { session.step = 'inv_new_discount'; render(bot, chatId, msgId, 'Discount amount:', null); return true; }
  if (data === 'invn:builder') { invNewBuilder(bot, chatId, msgId, session); return true; }
  if (data === 'invn:create') {
    if (!session.invNew || !session.invNew.items.length) { invNewBuilder(bot, chatId, msgId, session); return true; }
    invCreateFinal(bot, chatId, msgId, ctx, session, link);
    return true;
  }
  if (data.startsWith('invnqty:')) {
    const v = data.slice(8);
    const editing = session.step && session.step.startsWith('inv_edit_item');
    if (v === 'custom') {
      session.step = editing ? 'inv_edit_item_qty_custom' : 'inv_new_item_qty_custom';
      render(bot, chatId, msgId, 'Type the quantity:', null);
      return true;
    }
    session.invTmp.quantity = parseInt(v, 10);
    session.step = editing ? 'inv_edit_item_price' : 'inv_new_item_price';
    render(bot, chatId, msgId, 'Unit price? (number)', null);
    return true;
  }

  // ───────────────────────── Tasks ─────────────────────────
  if (data.startsWith('twrk:')) { taskPickBoard(bot, chatId, msgId, ctx, link, data.slice(5)); return true; }
  if (data.startsWith('tbrd:')) { taskList(bot, chatId, msgId, ctx, link, data.slice(5)); return true; }
  if (data.startsWith('titem:')) { taskView(bot, chatId, msgId, ctx, link, data.slice(6)); return true; }
  if (data.startsWith('tedit:')) { taskEditFields(bot, chatId, msgId, ctx, link, session, data.slice(6)); return true; }
  if (data.startsWith('tren:')) {
    session.renameItemId = data.slice(5);
    session.step = 'task_rename';
    render(bot, chatId, msgId, 'Send the new task name:', [BACK(`titem:${session.renameItemId}`)]);
    return true;
  }
  if (data.startsWith('tdel:')) {
    const id = data.slice(5);
    render(bot, chatId, msgId, 'Delete this task?', [
      [{ text: '🗑 Yes, delete', callback_data: `tdelok:${id}` }, { text: '⬅️ No', callback_data: `titem:${id}` }],
    ]);
    return true;
  }
  if (data.startsWith('tdelok:')) {
    const id = data.slice(7);
    const item = ctx.db.prepare('SELECT board_id FROM items WHERE id = ?').get(id);
    if (item && ctx.canAccessBoard(item.board_id, link.user_id)) {
      ctx.db.prepare('DELETE FROM items WHERE id = ?').run(id);
      ctx.notifyBoardUpdated(link.user_id, item.board_id);
      taskList(bot, chatId, msgId, ctx, link, item.board_id);
    } else {
      render(bot, chatId, msgId, 'Task not found.', [BACK('menu:tasks')]);
    }
    return true;
  }

  return false;
}

// ── duplicate helpers (mirror the REST routes' logic) ────────────────────────
function igDuplicate(ctx, link, cid) {
  const { db, uuidv4 } = ctx;
  const src = db.prepare('SELECT * FROM instagram_action_campaigns WHERE id = ? AND user_id = ?').get(cid, link.user_id);
  if (!src) return null;
  const items = db.prepare('SELECT * FROM instagram_action_queue WHERE campaign_id = ? AND user_id = ?').all(cid, link.user_id);
  const newId = uuidv4();
  const baseName = (src.name || `Batch ${src.id.slice(0, 8)}`).replace(/\s+\(copy(?:\s+\d+)?\)\s*$/i, '');
  const existing = db.prepare('SELECT name FROM instagram_action_campaigns WHERE user_id = ? AND name LIKE ?').all(link.user_id, `${baseName}%`).map(r => r.name);
  let suffix = ' (copy)', n = 2;
  while (existing.includes(baseName + suffix)) { suffix = ` (copy ${n})`; n++; }
  db.prepare(`INSERT INTO instagram_action_campaigns (id, user_id, name, as_account, status, total_requested, concurrency, start_at)
    VALUES (?, ?, ?, ?, 'draft', 0, ?, NULL)`).run(newId, link.user_id, baseName + suffix, src.as_account, src.concurrency || 6);
  const ins = db.prepare(`INSERT INTO instagram_action_queue (id, campaign_id, user_id, as_account, post_url, action_type, count_requested, reply_source, reply_texts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let total = 0;
  for (const it of items) {
    total += it.count_requested || 0;
    ins.run(uuidv4(), newId, link.user_id, it.as_account || src.as_account, it.post_url, it.action_type, it.count_requested, it.reply_source, it.reply_texts);
  }
  db.prepare('UPDATE instagram_action_campaigns SET total_requested = ? WHERE id = ?').run(total, newId);
  return newId;
}

function invDuplicate(ctx, link, srcId) {
  const { db, uuidv4 } = ctx;
  const isSuper = (db.prepare('SELECT role FROM users WHERE id = ?').get(link.user_id) || {}).role === 'super_admin';
  const src = isSuper
    ? db.prepare('SELECT * FROM invoices WHERE id = ?').get(srcId)
    : db.prepare('SELECT * FROM invoices WHERE id = ? AND created_by = ?').get(srcId, link.user_id);
  if (!src) return null;
  const srcItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY position').all(srcId);
  const base = `${src.invoice_number}-COPY`;
  let number = base, n = 1;
  while (db.prepare('SELECT 1 FROM invoices WHERE invoice_number = ? AND created_by = ?').get(number, link.user_id)) {
    n += 1; number = `${base}${n}`;
  }
  const id = uuidv4();
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO invoices
    (id, invoice_number, my_company_id, client_id, issue_date, due_date, status, currency, notes,
     tax_rate, discount, subtotal, tax_amount, total, template_id, created_by)
    VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, number, src.my_company_id, src.client_id, today, src.due_date || null, src.currency,
         src.notes || null, src.tax_rate, src.discount, src.subtotal, src.tax_amount, src.total, src.template_id || 1, link.user_id);
  const ins = db.prepare(`INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, amount, position)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  srcItems.forEach((it, idx) => ins.run(uuidv4(), id, it.description, it.quantity, it.unit_price, it.amount, idx));
  return id;
}

module.exports = { initCommands, handleMessage, handleCallback };
