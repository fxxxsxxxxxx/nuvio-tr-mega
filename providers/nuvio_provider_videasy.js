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

// src/_lib/http.js
var require_http = __commonJS({
  "src/_lib/http.js"(exports2, module2) {
    function timeout(ms) {
      return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
    }
    function fetchT2(url, opts, ms) {
      return Promise.race([fetch(url, opts), timeout(ms || 8e3)]);
    }
    function fetchTextT(url, opts, ms) {
      const work = (() => __async(this, null, function* () {
        const res = yield fetch(url, opts);
        const text = yield res.text();
        return { ok: res.ok, status: res.status, text, url: res.url };
      }))();
      return Promise.race([work, timeout(ms || 8e3)]);
    }
    module2.exports = { fetchT: fetchT2, fetchTextT };
  }
});

// src/_lib/tmdb.js
var require_tmdb = __commonJS({
  "src/_lib/tmdb.js"(exports2, module2) {
    var TMDB_API_KEY = "b3556f3b206e16f82df4d1f6fd4545e6";
    var DIRECT = "https://api.themoviedb.org/3";
    var PROXY = "https://db.speedracelight.com/3";
    var UA2 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    var { fetchT: fetchT2 } = require_http();
    var _cache = /* @__PURE__ */ new Map();
    function fetchMeta(base, kind, tmdbId, withKey) {
      return __async(this, null, function* () {
        const key = withKey ? `&api_key=${TMDB_API_KEY}` : "";
        const url = `${base}/${kind}/${tmdbId}?append_to_response=external_ids${key}`;
        const res = yield fetchT2(url, { headers: { "User-Agent": UA2, Accept: "application/json" } }, 6e3);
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
    module2.exports = { resolveMeta: resolveMeta2, TMDB_API_KEY, DIRECT, UA: UA2 };
  }
});

// src/_lib/crypto.js
var require_crypto = __commonJS({
  "src/_lib/crypto.js"(exports2, module2) {
    var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    function base64Decode2(str) {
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
    function base64DecodeStr(str) {
      return utf8Decode2(base64Decode2(str));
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
    function rot13(str) {
      return String(str).replace(/[a-zA-Z]/g, (c) => {
        const base = c <= "Z" ? 65 : 97;
        return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
      });
    }
    function utf8Decode2(bytes) {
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
    module2.exports = { base64Decode: base64Decode2, base64DecodeStr, base64Encode, base64UrlEncode, rot13, utf8Decode: utf8Decode2 };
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
    function sortByQuality2(streams) {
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
    module2.exports = { dedupByUrl: dedupByUrl2, sortByQuality: sortByQuality2, parseQuality };
  }
});

// src/videasy.js
var { resolveMeta } = require_tmdb();
var { base64Decode, utf8Decode } = require_crypto();
var { dedupByUrl, sortByQuality } = require_dedup();
var { fetchT } = require_http();
var API_BASE = "https://api.speedracelight.com";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var HEADERS = {
  "User-Agent": UA,
  Referer: "https://player.videasy.to/",
  Origin: "https://player.videasy.to",
  Accept: "application/json, text/plain, */*"
};
var PROVIDERS = [
  { path: "/cdn/sources-with-title", label: "Yoru" },
  { path: "/neon2/sources-with-title", label: "Neon" },
  { path: "/m4uhd/sources-with-title", label: "Breach" },
  { path: "/meine/sources-with-title", label: "Killjoy" },
  { path: "/lamovie/sources-with-title", label: "Omen" }
];
function qs(obj) {
  return Object.keys(obj).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(obj[k])).join("&");
}
var F = [
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580
];
var MAGIC = [109, 118, 109, 49];
var u = (x) => x >>> 0;
var isEvenTri = (e) => (e * (e + 1) & 1) === 0;
var isOddTri = (e) => (e * (e + 1) & 1) === 1;
function mix(e) {
  e = u(e);
  e = u(e ^ e >>> 16);
  e = u(Math.imul(e, 2246822507));
  e = u(e ^ e >>> 13);
  e = u(Math.imul(e, 3266489909));
  return u(e ^ e >>> 16);
}
function rotl(e, t) {
  e = u(e);
  t &= 31;
  if (t === 0) return u(e);
  return u(u(e << t) | e >>> 32 - t);
}
function fnv1a(str) {
  let t = u(2166136261);
  for (let s = 0; s < str.length; s++) t = u(Math.imul(u(t ^ str.charCodeAt(s)), 16777619));
  return mix(t);
}
function accSeed(str) {
  let t = u(1732584193);
  for (let s = 0; s < str.length; s++) t = rotl(u(t ^ u(Math.imul(str.charCodeAt(s), F[15 & s]))), 5);
  return mix(t);
}
function rc4Sbox(str) {
  const t = [];
  for (let i = 0; i < 256; i++) t[i] = i;
  let s = 0;
  for (let a = 0; a < 256; a++) {
    s = s + t[a] + str.charCodeAt(a % str.length) & 255;
    const r = t[a];
    t[a] = t[s];
    t[s] = r;
  }
  return t;
}
function buildState(seed, mediaId) {
  if (isOddTri(seed.length)) return { S: rc4Sbox(seed), acc: accSeed(seed) };
  const s = new Array(61).fill(null);
  let a = u(mix(u(fnv1a(seed) ^ mix(u(u(mediaId) ^ 2654435769)))));
  for (let e = 0; e < 8; e++) {
    if (isEvenTri(e)) {
      const t = a % 61;
      a = rotl(u(a + 2654435769), 7 + (7 & e));
      s[t] = u(a ^ mix(a));
      a = mix(u(a + t));
    } else {
      s[e] = F[15 & e];
    }
  }
  return { S: s, acc: u(mix(u(2779096485 ^ a))) };
}
function nextWord(state, counter) {
  const r = state.S;
  let acc = state.acc;
  const n = acc % 61;
  const exists = n < r.length && r[n] != null;
  const i = exists ? -1 : 0;
  const l = u(exists ? r[n] : 0);
  const a = u(l ^ u(Math.imul(2654435769, counter + 1)));
  let d = u(u(acc ^ a) | u(acc & a & i));
  d = u(rotl(u(d + acc), 31 & n) ^ rotl(acc, 31 & Math.imul(n, 7)));
  acc = mix(u(d + 2654435769));
  if (n < r.length) r[n] = u(acc);
  state.acc = acc;
  return u(acc);
}
function keystream(seed, mediaId, len) {
  const state = buildState(seed, mediaId);
  const out = new Array(len);
  let counter = 0;
  let e = 0;
  while (e < len) {
    const t = nextWord(state, counter++);
    out[e++] = 255 & t;
    if (e < len) out[e++] = t >> 8 & 255;
    if (e < len) out[e++] = t >> 16 & 255;
    if (e < len) out[e++] = t >> 24 & 255;
  }
  return out;
}
function decryptPayload(payload, seed, mediaId) {
  const r = base64Decode(payload);
  const o = keystream(seed, mediaId, r.length);
  const dec = new Array(r.length);
  for (let e = 0; e < r.length; e++) dec[e] = r[e] ^ o[e];
  for (let e = 0; e < MAGIC.length; e++) if (dec[e] !== MAGIC[e]) throw new Error("Videasy decrypt failed");
  return utf8Decode(dec.slice(MAGIC.length));
}
function getSeed(mediaId) {
  return __async(this, null, function* () {
    try {
      const res = yield fetchT(`${API_BASE}/seed?mediaId=${mediaId}`, { headers: HEADERS }, 5e3);
      if (res.ok) return (yield res.json()).seed;
    } catch (e) {
    }
    return null;
  });
}
function getStreams(tmdbId, mediaType, season, episode) {
  return __async(this, null, function* () {
    const out = [];
    try {
      const isTv = mediaType === "tv";
      const seed = yield getSeed(tmdbId);
      if (!seed) return out;
      const meta = yield resolveMeta(tmdbId, mediaType);
      const q = {
        title: meta && meta.title || "",
        mediaType: isTv ? "tv" : "movie",
        tmdbId: String(tmdbId),
        enc: "2",
        seed: String(seed)
      };
      if (meta && meta.year) q.year = String(meta.year);
      if (meta && meta.imdbId) q.imdbId = meta.imdbId;
      if (isTv && season != null) q.seasonId = String(season);
      if (isTv && episode != null) q.episodeId = String(episode);
      const query = qs(q);
      yield Promise.all(PROVIDERS.map((p) => __async(this, null, function* () {
        try {
          const res = yield fetchT(`${API_BASE}${p.path}?${query}`, { headers: HEADERS }, 8e3);
          if (!res.ok) return;
          let body = (yield res.text()).trim();
          if (body.startsWith('"') && body.endsWith('"')) body = JSON.parse(body);
          const data = JSON.parse(decryptPayload(body, seed, tmdbId));
          for (const src of data.sources || []) {
            const url = src.url || src.file;
            if (!url || !String(url).startsWith("http")) continue;
            out.push({
              name: `Videasy:${p.label}`,
              title: `Videasy ${p.label} \xB7 ${src.quality || "Auto"}`,
              url: String(url),
              quality: src.quality || "Auto",
              headers: { "User-Agent": UA, Referer: "https://player.videasy.to/" }
            });
          }
        } catch (_) {
        }
      })));
    } catch (e) {
    }
    return sortByQuality(dedupByUrl(out));
  });
}
module.exports = { getStreams };
