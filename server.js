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
// only the short-lived CDN link is returned as the stream URL. Streams are
// only resolved for items present in the filtered library: knowing/guessing
// a torrent_id+file_id is not enough to pull a link with the owner's key.
const http = require('http');
const PORT = (() => { const p = Number(process.env.PORT || 7000);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 7000; })();
const API = 'https://api.torbox.app/v1/api';
const TTL = 2 * 60 * 1000; // library cache; TorBox list itself caches ~600s
const RETRY_BACKOFF = 30 * 1000; // apos falha da API, servir stale e esperar
const MAX_PAGES = 20; // 20 x 1000 itens por tipo; trava paginacao sem fim
let cache = { at: 0, items: [] };
let nextRetryAt = 0;

const manifest = {
  id: 'org.torbox.biblioteca', version: '0.2.5', name: 'TorBox Biblioteca',
  description: 'So os que meteste a mao no TorBox (etiqueta manual ou AirLock), prontos a reproduzir',
  resources: ['catalog', 'meta', 'stream'], types: ['movie', 'series'],
  idPrefixes: ['tb:'],
  catalogs: [
    { type: 'movie', id: 'torbox-filmes', name: 'TorBox - Filmes',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
    { type: 'series', id: 'torbox-series', name: 'TorBox - Series',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};

const VIDEO = /\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts|m2ts|mpg|mpeg|flv)$/i;
const key = () => (process.env.TORBOX_API_KEY || '').trim();
const FILTER = (process.env.TORBOX_FILTER || 'manual').trim().toLowerCase();
const TAG = (process.env.TORBOX_TAG || 'manual').trim().toLowerCase() || 'manual';
const SINCE = Date.parse(process.env.TORBOX_SINCE || '');
if (!['manual', 'since', 'all'].includes(FILTER))
  console.log('TORBOX_FILTER invalido, a usar manual:', FILTER);
if (FILTER === 'since' && isNaN(SINCE))
  console.log('TORBOX_SINCE invalido/ausente: catalogo vazio (fail-closed)');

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

async function readJson(r, capBytes) {
  const len = Number(r.headers && r.headers.get && r.headers.get('content-length'));
  if (len > capBytes) return null;
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > capBytes) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const text = await r.text();
  if (text.length > capBytes) return null;
  return JSON.parse(text);
}

async function api(path) {
  // redirect:'error' - o Authorization nao segue para outro host.
  const r = await fetch(API + path, { headers: { Authorization: 'Bearer ' + key() },
    signal: AbortSignal.timeout(20000), redirect: 'error' });
  const d = await readJson(r, 20 * 1024 * 1024).catch(() => null);
  if (!r.ok || !d || d.success === false)
    // Sem d.detail: texto da API nao vai para logs nem para o cliente.
    throw new Error(path.split('?')[0] + ' -> ' + r.status);
  return d.data;
}

const clean = name => (typeof name === 'string' ? name : '').split('/').pop()
  .replace(/\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts|m2ts|mpg|mpeg|flv)$/i, '')
  .replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
const fmtSize = b => !Number.isFinite(b) || b <= 0 ? ''
  : b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB';
const normId = v => Number.isSafeInteger(v) && v >= 0 ? v
  : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : null;

// kind: 'torrents' | 'webdl'; idParam used by requestdl
const KINDS = [
  { kind: 'torrents', idParam: 'torrent_id' },
  { kind: 'webdl', idParam: 'web_id' },
];

