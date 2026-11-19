const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const PORT = process.env.PORT || 3000;

// मल्टी-प्रोवाइडर बैकअप लिस्ट (Piped और Invidious दोनों)
const PROVIDERS = [
  { type: 'piped', url: 'https://pipedapi.kavin.rocks' },
  { type: 'piped', url: 'https://api.piped.projectsegfau.lt' },
  { type: 'piped', url: 'https://pipedapi.adminforge.de' },
  { type: 'invidious', url: 'https://inv.nadeko.net' },
  { type: 'invidious', url: 'https://invidious.nerdvpn.de' }
];

// तेज़ रिस्पॉन्स के लिए सिंपल कैश (Cache)
const cache = new Map();
const CACHE_TTL = 1000 * 60 * 30; // 30 मिनट

function getCache(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expiry) {
    cache.delete(key);
    return null;
  }
  return item.data;
}

function setCache(key, data) {
  cache.set(key, { data, expiry: Date.now() + CACHE_TTL });
}

// हेल्थ चेक
app.get('/', (req, res) => {
  res.json({
    status: 'Online',
    service: 'ArchiveTune Bridge Pro',
    endpoints: ['/search?q=', '/stream/:videoId', '/play/:videoId']
  });
});

// 1. सर्च एंडपॉइंट (Unified Format)
app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Query parameter "q" missing' });

  const cacheKey = `search_${query.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  for (const provider of PROVIDERS) {
    try {
      if (provider.type === 'piped') {
        const { data } = await axios.get(`${provider.url}/search`, {
          params: { q: query, filter: 'music_songs' },
          timeout: 5000
        });
        const items = (data.items || []).map(item => ({
          videoId: item.url ? item.url.split('v=')[1] : null,
          title: item.title,
          artist: item.uploaderName,
          duration: item.duration,
          thumbnail: item.thumbnail
        })).filter(i => i.videoId);

        if (items.length > 0) {
          setCache(cacheKey, items);
          return res.json(items);
        }
      } else if (provider.type === 'invidious') {
        const { data } = await axios.get(`${provider.url}/api/v1/search`, {
          params: { q: query, type: 'video' },
          timeout: 5000
        });
        const items = (data || []).map(item => ({
          videoId: item.videoId,
          title: item.title,
          artist: item.author,
          duration: item.lengthSeconds,
          thumbnail: item.videoThumbnails?.[0]?.url || ''
        })).filter(i => i.videoId);

        if (items.length > 0) {
          setCache(cacheKey, items);
          return res.json(items);
        }
      }
    } catch (err) {
      continue;
    }
  }
  res.status(502).json({ error: 'All search providers unavailable' });
});

// इंटरनल हेल्पर: बेस्ट ऑडियो URL निकालने के लिए
async function resolveAudioStream(videoId) {
  const cacheKey = `stream_${videoId}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  for (const provider of PROVIDERS) {
    try {
      if (provider.type === 'piped') {
        const { data } = await axios.get(`${provider.url}/streams/${videoId}`, { timeout: 6000 });
        const audioStreams = data.audioStreams || [];
        const bestAudio = audioStreams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

        if (bestAudio && bestAudio.url) {
          const result = {
            title: data.title,
            artist: data.uploader,
            url: bestAudio.url,
            mimeType: bestAudio.mimeType || 'audio/mp4',
            bitrate: bestAudio.bitrate
          };
          setCache(cacheKey, result);
          return result;
        }
      } else if (provider.type === 'invidious') {
        const { data } = await axios.get(`${provider.url}/api/v1/videos/${videoId}`, { timeout: 6000 });
        const adaptiveFormats = (data.adaptiveFormats || []).filter(f => f.type && f.type.startsWith('audio/'));
        const bestAudio = adaptiveFormats.sort((a, b) => parseInt(b.bitrate || 0) - parseInt(a.bitrate || 0))[0];

        if (bestAudio && bestAudio.url) {
          const result = {
            title: data.title,
            artist: data.author,
            url: bestAudio.url,
            mimeType: bestAudio.type.split(';')[0],
            bitrate: parseInt(bestAudio.bitrate || 0)
          };
          setCache(cacheKey, result);
          return result;
        }
      }
    } catch (err) {
      continue;
    }
  }
  return null;
}

// 2. मेटाडेटा और प्रॉक्सी लिंक देने वाला एंडपॉइंट
app.get('/stream/:videoId', async (req, res) => {
  const { videoId } = req.params;
  const streamData = await resolveAudioStream(videoId);

  if (!streamData) {
    return res.status(502).json({ error: 'Audio stream not found' });
  }

  // क्लाइंट को सीधे आपके सर्वर का /play URL दें ताकि IP ब्लॉक न हो
  const hostUrl = `${req.protocol}://${req.get('host')}`;
  res.json({
    title: streamData.title,
    artist: streamData.artist,
    bitrate: streamData.bitrate,
    format: streamData.mimeType,
    directUrl: streamData.url,
    proxyPlayUrl: `${hostUrl}/play/${videoId}`
  });
});

// 3. डायरेक्ट ऑडियो प्रॉक्सी (बफरिंग और 403 एरर रोकने के लिए)
app.get('/play/:videoId', async (req, res) => {
  const { videoId } = req.params;
  const streamData = await resolveAudioStream(videoId);

  if (!streamData) {
    return res.status(502).send('Stream unavailable');
  }

  try {
    const headers = {};
    if (req.headers.range) {
      headers.Range = req.headers.range; // गाना आगे-पीछे (Seek) करने के लिए ज़रूरी
    }

    const audioResponse = await axios({
      method: 'get',
      url: streamData.url,
      responseType: 'stream',
      headers: headers,
      timeout: 15000
    });

    res.status(audioResponse.status);
    res.setHeader('Content-Type', streamData.mimeType);
    if (audioResponse.headers['content-length']) {
      res.setHeader('Content-Length', audioResponse.headers['content-length']);
    }
    if (audioResponse.headers['content-range']) {
      res.setHeader('Content-Range', audioResponse.headers['content-range']);
    }
    res.setHeader('Accept-Ranges', 'bytes');

    audioResponse.data.pipe(res);
  } catch (error) {
    // अगर कैश किया हुआ URL एक्सपायर हो गया हो, तो कैश साफ़ करें
    cache.delete(`stream_${videoId}`);
    res.status(500).send('Streaming error, please retry');
  }
});

// अनपेक्षित क्रैश रोकने के लिए
process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err.message));
process.on('unhandledRejection', (err) => console.error('Unhandled Rejection:', err.message));

app.listen(PORT, () => {
  console.log(`ArchiveTune Bridge Pro running on port ${PORT}`);
});
