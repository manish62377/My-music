'use strict';
/**
 * ArchiveTune Smart Audio Bridge  (v4.0.0)
 *
 * How "YouTube first -> JioSaavn high-res" works with ArchiveTune:
 *   - The server can NOT play YouTube itself. The app's own YouTube is the fallback, and it starts
 *     whenever the module's searchTracks() returns an empty list.
 *   - /search marks every song with  ready:true/false  (ready = a verified 300kbps+ JioSaavn link is in the cache).
 *   - provider.js returns ONLY ready songs. Nothing ready  ->  [] -> the app plays YouTube immediately,
 *     while this server keeps catching the JioSaavn link in the background -> next play = JioSaavn high-res.
 *   - Optional ?wait=1200 : /search waits up to 1.2s for the top song to finish catching, so many songs
 *     already play from JioSaavn on the very first try. wait=0 = strict YouTube first.
 */
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const http = require('http');
const https = require('https');
const forge = require('node-forge');

// ============================================================================
// 0. Settings (all can be overridden from the Render dashboard -> Environment)
// ============================================================================
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

const PORT = num(process.env.PORT, 3000);
const STREAM_CACHE_MB = num(process.env.STREAM_CACHE_MB, 200);
const META_CACHE_MB = num(process.env.META_CACHE_MB, 10);
const MAX_RSS_MB = num(process.env.MAX_RSS_MB, 420);              // safety net for Render free (512 MB RAM)
const MIN_BITRATE_KBPS = num(process.env.MIN_BITRATE_KBPS, 300);  // below this a stream is never cached
const STREAM_TTL_MS = num(process.env.STREAM_TTL_MIN, 360) * 60000;
const META_TTL_MS = num(process.env.META_TTL_MIN, 720) * 60000;
const PLAY_RESOLVE_MS = num(process.env.PLAY_RESOLVE_MS, 4000);  // /play waits this long for a link that is still being caught
const MAX_WAIT_MS = 3000;
const BG_CONCURRENCY = num(process.env.BG_CONCURRENCY, 4);        // background catches running at the same time
const STREAM_CONTENT_TYPE = process.env.STREAM_CONTENT_TYPE || '';   // empty = auto-detect audio/mp4 or audio/mpeg from URL
const APP_KEY = process.env.APP_KEY || '';                         // optional shared secret (?k=...)
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);

const SAAVN_BASE = 'https://www.jiosaavn.com/api.php';
const SUMIT_BASE = 'https://saavn.sumit.co/api';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const HEADERS = { 'User-Agent': UA, 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9' };

const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
const delay = (ms, v) => new Promise(r => setTimeout(() => r(v), ms));

// ============================================================================
// 1. HTTP clients (keep-alive pools, one for JSON, one for audio)
// ============================================================================
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100 });
const api = axios.create({ httpAgent, httpsAgent, timeout: 8000 });
const media = axios.create({ httpAgent, httpsAgent, timeout: 20000, decompress: false });

// ============================================================================
// 2. Express, security, compression
// ============================================================================
const app = express();
app.set('trust proxy', 1);   // Render sits behind a reverse proxy

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Strict CORS: browsers are blocked unless their origin is listed in ALLOWED_ORIGINS.
// The ArchiveTune app is native and sends no Origin header, so it is never affected.
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    log('CORS BLOCKED', origin);
    return callback(null, false);
  },
  exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'X-Audio-Bitrate', 'X-Stream-Source']
}));

app.use(compression({
  filter: (req, res) => (req.path.startsWith('/play/') ? false : compression.filter(req, res))   // never gzip audio
}));

function requireKey(req, res, next) {
  if (!APP_KEY) return next();
  const given = Buffer.from(String(req.query.k || ''));
  const want = Buffer.from(APP_KEY);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return next();
  log('AUTH', `rejected request without a valid key from ${req.ip}`);
  return res.status(401).json({ error: 'unauthorized' });
}

// ============================================================================
// 3. Two in-memory caches with AUTO-RESET to 0 when full
// ============================================================================
const ENTRY_OVERHEAD = 200;   // bytes of Map/object bookkeeping that a plain byte count does not see

