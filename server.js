// TorBox Biblioteca - Stremio/Nuvio/Arvio addon (no dependencies, Node 18+)
// Lists the user's own TorBox library (torrents + web downloads) as catalogs
// and resolves playable streams via TorBox requestdl.
// Env: TORBOX_API_KEY (only in the hosting panel, e.g. Render Environment).
// Manual-only filter (default): TorBox has NO field saying who added an item
// (dashboard vs Torrentio/Comet use the same createtorrent call), so manual
// items are marked by the user in the TorBox dashboard with the tag "manual"
// (TORBOX_TAG to rename) or with AirLock. TORBOX_FILTER=since + TORBOX_SINCE=
// <ISO date> shows only items added after that date instead (auto-added items
// after the cutoff also appear); TORBOX_FILTER=all disables filtering.
// The key is never sent to the client: requestdl is called server-side and
// only the short-lived CDN link is returned as the stream URL.
const http = require('http');
const PORT = process.env.PORT || 7000;
const API = 'https://api.torbox.app/v1/api';
const TTL = 2 * 60 * 1000; // library cache; TorBox list itself caches ~600s
let cache = { at: 0, items: [] };

const manifest = {
  id: 'org.torbox.biblioteca', version: '0.2.1', name: 'TorBox Biblioteca',
  description: 'So os que meteste a mao no TorBox (etiqueta manual ou AirLock), prontos a reproduzir',
  resources: ['catalog', 'meta', 'stream'], types: ['movie', 'series'],
  idPrefixes: ['tb:'],
  catalogs: [
    { type: 'movie', id: 'torbox-filmes', name: 'TorBox - Filmes',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }, { name: 'genre', isRequired: false }] },
    { type: 'series', id: 'torbox-series', name: 'TorBox - Series',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }, { name: 'genre', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};

const VIDEO = /\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts|m2ts|mpg|mpeg|flv)$/i;
const key = () => (process.env.TORBOX_API_KEY || '').trim();
const FILTER = (process.env.TORBOX_FILTER || 'manual').trim().toLowerCase();
const TAG = (process.env.TORBOX_TAG || 'manual').trim().toLowerCase();
const SINCE = Date.parse(process.env.TORBOX_SINCE || '');

// Manual = user marked it in the TorBox dashboard: tag "manual" or AirLock.
// Addons (Torrentio/Comet) never set either, so this excludes auto-added items.
function isManual(it) {
  if (FILTER === 'all') return true;
  if (FILTER === 'since')
    return !isNaN(SINCE) && Date.parse(it.created_at || '') >= SINCE;
  const tags = Array.isArray(it.tags) ? it.tags : [];
  return it.airlocked === true ||
    tags.some(t => String(t).trim().toLowerCase() === TAG);
}

async function api(path) {
  const r = await fetch(API + path, { headers: { Authorization: 'Bearer ' + key() }, signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.success === false)
    throw new Error(path.split('?')[0] + ' -> ' + r.status + (d && d.detail ? ' ' + d.detail : ''));
  return d.data;
}

const clean = name => (name || '').split('/').pop()
  .replace(/\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts|m2ts|mpg|mpeg|flv)$/i, '')
  .replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
const fmtSize = b => !b ? '' : b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB';

// kind: 'torrents' | 'webdl'; idParam used by requestdl
const KINDS = [
  { kind: 'torrents', idParam: 'torrent_id' },
  { kind: 'webdl', idParam: 'web_id' },
];

