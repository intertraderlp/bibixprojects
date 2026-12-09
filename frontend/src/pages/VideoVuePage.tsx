import { useEffect, useRef, useState } from 'react';
import { Video, Upload, Link2, RefreshCw, Trash2, Eye, Copy, Check, AlertCircle, Shield, Ban, Puzzle, Plus, Pencil, X, ExternalLink, Images, BarChart3, Download } from 'lucide-react';
import { useAuthStore } from '../store/authStore';
import api from '../api/client';
import toast from 'react-hot-toast';

// VideoVue — upload protected videos and hand out share links. A link only plays
// when the viewer has the VideoVue browser extension installed; no sign-in needed.
// Backend: backend/src/routes/videos.js. Watch page: videos-watch/index.html.
// A set of photos can be uploaded too: the server renders them into a slideshow
// video (one after another, crossfade or cut) and treats it like any video.

interface VideoRow {
  id: string;
  title: string;
  description: string | null;
  duration: number | null;
  size: number | null;
  status: 'processing' | 'ready' | 'error';
  error: string | null;
  created_at: string;
  original_name: string | null;
  enabled: boolean;
  share_url: string;
  views: number;
  extension_id: string | null;
  extension: ExtDef | null;
  kind: 'video' | 'photos';
  photo_count: number | null;
}
interface ViewRow { created_at: string; video_id: string; title: string; extension_id: string | null; ip: string | null; user_agent: string | null }
interface ViewsData { views: ViewRow[]; total: number; unique_ips: number; per_video: { video_id: string; title: string; n: number }[]; per_day: { day: string; n: number }[]; limit: number; offset: number }
interface ExtDef { id: string; name: string; url: string; created_at?: string }

