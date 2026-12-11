const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const http = require('http');
const https = require('https');
const forge = require('node-forge');

const app = express();

// Render के रिवर्स प्रॉक्सी के पीछे क्लाइंट IP पहचानने के लिए अनिवार्य
app.set('trust proxy', 1);

// मल्टी-डिवाइस स्ट्रीमिंग के लिए Persistent Keep-Alive कनेक्शन पूल
const axiosInstance = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 120 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 120 }),
  timeout: 12000
});

const PORT = process.env.PORT || 3000;
const SAAVN_BASE = 'https://www.jiosaavn.com/api.php';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9'
};

// 1. सुरक्षा हेडर्स (Helmet - क्रॉस-ओरिजिन ऑडियो स्ट्रीमिंग की अनुमति के साथ)
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// 2. सख्त CORS कॉन्फ़िगरेशन
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : ['*'];

app.use(cors({
  origin: (origin, callback) => {
    // मोबाइल ऐप्स (ArchiveTune) की नेटिव रिक्वेस्ट्स में अक्सर Origin हेडर नहीं होता
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    console.warn(`[CORS BLOCKED] Unauthorized origin rejected: ${origin}`);
    return callback(new Error('Not allowed by CORS'));
  },
  exposedHeaders: [
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'X-Audio-Bitrate',
    'X-Stream-Source',
    'X-Fallback-Source'
  ]
}));

// 3. Gzip कंप्रेशन (JSON मेटाडेटा के लिए; बाइनरी ऑडियो स्ट्रीम को छोड़कर)
app.use(compression({
  filter: (req, res) => {
    if (req.path.startsWith('/play/')) return false;
    return compression.filter(req, res);
  }
}));

app.use(express.json());

// ============================================================================
// 4. डुअल इन-मेमोरी कैश सिस्टम (200 MB Stream Links + 10 MB Metadata) + Auto-Reset
// ============================================================================
class AutoResetCache {
  constructor(name, maxBytes) {
    this.name = name;
    this.maxBytes = maxBytes;
    this.store = new Map();
    this.currentBytes = 0;
  }

  _estimateSize(key, value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    return Buffer.byteLength(String(key), 'utf8') + Buffer.byteLength(serialized, 'utf8');
  }

  get(key) {
    return this.store.get(key) || null;
  }

  has(key) {
    return this.store.has(key);
  }

  delete(key) {
    if (!this.store.has(key)) return;
    const oldSize = this._estimateSize(key, this.store.get(key));
    this.store.delete(key);
    this.currentBytes = Math.max(0, this.currentBytes - oldSize);
  }

  set(key, value) {
    const entrySize = this._estimateSize(key, value);

    // तय सीमा (200 MB या 10 MB) तक पहुँचते ही ऑटो-रीसेट होकर वापस 0 से रिन्यू हो जाए
    if (this.currentBytes + entrySize > this.maxBytes) {
      const usedMB = (this.currentBytes / (1024 * 1024)).toFixed(2);
      const limitMB = (this.maxBytes / (1024 * 1024)).toFixed(0);
      console.log(`[CACHE AUTO-RESET] ${this.name} full (${usedMB} MB / ${limitMB} MB). Flushing to 0 MB...`);
      this.store.clear();
      this.currentBytes = 0;
    }

    if (this.store.has(key)) {
      this.delete(key);
    }

    this.store.set(key, value);
    this.currentBytes += entrySize;
  }

  getStats() {
    return {
      entries: this.store.size,
      usedMB: `${(this.currentBytes / (1024 * 1024)).toFixed(2)} MB`,
      limitMB: `${(this.maxBytes / (1024 * 1024)).toFixed(0)} MB`
    };
  }
}

const STREAM_CACHE_LIMIT = 200 * 1024 * 1024; // 200 MB
const META_CACHE_LIMIT = 10 * 1024 * 1024;    // 10 MB

const streamLinkCache = new AutoResetCache('StreamLinkCache', STREAM_CACHE_LIMIT);
const metadataCache = new AutoResetCache('MetadataCache', META_CACHE_LIMIT);
const pendingFetches = new Map();

// ============================================================================
// 5. संतुलित रेट लिमिटिंग (Cache Hit और स्ट्रीमिंग को ब्लॉक किए बिना)
// ============================================================================
const searchRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 मिनट
  max: 100, // प्रति मिनट 100 नई सर्च रिक्वेस्ट्स
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const cacheKey = `search:${(req.query.q || '').trim().toLowerCase()}`;
    return metadataCache.has(cacheKey); // Cache Hit पर कोई रेट लिमिट नहीं
  },
  handler: (req, res) => {
    console.warn(`[RATE LIMIT] Search rate limit hit by IP: ${req.ip}`);
    res.status(429).json({ error: 'Too many search requests. Please retry shortly.' });
  }
});

// ============================================================================
// 6. हाई-रेज़ोल्यूशन डिक्रिप्शन और स्मार्ट स्ट्रीम वैलिडेशन
// ============================================================================
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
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