class AutoResetCache {
  constructor(name, maxBytes, ttlMs) {
    this.name = name;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs || 0;
    this.store = new Map();
    this.bytes = 0;
    this.resets = 0;
  }
  _size(key, value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return ENTRY_OVERHEAD + Buffer.byteLength(String(key), 'utf8') + Buffer.byteLength(text || '', 'utf8');
  }
  get(key) {
    const e = this.store.get(key);
    if (!e) return null;
    if (this.ttlMs && Date.now() - e.at > this.ttlMs) { this.delete(key); return null; }
    return e.value;
  }
  has(key) { return this.get(key) !== null; }
  delete(key) {
    const e = this.store.get(key);
    if (!e) return;
    this.store.delete(key);
    this.bytes = Math.max(0, this.bytes - e.size);
  }
  set(key, value) {
    const size = this._size(key, value);
    if (size > this.maxBytes) return;
    if (this.store.has(key)) this.delete(key);
    if (this.bytes + size > this.maxBytes) this.flush('limit reached');
    this.store.set(key, { value, at: Date.now(), size });
    this.bytes += size;
  }
  flush(reason) {
    const mb = (this.bytes / 1048576).toFixed(2);
    this.store.clear();
    this.bytes = 0;
    this.resets++;
    log('CACHE AUTO-RESET', `${this.name} ${reason} (was ${mb} MB / ${(this.maxBytes / 1048576).toFixed(0)} MB) -> flushed back to 0 MB (reset #${this.resets})`);
  }
  stats() {
    return {
      entries: this.store.size,
      usedMB: (this.bytes / 1048576).toFixed(2),
      limitMB: (this.maxBytes / 1048576).toFixed(0),
      resets: this.resets
    };
  }
}

const streamLinkCache = new AutoResetCache('StreamLinkCache', STREAM_CACHE_MB * 1048576, STREAM_TTL_MS);
const metadataCache = new AutoResetCache('MetadataCache', META_CACHE_MB * 1048576, META_TTL_MS);
const pending = new Map();   // songId -> promise of a catch that is running right now

// Real RAM guard: if the process gets close to the Render limit, flush BOTH caches before it can crash
const memTimer = setInterval(() => {
  const rssMB = process.memoryUsage().rss / 1048576;
  if (rssMB > MAX_RSS_MB) {
    log('MEMORY GUARD', `RSS ${rssMB.toFixed(0)} MB > ${MAX_RSS_MB} MB`);
    streamLinkCache.flush('memory guard');
    metadataCache.flush('memory guard');
    if (global.gc) global.gc();
  }
}, 30000);
memTimer.unref();

