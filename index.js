const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const PORT = process.env.PORT || 3000;

// मल्टी-प्रोवाइडर JioSaavn API बैकअप लिस्ट (ताकि एक डाउन हो तो दूसरा काम करे)
const SAAVN_APIS = [
  'https://saavn.dev/api',
  'https://jiosaavn-api-privatecvc2.vercel.app',
  'https://saavn-api-ts.vercel.app/api'
];

// तेज़ रिस्पॉन्स के लिए इन-मेमोरी कैश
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

// 1. सर्वर स्टेटस
app.get('/', (req, res) => {
  res.json({
    status: 'Online',
    service: 'ArchiveTune JioSaavn Engine',
    endpoints: ['/search?q=', '/stream/:songId', '/play/:songId']
  });
});

// 2. गाना सर्च करने का एंडपॉइंट
app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Query parameter "q" missing' });

  const cacheKey = `search_${query.toLowerCase().trim()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  for (const baseUrl of SAAVN_APIS) {
    try {
      const { data } = await axios.get(`${baseUrl}/search/songs`, {
        params: { query: query, limit: 15 },
        timeout: 6000
      });

      const rawResults = data?.data?.results || data?.results || [];
      if (rawResults.length > 0) {
        const songs = rawResults.map(song => ({
          videoId: song.id, // ArchiveTune कम्पैटिबिलिटी के लिए ID को videoId नाम दिया है
          title: song.name || song.title,
          artist: song.artists?.primary?.map(a => a.name).join(', ') || song.primaryArtists || 'Unknown',
          duration: Number(song.duration) || 0,
          thumbnail: song.image?.[song.image.length - 1]?.url || song.image?.[0]?.link || ''
        }));

        setCache(cacheKey, songs);
        return res.json(songs);
      }
    } catch (err) {
      continue;
    }
  }

  res.status(502).json({ error: 'All JioSaavn search providers unavailable' });
});

// इंटरनल हेल्पर: 320kbps ऑडियो लिंक निकालने के लिए
async function getSongStreamUrl(songId) {
  const cacheKey = `stream_${songId}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  for (const baseUrl of SAAVN_APIS) {
    try {
      const { data } = await axios.get(`${baseUrl}/songs/${songId}`, {
        timeout: 6000
      });

      const songObj = Array.isArray(data?.data) ? data.data[0] : (data?.data || data);
      const downloadUrls = songObj?.downloadUrl || [];

      if (downloadUrls.length > 0) {
        // सबसे हाई क्वालिटी (320kbps) चुनें
        const bestQuality = downloadUrls.find(d => d.quality === '320kbps') || downloadUrls[downloadUrls.length - 1];
        const streamLink = bestQuality?.url || bestQuality?.link;

        if (streamLink) {
          const result = {
            title: songObj.name || songObj.title,
            artist: songObj.artists?.primary?.map(a => a.name).join(', ') || songObj.primaryArtists || 'Unknown',
            quality: bestQuality.quality || '320kbps',
            url: streamLink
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

// 3. स्ट्रीम मेटाडेटा और लिंक
app.get('/stream/:songId', async (req, res) => {
  const { songId } = req.params;
  const songData = await getSongStreamUrl(songId);

  if (!songData) {
    return res.status(404).json({ error: 'Song stream not found' });
  }

  const hostUrl = `${req.protocol}://${req.get('host')}`;
  res.json({
    title: songData.title,
    artist: songData.artist,
    bitrate: songData.quality,
    format: 'audio/mp4',
    directUrl: songData.url,
    proxyPlayUrl: `${hostUrl}/play/${songId}`
  });
});

// 4. डायरेक्ट ऑडियो प्लेयर प्रॉक्सी (Seeking और बिना बफरिंग के साथ)
app.get('/play/:songId', async (req, res) => {
  const { songId } = req.params;
  const songData = await getSongStreamUrl(songId);

  if (!songData) {
    return res.status(404).send('Audio stream unavailable');
  }

  try {
    const headers = {};
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const audioResponse = await axios({
      method: 'get',
      url: songData.url,
      responseType: 'stream',
      headers: headers,
      timeout: 15000
    });

    res.status(audioResponse.status);
    res.setHeader('Content-Type', 'audio/mp4');
    if (audioResponse.headers['content-length']) {
      res.setHeader('Content-Length', audioResponse.headers['content-length']);
    }
    if (audioResponse.headers['content-range']) {
      res.setHeader('Content-Range', audioResponse.headers['content-range']);
    }
    res.setHeader('Accept-Ranges', 'bytes');

    audioResponse.data.pipe(res);
  } catch (err) {
    cache.delete(`stream_${songId}`);
    if (!res.headersSent) {
      res.status(500).send('Error streaming audio');
    }
  }
});

process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err.message));
process.on('unhandledRejection', (err) => console.error('Unhandled Rejection:', err.message));

app.listen(PORT, () => {
  console.log(`ArchiveTune JioSaavn Engine running on port ${PORT}`);
});