async function resolveBestWorkingStream(songId) {
  try {
    const { data } = await axiosInstance.get(SAAVN_BASE, {
      params: {
        __call: 'song.getDetails',
        _format: 'json',
        _marker: '0',
        api_version: '4',
        ctx: 'web6dot0',
        pids: songId
      },
      headers: HEADERS
    });

    const songObj = data?.songs?.[0] || data?.[songId];
    const encryptedUrl = songObj?.more_info?.encrypted_media_url || songObj?.encrypted_media_url;
    const baseUrl = decryptSaavnUrl(encryptedUrl);

    if (!baseUrl) return null;

    // 320kbps को सर्वोच्च प्राथमिकता, फिर 160kbps, और अंत में बेस लिंक
    const candidates = [
      { url: baseUrl.replace(/_(96|160)\.mp4$/, '_320.mp4'), bitrate: 320000 },
      { url: baseUrl.replace(/_(96|320)\.mp4$/, '_160.mp4'), bitrate: 160000 },
      { url: baseUrl, bitrate: 96000 }
    ];

    const uniqueCandidates = candidates.filter(
      (item, idx, arr) => idx === arr.findIndex(t => t.url === item.url)
    );

    for (const candidate of uniqueCandidates) {
      try {
        const headRes = await axiosInstance.head(candidate.url, {
          headers: { 'User-Agent': HEADERS['User-Agent'] },
          timeout: 5000
        });
        if (headRes.status >= 200 && headRes.status < 300) {
          return {
            url: candidate.url,
            bitrate: candidate.bitrate,
            cachedAt: Date.now()
          };
        }
      } catch (_) {
        // अगले बिटरेट विकल्प की जाँच करें
      }
    }
    return null;
  } catch (err) {
    console.error(`[RESOLVE ERROR] songId=${songId}: ${err.message}`);
    return null;
  }
}

function triggerBackgroundCatch(songId) {
  if (!songId || streamLinkCache.has(songId) || pendingFetches.has(songId)) {
    return;
  }

  console.log(`[BG CATCH START] Resolving JioSaavn high-res stream in background: ${songId}`);
  const task = resolveBestWorkingStream(songId)
    .then(result => {
      if (result && result.url) {
        streamLinkCache.set(songId, result);
        console.log(
          `[BG CATCH SUCCESS] Cached ${songId} (${result.bitrate / 1000}kbps) | StreamCache: ${streamLinkCache.getStats().usedMB}`
        );
      } else {
        console.warn(`[BG CATCH MISS] No valid stream found on JioSaavn for: ${songId}`);
      }
    })
    .catch(err => {
      console.error(`[BG CATCH ERROR] ${songId}: ${err.message}`);
    })
    .finally(() => {
      pendingFetches.delete(songId);
    });

  pendingFetches.set(songId, task);
}

// ============================================================================
// 7. API रूट्स (Health, Search, Bitcode Readiness & Play Proxy)
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    status: 'Online',
    engine: 'ArchiveTune Bitcode-Style Smart Bridge',
    caches: {
      streamLinks: streamLinkCache.getStats(),
      metadata: metadataCache.getStats()
    }
  });
});

app.get('/search', searchRateLimiter, async (req, res) => {
  const rawQuery = req.query.q;
  if (!rawQuery || !rawQuery.trim()) {
    return res.status(400).json({ error: 'Query parameter "q" is required' });
  }

  const normalizedQuery = rawQuery.trim().toLowerCase();
  const cacheKey = `search:${normalizedQuery}`;

  const cachedResults = metadataCache.get(cacheKey);
  if (cachedResults) {
    console.log(`[META CACHE HIT] "${rawQuery}" (${cachedResults.length} tracks)`);
    // टॉप 3 गानों के स्ट्रीम लिंक्स बैकग्राउंड में प्री-कैच करें
    cachedResults.slice(0, 3).forEach(song => triggerBackgroundCatch(song.videoId));
    return res.json(cachedResults);
  }

  console.log(`[META CACHE MISS] Searching JioSaavn for: "${rawQuery}"`);

  try {
    const { data } = await axiosInstance.get(SAAVN_BASE, {
      params: {
        __call: 'search.getResults',
        _format: 'json',
        _marker: '0',
        api_version: '4',
        ctx: 'web6dot0',
        q: rawQuery.trim(),
        p: 1,
        n: 20
      },
      headers: HEADERS
    });

    const results = data?.results || [];

    // सख्त '320kbps === true' फ़िल्टर हटाया गया ताकि कोई भी गाना मिस न हो
    const songs = results
      .filter(song => song.id && (song.more_info?.encrypted_media_url || song.encrypted_media_url))
      .map(song => {
        const has320Flag = song.more_info?.['320kbps'] === 'true';
        return {
          videoId: song.id,
          title: decodeHtmlEntities(song.title),
          artist:
            song.more_info?.artistMap?.primary_artists?.map(a => decodeHtmlEntities(a.name)).join(', ') ||
            decodeHtmlEntities(song.subtitle) ||
            'Unknown',
          album: decodeHtmlEntities(song.more_info?.album || ''),
          duration: Number(song.more_info?.duration) || 0,
          thumbnail: (song.image || '').replace('150x150', '500x500'),
          bitrate: has320Flag ? 320000 : 160000
        };
      });

    if (songs.length > 0) {
      metadataCache.set(cacheKey, songs);
      // टॉप 3 गानों को तुरंत बैकग्राउंड में कैच करना शुरू करें
      songs.slice(0, 3).forEach(song => triggerBackgroundCatch(song.videoId));
    }

    return res.json(songs);
  } catch (err) {
    console.error(`[SEARCH ERROR] "${rawQuery}": ${err.message}`);
    return res.status(500).json({ error: 'Search failed', details: err.message });
  }
});

