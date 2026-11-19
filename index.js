const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const PORT = process.env.PORT || 3000;

// वेरीफाइड और एक्टिव JioSaavn API इंस्टेंस
const SAAVN_PROVIDERS = [
  {
    name: 'saavn.dev',
    searchUrl: 'https://saavn.dev/api/search/songs',
    songUrl: (id) => `https://saavn.dev/api/songs/${id}`
  },
  {
    name: 'privatecvc2',
    searchUrl: 'https://jiosaavn-api-privatecvc2.vercel.app/search/songs',
    songUrl: (id) => `https://jiosaavn-api-privatecvc2.vercel.app/songs?id=${id}`
  },
  {
    name: 'saavn-ts',
    searchUrl: 'https://saavn-api-ts.vercel.app/api/search/songs',
    songUrl: (id) => `https://saavn-api-ts.vercel.app/api/songs/${id}`
  }
];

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

// 1. सर्वर हेल्थ चेक
app.get('/', (req, res) => {
  res.json({
    status: 'Online',
    service: 'ArchiveTune Verified JioSaavn Bridge v2.1',
    endpoints: ['/search?q=', '/stream/:songId', '/play/:songId']
  });
});

// 2. गाना सर्च करने का एंडपॉइंट
app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Query parameter "q" is required' });

  const cacheKey = `search_${query.toLowerCase().trim()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  for (const provider of SAAVN_PROVIDERS) {
    try {
      const { data } = await axios.get(provider.searchUrl, {
        params: { query: query, limit: 15 },
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 7000
      });

      const rawResults = data?.data?.results || data?.results || [];
      if (Array.isArray(rawResults) && rawResults.length > 0) {
        const songs = rawResults.map(song => ({
          videoId: song.id,
          title: (song.name || song.title || '').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
          artist: song.artists?.primary?.map(a => a.name).join(', ') || song.primaryArtists || 'Unknown',
          duration: Number(song.duration) || 0,
          thumbnail: song.image?.[song.image.length - 1]?.url || song.image?.[song.image.length - 1]?.link || ''
        })).filter(s => s.videoId);

        if (songs.length > 0) {
          setCache(cacheKey, songs);
          return res.json(songs);
        }
      }
    } catch (err) {
      console.error(`Search failed on ${provider.name}:`, err.message);
      continue;
    }
  }

  res.status(502).json({ error: 'Search temporarily unavailable across all providers' });
});

// इंटरनल हेल्पर: गाने का 320kbps स्ट्रीम लिंक निकालने के लिए
async function resolveStreamData(songId) {
  const cacheKey = `stream_${songId}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  for (const provider of SAAVN_PROVIDERS) {
    try {
      const { data } = await axios.get(provider.songUrl(songId), {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 7000
      });

      const songObj = Array.isArray(data?.data) ? data.data[0] : (data?.data || data);
      const downloadUrls = songObj?.downloadUrl || [];

      if (Array.isArray(downloadUrls) && downloadUrls.length > 0) {
        const bestQuality = downloadUrls.find(d => d.quality === '320kbps') || downloadUrls[downloadUrls.length - 1];
        const streamLink = bestQuality?.url || bestQuality?.link;

        if (streamLink) {
          const result = {
            title: songObj.name || songObj.title || 'Unknown',
            artist: songObj.artists?.primary?.map(a => a.name).join(', ') || songObj.primaryArtists || 'Unknown',
            quality: bestQuality.quality || '320kbps',
            url: streamLink
          };
          setCache(cacheKey, result);
          return result;
        }
      }
    } catch (err) {
      console.error(`Song lookup failed on ${provider.name}:`, err.message);
      continue;
    }
  }
  return null;
}

// 3. स्ट्रीम मेटाडेटा और डायरेक्ट लिंक
app.get('/stream/:songId', async (req, res) => {
  const { songId } = req.params;
  const songData = await resolveStreamData(songId);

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

// 4. डायरेक्ट ऑडियो प्लेयर प्रॉक्सी
app.get('/play/:songId', async (req, res) => {
  const { songId } = req.params;
  const songData = await resolveStreamData(songId);

  if (!songData) {
    return res.status(404).send('Audio stream unavailable');
  }

  try {
    const headers = { 'User-Agent': 'Mozilla/5.0' };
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
  console.log(`ArchiveTune Verified JioSaavn Bridge v2.1 running on port ${PORT}`);
});