let libraryInflight = null;
function loadLibrary() {
  if (!key()) return Promise.resolve([]);
  if (cache.at && Date.now() - cache.at < TTL) return Promise.resolve(cache.items);
  if (!libraryInflight)
    libraryInflight = doLoadLibrary().finally(() => { libraryInflight = null; });
  return libraryInflight;
}
async function doLoadLibrary() {
  const items = [];
  for (const { kind } of KINDS) {
    let list = [];
    try {
      for (let offset = 0; ; offset += 1000) {
        const page = await api(`/${kind}/mylist?bypass_cache=true&limit=1000&offset=${offset}`);
        if (!Array.isArray(page) || !page.length) break;
        list.push(...page);
        if (page.length < 1000) break;
      }
    } catch (e) { console.log('mylist', kind, e.message); continue; }
    for (const it of list) {
      if (!isManual(it)) continue;
      if (it.download_finished === false && it.download_present === false) continue;
      for (const f of (it.files || [])) {
        const fname = f.name || f.short_name || '';
        if (!VIDEO.test(fname) || /sample/i.test(fname)) continue;
        if (f.size && f.size < 10 * 1024 * 1024) continue;
        const ep = fname.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
        items.push({
          kind, itemId: it.id, fileId: f.id, size: f.size || 0,
          type: ep ? 'series' : 'movie',
          season: ep ? +ep[1] : undefined, episode: ep ? +ep[2] : undefined,
          name: clean(fname), ext: (fname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase(), torrentName: clean(it.name || ''),
          added: it.created_at || it.updated_at || '',
        });
      }
    }
  }
  items.sort((a, b) => (b.added || '').localeCompare(a.added || ''));
  cache = { at: Date.now(), items };
  console.log('TorBox library:', items.length, 'videos',
    items.filter(i => i.type === 'movie').length, 'movies,',
    items.filter(i => i.type === 'series').length, 'episodes');
  return items;
}

const itemIdOf = i => `tb:${i.kind}:${i.itemId}:${i.fileId}`;
const parseId = id => {
  const m = String(id).match(/^tb:(torrents|webdl):(\d+):(\d+)(?::\d+:\d+)?$/);
  return m ? { kind: m[1], itemId: +m[2], fileId: +m[3] } : null;
};

const metaPreview = i => ({ id: itemIdOf(i), type: i.type, name: i.name,
  posterShape: 'poster',
  description: [i.kind === 'webdl' ? 'Download web' : 'Torrent', fmtSize(i.size)].filter(Boolean).join(' - '),
  releaseInfo: i.type === 'series' ? `T${i.season} E${i.episode}` : undefined });

async function resolveStream(id) {
  const p = parseId(id);
  if (!p || !key()) return [];
  const { idParam } = KINDS.find(k => k.kind === p.kind);
  const q = new URLSearchParams({ token: key(), [idParam]: p.itemId, file_id: p.fileId });
  const r = await fetch(`${API}/${p.kind}/requestdl?${q}`, { signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.success === false || typeof d.data !== 'string' || !d.data.startsWith('http')) {
    console.log('requestdl failed', p.kind, p.itemId, p.fileId, r.status, d && d.detail);
    return [];
  }
  const items = await loadLibrary().catch(() => []);
  const it = items.find(i => i.kind === p.kind && i.itemId === p.itemId && i.fileId === p.fileId);
  return [{ url: d.data, name: 'TorBox Biblioteca',
    title: it ? `${it.name}\n${fmtSize(it.size)}` : 'TorBox',
    behaviorHints: { notWebReady: /\.(mkv|avi|wmv|ts|m2ts)$/i.test(it ? it.ext || '' : '') || undefined, filename: it ? it.name + (it.ext || '') : undefined } }];
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'TorBox Biblioteca', items: cache.items.length,
        filter: FILTER, tag: FILTER === 'manual' ? TAG : undefined,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null,
        torboxConfigured: Boolean(key()) });
    if (url.pathname === '/manifest.json') return send(200, manifest);

    // /catalog/<type>/<id>[/extra].json - extra may carry search=/skip=/genre=
    let m = url.pathname.match(/^\/catalog\/(movie|series)\/(torbox-filmes|torbox-series)(?:\/([^/]+))?\.json$/);
    if (m) {
      const extra = {};
      if (m[3]) for (const pair of decodeURIComponent(m[3]).split('&')) {
        const [k, v] = pair.split('='); if (k) extra[k] = v || '';
      }
      let items = (await loadLibrary().catch(e => { console.log(e.message); return []; }))
        .filter(i => i.type === m[1]);
      if (extra.search) {
        const s = extra.search.toLowerCase();
        items = items.filter(i => i.name.toLowerCase().includes(s) || i.torrentName.toLowerCase().includes(s));
      }
      const skip = parseInt(extra.skip, 10) || 0;
      return send(200, { metas: items.slice(skip, skip + 100).map(metaPreview) });
    }

    m = url.pathname.match(/^\/meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const id = decodeURIComponent(m[2]);
      const items = await loadLibrary().catch(() => []);
      const it = items.find(i => itemIdOf(i) === id);
      if (!it) return send(404, { meta: null });
      const meta = { ...metaPreview(it) };
      if (it.type === 'series')
        meta.videos = [{ id: `${id}:${it.season}:${it.episode}`, title: it.name,
          season: it.season, episode: it.episode, released: it.added || undefined }];
      return send(200, { meta });
    }

    m = url.pathname.match(/^\/stream\/(movie|series)\/(.+)\.json$/);
    if (m) return send(200, { streams: await resolveStream(decodeURIComponent(m[2])) });

    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: String(e.message || e) }); }
});
if (require.main === module)
  server.listen(PORT, () => { console.log('TorBox Biblioteca on', PORT, 'key configured:', Boolean(key()), 'filter:', FILTER);
    loadLibrary().catch(e => console.log('warmup', e.message)); });
module.exports = { isManual };
