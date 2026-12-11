import { useEffect, useRef, useState } from 'react';
import { Video, Upload, Link2, RefreshCw, Trash2, Eye, Copy, Check, AlertCircle, Shield, Ban, Puzzle, Plus, Pencil, X, ExternalLink, Images, BarChart3, Download, Megaphone, Tag, Search, MousePointerClick } from 'lucide-react';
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
  category: string | null;
  lang: string;
  banner_refs: BannerRef[];
}
// Banners shown under the player (backend: videoBanners.js).
interface BannerRow { id: string; name: string; file: string; url: string; width: number | null; height: number | null; size: number | null; link: string; lang: string; country: string; device: 'desktop' | 'mobile' | 'both'; set_name: string; enabled: boolean; impressions: number; clicks: number; created_at: string }
interface BannerRef { kind: 'banner' | 'set'; ref: string }
interface BannersData { banners: BannerRow[]; sets: string[]; settings: { default_lang: string; rotate_sec: number }; geoip: boolean; default_refs: BannerRef[]; max_mb: number }
interface ViewRow { created_at: string; video_id: string; title: string; extension_id: string | null; ip: string | null; user_agent: string | null }
interface ViewsData { views: ViewRow[]; total: number; unique_ips: number; per_video: { video_id: string; title: string; n: number }[]; per_day: { day: string; n: number }[]; limit: number; offset: number }
interface ExtDef { id: string; name: string; url: string; detect?: string | null; created_at?: string }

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

