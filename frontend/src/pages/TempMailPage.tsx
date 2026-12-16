import { useCallback, useEffect, useRef, useState } from 'react';
import { Mail, RefreshCw, Shuffle, Copy, Check, Trash2, Settings, Inbox, Paperclip, AlertCircle, Shield, Clock, Download, ChevronLeft } from 'lucide-react';
import { useAuthStore } from '../store/authStore';
import api from '../api/client';
import toast from 'react-hot-toast';
import Modal from '../components/ui/Modal';

// Temp Mail — yopmail-style disposable inboxes on our own domain. Type any name,
// use <name>@<domain> anywhere, and read what arrives here. Backend:
// backend/src/routes/tempmail.js + services/tempmail.js (IMAP poller over the
// domain's catch-all mailbox).

interface InboxRow { mailbox: string; count: number; unread: number; last_at: string }
interface MsgRow { id: string; mailbox: string; to: string | null; from: string | null; from_name: string | null; subject: string; preview: string; attachments: number; received_at: string; read: boolean }
interface Attachment { index: number; filename: string; contentType: string; size: number; cid: string | null }
interface MsgFull extends MsgRow { text: string | null; html: string | null; attachments: any; message_id: string | null }
interface Status { configured: boolean; domain: string; running: boolean; poll_seconds: number; retention_days: number; last_poll: string | null; last_error: string | null; polling: boolean; total: number; inboxes: number }
interface SettingsForm { domain: string; imap_host: string; imap_port: string | number; imap_secure: boolean; imap_user: string; imap_pass: string; poll_seconds: string | number; retention_days: string | number; delete_from_server: boolean; has_password?: boolean }

const WORDS_A = ['quiet', 'brave', 'sunny', 'misty', 'rapid', 'calm', 'lucky', 'bold', 'fresh', 'wild', 'tiny', 'cool', 'blue', 'amber', 'silver', 'golden'];
const WORDS_B = ['falcon', 'otter', 'maple', 'river', 'comet', 'panda', 'tiger', 'lemon', 'cedar', 'harbor', 'pixel', 'rocket', 'willow', 'ember', 'nova', 'orbit'];
const randomName = () => `${WORDS_A[Math.floor(Math.random() * WORDS_A.length)]}${WORDS_B[Math.floor(Math.random() * WORDS_B.length)]}${Math.floor(Math.random() * 900 + 100)}`;
const cleanName = (s: string) => s.toLowerCase().replace(/@.*$/, '').replace(/[^a-z0-9._+\-]/g, '').slice(0, 64);

