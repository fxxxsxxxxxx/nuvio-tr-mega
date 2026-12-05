var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __async = (__this, __arguments, generator) => {
  return new Promise((resolve, reject) => {
    var fulfilled = (value) => {
      try {
        step(generator.next(value));
      } catch (e) {
        reject(e);
      }
    };
    var rejected = (value) => {
      try {
        step(generator.throw(value));
      } catch (e) {
        reject(e);
      }
    };
    var step = (x) => x.done ? resolve(x.value) : Promise.resolve(x.value).then(fulfilled, rejected);
    step((generator = generator.apply(__this, __arguments)).next());
  });
};

// src/_lib/crypto.js
var require_crypto = __commonJS({
  "src/_lib/crypto.js"(exports2, module2) {
    var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    function base64Decode(str) {
      const clean = String(str).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
      const bytes = [];
      for (let i = 0; i < clean.length; i += 4) {
        const n0 = B64.indexOf(clean[i]);
        const n1 = B64.indexOf(clean[i + 1]);
        const n2 = clean[i + 2] ? B64.indexOf(clean[i + 2]) : -1;
        const n3 = clean[i + 3] ? B64.indexOf(clean[i + 3]) : -1;
        bytes.push(n0 << 2 | n1 >> 4);
        if (n2 >= 0) bytes.push((n1 & 15) << 4 | n2 >> 2);
        if (n3 >= 0) bytes.push((n2 & 3) << 6 | n3);
      }
      return bytes;
    }
    function base64DecodeStr2(str) {
      return utf8Decode(base64Decode(str));
    }
    function base64Encode(input) {
      const bytes = typeof input === "string" ? input.split("").map((c) => c.charCodeAt(0) & 255) : input;
      let out = "";
      for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += B64[b0 >> 2];
        out += B64[(b0 & 3) << 4 | b1 >> 4];
        out += i + 1 < bytes.length ? B64[(b1 & 15) << 2 | b2 >> 6] : "=";
        out += i + 2 < bytes.length ? B64[b2 & 63] : "=";
      }
      return out;
    }
    function base64UrlEncode(input) {
      return base64Encode(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }
    function rot132(str) {
      return String(str).replace(/[a-zA-Z]/g, (c) => {
        const base = c <= "Z" ? 65 : 97;
        return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
      });
    }
    function utf8Decode(bytes) {
      let out = "";
      let i = 0;
      while (i < bytes.length) {
        const b = bytes[i++];
        if (b < 128) {
          out += String.fromCharCode(b);
        } else if (b >= 192 && b < 224) {
          out += String.fromCharCode((b & 31) << 6 | bytes[i++] & 63);
        } else if (b >= 224 && b < 240) {
          out += String.fromCharCode((b & 15) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63);
        } else {
          let cp = (b & 7) << 18 | (bytes[i++] & 63) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63;
          cp -= 65536;
          out += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
        }
      }
      return out;
    }
    module2.exports = { base64Decode, base64DecodeStr: base64DecodeStr2, base64Encode, base64UrlEncode, rot13: rot132, utf8Decode };
  }
});

// src/_lib/http.js
var require_http = __commonJS({
  "src/_lib/http.js"(exports2, module2) {
    function timeout(ms) {
      return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
    }
    function fetchT2(url, opts, ms) {
      return Promise.race([fetch(url, opts), timeout(ms || 8e3)]);
    }
    function fetchTextT2(url, opts, ms) {
      const work = (() => __async(this, null, function* () {
        const res = yield fetch(url, opts);
        const text = yield res.text();
        return { ok: res.ok, status: res.status, text, url: res.url };
      }))();
      return Promise.race([work, timeout(ms || 8e3)]);
    }
    module2.exports = { fetchT: fetchT2, fetchTextT: fetchTextT2 };
  }
});