function fmtSize(b: number | null) {
  if (!b) return '—';
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function fmtDur(s: number | null) {
  if (!s) return '—';
  const t = Math.round(s); const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const x = t % 60;
  return (h ? `${h}:` : '') + String(m).padStart(h ? 2 : 1, '0') + ':' + String(x).padStart(2, '0');
}
function fmtDate(d: string) {
  return new Date(d.replace(' ', 'T') + (d.endsWith('Z') ? '' : 'Z')).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const MAX_PHOTOS = 150;
// Natural order ("img2" before "img10"), the same order the server uses.
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const sortPhotos = (files: File[]) => [...files].sort((a, b) => naturalCollator.compare(a.name, b.name));
const isImage = (f: File) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|heic|heif|tiff?|bmp|avif)$/i.test(f.name);

const statusPill: Record<VideoRow['status'], string> = {
  ready: 'bg-green-100 text-green-700',
  processing: 'bg-amber-100 text-amber-700',
  error: 'bg-red-100 text-red-700',
};

export default function VideoVuePage() {
  const { user } = useAuthStore();
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  // VideoVue is opt-in for non-admins: granted explicitly from User Management.
  const canUse = isAdmin || user?.permissions?.videovue === true;
  const [videos, setVideos] = useState<VideoRow[]>([]);
  const [ffmpeg, setFfmpeg] = useState(true);
  const [sharpOk, setSharpOk] = useState(true); // image library needed for photo sets
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [file, setFile] = useState<File | null>(null);
  // Upload mode: one video file, or a set of photos rendered into a slideshow.
  const [mode, setMode] = useState<'video' | 'photos'>('video');
  const [photos, setPhotos] = useState<File[]>([]);
  const [seconds, setSeconds] = useState(4);
  const [transition, setTransition] = useState<'fade' | 'cut'>('fade');
  const photoInput = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Views panel: which video it is filtered to ('' = all) and whether it is open.
  const [viewsVideo, setViewsVideo] = useState<string>('');
  const [viewsOpen, setViewsOpen] = useState(false);
  const viewsRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Extension catalogue (browser extensions a video can require to play).
  const [exts, setExts] = useState<ExtDef[]>([]);
  const [uploadExtId, setUploadExtId] = useState('');

  const load = async () => {
    try {
      const { data } = await api.get('/videos');
      setVideos(data.videos || []);
      setFfmpeg(data.ffmpeg !== false);
      setSharpOk(data.sharp !== false);
    } catch (e: any) {
      if (e.response?.status !== 403) toast.error('Failed to load videos');
    } finally { setLoading(false); }
  };
  const loadExts = async () => {
    try { const { data } = await api.get('/videos/ext'); setExts(data.extensions || []); } catch { /* ignore */ }
  };

  useEffect(() => { if (canUse) { load(); loadExts(); } else setLoading(false); }, [canUse]);
  // Poll while something is processing.
  useEffect(() => {
    if (!videos.some(v => v.status === 'processing')) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [videos]);

  const addPhotos = (incoming: FileList | File[] | null) => {
    if (!incoming) return;
    const fresh = Array.from(incoming).filter(isImage);
    if (fresh.length === 0) { toast.error('Only image files can be added'); return; }
    setPhotos(prev => {
      const seen = new Set(prev.map(f => `${f.name}:${f.size}`));
      const merged = [...prev, ...fresh.filter(f => !seen.has(`${f.name}:${f.size}`))];
      if (merged.length > MAX_PHOTOS) toast.error(`At most ${MAX_PHOTOS} photos per slideshow`);
      return sortPhotos(merged.slice(0, MAX_PHOTOS));
    });
    if (photoInput.current) photoInput.current.value = '';
  };
  const removePhoto = (i: number) => setPhotos(prev => prev.filter((_, j) => j !== i));

  const upload = async () => {
    const fd = new FormData();
    fd.append('title', title.trim());
    fd.append('description', description.trim());
    if (uploadExtId) fd.append('extension_id', uploadExtId);
    if (mode === 'photos') {
      if (photos.length === 0) return;
      fd.append('seconds', String(seconds));
      fd.append('transition', transition);
      for (const p of photos) fd.append('photos', p);
    } else {
      if (!file) return;
      fd.append('file', file);
    }
    setProgress(0);
    try {
      await api.post(mode === 'photos' ? '/videos/photos' : '/videos', fd, {
        timeout: 0,
        onUploadProgress: (e) => { if (e.total) setProgress(Math.round((e.loaded / e.total) * 100)); },
      });
      toast.success(mode === 'photos' ? 'Photos uploaded, building the slideshow…' : 'Uploaded, processing…');
      setFile(null); setPhotos([]); setTitle(''); setDescription('');
      if (fileInput.current) fileInput.current.value = '';
      load();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Upload failed');
    } finally { setProgress(null); }
  };

  const copy = async (v: VideoRow) => {
    try { await navigator.clipboard.writeText(v.share_url); setCopied(v.id); setTimeout(() => setCopied(null), 1500); }
    catch { toast.error('Could not copy'); }
  };
  const rotate = async (v: VideoRow) => {
    if (!confirm('Create a new link? The current link will stop working for everyone.')) return;
    try { await api.post(`/videos/${v.id}/share/rotate`); toast.success('New link created'); load(); } catch { toast.error('Failed'); }
  };
  const toggle = async (v: VideoRow) => {
    try { await api.put(`/videos/${v.id}`, { enabled: !v.enabled }); load(); } catch { toast.error('Failed'); }
  };
  const remove = async (v: VideoRow) => {
    if (!confirm(`Delete "${v.title}" permanently?`)) return;
    try { await api.delete(`/videos/${v.id}`); toast.success('Deleted'); load(); } catch { toast.error('Failed'); }
  };
  // The eye button opens the Views panel filtered to that video.
  const showViews = (v: VideoRow) => {
    setViewsVideo(v.id); setViewsOpen(true);
    setTimeout(() => viewsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  // Assign (or clear) which extension a video requires to play.
  const setVideoExt = async (v: VideoRow, extId: string) => {
    try { await api.put(`/videos/${v.id}`, { extension_id: extId }); load(); }
    catch { toast.error('Failed to set extension'); }
  };

  if (!canUse) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center">
          <Shield size={48} className="text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500">VideoVue access required</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-gray-50 overflow-y-auto">
      <div className="bg-white border-b border-gray-200 px-6 py-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-red-500 text-white flex items-center justify-center"><Video size={20} /></div>
          <div>
            <h1 className="text-xl font-semibold text-gray-900">VideoVue</h1>
            <p className="text-sm text-gray-500">Protected videos. Share a link; it plays only with the VideoVue extension installed, no account needed.</p>
          </div>
        </div>
      </div>

      <div className="p-6 max-w-5xl w-full mx-auto space-y-6">
        {!ffmpeg && (
          <div className="flex items-center gap-2 bg-red-50 text-red-700 border border-red-200 rounded-lg px-4 py-3 text-sm">
            <AlertCircle size={16} /> ffmpeg is not installed on the server, uploads will fail until it is.
          </div>
        )}

        {/* Upload */}
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
            <h2 className="font-semibold text-gray-900 flex items-center gap-2"><Upload size={16} /> {mode === 'photos' ? 'Upload a photo set' : 'Upload a video'}</h2>
            <div className="inline-flex rounded-lg border border-gray-200 p-0.5 bg-gray-50 text-sm">
              <button onClick={() => setMode('video')} disabled={progress !== null}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 ${mode === 'video' ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-800'}`}><Video size={14} /> Video</button>
              <button onClick={() => setMode('photos')} disabled={progress !== null}
                className={`px-3 py-1 rounded-md flex items-center gap-1.5 ${mode === 'photos' ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-800'}`}><Images size={14} /> Photos</button>
            </div>
          </div>
          {mode === 'photos' && (
            <p className="text-xs text-gray-500 mb-3">The photos play one after another as a video, in file-name order, and get the same protected link as a video.</p>
          )}
          {mode === 'photos' && !sharpOk && (
            <div className="flex items-center gap-2 bg-red-50 text-red-700 border border-red-200 rounded-lg px-4 py-3 text-sm mb-3">
              <AlertCircle size={16} /> The image library (sharp) is not installed on the server, photo sets will fail until it is.
            </div>
          )}
          <div className="grid md:grid-cols-2 gap-4">
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Title <span className="text-gray-400">({mode === 'photos' ? 'defaults to the photo count' : 'defaults to the file name'})</span></label>
                <input value={title} onChange={e => setTitle(e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Description</label>
                <textarea value={description} onChange={e => setDescription(e.target.value)} rows={3} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Required extension <span className="text-gray-400">(which extension plays this video)</span></label>
                <select value={uploadExtId} onChange={e => setUploadExtId(e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
                  <option value="">Default (VideoVue install page)</option>
                  {exts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
                {exts.length === 0 && <p className="text-xs text-gray-400 mt-1">Add extensions below to choose one here.</p>}
              </div>
              {mode === 'photos' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Seconds per photo</label>
                    <input type="number" min={1} max={30} step={0.5} value={seconds}
                      onChange={e => setSeconds(Math.min(30, Math.max(1, Number(e.target.value) || 1)))}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Transition</label>
                    <select value={transition} onChange={e => setTransition(e.target.value as 'fade' | 'cut')} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
                      <option value="fade">Crossfade</option>
                      <option value="cut">Cut</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
            {mode === 'photos' ? (
            <div className="flex flex-col">
              <div
                onClick={() => photoInput.current?.click()}
                onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => { e.preventDefault(); setDragOver(false); addPhotos(e.dataTransfer.files); }}
                className={`flex-1 min-h-[120px] border-2 border-dashed rounded-xl flex flex-col items-center justify-center text-sm cursor-pointer transition p-3 ${dragOver ? 'border-red-400 bg-red-50' : 'border-gray-300 text-gray-500 hover:border-gray-400'}`}
              >
                {photos.length > 0 ? (
                  <div className="w-full" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-medium text-gray-800">{photos.length} photo{photos.length === 1 ? '' : 's'} · {fmtSize(photos.reduce((n, f) => n + f.size, 0))} · about {fmtDur(photos.length * seconds)}</span>
                      <button onClick={() => photoInput.current?.click()} className="text-xs text-red-600 hover:underline">Add more</button>
                    </div>
                    <div className="grid grid-cols-5 sm:grid-cols-6 gap-1.5 max-h-40 overflow-y-auto pr-1">
                      {photos.map((p, i) => <PhotoThumb key={`${p.name}:${p.size}`} file={p} index={i} onRemove={() => removePhoto(i)} />)}
                    </div>
                  </div>
                ) : (
                  <><Images size={22} className="mb-1 text-gray-400" /><span>Drop photos here or click to choose</span><span className="text-xs text-gray-400 mt-1">JPG, PNG, WebP, HEIC · up to {MAX_PHOTOS} photos</span></>
                )}
              </div>
              <input ref={photoInput} type="file" multiple accept="image/*,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif" className="hidden" onChange={e => addPhotos(e.target.files)} />
              {progress !== null && (
                <div className="mt-3">
                  <div className="h-2 bg-gray-200 rounded-full overflow-hidden"><div className="h-full bg-red-500 transition-all" style={{ width: `${progress}%` }} /></div>
                  <div className="text-xs text-gray-500 mt-1">{progress < 100 ? `Uploading… ${progress}%` : 'Building the slideshow…'}</div>
                </div>
              )}
              <button onClick={upload} disabled={photos.length === 0 || progress !== null || !ffmpeg || !sharpOk}
                className="mt-3 bg-red-500 hover:bg-red-600 disabled:opacity-50 text-white rounded-lg px-4 py-2 text-sm font-medium">
                Create slideshow
              </button>
            </div>
            ) : (
            <div className="flex flex-col">
              <div
                onClick={() => fileInput.current?.click()}
                onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) setFile(f); }}
                className={`flex-1 min-h-[120px] border-2 border-dashed rounded-xl flex flex-col items-center justify-center text-sm cursor-pointer transition ${dragOver ? 'border-red-400 bg-red-50' : 'border-gray-300 text-gray-500 hover:border-gray-400'}`}
              >
                {file ? (
                  <><span className="font-medium text-gray-800">{file.name}</span><span className="text-xs text-gray-500">{fmtSize(file.size)}</span></>
                ) : (
                  <><Video size={22} className="mb-1 text-gray-400" /><span>Drop a video here or click to choose</span></>
                )}
              </div>
              <input ref={fileInput} type="file" accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.m4v" className="hidden" onChange={e => setFile(e.target.files?.[0] || null)} />
              {progress !== null && (
                <div className="mt-3">
                  <div className="h-2 bg-gray-200 rounded-full overflow-hidden"><div className="h-full bg-red-500 transition-all" style={{ width: `${progress}%` }} /></div>
                  <div className="text-xs text-gray-500 mt-1">{progress < 100 ? `Uploading… ${progress}%` : 'Processing…'}</div>
                </div>
              )}
              <button onClick={upload} disabled={!file || progress !== null || !ffmpeg}
                className="mt-3 bg-red-500 hover:bg-red-600 disabled:opacity-50 text-white rounded-lg px-4 py-2 text-sm font-medium">
                Upload
              </button>
            </div>
            )}
          </div>
        </div>

        {/* Player extensions catalogue */}
        <ExtManager exts={exts} onChange={loadExts} />

        {/* Library */}
        <div className="bg-white rounded-xl border border-gray-200">
          <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900">Videos</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => { setViewsVideo(''); setViewsOpen(true); setTimeout(() => viewsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }}
                className="text-xs flex items-center gap-1 border border-gray-200 rounded px-2 py-1 hover:bg-gray-50 text-gray-700"><BarChart3 size={13} /> All views</button>
              <button onClick={load} className="text-gray-500 hover:text-gray-800 p-1 rounded" title="Reload"><RefreshCw size={15} /></button>
            </div>
          </div>
          {loading ? (
            <div className="p-8 text-center text-gray-400 text-sm">Loading…</div>
          ) : videos.length === 0 ? (
            <div className="p-8 text-center text-gray-400 text-sm">No videos yet. Upload one above.</div>
          ) : (
            <ul className="divide-y divide-gray-100">
              {videos.map(v => (
                <li key={v.id} className={`px-5 py-4 flex gap-4 items-start ${v.enabled ? '' : 'opacity-60'}`}>
                  <Thumb id={v.id} ready={v.status === 'ready'} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-gray-900 truncate">{v.title}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full ${statusPill[v.status]}`}>{v.status}</span>
                      {v.kind === 'photos' && <span className="text-xs px-2 py-0.5 rounded-full bg-purple-100 text-purple-700 flex items-center gap-1"><Images size={11} /> {v.photo_count ? `${v.photo_count} photos` : 'photos'}</span>}
                      {!v.enabled && <span className="text-xs px-2 py-0.5 rounded-full bg-gray-200 text-gray-600">link disabled</span>}
                    </div>
                    {v.description && <div className="text-sm text-gray-500 truncate">{v.description}</div>}
                    {v.error && <div className="text-xs text-red-600 mt-1">{v.error}</div>}
                    <div className="text-xs text-gray-400 mt-1">{fmtDur(v.duration)} · {fmtSize(v.size)} · {v.views} view{v.views === 1 ? '' : 's'} · {fmtDate(v.created_at)}</div>
                    <div className="mt-2 flex items-center gap-2">
                      <Puzzle size={14} className="text-gray-400 shrink-0" />
                      <select value={v.extension_id || ''} onChange={e => setVideoExt(v, e.target.value)}
                        className="text-xs border border-gray-200 rounded px-2 py-1 bg-white text-gray-700 max-w-[260px]">
                        <option value="">Default (VideoVue install page)</option>
                        {exts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </select>
                      {v.extension_id && !v.extension && <span className="text-xs text-amber-600">extension deleted</span>}
                    </div>
                    {v.status === 'ready' && (
                      <div className="mt-2 flex items-center gap-2">
                        <Link2 size={14} className="text-gray-400 shrink-0" />
                        <input readOnly value={v.share_url} onFocus={e => e.currentTarget.select()}
                          className="flex-1 min-w-0 text-xs bg-gray-50 border border-gray-200 rounded px-2 py-1 text-gray-700 font-mono" />
                        <button onClick={() => copy(v)} className="text-xs flex items-center gap-1 border border-gray-200 rounded px-2 py-1 hover:bg-gray-50">
                          {copied === v.id ? <><Check size={12} className="text-green-600" /> Copied</> : <><Copy size={12} /> Copy link</>}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => showViews(v)} title="Who watched" className="p-2 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"><Eye size={16} /></button>
                    <button onClick={() => rotate(v)} title="New link (old one stops working)" className="p-2 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"><RefreshCw size={16} /></button>
                    <button onClick={() => toggle(v)} title={v.enabled ? 'Disable link' : 'Enable link'} className="p-2 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"><Ban size={16} /></button>
                    <button onClick={() => remove(v)} title="Delete" className="p-2 text-red-500 hover:bg-red-50 rounded"><Trash2 size={16} /></button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Views across all videos, filterable by video and date */}
        <div ref={viewsRef}>
          <ViewsPanel videos={videos} videoId={viewsVideo} onVideoId={setViewsVideo} open={viewsOpen} onToggle={() => setViewsOpen(o => !o)} />
        </div>

        <div className="text-xs text-gray-400 leading-relaxed">
          Viewers need the VideoVue Chrome extension (folder <code>extension-video</code> in the repo; install guide at <a className="underline" href="/watch-assets/install.html" target="_blank" rel="noreferrer">/watch-assets/install.html</a>).
          This stops links from working without the extension. It does not prevent screen recording.
        </div>
      </div>

    </div>
  );
}

// Manage the catalogue of browser extensions a video can require to play.
function ExtManager({ exts, onChange }: { exts: ExtDef[]; onChange: () => void }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');

  const add = async () => {
    if (!name.trim() || !url.trim()) { toast.error('Name and link are required'); return; }
    setSaving(true);
    try { await api.post('/videos/ext', { name: name.trim(), url: url.trim() }); setName(''); setUrl(''); onChange(); toast.success('Extension added'); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Failed'); }
    finally { setSaving(false); }
  };
  const saveEdit = async () => {
    if (!editId) return;
    try { await api.put(`/videos/ext/${editId}`, { name: editName.trim(), url: editUrl.trim() }); setEditId(null); onChange(); toast.success('Saved'); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Failed'); }
  };
  const del = async (x: ExtDef) => {
    if (!confirm(`Delete "${x.name}"? Videos using it will fall back to the default install page.`)) return;
    try { await api.delete(`/videos/ext/${x.id}`); onChange(); toast.success('Deleted'); } catch { toast.error('Failed'); }
  };

  return (
    <div className="bg-white rounded-xl border border-gray-200">
      <div className="px-5 py-3 border-b border-gray-200">
        <h2 className="font-semibold text-gray-900 flex items-center gap-2"><Puzzle size={16} /> Player extensions</h2>
        <p className="text-xs text-gray-500 mt-0.5">The browser extensions a video can require. On the watch page the name is shown and the “Add to Chrome” button points to this link.</p>
      </div>

      {/* Add form */}
      <div className="px-5 py-3 border-b border-gray-100 flex flex-col sm:flex-row gap-2">
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Extension name"
          className="sm:w-48 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
        <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://chrome.google.com/webstore/…"
          onKeyDown={e => e.key === 'Enter' && add()}
          className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
        <button onClick={add} disabled={saving}
          className="flex items-center justify-center gap-1.5 bg-monday-blue hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg px-4 py-2 text-sm font-medium">
          <Plus size={15} /> Add
        </button>
      </div>

      {/* List */}
      {exts.length === 0 ? (
        <div className="p-6 text-center text-gray-400 text-sm">No extensions yet. Add one above.</div>
      ) : (
        <ul className="divide-y divide-gray-100">
          {exts.map(x => (
            <li key={x.id} className="px-5 py-3">
              {editId === x.id ? (
                <div className="flex flex-col sm:flex-row gap-2 items-stretch">
                  <input value={editName} onChange={e => setEditName(e.target.value)} className="sm:w-48 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  <input value={editUrl} onChange={e => setEditUrl(e.target.value)} onKeyDown={e => e.key === 'Enter' && saveEdit()} className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  <button onClick={saveEdit} className="flex items-center gap-1 bg-monday-blue text-white rounded-lg px-3 py-2 text-sm"><Check size={14} /> Save</button>
                  <button onClick={() => setEditId(null)} className="flex items-center gap-1 text-gray-500 hover:bg-gray-100 rounded-lg px-3 py-2 text-sm"><X size={14} /></button>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm text-gray-900 truncate">{x.name}</div>
                    <a href={x.url} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1 max-w-full">
                      <ExternalLink size={11} className="shrink-0" /> <span className="truncate">{x.url}</span>
                    </a>
                  </div>
                  <button onClick={() => { setEditId(x.id); setEditName(x.name); setEditUrl(x.url); }} className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded"><Pencil size={14} /></button>
                  <button onClick={() => del(x)} className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded"><Trash2 size={14} /></button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Thumbnails need the auth header, so fetch as a blob.
function Thumb({ id, ready }: { id: string; ready: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    let url: string | null = null;
    api.get(`/videos/${id}/thumb.jpg`, { responseType: 'blob' }).then(r => { url = URL.createObjectURL(r.data); setSrc(url); }).catch(() => {});
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [id, ready]);
  return (
    <div className="w-28 h-16 rounded-lg bg-gray-200 shrink-0 overflow-hidden flex items-center justify-center text-gray-400">
      {src ? <img src={src} alt="" className="w-full h-full object-cover" /> : <Video size={18} />}
    </div>
  );
}

// Preview tile for a photo waiting to be uploaded; the object URL is released on unmount.
function PhotoThumb({ file, index, onRemove }: { file: File; index: number; onRemove: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return (
    <div className="relative aspect-square rounded-md overflow-hidden bg-gray-100 group" title={file.name}>
      {url && <img src={url} alt="" className="w-full h-full object-cover" onError={() => setUrl(null)} />}
      {!url && <div className="w-full h-full flex items-center justify-center text-[10px] text-gray-400 px-1 text-center break-all">{file.name}</div>}
      <span className="absolute bottom-0.5 left-0.5 text-[10px] bg-black/60 text-white rounded px-1">{index + 1}</span>
      <button onClick={onRemove} title="Remove" className="absolute top-0.5 right-0.5 bg-black/60 text-white rounded p-0.5 opacity-0 group-hover:opacity-100"><X size={11} /></button>
    </div>
  );
}

// ── Views panel ───────────────────────────────────────────────────────────────
// Play log across all videos with video + date filters, totals, a per-day
// breakdown and CSV export. Backend: GET /api/videos/views.
type Range = 'today' | '7d' | '30d' | 'all' | 'custom';
function localDay(d: Date) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// Local calendar day boundary → UTC "YYYY-MM-DD HH:MM:SS" as stored by SQLite.
function utcStamp(day: string, endOfDay: boolean) {
  const [y, m, d] = day.split('-').map(Number);
  const t = endOfDay ? new Date(y, m - 1, d, 23, 59, 59) : new Date(y, m - 1, d, 0, 0, 0);
  return t.toISOString().slice(0, 19).replace('T', ' ');
}
function describeUA(ua: string | null) {
  if (!ua) return '—';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Instagram/.test(ua) ? 'Instagram' : /FBAN|FBAV/.test(ua) ? 'Facebook' : /Telegram/.test(ua) ? 'Telegram' : /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : '';
  return [os, br].filter(Boolean).join(' · ') || ua.slice(0, 30);
}
function ViewsPanel({ videos, videoId, onVideoId, open, onToggle }: { videos: VideoRow[]; videoId: string; onVideoId: (id: string) => void; open: boolean; onToggle: () => void }) {
  const [range, setRange] = useState<Range>('30d');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<ViewsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [showDays, setShowDays] = useState(false);

  // Effective date window for the current range.
  const dateWindow = (): { from: string; to: string } => {
    const today = new Date();
    if (range === 'today') { const d = localDay(today); return { from: d, to: d }; }
    if (range === '7d' || range === '30d') { const s = new Date(today); s.setDate(s.getDate() - (range === '7d' ? 6 : 29)); return { from: localDay(s), to: localDay(today) }; }
    if (range === 'custom') return { from, to };
    return { from: '', to: '' };
  };

  const fetchViews = async (offset = 0) => {
    setLoading(true);
    try {
      const w = dateWindow();
      const params: Record<string, string | number> = { limit: 500, offset, tz: -new Date().getTimezoneOffset() };
      if (videoId) params.video_id = videoId;
      if (w.from) params.from = utcStamp(w.from, false);
      if (w.to) params.to = utcStamp(w.to, true);
      const { data: d } = await api.get('/videos/views', { params });
      setData(prev => offset && prev ? { ...d, views: [...prev.views, ...d.views] } : d);
    } catch { toast.error('Failed to load views'); }
    finally { setLoading(false); }
  };
  useEffect(() => { if (open) fetchViews(0); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [open, videoId, range, from, to]);

  const exportCsv = () => {
    if (!data) return;
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['when_utc', 'video', 'ip', 'via', 'device', 'user_agent'].join(',')];
    for (const r of data.views) lines.push([r.created_at, r.title, r.ip, r.extension_id === 'mobile' ? 'mobile' : r.extension_id || '', describeUA(r.user_agent), r.user_agent].map(esc).join(','));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `videovue-views-${localDay(new Date())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const rangeBtn = (r: Range, label: string) => (
    <button key={r} onClick={() => setRange(r)} className={`px-2.5 py-1 rounded-md text-xs ${range === r ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-800'}`}>{label}</button>
  );

  return (
    <div className="bg-white rounded-xl border border-gray-200">
      <button onClick={onToggle} className="w-full px-5 py-3 flex items-center justify-between text-left">
        <h2 className="font-semibold text-gray-900 flex items-center gap-2"><BarChart3 size={16} /> Views</h2>
        <span className="text-xs text-gray-500">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="border-t border-gray-200">
          <div className="px-5 py-3 flex flex-wrap items-center gap-2 border-b border-gray-100 bg-gray-50/60">
            <select value={videoId} onChange={e => onVideoId(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white max-w-[260px]">
              <option value="">All videos</option>
              {videos.map(v => <option key={v.id} value={v.id}>{v.title}</option>)}
            </select>
            <div className="inline-flex rounded-lg border border-gray-200 p-0.5 bg-gray-100">
              {rangeBtn('today', 'Today')}{rangeBtn('7d', '7 days')}{rangeBtn('30d', '30 days')}{rangeBtn('all', 'All time')}{rangeBtn('custom', 'Dates…')}
            </div>
            {range === 'custom' && (
              <div className="flex items-center gap-1 text-sm">
                <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1 text-sm" />
                <span className="text-gray-400">to</span>
                <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1 text-sm" />
              </div>
            )}
            <div className="flex-1" />
            <button onClick={() => fetchViews(0)} className="text-gray-500 hover:text-gray-800 p-1 rounded" title="Reload"><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button>
            <button onClick={exportCsv} disabled={!data || data.views.length === 0} className="text-xs flex items-center gap-1 border border-gray-200 rounded px-2 py-1 hover:bg-gray-50 disabled:opacity-50 bg-white"><Download size={13} /> CSV</button>
          </div>

          {data && (
            <div className="px-5 py-3 flex flex-wrap gap-x-6 gap-y-1 text-sm border-b border-gray-100">
              <span><span className="font-semibold text-gray-900">{data.total}</span> <span className="text-gray-500">view{data.total === 1 ? '' : 's'}</span></span>
              <span><span className="font-semibold text-gray-900">{data.unique_ips}</span> <span className="text-gray-500">unique IP{data.unique_ips === 1 ? '' : 's'}</span></span>
              {!videoId && data.per_video.length > 1 && <span className="text-gray-500">{data.per_video.length} videos</span>}
              {data.per_day.length > 0 && (
                <button onClick={() => setShowDays(s => !s)} className="text-xs text-red-600 hover:underline">{showDays ? 'Hide per day' : 'Per day'}</button>
              )}
            </div>
          )}
          {data && showDays && (
            <div className="px-5 py-3 border-b border-gray-100 grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-x-4 gap-y-1 text-xs">
              {data.per_day.map(d => <div key={d.day} className="flex justify-between gap-2"><span className="text-gray-500">{d.day}</span><span className="font-medium text-gray-900">{d.n}</span></div>)}
            </div>
          )}
          {data && !videoId && data.per_video.length > 1 && (
            <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap gap-1.5">
              {data.per_video.map(v => (
                <button key={v.video_id} onClick={() => onVideoId(v.video_id)} className="text-xs border border-gray-200 rounded-full px-2.5 py-0.5 hover:bg-gray-50 text-gray-700" title="Filter to this video">
                  {v.title} <span className="font-semibold">{v.n}</span>
                </button>
              ))}
            </div>
          )}

          {!data ? (
            <div className="p-6 text-sm text-gray-400 text-center">{loading ? 'Loading…' : ''}</div>
          ) : data.views.length === 0 ? (
            <div className="p-6 text-sm text-gray-400 text-center">No views in this period</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-gray-500">
                  <tr><th className="text-left px-5 py-2">When</th>{!videoId && <th className="text-left px-2 py-2">Video</th>}<th className="text-left px-2 py-2">IP</th><th className="text-left px-2 py-2">Via</th><th className="text-left px-2 py-2">Device</th></tr>
                </thead>
                <tbody>
                  {data.views.map((r, i) => (
                    <tr key={i} className="border-t border-gray-100">
                      <td className="px-5 py-2 whitespace-nowrap">{fmtDate(r.created_at)}</td>
                      {!videoId && <td className="px-2 py-2 max-w-[220px] truncate" title={r.title}>{r.title}</td>}
                      <td className="px-2 py-2 font-mono text-xs whitespace-nowrap">{r.ip || '—'}</td>
                      <td className="px-2 py-2 text-xs whitespace-nowrap">{r.extension_id === 'mobile' ? <span className="text-gray-700">Mobile</span> : r.extension_id ? <span className="font-mono" title={r.extension_id}>ext {r.extension_id.slice(0, 8)}…</span> : '—'}</td>
                      <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap" title={r.user_agent || ''}>{describeUA(r.user_agent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.views.length < data.total && (
                <div className="p-3 text-center border-t border-gray-100">
                  <button onClick={() => fetchViews(data.views.length)} disabled={loading} className="text-xs border border-gray-200 rounded px-3 py-1 hover:bg-gray-50 disabled:opacity-50">
                    {loading ? 'Loading…' : `Load more (${data.total - data.views.length} more)`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