const statsTimer = setInterval(() => {
  log('STATS', `stream ${JSON.stringify(streamLinkCache.stats())} | meta ${JSON.stringify(metadataCache.stats())} | pending ${pending.size} | rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
}, 10 * 60000);
statsTimer.unref();

// ============================================================================
// 4. Rate limiting (never blocks cache hits)
// ============================================================================
const searchKeyOf = (q, artist = '', title = '') =>
  'search:' + norm(q) + (artist ? '|a:' + norm(artist) : '') + (title ? '|t:' + norm(title) : '');

const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  skip: req => metadataCache.has(searchKeyOf(
    String(req.query.q || '').trim(),
    String(req.query.artist || '').trim(),
    String(req.query.title || '').trim()
  )),   // cache hit = free
  handler: (req, res) => {
    log('RATE LIMIT', `search limit hit by ${req.ip}`);
    res.status(429).json({ error: 'too_many_requests' });
  }
});
const playLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: req => streamLinkCache.has(String(req.params.songId || '')),               // cache hit = free
  handler: (req, res) => {
    log('RATE LIMIT', `play limit hit by ${req.ip}`);
    res.status(429).json({ error: 'too_many_requests' });
  }
});

// Background catches run through a small gate so 2+ phones can never flood JioSaavn
let activeBg = 0;
const bgQueue = [];
function gate(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeBg++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        activeBg--;
        const next = bgQueue.shift();
        if (next) next();
      });
    };
    if (activeBg < BG_CONCURRENCY) run(); else bgQueue.push(run);
  });
}

// ============================================================================
// 5. Text helpers and song ranking (no covers, original artist only)
// ============================================================================
const VARIANT = /\b(remix|reprise|version|mix|acoustic|unplugged|instrumental|mashup|jukebox|rework|reload|revamp|club|edit)\b/i;
const BAD = /\b(cover|covers|karaoke|slowed|reverb|lofi|lo-fi|ringtone|8d|sped up|nightcore|tribute|fan made|fanmade|recreat\w*|remake|rendition|made famous|in the style of|originally performed|soundalike|parody|whatsapp|status|chipmunk|bootleg|dj mix|flute version|piano version|guitar version|violin version|sitar version|female version|male version|sad version|chill mix|lofi flip)\b/i;
const STOP = new Set(['official', 'audio', 'video', 'lyrics', 'lyrical', 'song', 'full', 'hd', 'from', 'the', 'a', 'of', 'and', 'feat', 'ft']);
const MIN_SCORE = 40;

function decodeHtml(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function norm(s) { return decodeHtml(s).toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').replace(/\s+/g, ' ').trim(); }
function tokens(s) { return norm(s).split(' ').filter(w => w.length > 1 && !STOP.has(w)); }
function isVariant(s) { return VARIANT.test(decodeHtml(s)); }
function variantWord(s) { const m = VARIANT.exec(decodeHtml(s)); return m ? m[0] : ''; }

// "Do Numbari (From “Mirzapur...)" -> "Do Numbari"
function cleanQuery(raw) {
  return decodeHtml(raw)
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/\u2026/g, ' ')
    .replace(/\s*[\(\[][^\)\]]*[\)\]]/g, ' ')
    .replace(/\s*[\(\[][^\)\]]*$/, ' ')
    .replace(/\s+-\s+(from|feat|ft|official|original|remaster).*$/i, ' ')
    .replace(/\b(feat\.?|ft\.?|featuring)\b.*$/i, ' ')
    .replace(/[^a-zA-Z0-9\u0900-\u097f ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function artistTokens(s) { return tokens(s).filter(w => w.length > 2); }
function tokApprox(a, b) { return a === b || (a.length >= 5 && b.length >= 5 && (a.indexOf(b) === 0 || b.indexOf(a) === 0)); }
function nameMatches(want, have) {
  const w = artistTokens(want);
  if (!w.length) return false;
  const h = [];
  have.forEach(n => artistTokens(n).forEach(t => h.push(t)));
  const hit = w.filter(t => h.some(x => tokApprox(t, x))).length;
  return hit >= (w.length <= 2 ? w.length : Math.ceil(w.length * 2 / 3));
}
function artistMatches(song, wanted) {
  const list = [].concat(wanted || []).filter(Boolean);
  if (!list.length) return true;
  return list.some(a => nameMatches(a, song.artists));
}

function scoreSong(song, text, wantedArtist = '', wantedTitle = '') {
  const want = tokens(text);
  if (!want.length) return -1;
  const titleNorm = norm(song.title);
  const fullText = [song.title, song.album, song.artists.join(' '), song.label || ''].join(' ');
  const qNorm = norm(text + ' ' + wantedTitle);

  // Hard exclude covers, karaoke, slowed/reverb, lofi, remakes, tributes, etc. unless explicitly requested
  const bad = BAD.exec(fullText);
  if (bad && !qNorm.includes(norm(bad[0]))) return -1;

  const hay = ' ' + norm(song.title + ' ' + song.artists.join(' ') + ' ' + song.album) + ' ';
  const coverage = want.filter(w => hay.includes(' ' + w + ' ')).length / want.length;
  if (coverage < 0.6) return -1;

  let s = 50 * coverage;
  if (isVariant(song.title) && !isVariant(text + ' ' + wantedTitle)) s -= 25;

  // Strongly prefer exact clean title match (helps "Oh Ho Ho Ho" beat "Oh Ho Ho Ho (Remix)")
  const targetTitle = norm(cleanQuery(wantedTitle || text));
  if (targetTitle && titleNorm === targetTitle) s += 15;
  else if (targetTitle && titleNorm.startsWith(targetTitle + ' ') && isVariant(song.title)) s -= 5;

  // Strongly prefer the requested artist (BitChord sends ?artist=...)
  if (wantedArtist && artistMatches(song, wantedArtist)) s += 30;

  if (song.label) s += 8;
  // Popularity carries real weight so the famous original always beats obscure re-uploads/covers
  s += Math.min(20, 2.5 * Math.log10(song.playCount || 1));
  return s;
}

// Keep only original/main tracks: lock onto requested artist (if provided), else pick the most
// popular & earliest non-variant original across ALL scored candidates (not an unsorted top 3).
function selectSongs(songs, rawQuery, wantedArtist = '', wantedTitle = '') {
  const baseQuery = wantedTitle ? `${wantedTitle} ${wantedArtist}`.trim() : rawQuery;
  const text = (cleanQuery(baseQuery) + ' ' + variantWord(rawQuery)).trim();
  const scored = songs
    .map(s => ({ s, sc: scoreSong(s, text, wantedArtist, wantedTitle) }))
    .filter(x => x.sc >= MIN_SCORE)
    .sort((a, b) => b.sc - a.sc);
  if (!scored.length) return [];

  const cleanMatches = scored.filter(x => !isVariant(x.s.title));
  const pool = cleanMatches.length ? cleanMatches : scored;

  // 1. If BitChord gave an explicit artist and we have matching tracks, strictly keep them.
  if (wantedArtist) {
    const byWanted = pool.filter(x => artistMatches(x.s, wantedArtist));
    if (byWanted.length) {
      return byWanted.sort((a, b) => b.sc - a.sc).map(x => x.s).slice(0, 10);
    }
  }

  // 2. Otherwise pick the original artist from the best-scoring clean candidates,
  //    preferring high playCount (real hit) and earlier release year (not a newer cover).
  const topCandidates = pool.slice(0, 5);
  const maxPlays = Math.max(...topCandidates.map(x => x.s.playCount || 0), 1);
  const bestOriginal = topCandidates.reduce((best, cur) => {
    const curRank = cur.sc + (cur.s.playCount / maxPlays) * 10;
    const bestRank = best.sc + (best.s.playCount / maxPlays) * 10;
    if (Math.abs(curRank - bestRank) <= 5 && cur.s.year && best.s.year && cur.s.year !== best.s.year) {
      return cur.s.year < best.s.year ? cur : best;
    }
    return curRank > bestRank ? cur : best;
  });

  const lock = bestOriginal.s.artists.slice(0, 1);
  const locked = scored.filter(x => artistMatches(x.s, lock));
  const finalList = locked.length ? locked : scored;
  return finalList
    .sort((a, b) => {
      const av = isVariant(a.s.title) && !isVariant(text) ? 1 : 0;
      const bv = isVariant(b.s.title) && !isVariant(text) ? 1 : 0;
      if (av !== bv) return av - bv;
      return b.sc - a.sc;
    })
    .map(x => x.s)
    .slice(0, 10);
}

// ============================================================================
// 6. JioSaavn: search, decrypt, verify 300kbps+ link
// ============================================================================
function mapSaavnSong(s) {
  const mi = s.more_info || {};
  const map = mi.artistMap || {};
  let artists = [].concat(map.primary_artists || [], map.featured_artists || []).map(a => decodeHtml(a && a.name)).filter(Boolean);
  if (!artists.length) artists = decodeHtml(s.subtitle || '').split(',').map(x => x.trim()).filter(Boolean);
  return {
    id: String(s.id),
    title: decodeHtml(s.title),
    artists: artists.length ? artists : ['Unknown'],
    album: decodeHtml(mi.album || ''),
    duration: Number(mi.duration) || 0,
    thumbnail: String(s.image || '').replace('150x150', '500x500'),
    year: parseInt(s.year, 10) || 0,
    label: mi.label || '',
    playCount: Number(s.play_count) || 0,
    enc: mi.encrypted_media_url || s.encrypted_media_url || '',
    directUrl: ''
  };
}
function bestDownload(list) {
  const arr = (Array.isArray(list) ? list : [])
    .map(d => ({ k: parseInt(d.quality, 10), url: d.url || d.link }))
    .filter(x => x.url && !isNaN(x.k) && x.k >= MIN_BITRATE_KBPS)
    .sort((a, b) => b.k - a.k);
  return arr[0] || null;
}
function mapSumitSong(s) {
  const a = s.artists || {};
  const artists = [].concat(a.primary || [], a.featured || []).map(x => decodeHtml(x && x.name)).filter(Boolean);
  const img = Array.isArray(s.image) ? s.image[s.image.length - 1] : null;
  const best = bestDownload(s.downloadUrl);
  return {
    id: String(s.id),
    title: decodeHtml(s.name),
    artists: artists.length ? artists : ['Unknown'],
    album: decodeHtml(s.album && s.album.name),
    duration: Number(s.duration) || 0,
    thumbnail: img ? (img.url || img.link || '') : '',
    year: parseInt(s.year, 10) || 0,
    label: s.label || s.copyright || '',
    playCount: Number(s.playCount) || 0,
    enc: '',
    directUrl: best ? best.url : '',
    directKbps: best ? best.k : 0
  };
}

async function searchSaavn(q) {
  try {
    const { data } = await api.get(SAAVN_BASE, {
      params: { __call: 'search.getResults', _format: 'json', _marker: '0', api_version: '4', ctx: 'web6dot0', q, p: 1, n: 30 },
      headers: HEADERS
    });
    return (data && Array.isArray(data.results) ? data.results : []).filter(s => s && s.id).map(mapSaavnSong);
  } catch (err) {
    log('SEARCH WARN', `jiosaavn api.php failed for "${q}": ${err.message}`);
    return [];
  }
}
async function searchSumit(q) {
  try {
    const { data } = await api.get(SUMIT_BASE + '/search/songs', { params: { query: q, limit: 30 } });
    const r = data && data.data && Array.isArray(data.data.results) ? data.data.results : [];
    return r.filter(s => s && s.id).map(mapSumitSong);
  } catch (err) {
    log('SEARCH WARN', `mirror api failed for "${q}": ${err.message}`);
    return [];
  }
}
async function fetchSongs(rawQuery) {
  const clean = cleanQuery(rawQuery) || String(rawQuery).trim();
  let songs = await searchSaavn(clean);
  if (!songs.length && clean !== rawQuery) songs = await searchSaavn(rawQuery);
  if (!songs.length) songs = await searchSumit(clean);
  return songs;
}

function decryptSaavnUrl(encryptedUrl) {
  if (!encryptedUrl) return null;
  try {
    const key = '38346591';
    const decipher = forge.cipher.createDecipher('DES-ECB', forge.util.createBuffer(key, 'utf8'));
    decipher.start();
    decipher.update(forge.util.createBuffer(forge.util.decode64(encryptedUrl)));
    decipher.finish();
    return decipher.output.toString('utf8').replace('http://', 'https://');
  } catch (_) {
    return null;
  }
}

function buildCandidates(baseUrl) {
  const out = [];
  [320, 160, 96].forEach(kbps => {
    if (kbps < MIN_BITRATE_KBPS) return;
    const url = baseUrl.replace(/_(\d+)\.(mp4|m4a|mp3)(\?.*)?$/i, (m, k, ext, qs) => `_${kbps}.${ext}${qs || ''}`);
    if (url !== baseUrl || new RegExp(`_${kbps}\\.`).test(baseUrl)) out.push({ url, bitrate: kbps * 1000 });
  });
  return out.filter((c, i, arr) => i === arr.findIndex(t => t.url === c.url));
}

// does this link really answer? HEAD first, then a 2-byte ranged GET (some CDNs refuse HEAD)
async function probe(url) {
  try {
    const r = await media.head(url, { timeout: 4000, headers: { 'User-Agent': UA }, validateStatus: () => true });
    if (r.status >= 200 && r.status < 300) return true;
  } catch (_) { /* try the ranged GET */ }
  try {
    const r = await media.get(url, { timeout: 4000, responseType: 'stream', headers: { 'User-Agent': UA, Range: 'bytes=0-1' }, validateStatus: () => true });
    const ok = r.status === 200 || r.status === 206;
    if (r.data && r.data.destroy) r.data.destroy();
    return ok;
  } catch (_) {
    return false;
  }
}

async function sumitById(songId) {
  try {
    const { data } = await api.get(SUMIT_BASE + '/songs/' + encodeURIComponent(songId));
    const song = data && data.data && data.data[0];
    const best = song && bestDownload(song.downloadUrl);
    return best ? { url: best.url, bitrate: best.k * 1000 } : null;
  } catch (_) {
    return null;
  }
}

async function resolveBestWorkingStream(song) {
  const id = song.id;
  try {
    // a) link that came with the mirror's search result
    if (song.directUrl && (await probe(song.directUrl))) {
      return { url: song.directUrl, bitrate: (song.directKbps || MIN_BITRATE_KBPS) * 1000, cachedAt: Date.now() };
    }
    // b) official encrypted link -> decrypt -> 320 / 160 / 96 (only >= MIN_BITRATE_KBPS)
    let encrypted = song.enc;
    if (!encrypted) {
      const { data } = await api.get(SAAVN_BASE, {
        params: { __call: 'song.getDetails', _format: 'json', _marker: '0', api_version: '4', ctx: 'web6dot0', pids: id },
        headers: HEADERS
      });
      const obj = data && ((data.songs && data.songs[0]) || data[id]);
      encrypted = obj && ((obj.more_info && obj.more_info.encrypted_media_url) || obj.encrypted_media_url);
    }
    const base = decryptSaavnUrl(encrypted);
    if (base) {
      const cands = buildCandidates(base);
      if (!cands.length) log('RESOLVE WARN', `${id}: unexpected link shape, no candidate >= ${MIN_BITRATE_KBPS}kbps`);
      for (const c of cands) {
        if (await probe(c.url)) return { url: c.url, bitrate: c.bitrate, cachedAt: Date.now() };
      }
    }
    // c) mirror API by id
    const m = await sumitById(id);
    if (m && (await probe(m.url))) return { url: m.url, bitrate: m.bitrate, cachedAt: Date.now() };
    return null;
  } catch (err) {
    log('RESOLVE ERROR', `songId=${id}: ${err.message}`);
    return null;
  }
}

// one catch per song at a time; priority=true skips the background queue (used when a person is waiting)
function ensureResolved(song, priority) {
  const id = song.id;
  const hit = streamLinkCache.get(id);
  if (hit) return Promise.resolve(hit);
  if (pending.has(id)) return pending.get(id);

  log('BG CATCH START', `${id} "${song.title || '?'}"${priority ? ' (priority)' : ''}`);
  const runner = () => resolveBestWorkingStream(song);
  const p = (priority ? runner() : gate(runner))
    .then(result => {
      if (result && result.url) {
        streamLinkCache.set(id, result);
        log('BG CATCH SUCCESS', `${id} cached ${result.bitrate / 1000}kbps | StreamCache ${streamLinkCache.stats().usedMB} MB`);
        return result;
      }
      log('BG CATCH MISS', `${id}: no verified >=${MIN_BITRATE_KBPS}kbps stream on JioSaavn`);
      return null;
    })
    .catch(err => { log('BG CATCH ERROR', `${id}: ${err.message}`); return null; })
    .finally(() => pending.delete(id));
  pending.set(id, p);
  return p;
}

// ============================================================================
// 7. Routes
// ============================================================================
const BITCHORD_MANIFEST = {
  id: 'custom.jiosaavn.bitchord',
  name: 'JioSaavn 320kbps Bridge',
  version: '4.1.0',
  resources: ['search', 'stream'],
  checkValidLossless: 0,
  allowDownloads: 1,
  settings: [
    {
      key: 'quality',
      type: 'select',
      default: 'high',
      options: [
        { label: 'High (320kbps AAC/M4A)', value: 'high' },
        { label: 'Low (data saver)', value: 'low' }
      ]
    }
  ]
};

function isBitChordRequest(req) {
  if (req.query.format === 'bitchord') return true;
  if (req.query.format === 'array') return false;
  if (/^BitChord\//i.test(String(req.get('user-agent') || ''))) return true;
  return Boolean(req.query.quality && !('wait' in req.query));
}

function guessAudioFormat(url) {
  const clean = String(url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.mp3')) return { format: 'mp3', container: 'mp3', codec: 'mp3', mimeType: 'audio/mpeg' };
  if (clean.endsWith('.flac')) return { format: 'flac', container: 'flac', codec: 'flac', mimeType: 'audio/flac' };
  return { format: 'mp4', container: 'mp4', codec: 'aac', mimeType: 'audio/mp4' };
}

app.get('/healthz', (req, res) => res.json({ ok: true }));   // light ping for Render / UptimeRobot (no key needed)
app.get('/manifest.json', (req, res) => res.json(BITCHORD_MANIFEST));   // BitChord addon manifest

app.get('/', (req, res) => {
  res.json({
    status: 'Online',
    engine: 'ArchiveTune & BitChord Smart Audio Bridge v4.1',
    bitchordManifest: '/manifest.json',
    caches: APP_KEY ? undefined : { streamLinks: streamLinkCache.stats(), metadata: metadataCache.stats() }
  });
});

app.get('/search', requireKey, searchLimiter, async (req, res) => {
  const raw = String(req.query.q || '').trim().slice(0, 200);
  const wantedArtist = String(req.query.artist || '').trim().slice(0, 120);
  const wantedTitle = String(req.query.title || '').trim().slice(0, 120);
  const forBitChord = isBitChordRequest(req);
  if (!raw) {
    return forBitChord
      ? res.json({ tracks: [] })
      : res.status(400).json({ error: 'Query parameter "q" is required' });
  }
  const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, parseInt(req.query.wait, 10) || 0));
  const key = searchKeyOf(raw, wantedArtist, wantedTitle);

  try {
    let songs = metadataCache.get(key);
    if (songs) {
      log('META CACHE HIT', `"${raw}" (${songs.length} tracks)`);
    } else {
      log('META CACHE MISS', `searching JioSaavn for "${raw}"${wantedArtist ? ` [artist=${wantedArtist}]` : ''}`);
      songs = selectSongs(await fetchSongs(raw), raw, wantedArtist, wantedTitle);
      if (songs.length) metadataCache.set(key, songs);
    }

    // start catching the top 3 right now; the first one gets priority when we are asked to wait
    songs.slice(0, 3).forEach((s, i) => {
      if (!streamLinkCache.has(s.id)) ensureResolved(s, i === 0 && waitMs > 0);
    });
    if (waitMs > 0 && songs.length && !streamLinkCache.has(songs[0].id)) {
      await Promise.race([pending.get(songs[0].id) || Promise.resolve(), delay(waitMs)]);
    }

    const out = songs.slice(0, 10).map(s => {
      const c = streamLinkCache.get(s.id);
      const kbps = c ? Math.round(c.bitrate / 1000) : 0;
      return {
        id: s.id,
        videoId: s.id,
        title: s.title,
        artist: s.artists.join(', '),
        artists: s.artists,
        album: s.album,
        duration: s.duration,
        thumbnail: s.thumbnail,
        artworkURL: s.thumbnail,
        albumArtworkURL: s.thumbnail,
        format: 'm4a',
        audioQuality: kbps ? `${kbps}kbps` : '320kbps',
        year: s.year,
        ready: Boolean(c),
        bitrate: c ? c.bitrate : 0
      };
    });
    const ready = out.filter(o => o.ready).length;
    log('SEARCH', `"${raw}" (${forBitChord ? 'BitChord' : 'ArchiveTune'}) -> ${out.length} tracks, ${ready} ready`);
    return res.json(forBitChord ? { tracks: out } : out);
  } catch (err) {
    log('SEARCH ERROR', `"${raw}": ${err.message}`);
    return res.json(forBitChord ? { tracks: [] } : []);   // clean empty list: app falls back to YouTube
  }
});

// BitChord addon stream endpoint: returns JSON with direct verified HTTPS audio URL (or 404 on miss).
app.get(['/stream/:songId', '/stream'], requireKey, playLimiter, async (req, res) => {
  const id = String(req.params.songId || req.query.id || '').replace(/[^A-Za-z0-9_\-]/g, '');
  if (!id) return res.status(400).json({ error: 'bad_id' });
  try {
    let entry = streamLinkCache.get(id);
    if (entry) {
      log('BITCHORD STREAM HIT', `JioSaavn ${entry.bitrate / 1000}kbps for ${id}`);
    } else {
      log('BITCHORD STREAM MISS', `${id}: resolving (waiting up to ${PLAY_RESOLVE_MS} ms)`);
      entry = await Promise.race([ensureResolved({ id }, true), delay(PLAY_RESOLVE_MS, null)]);
    }
    if (!entry || !entry.url) {
      return res.status(404).json({ error: 'Track not available on JioSaavn', id });
    }
    const fmt = guessAudioFormat(entry.url);
    const kbps = Math.round((entry.bitrate || 320000) / 1000);
    const useProxy = req.query.mode === 'proxy';
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const keyQs = APP_KEY ? `?k=${encodeURIComponent(APP_KEY)}` : '';
    const streamUrl = useProxy && host
      ? `${protocol}://${host}/play/${encodeURIComponent(id)}${keyQs}`
      : entry.url;
    return res.json({
      url: streamUrl,
      streamUrl,
      id,
      format: fmt.format,
      container: fmt.container,
      codec: fmt.codec,
      mimeType: fmt.mimeType,
      manifest: 'none',
      quality: `${kbps}kbps`,
      audioQuality: `${kbps}kbps`,
      bitrate: entry.bitrate || 320000,
      encrypted: false
    });
  } catch (err) {
    log('BITCHORD STREAM ERROR', `${id}: ${err.message}`);
    return res.status(500).json({ error: 'internal_error' });
  }
});

