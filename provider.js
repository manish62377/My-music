const SERVER_URL = "https://my-music-2-ce3g.onrender.com";

function normalizeText(str) {
  return (str || "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

module.exports = {
  async searchTracks(query) {
    try {
      const res = await fetch(`${SERVER_URL}/search?q=${encodeURIComponent(query)}`);
      if (!res.ok) return [];
      const data = await res.json();

      return data.map(item => ({
        id: item.videoId,
        title: item.title,
        artists: [item.artist],
        durationMs: (item.duration || 0) * 1000,
        artworkUrl: item.thumbnail
      }));
    } catch (_) {
      return [];
    }
  },

  async matchTrack(track) {
    const primaryArtist = track.artists?.[0] || "";
    const query = `${track.title} ${primaryArtist}`.trim();
    const results = await this.searchTracks(query);

    if (results.length === 0) return null;

    const targetTitle = normalizeText(track.title);
    const targetArtist = normalizeText(primaryArtist);
    const targetDurationMs = track.durationMs || 0;

    let bestMatch = results[0];
    let bestScore = -1;

    for (const candidate of results) {
      let score = 0;
      const candTitle = normalizeText(candidate.title);
      const candArtist = normalizeText(candidate.artists?.[0]);

      if (candTitle === targetTitle) score += 50;
      else if (candTitle.includes(targetTitle) || targetTitle.includes(candTitle)) score += 30;

      if (targetArtist && (candArtist.includes(targetArtist) || targetArtist.includes(candArtist))) {
        score += 30;
      }

      if (targetDurationMs > 0 && candidate.durationMs > 0) {
        const diffSec = Math.abs(targetDurationMs - candidate.durationMs) / 1000;
        if (diffSec <= 3) score += 20;
        else if (diffSec <= 7) score += 10;
      }

      if (score > bestScore) {
        bestScore = score;
        bestMatch = candidate;
      }
    }

    return bestMatch;
  },

  async getStream(trackId) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);

      const checkRes = await fetch(`${SERVER_URL}/stream-ready/${encodeURIComponent(trackId)}`, {
        signal: controller.signal
      });
      clearTimeout(timer);

      if (checkRes.ok) {
        const status = await checkRes.json();
        // यदि JioSaavn हाई-रेज़ोल्यूशन लिंक कैश में तैयार है, तो सीधे JioSaavn से चलाएं
        if (status.ready === true) {
          return {
            url: `${SERVER_URL}/play/${trackId}`
          };
        }
      }

      // Cache Miss: सर्वर बैकग्राउंड में JioSaavn लिंक कैच कर रहा है;
      // तब तक YouTube को तुरंत प्ले होने दें (Bitcode-style flow)
      return null;
    } catch (_) {
      return null;
    }
  }
};