// provider.js के लिए त्वरित कैश-चेक एंडपॉइंट (YouTube-First बनाम JioSaavn निर्णय)
app.get('/stream-ready/:songId', (req, res) => {
  const { songId } = req.params;
  const cached = streamLinkCache.get(songId);

  if (cached && cached.url) {
    console.log(`[READY CHECK: HIT] ${songId} -> JioSaavn (${cached.bitrate / 1000}kbps)`);
    return res.json({
      ready: true,
      source: 'jiosaavn',
      bitrate: cached.bitrate
    });
  }

  console.log(`[READY CHECK: MISS] ${songId} -> YouTube First + Background JioSaavn Catch`);
  triggerBackgroundCatch(songId);

  return res.json({
    ready: false,
    source: 'youtube',
    catching: true
  });
});

app.get('/play/:songId', async (req, res) => {
  const { songId } = req.params;
  const cachedStream = streamLinkCache.get(songId);

  // CASE A: Cache Hit -> सीधे JioSaavn हाई-रेज़ोल्यूशन ऑडियो स्ट्रीम करें
  if (cachedStream && cachedStream.url) {
    console.log(`[STREAM HIT] Serving JioSaavn (${cachedStream.bitrate / 1000}kbps) for: ${songId}`);
    try {
      const streamHeaders = { 'User-Agent': HEADERS['User-Agent'] };
      if (req.headers.range) streamHeaders.Range = req.headers.range;

      const audioResponse = await axiosInstance({
        method: 'get',
        url: cachedStream.url,
        responseType: 'stream',
        headers: streamHeaders,
        timeout: 15000
      });

      res.status(audioResponse.status);
      res.setHeader('Content-Type', 'audio/mp4');
      res.setHeader('X-Audio-Bitrate', String(cachedStream.bitrate));
      res.setHeader('X-Stream-Source', 'jiosaavn-cache');
      res.setHeader('Accept-Ranges', 'bytes');

      if (audioResponse.headers['content-length']) {
        res.setHeader('Content-Length', audioResponse.headers['content-length']);
      }
      if (audioResponse.headers['content-range']) {
        res.setHeader('Content-Range', audioResponse.headers['content-range']);
      }

      audioResponse.data.on('error', pipeErr => {
        console.error(`[PIPE ERROR] ${songId}: ${pipeErr.message}`);
        if (!res.headersSent) res.end();
      });

      return audioResponse.data.pipe(res);
    } catch (err) {
      // एक्सपायर हो चुके लिंक को हटाकर बैकग्राउंड में नया लिंक कैच करें
      console.warn(`[STALE LINK] Refreshing expired link for ${songId}: ${err.message}`);
      streamLinkCache.delete(songId);
      triggerBackgroundCatch(songId);

      if (!res.headersSent) {
        res.setHeader('X-Fallback-Source', 'youtube');
        return res.status(503).json({
          fallback: 'youtube',
          message: 'Cached JioSaavn link expired; refreshing in background.'
        });
      }
      return;
    }
  }

  // CASE B: Cache Miss -> YouTube पर चलने का संकेत दें और बैकग्राउंड में JioSaavn कैच करें
  console.log(`[STREAM MISS] Signaling YouTube-First & starting background catch for: ${songId}`);
  triggerBackgroundCatch(songId);

  res.setHeader('X-Fallback-Source', 'youtube');
  return res.status(503).json({
    fallback: 'youtube',
    source: 'youtube',
    catchingInBackground: true,
    message: 'Play via YouTube first; JioSaavn stream is being cached.'
  });
});

// ग्लोबल एरर गार्ड
app.use((err, req, res, next) => {
  console.error(`[UNHANDLED ERROR] ${err.message}`);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error', message: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`=========================================================`);
  console.log(`ArchiveTune Smart Audio Bridge listening on port ${PORT}`);
  console.log(`Caches Initialized -> Stream: 200 MB | Metadata: 10 MB`);
  console.log(`=========================================================`);
});