function fmtDate(d: string | null) {
  if (!d) return '';
  const t = new Date(d); const now = new Date();
  const sameDay = t.toDateString() === now.toDateString();
  return t.toLocaleString(undefined, sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtSize(b: number) { const u = ['B', 'KB', 'MB']; let i = 0; let n = b; while (n >= 1024 && i < 2) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; }
const withToken = (url: string) => `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(localStorage.getItem('token') || '')}`;

export default function TempMailPage() {
  const { user, hasPermission } = useAuthStore();
  const isAdmin = hasPermission('tempmail');
  const isSuper = user?.role === 'super_admin';

  const [status, setStatus] = useState<Status | null>(null);
  const [inboxes, setInboxes] = useState<InboxRow[]>([]);
  const [name, setName] = useState(() => localStorage.getItem('tempmail:last') || randomName());
  const [current, setCurrent] = useState<string | null>(null);
  const [messages, setMessages] = useState<MsgRow[]>([]);
  const [checking, setChecking] = useState(false);
  const [msg, setMsg] = useState<MsgFull | null>(null);
  const [copied, setCopied] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [mobilePane, setMobilePane] = useState<'list' | 'read'>('list');
  const domain = status?.domain || 'videovue.net';
  const address = `${cleanName(name) || 'name'}@${domain}`;

  const loadInboxes = useCallback(async () => {
    try { const { data } = await api.get('/tempmail/inboxes'); setInboxes(data.inboxes || []); } catch {}
  }, []);
  const loadStatus = useCallback(async () => {
    try { const { data } = await api.get('/tempmail/status'); setStatus(data); } catch {}
  }, []);

  const openInbox = useCallback(async (box: string, check = true) => {
    const n = cleanName(box);
    if (!n) return;
    setCurrent(n); setName(n); localStorage.setItem('tempmail:last', n);
    setChecking(true);
    try {
      const { data } = await api.get(`/tempmail/inbox/${encodeURIComponent(n)}`, { params: check ? { check: 1 } : {}, timeout: 60000 });
      setMessages(data.messages || []);
      if (data.status) setStatus(data.status);
      loadInboxes();
    } catch { toast.error('Could not load inbox'); }
    finally { setChecking(false); }
  }, [loadInboxes]);

  useEffect(() => { loadStatus(); loadInboxes(); }, [loadStatus, loadInboxes]);

  // Auto-refresh the open inbox (the server coalesces IMAP checks).
  const currentRef = useRef(current);
  currentRef.current = current;
  useEffect(() => {
    if (!current) return;
    const t = setInterval(() => { if (currentRef.current && !document.hidden) openInbox(currentRef.current, true); }, 15000);
    return () => clearInterval(t);
  }, [current, openInbox]);

  const openMessage = async (m: MsgRow) => {
    try {
      const { data } = await api.get(`/tempmail/messages/${m.id}`);
      setMsg(data); setMobilePane('read');
      setMessages(ms => ms.map(x => x.id === m.id ? { ...x, read: true } : x));
    } catch { toast.error('Could not open message'); }
  };
  const deleteMessage = async (id: string) => {
    try { await api.delete(`/tempmail/messages/${id}`); setMessages(ms => ms.filter(x => x.id !== id)); if (msg?.id === id) { setMsg(null); setMobilePane('list'); } loadInboxes(); } catch { toast.error('Failed'); }
  };
  const clearInbox = async () => {
    if (!current || !confirm(`Delete all messages in ${current}@${domain}?`)) return;
    try { await api.delete(`/tempmail/inbox/${encodeURIComponent(current)}`); setMessages([]); setMsg(null); loadInboxes(); } catch { toast.error('Failed'); }
  };
  const copy = async () => { try { await navigator.clipboard.writeText(address); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { toast.error('Copy failed'); } };
  const shuffle = () => { const n = randomName(); setName(n); setCurrent(null); setMessages([]); setMsg(null); };

  if (!isAdmin) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center"><Shield size={48} className="text-gray-300 mx-auto mb-3" /><p className="text-gray-500">Temp Mail access required</p></div>
      </div>
    );
  }

  const htmlDoc = msg?.html
    ? msg.html.replace(/(\/api\/tempmail\/messages\/[^"'\s]+\/attachments\/\d+)/g, (u) => withToken(u))
    : null;

  return (
    <div className="flex flex-col h-full bg-gray-50">
      <div className="bg-white border-b border-gray-200 px-6 py-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-emerald-500 text-white flex items-center justify-center"><Mail size={20} /></div>
          <div className="flex-1 min-w-0">
            <h1 className="text-xl font-semibold text-gray-900">Temp Mail</h1>
            <p className="text-sm text-gray-500">Disposable inboxes on @{domain}. Use any name anywhere, read what arrives here.</p>
          </div>
          {status && (
            <div className="hidden md:flex items-center gap-2 text-xs text-gray-500">
              <span className={`w-2 h-2 rounded-full ${status.configured && !status.last_error ? 'bg-green-500' : 'bg-red-500'}`} />
              {status.configured ? (status.last_error ? `Error: ${status.last_error}` : status.last_poll ? `Checked ${fmtDate(status.last_poll)}` : 'Starting…') : 'Not configured'}
            </div>
          )}
          {isSuper && <button onClick={() => setShowSettings(true)} className="p-2 rounded-lg hover:bg-gray-100 text-gray-500" title="Mail server settings"><Settings size={18} /></button>}
        </div>

        {/* Address bar */}
        <form onSubmit={e => { e.preventDefault(); openInbox(name); }} className="mt-4 flex flex-wrap items-center gap-2">
          <div className="flex items-stretch flex-1 min-w-[260px] max-w-xl border border-gray-300 rounded-lg overflow-hidden bg-white focus-within:ring-2 focus-within:ring-emerald-500">
            <input value={name} onChange={e => setName(cleanName(e.target.value))} placeholder="anyname" className="flex-1 px-3 py-2 text-sm outline-none min-w-0" spellCheck={false} autoCapitalize="off" />
            <span className="px-3 py-2 text-sm text-gray-500 bg-gray-50 border-l border-gray-200 whitespace-nowrap">@{domain}</span>
          </div>
          <button type="button" onClick={shuffle} className="flex items-center gap-1.5 px-3 py-2 text-sm border border-gray-300 rounded-lg bg-white hover:bg-gray-50" title="Random name"><Shuffle size={14} /> Random</button>
          <button type="button" onClick={copy} className="flex items-center gap-1.5 px-3 py-2 text-sm border border-gray-300 rounded-lg bg-white hover:bg-gray-50">{copied ? <Check size={14} className="text-green-600" /> : <Copy size={14} />} Copy</button>
          <button type="submit" disabled={checking || !cleanName(name)} className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
            <RefreshCw size={14} className={checking ? 'animate-spin' : ''} /> Check inbox
          </button>
        </form>
      </div>

      {status && !status.configured && (
        <div className="mx-6 mt-4 flex items-start gap-2 bg-amber-50 text-amber-800 border border-amber-200 rounded-lg px-4 py-3 text-sm">
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
          <div>
            <b>Mail server not configured.</b> In cPanel create one mailbox (e.g. inbox@{domain}) and set the domain's <i>Default Address</i> (catch-all) to deliver to it.
            {isSuper ? <> Then enter its IMAP login in <button onClick={() => setShowSettings(true)} className="underline">settings</button>.</> : ' A super admin must then enter its IMAP login in settings.'}
          </div>
        </div>
      )}
      {status?.configured && status.last_error && (
        <div className="mx-6 mt-4 flex items-center gap-2 bg-red-50 text-red-700 border border-red-200 rounded-lg px-4 py-3 text-sm"><AlertCircle size={16} /> Mail check failed: {status.last_error}</div>
      )}

      <div className="flex-1 min-h-0 flex">
        {/* Recent inboxes */}
        <aside className="hidden lg:flex flex-col w-60 border-r border-gray-200 bg-white">
          <div className="px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2"><Inbox size={14} /> Recent inboxes</div>
          <div className="flex-1 overflow-y-auto">
            {inboxes.length === 0 && <p className="px-4 text-sm text-gray-400">Nothing received yet.</p>}
            {inboxes.map(b => (
              <button key={b.mailbox} onClick={() => openInbox(b.mailbox, false)} className={`w-full text-left px-4 py-2 text-sm hover:bg-gray-50 flex items-center justify-between gap-2 ${current === b.mailbox ? 'bg-emerald-50 text-emerald-800' : 'text-gray-700'}`}>
                <span className="truncate">{b.mailbox}</span>
                <span className={`text-xs rounded-full px-1.5 ${b.unread ? 'bg-emerald-600 text-white' : 'bg-gray-100 text-gray-500'}`}>{b.unread || b.count}</span>
              </button>
            ))}
          </div>
          {status && <div className="px-4 py-2 text-[11px] text-gray-400 border-t border-gray-100 flex items-center gap-1"><Clock size={11} /> Kept {status.retention_days || '∞'} days · {status.total} messages</div>}
        </aside>

        {/* Message list */}
        <section className={`flex flex-col w-full md:w-96 md:shrink-0 border-r border-gray-200 bg-white ${mobilePane === 'read' ? 'hidden md:flex' : 'flex'}`}>
          <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between gap-2">
            <div className="text-sm font-medium text-gray-800 truncate">{current ? `${current}@${domain}` : 'Pick or type an inbox name'}</div>
            {current && (
              <div className="flex items-center gap-1">
                <button onClick={() => openInbox(current, true)} className="p-1.5 rounded hover:bg-gray-100 text-gray-500" title="Refresh"><RefreshCw size={14} className={checking ? 'animate-spin' : ''} /></button>
                <button onClick={clearInbox} className="p-1.5 rounded hover:bg-gray-100 text-gray-500" title="Delete all"><Trash2 size={14} /></button>
              </div>
            )}
          </div>
          <div className="flex-1 overflow-y-auto">
            {!current && (
              <div className="p-8 text-center text-sm text-gray-400">
                <Mail size={36} className="mx-auto mb-2 text-gray-300" />
                Type a name above and press <b>Check inbox</b>. Any address @{domain} works, no setup needed.
              </div>
            )}
            {current && messages.length === 0 && (
              <div className="p-8 text-center text-sm text-gray-400">
                <Inbox size={36} className="mx-auto mb-2 text-gray-300" />
                No mail for <b>{current}@{domain}</b> yet.<br />This page checks again every 15 seconds.
              </div>
            )}
            {messages.map(m => (
              <button key={m.id} onClick={() => openMessage(m)} className={`w-full text-left px-4 py-3 border-b border-gray-100 hover:bg-gray-50 ${msg?.id === m.id ? 'bg-emerald-50' : ''}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-sm truncate ${m.read ? 'text-gray-700' : 'font-semibold text-gray-900'}`}>{m.from_name || m.from || 'Unknown sender'}</span>
                  <span className="text-xs text-gray-400 shrink-0">{fmtDate(m.received_at)}</span>
                </div>
                <div className={`text-sm truncate ${m.read ? 'text-gray-600' : 'text-gray-900 font-medium'}`}>{m.subject}</div>
                <div className="text-xs text-gray-400 truncate flex items-center gap-1">{m.attachments > 0 && <Paperclip size={11} />}{m.preview || '—'}</div>
              </button>
            ))}
          </div>
        </section>

        {/* Reader */}
        <section className={`flex-1 min-w-0 flex-col bg-gray-50 ${mobilePane === 'read' ? 'flex' : 'hidden md:flex'}`}>
          {!msg ? (
            <div className="flex-1 flex items-center justify-center text-sm text-gray-400">Select a message to read it</div>
          ) : (
            <>
              <div className="bg-white border-b border-gray-200 px-5 py-3">
                <div className="flex items-start gap-3">
                  <button onClick={() => setMobilePane('list')} className="md:hidden p-1 -ml-1 text-gray-500"><ChevronLeft size={18} /></button>
                  <div className="flex-1 min-w-0">
                    <h2 className="font-semibold text-gray-900 break-words">{msg.subject}</h2>
                    <div className="text-sm text-gray-600 mt-0.5"><b>{msg.from_name || msg.from}</b>{msg.from_name && msg.from && <span className="text-gray-400"> &lt;{msg.from}&gt;</span>}</div>
                    <div className="text-xs text-gray-400">to {msg.to || `${msg.mailbox}@${domain}`} · {new Date(msg.received_at).toLocaleString()}</div>
                  </div>
                  <button onClick={() => deleteMessage(msg.id)} className="p-2 rounded hover:bg-gray-100 text-gray-500" title="Delete"><Trash2 size={16} /></button>
                </div>
                {Array.isArray(msg.attachments) && msg.attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2 mt-3">
                    {(msg.attachments as Attachment[]).map(a => (
                      <a key={a.index} href={withToken(`/api/tempmail/messages/${msg.id}/attachments/${a.index}?download=1`)} className="flex items-center gap-1.5 text-xs border border-gray-200 rounded-md px-2 py-1 bg-gray-50 hover:bg-gray-100 text-gray-700">
                        <Download size={12} /> {a.filename} <span className="text-gray-400">{fmtSize(a.size)}</span>
                      </a>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex-1 min-h-0 p-4">
                {htmlDoc ? (
                  <iframe title="message" sandbox="" srcDoc={htmlDoc} className="w-full h-full bg-white rounded-lg border border-gray-200" />
                ) : (
                  <pre className="w-full h-full overflow-auto bg-white rounded-lg border border-gray-200 p-4 text-sm whitespace-pre-wrap font-sans text-gray-800">{msg.text || '(empty message)'}</pre>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {showSettings && <SettingsModal onClose={() => { setShowSettings(false); loadStatus(); }} />}
    </div>
  );
}

function SettingsModal({ onClose }: { onClose: () => void }) {
  const [f, setF] = useState<SettingsForm | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  useEffect(() => { api.get('/tempmail/settings').then(r => setF({ ...r.data, imap_pass: '' })).catch(() => toast.error('Could not load settings')); }, []);
  const set = (k: keyof SettingsForm, v: any) => setF(x => x ? { ...x, [k]: v } : x);
  const test = async () => {
    if (!f) return; setBusy('test');
    try { const { data } = await api.post('/tempmail/settings/test', f, { timeout: 30000 }); toast.success(`Connected. ${data.messagesOnServer} message(s) waiting on the server.`); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Connection failed'); }
    finally { setBusy(null); }
  };
  const save = async () => {
    if (!f) return; setBusy('save');
    try { await api.put('/tempmail/settings', f); toast.success('Saved'); onClose(); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Save failed'); }
    finally { setBusy(null); }
  };
  const field = (label: string, k: keyof SettingsForm, type = 'text', placeholder = '') => (
    <div>
      <label className="block text-xs text-gray-500 mb-1">{label}</label>
      <input type={type} value={String(f![k] ?? '')} onChange={e => set(k, e.target.value)} placeholder={placeholder} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" autoComplete="off" />
    </div>
  );
  return (
    <Modal title="Mail server settings" onClose={onClose} size="lg">
      {!f ? <div className="p-6 text-sm text-gray-500">Loading…</div> : (
        <div className="p-6 space-y-4">
          <div className="text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-3">
            One real mailbox receives everything sent to the domain (cPanel → Email → <b>Default Address</b> → forward to it). Bibix reads that mailbox over IMAP, files each message under the alias it was sent to, and removes it from the server.
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            {field('Domain', 'domain', 'text', 'videovue.net')}
            {field('IMAP host', 'imap_host', 'text', 'mail.videovue.net')}
            {field('IMAP port', 'imap_port', 'number', '993')}
            <label className="flex items-center gap-2 text-sm text-gray-700 mt-5"><input type="checkbox" checked={!!f.imap_secure} onChange={e => set('imap_secure', e.target.checked)} /> Use SSL/TLS (port 993)</label>
            {field('Mailbox (IMAP user)', 'imap_user', 'text', 'inbox@videovue.net')}
            {field(f.has_password ? 'Password (blank = keep current)' : 'Password', 'imap_pass', 'password')}
            {field('Check every (seconds)', 'poll_seconds', 'number', '30')}
            {field('Keep messages for (days, 0 = forever)', 'retention_days', 'number', '7')}
          </div>
          <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={!!f.delete_from_server} onChange={e => set('delete_from_server', e.target.checked)} /> Delete messages from the server after importing them (keeps the cPanel mailbox empty)</label>
          <div className="flex justify-end gap-2 pt-2">
            <button onClick={test} disabled={!!busy} className="px-4 py-2 text-sm border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50">{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
            <button onClick={save} disabled={!!busy} className="px-4 py-2 text-sm rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">{busy === 'save' ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
