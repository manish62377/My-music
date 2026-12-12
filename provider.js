// JioSaavn Auto High-Res Bridge - plugin 1.3.0  (works with index.js v4 on Render)
//
// How it fits together:
//   searchTracks      -> asks YOUR Render server. It returns ONLY songs whose JioSaavn 300kbps+ link is already
//                        verified on the server (ready:true). Nothing ready -> returns [] -> ArchiveTune starts
//                        its own YouTube instantly, while the server catches the JioSaavn link in the background.
//   getTrackStreamUrl -> always returns a url (never null, never throws), so no ModuleException.

const SERVER_URL = "https://my-music-2-ce3g.onrender.com";
const APP_KEY = "";                 // must equal APP_KEY on Render. Leave empty if you did not set APP_KEY there.
const WAIT_MS = 1200;               // server may wait this long for a JioSaavn link on the FIRST try (0 = strict YouTube first)
const REQUEST_TIMEOUT_MS = 5000;    // a sleeping Render server must never freeze the app (it simply wakes up meanwhile)

const VARIANT = /\b(remix|reprise|version|mix|acoustic|unplugged|instrumental|mashup|jukebox)\b/i;

function keyParam(first) {
  return APP_KEY ? (first ? "?" : "&") + "k=" + encodeURIComponent(APP_KEY) : "";
}

// removes (From "..."), [Official], " - Movie" but KEEPS (Remix) / (Piano Version)
function cleanTitle(rawTitle) {
  if (!rawTitle) return "";
  return String(rawTitle)
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s*[\(\[]([^\)\]]*)[\)\]]\s*/g, function (m, inner) { return VARIANT.test(inner) ? " (" + inner.trim() + ") " : " "; })
    .replace(/\s*[\(\[][^\)\]]*$/, " ")
    .replace(/\s+-\s+(.*)$/, function (m, rest) { return VARIANT.test(rest) ? " (" + rest.trim() + ")" : ""; })
    .replace(/\s+/g, " ")
    .trim();
}

function fetchWithTimeout(url, ms) {
  return Promise.race([
    fetch(url),
    new Promise(function (_, reject) {
      if (typeof setTimeout === "function") setTimeout(function () { reject(new Error("TIMEOUT")); }, ms);
    })
  ]);
}

module.exports = {
  async searchTracks(query, limit, context) {
    try {
      const q = String(query || "").trim();
      if (!q) return [];
      const url = SERVER_URL + "/search?q=" + encodeURIComponent(q) + "&wait=" + WAIT_MS + keyParam(false);
      const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS);
      if (!res || !res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data)) return [];

      return data
        .filter(function (item) { return item && item.videoId && item.ready === true; })   // only songs with a verified JioSaavn link
        .slice(0, limit || 10)
        .map(function (item) {
          return {
            id: String(item.videoId),
            title: cleanTitle(item.title),
            artists: Array.isArray(item.artists) && item.artists.length
              ? item.artists
              : [item.artist || "Unknown"],
            durationMs: (Number(item.duration) || 0) * 1000,
            artworkUrl: item.thumbnail || ""
          };
        });
    } catch (_) {
      return [];   // any problem = empty list = ArchiveTune plays YouTube
    }
  },

  async getTrackStreamUrl(track, quality, context) {
    const trackId = typeof track === "object" && track !== null ? track.id : track;
    return { url: SERVER_URL + "/play/" + encodeURIComponent(String(trackId || "")) + keyParam(true) };
  }
};