// quick check: is this song ready? (also starts catching it)
app.get('/stream-ready/:songId', requireKey, (req, res) => {
  const id = String(req.params.songId || '').replace(/[^A-Za-z0-9_\-]/g, '');
  const c = streamLinkCache.get(id);
  if (c) {
    log('READY CHECK HIT', `${id} -> JioSaavn ${c.bitrate / 1000}kbps`);
    return res.json({ ready: true, source: 'jiosaavn', bitrate: c.bitrate });
  }
  log('READY CHECK MISS', `${id} -> YouTube first + background catch`);
  if (id) ensureResolved({ id }, false);
  return res.json({ ready: false, source: 'youtube', catching: true });
});

async function serveStream(req, res, id, entry, canRetry) {
  const headers = { 'User-Agent': UA };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await media.get(entry.url, {
      responseType: 'stream',
      headers,
      timeout: 15000,
      validateStatus: s => (s >= 200 && s < 300) || s === 416
    });
  } catch (err) {
    log('STALE LINK', `${id}: ${err.message} -> refreshing`);
    streamLinkCache.delete(id);
    if (canRetry) {
      const fresh = await Promise.race([ensureResolved({ id }, true), delay(PLAY_RESOLVE_MS, null)]);
      if (fresh) return serveStream(req, res, id, fresh, false);
    }
    return res.status(503).json({ error: 'stream_unavailable', fallback: 'youtube', message: 'Link expired and could not be refreshed in time.' });
  }

  res.status(upstream.status);
  const autoMime = guessAudioFormat(entry.url).mimeType;
  res.setHeader('Content-Type', STREAM_CONTENT_TYPE || upstream.headers['content-type'] || autoMime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Audio-Bitrate', String(entry.bitrate));
  res.setHeader('X-Stream-Source', 'jiosaavn-cache');
  if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
  if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);

  if (req.method === 'HEAD') {                       // headers only, do not pull audio
    upstream.data.destroy();
    return res.end();
  }
  // phone skipped / closed the connection -> release the upstream connection right away (frees the pool for other phones)
  res.on('close', () => { if (!upstream.data.destroyed) upstream.data.destroy(); });
  upstream.data.on('error', err => {
    log('PIPE ERROR', `${id}: ${err.message}`);
    if (!res.writableEnded) res.end();
  });
  return upstream.data.pipe(res);
}