// Languages offered for videos and banners (ISO 639-1); names from the browser.
const LANGS = ['en', 'es', 'pt', 'fr', 'de', 'it', 'nl', 'ru', 'uk', 'pl', 'cs', 'sk', 'ro', 'hu', 'bg', 'el', 'tr', 'ar', 'he', 'fa', 'hi', 'bn', 'ur', 'id', 'ms', 'th', 'vi', 'tl', 'zh', 'ja', 'ko', 'sv', 'no', 'da', 'fi', 'et', 'lv', 'lt', 'sr', 'hr', 'sl', 'ca', 'sw'];
const COUNTRIES = ['US', 'GB', 'CA', 'AU', 'NZ', 'IE', 'ES', 'MX', 'AR', 'CO', 'CL', 'PE', 'VE', 'EC', 'UY', 'PY', 'BO', 'CR', 'PA', 'DO', 'GT', 'CU', 'PT', 'BR', 'FR', 'BE', 'CH', 'LU', 'DE', 'AT', 'IT', 'NL', 'SE', 'NO', 'DK', 'FI', 'IS', 'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'GR', 'TR', 'UA', 'RU', 'BY', 'KZ', 'RS', 'HR', 'SI', 'BA', 'MK', 'AL', 'EE', 'LV', 'LT', 'IL', 'AE', 'SA', 'QA', 'KW', 'EG', 'MA', 'DZ', 'TN', 'ZA', 'NG', 'KE', 'GH', 'IN', 'PK', 'BD', 'LK', 'NP', 'ID', 'MY', 'SG', 'TH', 'VN', 'PH', 'JP', 'KR', 'CN', 'HK', 'TW'];
const langNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch { return null; } })();
const regionNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch { return null; } })();
const langName = (c: string) => { if (!c) return ''; try { return langNames?.of(c) || c.toUpperCase(); } catch { return c.toUpperCase(); } };
const countryName = (c: string) => { if (!c) return ''; try { return regionNames?.of(c) || c; } catch { return c; } };
const SIZE_NAMES: Record<string, string> = { '728x90': 'Leaderboard', '970x90': 'Large leaderboard', '970x250': 'Billboard', '300x250': 'Medium rectangle', '336x280': 'Large rectangle', '320x50': 'Mobile banner', '320x100': 'Large mobile banner', '300x50': 'Mobile banner', '300x600': 'Half page', '160x600': 'Skyscraper', '468x60': 'Banner', '250x250': 'Square', '200x200': 'Small square' };
const sizeLabel = (w: number | null, h: number | null) => w && h ? `${w}×${h}${SIZE_NAMES[`${w}x${h}`] ? ` ${SIZE_NAMES[`${w}x${h}`]}` : ''}` : '—';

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
  // Categories (free text, e.g. the model's name) and language per video.
  const [categories, setCategories] = useState<string[]>([]);
  const [uploadCategory, setUploadCategory] = useState('');
  const [uploadLang, setUploadLang] = useState('en');
  // Library filters.
  const [q, setQ] = useState('');
  const [filterCat, setFilterCat] = useState('');
  const [filterLang, setFilterLang] = useState('');
  // Inline edit of title / description / category / language.
  const [editId, setEditId] = useState<string | null>(null);
  const [edit, setEdit] = useState({ title: '', description: '', category: '', lang: 'en' });
  // Banners: catalogue + per-video assignment modal.
  const [bannersData, setBannersData] = useState<BannersData | null>(null);
  const [bannersOpen, setBannersOpen] = useState(false);
  const [assignVideo, setAssignVideo] = useState<VideoRow | null>(null);

  const load = async () => {
    try {
      const { data } = await api.get('/videos');
      setVideos(data.videos || []);
      setFfmpeg(data.ffmpeg !== false);
      setSharpOk(data.sharp !== false);
      setCategories(data.categories || []);
    } catch (e: any) {
      if (e.response?.status !== 403) toast.error('Failed to load videos');
    } finally { setLoading(false); }
  };
  const loadExts = async () => {
    try { const { data } = await api.get('/videos/ext'); setExts(data.extensions || []); } catch { /* ignore */ }
  };
  const loadBanners = async () => {
    try { const { data } = await api.get('/videos/banners'); setBannersData(data); } catch { /* ignore */ }
  };

  useEffect(() => { if (canUse) { load(); loadExts(); loadBanners(); } else setLoading(false); }, [canUse]);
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
    fd.append('category', uploadCategory.trim());
    fd.append('lang', uploadLang);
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
      setFile(null); setPhotos([]); setTitle(''); setDescription(''); setUploadCategory('');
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
  const startEdit = (v: VideoRow) => { setEditId(v.id); setEdit({ title: v.title, description: v.description || '', category: v.category || '', lang: v.lang || 'en' }); };
  const saveEdit = async () => {
    if (!editId) return;
    if (!edit.title.trim()) { toast.error('Title is required'); return; }
    try { await api.put(`/videos/${editId}`, { title: edit.title.trim(), description: edit.description.trim(), category: edit.category.trim(), lang: edit.lang }); setEditId(null); toast.success('Saved'); load(); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Failed to save'); }
  };
  // Assign (or clear) which extension a video requires to play.
  const setVideoExt = async (v: VideoRow, extId: string) => {
    try { await api.put(`/videos/${v.id}`, { extension_id: extId }); load(); }
    catch { toast.error('Failed to set extension'); }
  };

  const videoLangs = Array.from(new Set(videos.map(v => v.lang || 'en'))).sort();
  const shown = videos.filter(v => (!filterCat || v.category === filterCat) && (!filterLang || v.lang === filterLang)
    && (!q.trim() || `${v.title} ${v.description || ''} ${v.category || ''}`.toLowerCase().includes(q.trim().toLowerCase())));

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
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Category <span className="text-gray-400">(e.g. model name)</span></label>
                  <input list="vv-categories" value={uploadCategory} onChange={e => setUploadCategory(e.target.value)} placeholder="Optional" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  <datalist id="vv-categories">{categories.map(c => <option key={c} value={c} />)}</datalist>
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Language</label>
                  <select value={uploadLang} onChange={e => setUploadLang(e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
                    {LANGS.map(l => <option key={l} value={l}>{langName(l)}</option>)}
                  </select>
                </div>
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
          <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between gap-3 flex-wrap">
            <h2 className="font-semibold text-gray-900">Videos <span className="text-xs font-normal text-gray-400">{shown.length === videos.length ? videos.length : `${shown.length} of ${videos.length}`}</span></h2>
            <div className="flex items-center gap-2 flex-wrap">
              <div className="relative">
                <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search" className="text-xs border border-gray-200 rounded pl-6 pr-2 py-1 w-36" />
              </div>
              {categories.length > 0 && (
                <select value={filterCat} onChange={e => setFilterCat(e.target.value)} className="text-xs border border-gray-200 rounded px-2 py-1 bg-white max-w-[160px]">
                  <option value="">All categories</option>
                  {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              )}
              <select value={filterLang} onChange={e => setFilterLang(e.target.value)} className="text-xs border border-gray-200 rounded px-2 py-1 bg-white">
                <option value="">All languages</option>
                {videoLangs.map(l => <option key={l} value={l}>{langName(l)}</option>)}
              </select>
              <button onClick={() => { setViewsVideo(''); setViewsOpen(true); setTimeout(() => viewsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }}
                className="text-xs flex items-center gap-1 border border-gray-200 rounded px-2 py-1 hover:bg-gray-50 text-gray-700"><BarChart3 size={13} /> All views</button>
              <button onClick={load} className="text-gray-500 hover:text-gray-800 p-1 rounded" title="Reload"><RefreshCw size={15} /></button>
            </div>
          </div>
          {loading ? (
            <div className="p-8 text-center text-gray-400 text-sm">Loading…</div>
          ) : videos.length === 0 ? (
            <div className="p-8 text-center text-gray-400 text-sm">No videos yet. Upload one above.</div>
          ) : shown.length === 0 ? (
            <div className="p-8 text-center text-gray-400 text-sm">No videos match the filters.</div>
          ) : (
            <ul className="divide-y divide-gray-100">
              {shown.map(v => (
                <li key={v.id} className={`px-5 py-4 flex gap-4 items-start ${v.enabled ? '' : 'opacity-60'}`}>
                  <Thumb id={v.id} ready={v.status === 'ready'} />
                  <div className="flex-1 min-w-0">
                    {editId === v.id ? (
                      <div className="space-y-2 mb-2">
                        <input value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} placeholder="Title" autoFocus
                          onKeyDown={e => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditId(null); }}
                          className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-medium" />
                        <textarea value={edit.description} onChange={e => setEdit({ ...edit, description: e.target.value })} placeholder="Description" rows={2}
                          className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm" />
                        <div className="flex flex-wrap gap-2 items-center">
                          <input list="vv-categories" value={edit.category} onChange={e => setEdit({ ...edit, category: e.target.value })} placeholder="Category (e.g. model name)"
                            onKeyDown={e => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditId(null); }}
                            className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm w-56" />
                          <select value={edit.lang} onChange={e => setEdit({ ...edit, lang: e.target.value })} className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white">
                            {LANGS.map(l => <option key={l} value={l}>{langName(l)}</option>)}
                          </select>
                          <button onClick={saveEdit} className="flex items-center gap-1 bg-monday-blue text-white rounded-lg px-3 py-1.5 text-sm"><Check size={14} /> Save</button>
                          <button onClick={() => setEditId(null)} className="flex items-center gap-1 text-gray-500 hover:bg-gray-100 rounded-lg px-3 py-1.5 text-sm"><X size={14} /> Cancel</button>
                        </div>
                      </div>
                    ) : (<>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-gray-900 truncate">{v.title}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full ${statusPill[v.status]}`}>{v.status}</span>
                      {v.kind === 'photos' && <span className="text-xs px-2 py-0.5 rounded-full bg-purple-100 text-purple-700 flex items-center gap-1"><Images size={11} /> {v.photo_count ? `${v.photo_count} photos` : 'photos'}</span>}
                      {v.category && <button onClick={() => setFilterCat(v.category || '')} title="Filter by this category" className="text-xs px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 flex items-center gap-1 hover:bg-blue-100"><Tag size={11} /> {v.category}</button>}
                      <button onClick={() => setFilterLang(v.lang)} title="Filter by this language" className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 hover:bg-gray-200">{langName(v.lang)}</button>
                      {!v.enabled && <span className="text-xs px-2 py-0.5 rounded-full bg-gray-200 text-gray-600">link disabled</span>}
                    </div>
                    {v.description && <div className="text-sm text-gray-500 truncate">{v.description}</div>}
                    </>)}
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
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                      <Megaphone size={14} className="text-gray-400 shrink-0" />
                      <span className="text-xs text-gray-600">{describeRefs(v.banner_refs, bannersData)}</span>
                      <button onClick={() => setAssignVideo(v)} className="text-xs border border-gray-200 rounded px-2 py-0.5 hover:bg-gray-50 text-gray-700">Choose banners</button>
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
                    <button onClick={() => editId === v.id ? setEditId(null) : startEdit(v)} title="Rename / edit" className="p-2 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"><Pencil size={16} /></button>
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

        {/* Banners shown under the player */}
        <BannersPanel data={bannersData} open={bannersOpen} onToggle={() => setBannersOpen(o => !o)} reload={loadBanners} />
        {assignVideo && bannersData && (
          <AssignModal video={assignVideo} data={bannersData} onClose={() => setAssignVideo(null)}
            onSaved={() => { setAssignVideo(null); load(); }} />
        )}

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
  const [detect, setDetect] = useState('');
  const [saving, setSaving] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editDetect, setEditDetect] = useState('');

  const add = async () => {
    if (!name.trim() || !url.trim()) { toast.error('Name and link are required'); return; }
    setSaving(true);
    try { await api.post('/videos/ext', { name: name.trim(), url: url.trim(), detect: detect.trim() }); setName(''); setUrl(''); setDetect(''); onChange(); toast.success('Extension added'); }
    catch (e: any) { toast.error(e.response?.data?.error || 'Failed'); }
    finally { setSaving(false); }
  };
  const saveEdit = async () => {
    if (!editId) return;
    try { await api.put(`/videos/ext/${editId}`, { name: editName.trim(), url: editUrl.trim(), detect: editDetect.trim() }); setEditId(null); onChange(); toast.success('Saved'); }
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
        <p className="text-xs text-gray-500 mt-0.5">The browser extensions a video can require. On the watch page the name is shown and the “Add to Chrome” button points to this link.
          For a third-party extension that publishes a detection image (e.g. Engine Switch), paste its <code>chrome-extension://…/file.png</code> address: when that image loads on the watch page the video plays.</p>
      </div>

      {/* Add form */}
      <div className="px-5 py-3 border-b border-gray-100 flex flex-col gap-2">
        <div className="flex flex-col sm:flex-row gap-2">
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
        <input value={detect} onChange={e => setDetect(e.target.value)} placeholder="Detection image (optional): chrome-extension://gljfnjanbnfjclhhpjlpbkghghboolam/es-installed.png"
          onKeyDown={e => e.key === 'Enter' && add()}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono" />
      </div>

      {/* List */}
      {exts.length === 0 ? (
        <div className="p-6 text-center text-gray-400 text-sm">No extensions yet. Add one above.</div>
      ) : (
        <ul className="divide-y divide-gray-100">
          {exts.map(x => (
            <li key={x.id} className="px-5 py-3">
              {editId === x.id ? (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-col sm:flex-row gap-2 items-stretch">
                    <input value={editName} onChange={e => setEditName(e.target.value)} className="sm:w-48 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                    <input value={editUrl} onChange={e => setEditUrl(e.target.value)} onKeyDown={e => e.key === 'Enter' && saveEdit()} className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                    <button onClick={saveEdit} className="flex items-center gap-1 bg-monday-blue text-white rounded-lg px-3 py-2 text-sm"><Check size={14} /> Save</button>
                    <button onClick={() => setEditId(null)} className="flex items-center gap-1 text-gray-500 hover:bg-gray-100 rounded-lg px-3 py-2 text-sm"><X size={14} /></button>
                  </div>
                  <input value={editDetect} onChange={e => setEditDetect(e.target.value)} onKeyDown={e => e.key === 'Enter' && saveEdit()} placeholder="Detection image (optional): chrome-extension://<id>/<file>" className="border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono" />
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm text-gray-900 truncate">{x.name}</div>
                    <a href={x.url} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1 max-w-full">
                      <ExternalLink size={11} className="shrink-0" /> <span className="truncate">{x.url}</span>
                    </a>
                    {x.detect && <div className="text-xs text-gray-500 font-mono truncate" title="Detected on the watch page by loading this image">detect: chrome-extension://{x.detect}</div>}
                  </div>
                  <button onClick={() => { setEditId(x.id); setEditName(x.name); setEditUrl(x.url); setEditDetect(x.detect ? `chrome-extension://${x.detect}` : ''); }} className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded"><Pencil size={14} /></button>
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

// ── Banners ───────────────────────────────────────────────────────────────────
// Banner images shown under the player on the watch page. Each has a
// description, link, language, optional countries, a device target and an
// optional set (campaign). Videos are assigned banners and/or sets; videos
// without an assignment use the default assignment. Backend: videoBanners.js.
function describeRefs(refs: BannerRef[], data: BannersData | null): string {
  if (!refs || refs.length === 0) {
    const n = data ? data.default_refs.length : 0;
    return n ? `Default banners (${describeRefs(data!.default_refs, null)})` : 'Default banners (none set)';
  }
  const sets = refs.filter(r => r.kind === 'set').length;
  const singles = refs.filter(r => r.kind === 'banner').length;
  return [sets ? `${sets} set${sets === 1 ? '' : 's'}` : '', singles ? `${singles} banner${singles === 1 ? '' : 's'}` : ''].filter(Boolean).join(' + ');
}
const deviceLabel: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile', both: 'Desktop + mobile' };

function BannersPanel({ data, open, onToggle, reload }: { data: BannersData | null; open: boolean; onToggle: () => void; reload: () => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [name, setName] = useState('');
  const [link, setLink] = useState('');
  const [lang, setLang] = useState('en');
  const [country, setCountry] = useState('');
  const [setNm, setSetNm] = useState('');
  const [device, setDevice] = useState<'auto' | 'desktop' | 'mobile' | 'both'>('auto');
  const [saving, setSaving] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [e, setE] = useState({ name: '', link: '', lang: '', country: '', set_name: '', device: 'both' });
  const [defaultLang, setDefaultLang] = useState('en');
  const [rotate, setRotate] = useState(8);
  const [defaultRefs, setDefaultRefs] = useState<BannerRef[]>([]);
  const [showDefault, setShowDefault] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { if (data) { setDefaultLang(data.settings.default_lang); setRotate(data.settings.rotate_sec); setDefaultRefs(data.default_refs); } }, [data]);

  const uploadBanners = async () => {
    if (files.length === 0) return;
    const fd = new FormData();
    for (const f of files) fd.append('images', f);
    fd.append('name', name.trim()); fd.append('link', link.trim()); fd.append('lang', lang); fd.append('country', country); fd.append('set_name', setNm.trim()); fd.append('device', device);
    setSaving(true);
    try {
      const { data: r } = await api.post('/videos/banners', fd, { timeout: 0 });
      toast.success(`${r.banners.length} banner${r.banners.length === 1 ? '' : 's'} added${r.skipped ? `, ${r.skipped} skipped` : ''}`);
      setFiles([]); setName(''); setLink(''); if (input.current) input.current.value = '';
      reload();
    } catch (err: any) { toast.error(err.response?.data?.error || 'Upload failed'); }
    finally { setSaving(false); }
  };
  const startEdit = (b: BannerRow) => { setEditId(b.id); setE({ name: b.name, link: b.link, lang: b.lang, country: b.country, set_name: b.set_name, device: b.device }); };
  const saveEdit = async () => {
    if (!editId) return;
    try { await api.put(`/videos/banners/${editId}`, e); setEditId(null); toast.success('Saved'); reload(); }
    catch (err: any) { toast.error(err.response?.data?.error || 'Failed'); }
  };
  const toggle = async (b: BannerRow) => { try { await api.put(`/videos/banners/${b.id}`, { enabled: !b.enabled }); reload(); } catch { toast.error('Failed'); } };
  const del = async (b: BannerRow) => {
    if (!confirm(`Delete banner "${b.name}"?`)) return;
    try { await api.delete(`/videos/banners/${b.id}`); reload(); toast.success('Deleted'); } catch { toast.error('Failed'); }
  };
  const saveSettings = async () => {
    try { await api.put('/videos/banners/settings', { default_lang: defaultLang, rotate_sec: rotate }); toast.success('Settings saved'); reload(); } catch { toast.error('Failed'); }
  };
  const saveDefault = async () => {
    try { await api.put('/videos/banners/default', { refs: defaultRefs }); toast.success('Default banners saved'); reload(); } catch { toast.error('Failed'); }
  };

  const banners = data?.banners || [];
  const bySet = new Map<string, BannerRow[]>();
  for (const b of banners) { const k = b.set_name || ''; if (!bySet.has(k)) bySet.set(k, []); bySet.get(k)!.push(b); }

  return (
    <div className="bg-white rounded-xl border border-gray-200">
      <button onClick={onToggle} className="w-full px-5 py-3 flex items-center justify-between text-left">
        <h2 className="font-semibold text-gray-900 flex items-center gap-2"><Megaphone size={16} /> Banners <span className="text-xs font-normal text-gray-400">{banners.length}</span></h2>
        <span className="text-xs text-gray-500">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="border-t border-gray-200">
          <p className="px-5 pt-3 text-xs text-gray-500">
            Banners show under the player on the watch page and rotate. Sizes: desktop <b>728×90</b> or <b>300×250</b>; phones <b>320×50</b>, <b>320×100</b> or <b>300×250</b> (300×250 works on both).
            Viewers get the banners in their <b>browser language</b> (then the video's language, then the default language); a banner limited to countries is shown only to viewers located there (by IP).
            {data && !data.geoip && <span className="text-amber-600"> Country lookup is off on this server (install geoip-country).</span>}
          </p>

          {/* Upload */}
          <div className="px-5 py-4 border-b border-gray-100 grid md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <input value={name} onChange={ev => setName(ev.target.value)} placeholder="Description (e.g. Summer promo, Spanish)" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
              <input value={link} onChange={ev => setLink(ev.target.value)} placeholder="Click link https://… (optional)" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Language</label>
                  <select value={lang} onChange={ev => setLang(ev.target.value)} className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm bg-white">
                    <option value="">Any language</option>
                    {LANGS.map(l => <option key={l} value={l}>{langName(l)}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Countries <span className="text-gray-400">(codes, blank = all)</span></label>
                  <input list="vv-countries" value={country} onChange={ev => setCountry(ev.target.value.toUpperCase())} placeholder="ES, MX, AR" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  <datalist id="vv-countries">{COUNTRIES.map(c => <option key={c} value={c}>{countryName(c)}</option>)}</datalist>
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Set <span className="text-gray-400">(campaign, optional)</span></label>
                  <input list="vv-sets" value={setNm} onChange={ev => setSetNm(ev.target.value)} placeholder="e.g. Summer promo" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                  <datalist id="vv-sets">{(data?.sets || []).map(x => <option key={x} value={x} />)}</datalist>
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Show on</label>
                  <select value={device} onChange={ev => setDevice(ev.target.value as any)} className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm bg-white">
                    <option value="auto">Auto (from the size)</option>
                    <option value="desktop">Desktop</option>
                    <option value="mobile">Mobile</option>
                    <option value="both">Desktop + mobile</option>
                  </select>
                </div>
              </div>
            </div>
            <div className="flex flex-col">
              <div onClick={() => input.current?.click()}
                onDragOver={ev => ev.preventDefault()}
                onDrop={ev => { ev.preventDefault(); setFiles(Array.from(ev.dataTransfer.files).filter(f => /^image\//.test(f.type))); }}
                className="flex-1 min-h-[110px] border-2 border-dashed border-gray-300 rounded-xl flex flex-col items-center justify-center text-sm text-gray-500 cursor-pointer hover:border-gray-400 p-3 text-center">
                {files.length ? <span className="text-gray-800 font-medium">{files.length === 1 ? files[0].name : `${files.length} images`}</span>
                  : <><Megaphone size={22} className="mb-1 text-gray-400" /><span>Drop banner images here or click to choose</span><span className="text-xs text-gray-400 mt-1">PNG, JPG, GIF, WebP · several at once share the fields on the left</span></>}
              </div>
              <input ref={input} type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" className="hidden" onChange={ev => setFiles(Array.from(ev.target.files || []))} />
              <button onClick={uploadBanners} disabled={files.length === 0 || saving}
                className="mt-3 bg-monday-blue hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1.5"><Plus size={15} /> Add banner{files.length > 1 ? 's' : ''}</button>
            </div>
          </div>

          {/* Settings + default assignment */}
          <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap items-center gap-3 text-sm bg-gray-50/60">
            <label className="flex items-center gap-2 text-xs text-gray-600">Default language
              <select value={defaultLang} onChange={ev => setDefaultLang(ev.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                {LANGS.map(l => <option key={l} value={l}>{langName(l)}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-600">Rotate every
              <input type="number" min={3} max={120} value={rotate} onChange={ev => setRotate(Math.max(3, Math.min(120, Number(ev.target.value) || 8)))} className="border border-gray-300 rounded px-2 py-1 text-xs w-16" /> s
            </label>
            <button onClick={saveSettings} className="text-xs border border-gray-200 rounded px-2 py-1 bg-white hover:bg-gray-50">Save settings</button>
            <div className="flex-1" />
            <button onClick={() => setShowDefault(s => !s)} className="text-xs text-red-600 hover:underline">
              {showDefault ? 'Hide default banners' : `Default banners for videos without their own (${describeRefs(defaultRefs, null) || 'none'})`}
            </button>
          </div>
          {showDefault && data && (
            <div className="px-5 py-3 border-b border-gray-100">
              <p className="text-xs text-gray-500 mb-2">Shown under every video that has no banners of its own.</p>
              <BannerPicker data={data} refs={defaultRefs} onChange={setDefaultRefs} />
              <button onClick={saveDefault} className="mt-2 text-xs bg-monday-blue text-white rounded px-3 py-1.5">Save default banners</button>
            </div>
          )}

          {/* List */}
          {banners.length === 0 ? (
            <div className="p-6 text-center text-gray-400 text-sm">No banners yet. Add one above.</div>
          ) : (
            <ul className="divide-y divide-gray-100">
              {Array.from(bySet.entries()).map(([set, list]) => (
                <li key={set || '(none)'} className="px-5 py-3">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{set ? `Set: ${set}` : 'No set'} <span className="font-normal normal-case text-gray-400">· {list.length}</span></div>
                  <ul className="space-y-3">
                    {list.map(b => (
                      <li key={b.id} className={`flex gap-3 items-start ${b.enabled ? '' : 'opacity-50'}`}>
                        <a href={b.url} target="_blank" rel="noreferrer" className="shrink-0 bg-gray-100 rounded-md overflow-hidden border border-gray-200" title="Open image">
                          <img src={b.url} alt="" className="max-w-[180px] max-h-[60px] object-contain block" />
                        </a>
                        <div className="flex-1 min-w-0">
                          {editId === b.id ? (
                            <div className="space-y-1.5">
                              <input value={e.name} onChange={ev => setE({ ...e, name: ev.target.value })} placeholder="Description" className="w-full border border-gray-300 rounded px-2 py-1 text-sm" />
                              <input value={e.link} onChange={ev => setE({ ...e, link: ev.target.value })} placeholder="Click link" className="w-full border border-gray-300 rounded px-2 py-1 text-sm" />
                              <div className="flex flex-wrap gap-1.5 items-center">
                                <select value={e.lang} onChange={ev => setE({ ...e, lang: ev.target.value })} className="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                                  <option value="">Any language</option>{LANGS.map(l => <option key={l} value={l}>{langName(l)}</option>)}
                                </select>
                                <input list="vv-countries" value={e.country} onChange={ev => setE({ ...e, country: ev.target.value.toUpperCase() })} placeholder="Countries" className="border border-gray-300 rounded px-2 py-1 text-xs w-28" />
                                <input list="vv-sets" value={e.set_name} onChange={ev => setE({ ...e, set_name: ev.target.value })} placeholder="Set" className="border border-gray-300 rounded px-2 py-1 text-xs w-32" />
                                <select value={e.device} onChange={ev => setE({ ...e, device: ev.target.value })} className="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                                  <option value="desktop">Desktop</option><option value="mobile">Mobile</option><option value="both">Desktop + mobile</option>
                                </select>
                                <button onClick={saveEdit} className="flex items-center gap-1 bg-monday-blue text-white rounded px-2 py-1 text-xs"><Check size={12} /> Save</button>
                                <button onClick={() => setEditId(null)} className="text-gray-500 hover:bg-gray-100 rounded px-2 py-1 text-xs">Cancel</button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="text-sm font-medium text-gray-900 truncate">{b.name}</div>
                              <div className="text-xs text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
                                <span>{sizeLabel(b.width, b.height)}</span>
                                <span>{deviceLabel[b.device]}</span>
                                <span>{b.lang ? langName(b.lang) : 'Any language'}</span>
                                <span>{b.country ? b.country.split(',').map(countryName).join(', ') : 'All countries'}</span>
                                <span title="Views (one per viewer per page) · clicks"><Eye size={11} className="inline -mt-0.5" /> {b.impressions} · <MousePointerClick size={11} className="inline -mt-0.5" /> {b.clicks}{b.impressions ? ` (${((b.clicks / b.impressions) * 100).toFixed(1)}%)` : ''}</span>
                                {!b.enabled && <span className="text-gray-400">disabled</span>}
                              </div>
                              {b.link && <a href={b.link} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1 max-w-full"><ExternalLink size={11} className="shrink-0" /><span className="truncate">{b.link}</span></a>}
                            </>
                          )}
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button onClick={() => editId === b.id ? setEditId(null) : startEdit(b)} className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded" title="Edit"><Pencil size={14} /></button>
                          <button onClick={() => toggle(b)} className="p-1.5 text-gray-400 hover:text-gray-800 hover:bg-gray-100 rounded" title={b.enabled ? 'Disable' : 'Enable'}><Ban size={14} /></button>
                          <button onClick={() => del(b)} className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded" title="Delete"><Trash2 size={14} /></button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// Checkbox list of sets and individual banners.
function BannerPicker({ data, refs, onChange }: { data: BannersData; refs: BannerRef[]; onChange: (r: BannerRef[]) => void }) {
  const has = (kind: BannerRef['kind'], ref: string) => refs.some(r => r.kind === kind && r.ref === ref);
  const flip = (kind: BannerRef['kind'], ref: string) => onChange(has(kind, ref) ? refs.filter(r => !(r.kind === kind && r.ref === ref)) : [...refs, { kind, ref }]);
  if (data.banners.length === 0) return <p className="text-sm text-gray-400">No banners uploaded yet.</p>;
  return (
    <div className="space-y-3">
      {data.sets.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Sets <span className="font-normal normal-case text-gray-400">(all banners in the set, now and later)</span></div>
          <div className="flex flex-wrap gap-1.5">
            {data.sets.map(sn => (
              <label key={sn} className={`text-xs border rounded-full px-2.5 py-1 cursor-pointer flex items-center gap-1.5 ${has('set', sn) ? 'bg-red-50 border-red-300 text-red-700' : 'border-gray-200 text-gray-700 hover:bg-gray-50'}`}>
                <input type="checkbox" checked={has('set', sn)} onChange={() => flip('set', sn)} className="accent-red-500" /> {sn} <span className="text-gray-400">{data.banners.filter(b => b.set_name === sn).length}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      <div>
        <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Banners</div>
        <ul className="grid sm:grid-cols-2 gap-1.5 max-h-72 overflow-y-auto pr-1">
          {data.banners.map(b => (
            <li key={b.id}>
              <label className={`flex items-center gap-2 border rounded-lg px-2 py-1.5 cursor-pointer ${has('banner', b.id) ? 'bg-red-50 border-red-300' : 'border-gray-200 hover:bg-gray-50'} ${b.enabled ? '' : 'opacity-50'}`}>
                <input type="checkbox" checked={has('banner', b.id)} onChange={() => flip('banner', b.id)} className="accent-red-500" />
                <img src={b.url} alt="" className="w-16 h-8 object-contain bg-gray-100 rounded shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-gray-900 truncate">{b.name}</span>
                  <span className="block text-[11px] text-gray-500 truncate">{sizeLabel(b.width, b.height)} · {b.lang ? langName(b.lang) : 'any'}{b.country ? ` · ${b.country}` : ''}{b.set_name ? ` · ${b.set_name}` : ''}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// Per-video assignment dialog.
function AssignModal({ video, data, onClose, onSaved }: { video: VideoRow; data: BannersData; onClose: () => void; onSaved: () => void }) {
  const [refs, setRefs] = useState<BannerRef[]>(video.banner_refs || []);
  const [saving, setSaving] = useState(false);
  const save = async (r: BannerRef[]) => {
    setSaving(true);
    try { await api.put(`/videos/${video.id}/banners`, { refs: r }); toast.success('Banners saved'); onSaved(); }
    catch (err: any) { toast.error(err.response?.data?.error || 'Failed'); }
    finally { setSaving(false); }
  };
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto" onClick={ev => ev.stopPropagation()}>
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h3 className="font-semibold text-gray-900 flex items-center gap-2"><Megaphone size={16} /> Banners for “{video.title}”</h3>
            <p className="text-xs text-gray-500">Pick sets and/or single banners. With nothing picked the video shows the default banners.</p>
          </div>
          <button onClick={onClose} className="p-1 text-gray-500 hover:bg-gray-100 rounded"><X size={16} /></button>
        </div>
        <div className="p-5"><BannerPicker data={data} refs={refs} onChange={setRefs} /></div>
        <div className="px-5 py-3 border-t border-gray-200 flex items-center gap-2 justify-end">
          {refs.length > 0 && <button onClick={() => save([])} disabled={saving} className="text-xs text-gray-500 hover:underline mr-auto">Use default banners instead</button>}
          <button onClick={onClose} className="text-sm text-gray-600 hover:bg-gray-100 rounded-lg px-3 py-1.5">Cancel</button>
          <button onClick={() => save(refs)} disabled={saving} className="text-sm bg-monday-blue hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg px-4 py-1.5 flex items-center gap-1"><Check size={14} /> Save</button>
        </div>
      </div>
    </div>
  );
}