// src/_lib/tmdb.js
var require_tmdb = __commonJS({
  "src/_lib/tmdb.js"(exports2, module2) {
    var TMDB_API_KEY = "b3556f3b206e16f82df4d1f6fd4545e6";
    var DIRECT = "https://api.themoviedb.org/3";
    var PROXY = "https://db.speedracelight.com/3";
    var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    var { fetchT: fetchT2 } = require_http();
    var _cache = /* @__PURE__ */ new Map();
    function fetchMeta(base, kind, tmdbId, withKey) {
      return __async(this, null, function* () {
        const key = withKey ? `&api_key=${TMDB_API_KEY}` : "";
        const url = `${base}/${kind}/${tmdbId}?append_to_response=external_ids${key}`;
        const res = yield fetchT2(url, { headers: { "User-Agent": UA, Accept: "application/json" } }, 6e3);
        if (!res.ok) return null;
        return res.json();
      });
    }
    function resolveMeta2(tmdbId, mediaType) {
      return __async(this, null, function* () {
        const kind = mediaType === "tv" ? "tv" : "movie";
        const ck = `${kind}:${tmdbId}`;
        if (_cache.has(ck)) return _cache.get(ck);
        let j = null;
        try {
          j = yield fetchMeta(DIRECT, kind, tmdbId, true);
        } catch (e) {
        }
        if (!j) {
          try {
            j = yield fetchMeta(PROXY, kind, tmdbId, false);
          } catch (e) {
          }
        }
        if (!j) return null;
        const title = kind === "tv" ? j.name || j.original_name : j.title || j.original_title;
        const dateStr = kind === "tv" ? j.first_air_date : j.release_date;
        const year = dateStr ? parseInt(String(dateStr).slice(0, 4), 10) : null;
        const imdbId = j.external_ids && j.external_ids.imdb_id || j.imdb_id || null;
        const meta = { title, year, imdbId };
        _cache.set(ck, meta);
        return meta;
      });
    }
    module2.exports = { resolveMeta: resolveMeta2, TMDB_API_KEY, DIRECT, UA };
  }
});

// src/_lib/dedup.js
var require_dedup = __commonJS({
  "src/_lib/dedup.js"(exports2, module2) {
    function dedupByUrl2(streams) {
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (const s of streams) {
        if (!s || !s.url || seen.has(s.url)) continue;
        seen.add(s.url);
        out.push(s);
      }
      return out;
    }
    var RANK = { "4K": 5, "2160p": 5, "1080p": 4, "720p": 3, "480p": 2, "CAM": 1 };
    function sortByQuality(streams) {
      return streams.slice().sort((a, b) => (RANK[b.quality] || 0) - (RANK[a.quality] || 0));
    }
    function parseQuality(s) {
      const t = String(s || "");
      if (/2160|\b4k\b|uhd/i.test(t)) return "2160p";
      if (/1080/.test(t)) return "1080p";
      if (/720/.test(t)) return "720p";
      if (/480/.test(t)) return "480p";
      if (/\bcam\b/i.test(t)) return "CAM";
      return "Auto";
    }
    module2.exports = { dedupByUrl: dedupByUrl2, sortByQuality, parseQuality };
  }
});

