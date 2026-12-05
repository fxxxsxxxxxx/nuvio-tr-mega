/*
 * CVN-TRT Arşiv & Çocuk — Nuvio provider
 * TMDB ID -> metadata (title variants/year) -> official TRT source search
 * -> detail/player page -> direct HLS/MP4 only.
 *
 * Note: TRT Arşiv pages often embed YouTube. This provider intentionally
 * does NOT return ordinary YouTube watch/embed pages as playable streams.
 * It returns only direct .m3u8/.mp4 URLs discovered in public TRT pages.
 */

var TRT_CONFIG = {
  // Public TMDB v3 key fallback used by the user's existing FullHDFilm provider.
  // Can be overridden in Nuvio scraper settings.
  tmdbApiKey: "439c478a771f35c05022f9feabcca01c",
  timeoutMs: 14000,
  maxCandidates: 8,
  domains: [
    "https://www.trtarsiv.com",
    "https://trtarsiv.com"
  ],
  childDomains: [
    "https://www.trtcocuk.net.tr",
    "https://www.trtcocuk.com.tr"
  ]
};

var TRT_CACHE = {};
var TRT_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Linux; Android 12; TV) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.7"
};

function trtSettings() {
  try {
    var s = typeof globalThis !== "undefined" ? globalThis.SCRAPER_SETTINGS : null;
    if (s && s.tmdbApiKey) return String(s.tmdbApiKey).trim();
  } catch (e) {}
  return TRT_CONFIG.tmdbApiKey;
}

function trtFetchText(url, referer) {
  return fetch(url, {
    method: "GET",
    headers: Object.assign({}, TRT_HEADERS, referer ? { "Referer": referer } : {})
  }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
    return r.text();
  });
}

function trtFetchJson(url) {
  return fetch(url, { headers: TRT_HEADERS }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  });
}

function trtDecode(s) {
  return String(s || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&#x([0-9a-f]+);/gi, function (_, h) {
      return String.fromCharCode(parseInt(h, 16));
    }).replace(/&#([0-9]+);/g, function (_, n) {
      return String.fromCharCode(parseInt(n, 10));
    });
}