let libraryInflight = null;
function loadLibrary() {
  if (!key()) return Promise.resolve([]);
  if (Date.now() < nextRetryAt) return Promise.resolve(cache.items);
  if (cache.at && Date.now() - cache.at < TTL) return Promise.resolve(cache.items);
  if (!libraryInflight)
    libraryInflight = doLoadLibrary().finally(() => { libraryInflight = null; });
  return libraryInflight;
}
async function doLoadLibrary() {
  const items = [];
  let errors = 0;
  for (const { kind } of KINDS) {
    let list = [];
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = await api(`/${kind}/mylist?bypass_cache=true&limit=1000&offset=${page * 1000}`);
        if (!Array.isArray(data) || !data.length) break;
        list.push(...data);
        if (data.length < 1000) break;
        if (page === MAX_PAGES - 1) console.log('mylist truncado em', MAX_PAGES * 1000, kind);
      }
    } catch (e) { errors++; console.log('mylist', kind, e.message); continue; }
    for (const it of list) {
      if (!it || typeof it !== 'object' || normId(it.id) === null) continue;
      if (!isManual(it)) continue;
      if (it.download_finished === false && it.download_present === false) continue;
      const files = Array.isArray(it.files) ? it.files.slice(0, 2000) : [];
      for (const f of files) {
        if (!f || typeof f !== 'object' || normId(f.id) === null) continue;
        const fname = typeof f.name === 'string' ? f.name
          : typeof f.short_name === 'string' ? f.short_name : '';
        if (!VIDEO.test(fname) || /sample/i.test(fname)) continue;
        const size = Number.isFinite(f.size) && f.size > 0 ? f.size : 0;
        if (size && size < 10 * 1024 * 1024) continue;
        const ep = fname.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
        items.push({
          kind, itemId: normId(it.id), fileId: normId(f.id), size,
          type: ep ? 'series' : 'movie',
          season: ep ? +ep[1] : undefined, episode: ep ? +ep[2] : undefined,
          name: clean(fname) || clean(it.name) || 'Sem nome', ext: (fname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase(), torrentName: clean(it.name),
          added: typeof it.created_at === 'string' ? it.created_at
            : typeof it.updated_at === 'string' ? it.updated_at : '',
        });
      }
    }
  }
  items.sort((a, b) => (b.added || '').localeCompare(a.added || ''));
  if (errors) {
    // Falha transitoria nao apaga a biblioteca: servir a ultima boa (stale)
    // e so voltar a tentar daqui a 30s. Sem cache anterior, servir o parcial.
    nextRetryAt = Date.now() + RETRY_BACKOFF;
    if (cache.items.length) {
      console.log('TorBox library: a servir cache anterior,', cache.items.length, 'videos');
      return cache.items;
    }
    cache = { at: Date.now(), items };
    return items;
  }
  nextRetryAt = 0;
  cache = { at: Date.now(), items };
  console.log('TorBox library:', items.length, 'videos',
    items.filter(i => i.type === 'movie').length, 'movies,',
    items.filter(i => i.type === 'series').length, 'episodes');
  return items;
}

const itemIdOf = i => `tb:${i.kind}:${i.itemId}:${i.fileId}`;
const parseId = id => {
  const m = String(id).match(/^tb:(torrents|webdl):(\d{1,15}):(\d{1,15})(?::\d{1,4}:\d{1,4})?$/);
  return m ? { kind: m[1], itemId: +m[2], fileId: +m[3] } : null;
};

const metaPreview = i => ({ id: itemIdOf(i), type: i.type, name: i.name,
  posterShape: 'poster',
  description: [i.kind === 'webdl' ? 'Download web' : 'Torrent', fmtSize(i.size),
    i.torrentName && i.torrentName !== i.name ? i.torrentName : null].filter(Boolean).join(' - '),
  releaseInfo: i.type === 'series' ? `T${i.season} E${i.episode}`
    : ((i.name.match(/\b(19|20)\d{2}\b/) || [])[0] || undefined) });

