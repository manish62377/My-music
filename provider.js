const SERVER_URL = "https://my-music-2-ce3g.onrender.com";

module.exports = {
  async searchTracks(query) {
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
  },

  async matchTrack(track) {
    const q = `${track.title} ${track.artists?.[0] || ""}`.trim();
    const results = await this.searchTracks(q);
    return results.length > 0 ? results[0] : null;
  },

  async getStream(trackId) {
    return {
      url: `${SERVER_URL}/play/${trackId}`
    };
  }
};