function trtStrip(html) {
  return trtDecode(String(html || "").replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function trtFold(s) {
  return String(s || "").toLocaleLowerCase("tr-TR")
    .replace(/[çÇ]/g, "c").replace(/[ğĞ]/g, "g")
    .replace(/[ıİ]/g, "i").replace(/[öÖ]/g, "o")
    .replace(/[şŞ]/g, "s").replace(/[üÜ]/g, "u")
    .replace(/[^a-z0-9]+/g, "");
}

function trtTitleScore(candidate, targets, year) {
  var c = trtFold(candidate);
  if (!c) return 0;
  var best = 0;
  targets.forEach(function (t) {
    var n = trtFold(t);
    if (!n) return;
    if (c === n) best = Math.max(best, 100);
    else if (c.indexOf(n) >= 0 || n.indexOf(c) >= 0) best = Math.max(best, 78);
    else {
      var a = n.split(/(?=[0-9])/), hit = 0;
      a.forEach(function (part) { if (part.length > 2 && c.indexOf(part) >= 0) hit++; });
      if (hit && hit >= Math.ceil(a.length * 0.7)) best = Math.max(best, 55);
    }
  });
  var y = String(year || "");
  var cy = (String(candidate).match(/\b(19|20)\d{2}\b/) || [])[0] || "";
  if (y && cy) best += y === cy ? 12 : -25;
  return best;
}

function trtGetTmdb(tmdbId, mediaType) {
  var type = mediaType === "tv" ? "tv" : "movie";
  var cacheKey = type + ":" + String(tmdbId);
  if (TRT_CACHE[cacheKey]) return Promise.resolve(TRT_CACHE[cacheKey]);
  var url = "https://api.themoviedb.org/3/" + type + "/" +
    encodeURIComponent(String(tmdbId)) + "?api_key=" +
    encodeURIComponent(trtSettings()) +
    "&append_to_response=translations,external_ids";
  return trtFetchJson(url).then(function (d) {
    var translations = d.translations && d.translations.translations || [];
    var tr = translations.find(function (x) {
      return x.iso_3166_1 === "TR" || x.iso_639_1 === "tr";
    });
    var trTitle = tr && tr.data && (tr.data.title || tr.data.name) || "";
    var info = {
      title: d.title || d.name || "",
      originalTitle: d.original_title || d.original_name || "",
      turkishTitle: trTitle,
      year: (d.release_date || d.first_air_date || "").slice(0, 4),
      imdbId: d.external_ids && d.external_ids.imdb_id || "",
      type: type
    };
    TRT_CACHE[cacheKey] = info;
    return info;
  });
}

function trtAbsolute(href, base) {
  if (!href) return "";
  href = trtDecode(href.trim());
  if (/^(https?:)?\/\//i.test(href)) return href.indexOf("//") === 0 ? "https:" + href : href;
  if (href.charAt(0) === "/") return base.replace(/\/+$/, "") + href;
  return base.replace(/\/+$/, "") + "/" + href;
}

function trtExtractCandidates(html, base) {
  var out = [], seen = {};
  var patterns = [
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]{0,700}?)<\/a>/gi,
    /<(?:article|div)\b[^>]*(?:class|id)=["'][^"']*(?:item|card|video|content|program|film|dizi)[^"']*["'][^>]*>([\s\S]{0,2400}?)<\/(?:article|div)>/gi
  ];
  patterns.forEach(function (re, idx) {
    var m;
    while ((m = re.exec(html)) !== null) {
      var href = idx === 0 ? m[1] : "";
      var block = idx === 0 ? m[2] : m[1];
      var title = trtStrip(block);
      if (href && !/^(#|javascript:|mailto:)/i.test(href)) {
        var url = trtAbsolute(href, base);
        if (!seen[url] && title && title.length > 2) {
          seen[url] = true;
          out.push({ url: url, title: title.slice(0, 180) });
        }
      }
    }
  });
  return out.slice(0, 80);
}

function trtSearchUrls(domain, query) {
  var q = encodeURIComponent(query);
  return [
    domain + "/arama/" + q,
    domain + "/arama/?s=" + q,
    domain + "/?s=" + q,
    domain + "/search?q=" + q,
    domain + "/arama?q=" + q
  ];
}

function trtSearchDomain(domain, targets) {
  var queries = targets.slice(0, 3);
  var chain = Promise.resolve([]);
  queries.forEach(function (query) {
    chain = chain.then(function (all) {
      if (all.length >= TRT_CONFIG.maxCandidates) return all;
      var urls = trtSearchUrls(domain, query);
      var attempt = Promise.resolve([]);
      urls.forEach(function (searchUrl) {
        attempt = attempt.then(function (found) {
          if (found.length) return found;
          return trtFetchText(searchUrl, domain).then(function (html) {
            return trtExtractCandidates(html, domain);
          }).catch(function () { return []; });
        });
      });
      return attempt.then(function (found) {
        return all.concat(found).slice(0, TRT_CONFIG.maxCandidates);
      });
    });
  });
  return chain;
}

function trtExtractMediaUrls(html, pageUrl) {
  var found = [], seen = {};
  var text = trtDecode(String(html || ""));
  var re = /(?:https?:)?\/\/[^"'\s<>]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>]*)?/gi;
  var m;
  while ((m = re.exec(text)) !== null) {
    var u = m[0].replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    if (u.indexOf("//") === 0) u = "https:" + u;
    if (!/^https?:\/\//i.test(u)) continue;
    if (!seen[u]) { seen[u] = true; found.push(u); }
  }
  // JSON-LD and common player config patterns.
  var jsonPatterns = [
    /["'](?:file|src|url|hls|mp4|streamUrl|videoUrl)["']\s*:\s*["']([^"']+)["']/gi,
    /<(?:source|video)\b[^>]*(?:src|data-src)=["']([^"']+)["']/gi
  ];
  jsonPatterns.forEach(function (p) {
    var x;
    while ((x = p.exec(text)) !== null) {
      var u = trtAbsolute(x[1], pageUrl);
      if (/\.(m3u8|mp4)(\?|#|$)/i.test(u) && !seen[u]) {
        seen[u] = true; found.push(u);
      }
    }
  });
  return found;
}

function trtGetStreamsFromPage(candidate, targetTitle) {
  return trtFetchText(candidate.url, candidate.referer || "https://www.trtarsiv.com")
    .then(function (html) {
      var urls = trtExtractMediaUrls(html, candidate.url);
      return urls.map(function (url) {
        var quality = /1080/i.test(url) ? "1080p" : (/720/i.test(url) ? "720p" : "Auto");
        return {
          name: "CVN-TRT Arşiv",
          title: targetTitle + " • TRT Arşiv",
          url: url,
          quality: quality,
          headers: { "Referer": candidate.url, "User-Agent": TRT_HEADERS["User-Agent"] },
          provider: "trtarsiv"
        };
      });
    }).catch(function () { return []; });
}

function trtGetStreams(tmdbId, mediaType, season, episode) {
  var type = mediaType === "tv" ? "tv" : "movie";
  return trtGetTmdb(tmdbId, type).then(function (meta) {
    var targets = [meta.turkishTitle, meta.title, meta.originalTitle].filter(Boolean);
    if (!targets.length) return [];
    // TV episode identity is appended to improve precision when the source labels episodes.
    var episodeLabel = type === "tv" ? " " + (season || 1) + ". sezon " + (episode || 1) + ". bölüm" : "";
    var searches = TRT_CONFIG.domains.concat(TRT_CONFIG.childDomains);
    var chain = Promise.resolve([]);
    searches.forEach(function (domain) {
      chain = chain.then(function (all) {
        if (all.length >= TRT_CONFIG.maxCandidates) return all;
        return trtSearchDomain(domain, targets).then(function (items) {
          var scored = items.map(function (x) {
            x.score = trtTitleScore(x.title, targets, meta.year);
            return x;
          }).filter(function (x) { return x.score >= 55; })
            .sort(function (a, b) { return b.score - a.score; });
          return all.concat(scored).slice(0, TRT_CONFIG.maxCandidates);
        });
      });
    });
    return chain.then(function (candidates) {
      candidates.sort(function (a, b) { return b.score - a.score; });
      var pageChain = Promise.resolve([]);
      candidates.slice(0, 5).forEach(function (candidate) {
        pageChain = pageChain.then(function (streams) {
          if (streams.length) return streams;
          return trtGetStreamsFromPage(candidate, (meta.turkishTitle || meta.title) + episodeLabel);
        });
      });
      return pageChain.then(function (streams) {
        var seen = {};
        return streams.filter(function (s) {
          if (!s.url || seen[s.url]) return false;
          seen[s.url] = true; return true;
        });
      });
    });
  }).catch(function (e) {
    console.log("[CVN-TRT Arşiv] " + (e && e.message || e));
    return [];
  });
}

function onSettings() {
  return Promise.resolve([
    { type: "header", label: "TMDB" },
    {
      type: "text",
      key: "tmdbApiKey",
      label: "TMDB API anahtarı",
      description: "Varsayılan anahtar kullanılır. İstersen kendi TMDB v3 API anahtarını girebilirsin.",
      defaultValue: ""
    },
    { type: "header", label: "Kaynak kapsamı" },
    {
      type: "text",
      key: "sourceInfo",
      label: "Bilgi",
      description: "Yalnızca herkese açık TRT sayfalarında bulunan doğrudan HLS/MP4 akışları döndürülür. YouTube sayfa bağlantıları doğrudan video gibi gösterilmez.",
      defaultValue: "TRT Arşiv + TRT Çocuk"
    }
  ]);
}

if (typeof globalThis !== "undefined") globalThis.getStreams = trtGetStreams;
if (typeof module !== "undefined") module.exports = {
  getStreams: trtGetStreams,
  onSettings: onSettings
};