async function resolveStream(id, expectedType) {
  const p = parseId(id);
  if (!p || !key()) return [];
  // Autorizacao primeiro: so itens da biblioteca filtrada (manual/AirLock)
  // podem gerar link. Antes, qualquer torrent_id/file_id adivinhado da conta
  // - incluindo itens automaticos do Torrentio/Comet - devolvia stream.
  const items = await loadLibrary().catch(() => []);
  const it = items.find(i => i.kind === p.kind && i.itemId === p.itemId && i.fileId === p.fileId);
  if (!it || (expectedType && it.type !== expectedType)) return [];
  const { idParam } = KINDS.find(k => k.kind === p.kind);
  // A API TorBox exige o token na query do requestdl; nunca registar esta URL.
  const q = new URLSearchParams({ token: key(), [idParam]: p.itemId, file_id: p.fileId });
  const r = await fetch(`${API}/${p.kind}/requestdl?${q}`,
    { signal: AbortSignal.timeout(20000), redirect: 'error' }).catch(() => null);
  if (!r) { console.log('requestdl timeout', p.kind, p.itemId, p.fileId); return []; }
  const d = await readJson(r, 1024 * 1024).catch(() => null);
  let streamUrl = null;
  if (r.ok && d && d.success !== false && typeof d.data === 'string') {
    try { const u = new URL(d.data); if (u.protocol === 'https:') streamUrl = d.data; } catch {}
  }
  if (!streamUrl) {
    console.log('requestdl failed', p.kind, p.itemId, p.fileId, r.status);
    return [];
  }
  const filename = (it.name + (it.ext || '')).replace(/["\r\n]/g, '');
  return [{ url: streamUrl, name: 'TorBox Biblioteca',
    title: `${it.name}\n${fmtSize(it.size)}`,
    behaviorHints: { notWebReady: /\.(mkv|avi|wmv|ts|m2ts)$/i.test(it.ext || '') || undefined,
      filename: filename || undefined } }];
}

const safeDecode = s => { try { return decodeURIComponent(s); } catch { return null; } };

const server = http.createServer(async (req, res) => {
  const send = (code, body) => {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
        'Access-Control-Allow-Headers': '*' });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return send(405, { error: 'method not allowed' });
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'TorBox Biblioteca', items: cache.items.length,
        filter: FILTER,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null,
        torboxConfigured: Boolean(key()) });
    if (url.pathname === '/manifest.json') return send(200, manifest);

    // /catalog/<type>/<id>[/extra].json - extra may carry search=/skip= (genre not advertised: it was ignored)
    let m = url.pathname.match(/^\/catalog\/(movie|series)\/(torbox-filmes|torbox-series)(?:\/([^/]+))?\.json$/);
    if (m) {
      if ((m[2] === 'torbox-filmes') !== (m[1] === 'movie'))
        return send(404, { metas: [] }); // type/catalog mismatch, like the other addons
      const extra = m[3] ? new URLSearchParams(m[3]) : new URLSearchParams();
      let items = (await loadLibrary().catch(e => { console.log(e.message); return []; }))
        .filter(i => i.type === m[1]);
      const search = (extra.get('search') || '').slice(0, 200);
      if (search) {
        // Accent-insensitive: "acao" must find "Ação" and vice versa.
        const norm = v => v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const s = norm(search);
        items = items.filter(i => norm(i.name).includes(s) || norm(i.torrentName).includes(s));
      }
      const rawSkip = extra.get('skip');
      // Any digit count: 8+ digits used to fail the regex and wrap to page 1.
      const skip = rawSkip && /^\d+$/.test(rawSkip) ? Number(rawSkip) : 0;
      return send(200, { metas: items.slice(skip, skip + 100).map(metaPreview) });
    }

    m = url.pathname.match(/^\/meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const id = safeDecode(m[2]);
      if (!id || id.length > 64) return send(404, { meta: null });
      const items = await loadLibrary().catch(() => []);
      const it = items.find(i => itemIdOf(i) === id);
      if (!it || it.type !== m[1]) return send(404, { meta: null });
      const meta = { ...metaPreview(it) };
      if (it.type === 'series')
        meta.videos = [{ id: `${id}:${it.season}:${it.episode}`, title: it.name,
          season: it.season, episode: it.episode,
          released: /^\d{4}-\d{2}-\d{2}/.test(it.added || '') ? it.added : undefined }];
      return send(200, { meta });
    }

    m = url.pathname.match(/^\/stream\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const id = safeDecode(m[2]);
      if (!id || id.length > 64) return send(200, { streams: [] });
      return send(200, { streams: await resolveStream(id, m[1]) });
    }

    send(404, { error: 'not found' });
  } catch (e) {
    console.log('error', e && e.message);
    send(500, { error: 'internal error' }); // nunca devolver detalhe interno
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
if (require.main === module)
  server.listen(PORT, () => { console.log('TorBox Biblioteca on', PORT, 'key configured:', Boolean(key()), 'filter:', FILTER);
    loadLibrary().catch(e => console.log('warmup', e.message)); });
module.exports = { isManual, parseId, server, loadLibrary, resolveStream };