app.get('/play/:songId', requireKey, playLimiter, async (req, res) => {
  const id = String(req.params.songId || '').replace(/[^A-Za-z0-9_\-]/g, '');
  if (!id) return res.status(400).json({ error: 'bad_id' });
  try {
    let entry = streamLinkCache.get(id);
    if (entry) {
      log('STREAM HIT', `JioSaavn ${entry.bitrate / 1000}kbps for ${id}`);
    } else {
      log('STREAM MISS', `${id}: catching now (waiting up to ${PLAY_RESOLVE_MS} ms)`);
      entry = await Promise.race([ensureResolved({ id }, true), delay(PLAY_RESOLVE_MS, null)]);
    }
    if (!entry) {
      return res.status(503).json({ error: 'stream_unavailable', fallback: 'youtube', catchingInBackground: pending.has(id) });
    }
    return await serveStream(req, res, id, entry, true);
  } catch (err) {
    log('PLAY ERROR', `${id}: ${err.message}`);
    if (!res.headersSent) return res.status(500).json({ error: 'internal_error', fallback: 'youtube' });
  }
});

// ============================================================================
// 8. Safety nets: the server must never crash
// ============================================================================
app.use((req, res) => res.status(404).json({ error: 'not_found' }));
app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
  log('UNHANDLED ERROR', err && err.message);
  if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
});
process.on('unhandledRejection', r => log('UNHANDLED REJECTION', r && r.message ? r.message : String(r)));
process.on('uncaughtException', e => log('UNCAUGHT EXCEPTION', e && e.message));

let server = null;
if (require.main === module) {
  server = app.listen(PORT, () => {
    log('START', `ArchiveTune Smart Audio Bridge on port ${PORT}`);
    log('START', `Caches -> stream ${STREAM_CACHE_MB} MB | metadata ${META_CACHE_MB} MB | RAM guard ${MAX_RSS_MB} MB | min bitrate ${MIN_BITRATE_KBPS}kbps | key ${APP_KEY ? 'ON' : 'off'}`);
  });
  const shutdown = sig => {
    log('SHUTDOWN', `${sig} received, closing`);
    if (server) server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { app, AutoResetCache, streamLinkCache, metadataCache, pending, selectSongs, cleanQuery, buildCandidates, ensureResolved };
