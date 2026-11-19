const express = require('express');
const cors = require('cors');
const axios = require('axios');
const forge = require('node-forge');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SAAVN_BASE = 'https://www.jiosaavn.com/api.php';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*'
};

// ऑटोमैटिक हाई-बिटरेट डिक्रिप्शन (हमेशा 320kbps+ या बेस्ट उपलब्ध क्वालिटी)
function getBestStreamUrl(encryptedUrl, is320Available) {
  if (!encryptedUrl) return null;
  try {
    const key = '38346591';
    const decipher = forge.cipher.createDecipher('DES-ECB', forge.util.createBuffer(key, 'utf8'));
    decipher.start();
    decipher.update(forge.util.createBuffer(forge.util.decode64(encryptedUrl)));
    decipher.finish();
    const decrypted = decipher.output.toString('utf8').replace('http://', 'https://');

    // सिर्फ 300kbps+ क्वालिटी ही पास होने दें
    if (is320Available === 'true' || decrypted.includes('_96.mp4')) {
      return decrypted.replace('_96.mp4', '_320.mp4');
    }
    return null;
  } catch (e) {
    return null;
  }
}

app.get('/', (req, res) => {
  res.json({ status: 'Online', mode: 'Auto High-Bitrate (300kbps+ Only)' });
});

app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Query parameter "q" is required' });

  try {
    const { data } = await axios.get(SAAVN_BASE, {
      params: {
        __call: 'search.getResults',
        _format: 'json',
        _marker: '0',
        api_version: '4',
        ctx: 'web6dot0',
        q: query,
        p: 1,
        n: 15
      },
      headers: HEADERS,
      timeout: 8000
    });

    const results = data?.results || [];
    const songs = results
      .filter(song => song.more_info?.['320kbps'] === 'true') // सिर्फ 300kbps+ वाले गाने ही लिस्ट करें
      .map(song => ({
        videoId: song.id,
        title: (song.title || '').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
        artist: song.more_info?.artistMap?.primary_artists?.map(a => a.name).join(', ') || song.subtitle || 'Unknown',
        duration: Number(song.more_info?.duration) || 0,
        thumbnail: (song.image || '').replace('150x150', '500x500'),
        bitrate: 320000
      }));

    res.json(songs);
  } catch (err) {
    res.status(500).json({ error: 'Search failed', details: err.message });
  }
});

app.get('/play/:songId', async (req, res) => {
  const { songId } = req.params;

  try {
    const { data } = await axios.get(SAAVN_BASE, {
      params: {
        __call: 'song.getDetails',
        _format: 'json',
        _marker: '0',
        api_version: '4',
        ctx: 'web6dot0',
        pids: songId
      },
      headers: HEADERS,
      timeout: 8000
    });

    const songObj = data?.songs?.[0] || data?.[songId];
    const encryptedUrl = songObj?.more_info?.encrypted_media_url || songObj?.encrypted_media_url;
    const is320 = songObj?.more_info?.['320kbps'];
    const streamUrl = getBestStreamUrl(encryptedUrl, is320);

    if (!streamUrl) {
      return res.status(403).send('High bitrate stream (300kbps+) unavailable for this track');
    }

    const streamHeaders = { 'User-Agent': HEADERS['User-Agent'] };
    if (req.headers.range) streamHeaders.Range = req.headers.range;

    const audioResponse = await axios({
      method: 'get',
      url: streamUrl,
      responseType: 'stream',
      headers: streamHeaders,
      timeout: 15000
    });

    res.status(audioResponse.status);
    res.setHeader('Content-Type', 'audio/mp4');
    res.setHeader('X-Audio-Bitrate', '320000');
    if (audioResponse.headers['content-length']) {
      res.setHeader('Content-Length', audioResponse.headers['content-length']);
    }
    if (audioResponse.headers['content-range']) {
      res.setHeader('Content-Range', audioResponse.headers['content-range']);
    }
    res.setHeader('Accept-Ranges', 'bytes');

    audioResponse.data.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send(`Error streaming audio: ${err.message}`);
    }
  }
});

app.listen(PORT, () => console.log(`High-Bitrate Auto Engine running on ${PORT}`));