// src/fourkhdhub.js
var { base64DecodeStr, rot13 } = require_crypto();
var { resolveMeta } = require_tmdb();
var { dedupByUrl } = require_dedup();
var { fetchT, fetchTextT } = require_http();
var BASE_URL = "https://4khdhub.one";
var HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
};
var _resolvedBase = null;
var _resolvedExpiry = 0;
function fetchText(url, extraHeaders) {
  return __async(this, null, function* () {
    const res = yield fetchTextT(url, { headers: Object.assign({}, HEADERS, extraHeaders || {}) }, 1e4);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.text;
  });
}
function getBaseUrl() {
  return __async(this, null, function* () {
    if (_resolvedBase && Date.now() < _resolvedExpiry) return _resolvedBase;
    let origin = BASE_URL;
    try {
      const res = yield fetchT(BASE_URL, { headers: HEADERS }, 8e3);
      const finalUrl = res.url || BASE_URL;
      const m = finalUrl.match(/^(https?:\/\/[^/]+)/);
      if (m) origin = m[1];
    } catch (e) {
    }
    _resolvedBase = origin;
    _resolvedExpiry = Date.now() + 3600 * 1e3;
    return origin;
  });
}
function allMatches(re, str) {
  const r = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  const out = [];
  let m;
  while ((m = r.exec(str)) !== null) {
    out.push(m);
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return out;
}
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const d = [];
  for (let i = 0; i <= a.length; i++) d[i] = [i];
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[a.length][b.length];
}
function splitBlocks(html, className) {
  const parts = html.split(new RegExp(`(?=class="[^"]*${className}[^"]*")`));
  return parts.slice(1);
}
function textOfClass(block, classNames) {
  for (const c of classNames) {
    const m = block.match(new RegExp(`class="[^"]*${c}[^"]*"[^>]*>([^<]+)<`));
    if (m) return m[1].trim();
  }
  return "";
}
function fetchPageUrl(name, year, isSeries) {
  return __async(this, null, function* () {
    try {
      const base = yield getBaseUrl();
      const html = yield fetchText(`${base}/?s=${encodeURIComponent(name)}`);
      const anchors = allMatches(/<a href="([^"]+)"[^>]*class="[^"]*movie-card[^"]*"[^>]*>/g, html);
      for (let k = 0; k < anchors.length; k++) {
        const href = anchors[k][1];
        const start = anchors[k].index;
        const end = k + 1 < anchors.length ? anchors[k + 1].index : Math.min(html.length, start + 2e3);
        const block = html.slice(start, end);
        let cardTitle = (anchors[k][0].match(/aria-label="(.+?)(?:\s+details)?"/) || [])[1] || textOfClass(block, ["movie-card-title"]);
        cardTitle = cardTitle.replace(/\[.*?\]/g, "").trim();
        if (!cardTitle) continue;
        if (year != null) {
          const cardYear = parseInt(textOfClass(block, ["movie-card-meta"]), 10);
          if (!isNaN(cardYear) && Math.abs(cardYear - year) > 1) continue;
        }
        const diff = levenshtein(cardTitle.toLowerCase(), name.toLowerCase());
        const titleMatch = diff < 5 || cardTitle.toLowerCase().includes(name.toLowerCase()) && diff < 16;
        if (!titleMatch) continue;
        return href.startsWith("http") ? href : `${base}${href.startsWith("/") ? "" : "/"}${href}`;
      }
    } catch (e) {
    }
    return null;
  });
}
function sanitize(url) {
  return url.replace(/::/g, "%3A%3A");
}
function validateStreamUrl(url) {
  return __async(this, null, function* () {
    try {
      const res = yield fetchT(url, { headers: Object.assign({ Range: "bytes=0-1024" }, HEADERS) }, 4e3);
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      const ok = res.status >= 200 && res.status < 300 || res.status === 206;
      const htmlOrJson = ct.includes("text/html") || ct.includes("application/json");
      return ok && !htmlOrJson;
    } catch (e) {
      return true;
    }
  });
}
function resolveRedirectUrl(redirectUrl) {
  return __async(this, null, function* () {
    try {
      const html = yield fetchText(redirectUrl);
      let nextUrl = (html.match(/<a id="download" href="(.*?)"/) || [])[1] || (html.match(/var url = '(.*?)';/) || [])[1] || "";
      if (!nextUrl) {
        const raw = (html.match(/'o','(.*?)'/) || [])[1];
        if (!raw) return null;
        const step1 = base64DecodeStr(raw);
        const step2 = base64DecodeStr(step1);
        const step3 = rot13(step2);
        const step4 = base64DecodeStr(step3);
        const data = JSON.parse(step4);
        return base64DecodeStr(data.o);
      }
      const intermediate = yield fetchText(nextUrl);
      return (intermediate.match(/<a href="([^"]+)"[^>]*class="[^"]*btn-success/) || [])[1] || null;
    } catch (e) {
      return null;
    }
  });
}
function extractFromBlock(block) {
  return __async(this, null, function* () {
    const out = [];
    const size = (block.match(/([\d.]+ ?[GM]B)/) || [])[1];
    const height = (block.match(/\d{3,}p/) || [])[0];
    const fileTitle = textOfClass(block, ["file-title", "episode-file-title"]) || "Unknown";
    let hubCloud = null, hubDrive = null;
    for (const m of allMatches(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, block)) {
      const href = m[1];
      const text = m[2];
      if (text.includes("HubCloud") && !hubCloud) hubCloud = href;
      else if (text.includes("HubDrive") && !hubDrive) hubDrive = href;
    }
    const redirectUrl = hubCloud || hubDrive;
    if (!redirectUrl) return out;
    const resolved = yield resolveRedirectUrl(redirectUrl);
    if (!resolved) return out;
    const safe = sanitize(resolved);
    if (!(yield validateStreamUrl(safe))) return out;
    out.push({
      name: "4KHDHub",
      title: [fileTitle, height, size].filter(Boolean).join(" \xB7 "),
      url: safe,
      quality: height || "4K",
      headers: HEADERS
    });
    return out;
  });
}
function getStreams(tmdbId, mediaType, season, episode) {
  return __async(this, null, function* () {
    const out = [];
    try {
      const isSeries = mediaType === "tv" || mediaType === "series";
      const meta = yield resolveMeta(tmdbId, mediaType);
      if (!meta || !meta.title) return out;
      const pageUrl = yield fetchPageUrl(meta.title, meta.year, isSeries);
      if (!pageUrl) return out;
      const html = yield fetchText(pageUrl);
      if (isSeries && season != null && episode != null) {
        const sStr = String(season).padStart(2, "0");
        const eStr = String(episode).padStart(2, "0");
        for (const epItem of splitBlocks(html, "episode-item")) {
          const epTitle = textOfClass(epItem, ["episode-title"]);
          if (!epTitle.includes(`S${sStr}`)) continue;
          for (const dl of splitBlocks(epItem, "episode-download-item")) {
            if (!dl.includes(`Episode-${eStr}`)) continue;
            out.push(...yield extractFromBlock(dl));
          }
        }
      } else {
        for (const dl of splitBlocks(html, "download-item")) {
          out.push(...yield extractFromBlock(dl));
        }
      }
    } catch (e) {
    }
    return dedupByUrl(out);
  });
}
module.exports = { getStreams };
