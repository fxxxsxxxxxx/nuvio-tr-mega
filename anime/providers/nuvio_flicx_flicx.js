// FliCX (fli.cx) provider for Nuvio. Plain ES5 promise chains; no async/await, no Buffer / TextEncoder / crypto / WASM /
// process / DOM / setTimeout. Only fetch, console and the built-in JSON/Date/Math objects are used.
//
// fli.cx is a catalogue front end addressed by IMDb ids (tt...) for films and live-action TV and by AniList ids (al...) for
// anime. A TMDB id (what Nuvio hands the plugin) is resolved through the public TMDB web page (JSON-LD: title, year, IMDb id);
// when the site has no IMDb copy of a title (anime) the site's own search returns the AniList entries and the plugin maps
// TMDB season/episode onto them.
//
// Streams:
//   - CNO HLS via GET /api/play?id=<tt...>[&s=&e=] (v.starlantern.top / v.rentasolarpanel.top, fMP4, up to 2160p) with
//     English WebVTT subtitles from GET /api/subs (inlined as data: URIs by default).
//   - Anime: GET /api/servers?id=<al...>&s=1&e=<ep> returns "ani.pm Sub" / "ani.pm Dub" embeds. The plugin follows the embed
//     page's nonce to ani.pm's partner session, then embed.settlar.io's session to the media.settlar.io HLS master (TS,
//     usually up to 1080p; subtitles are listed by settlar and also embedded in the master).
//
// Every source is probed (master -> best variant -> first segment range bytes) before it is returned; dead sources are dropped.
// Returns "FliCX - Auto (Best)" first, then each working server under its real name. A title that is not on the site returns [].
// The site's Cloudflare rule blocks browser-like User-Agents on its API, so every request carries a non-browser User-Agent
// (overridable in the settings gear). No cookie, account or login is needed.

var FX_NAME = 'FliCX';
var FX_SITE = 'https://fli.cx';
var FX_TMDB = 'https://www.themoviedb.org';
var FX_ANI = 'https://ani.pm';
var FX_SETTLAR = 'https://embed.settlar.io';
var FX_DEF_UA = 'fli.cx-plugin/1.0';
var FX_DEBUG = true;
var FX_T0 = Date.now();
var FX_DEADLINE_MS = 26000;        // no new hop after this; the app kills the whole call at 45 s
var FX_CACHE_MS = 5 * 60 * 1000;   // a title that returned streams is reused for 5 minutes
var FX_EMPTY_CACHE_MS = 60 * 1000; // an empty answer is reused for 1 minute
var FX_MAX_SUBS = 2;
var FX_SPIN = /junior high|no regrets|lost girls|picture drama|chronicle|\bova\b|\bpv\b|modulo|fan letter|mini anime|abridged|\blog:/i;

function log() {
  if (!FX_DEBUG) return;
  console.log.apply(console, ['[FliCX +' + (Date.now() - FX_T0) + 'ms]'].concat([].slice.call(arguments)));
}
function fxDeadline() { return Date.now() - FX_T0 > FX_DEADLINE_MS; }

// ---------------------------------------------------------------------------------------------------------------------------
// settings (gear icon of the plugin row)
// ---------------------------------------------------------------------------------------------------------------------------
function fxBool(v, d) {
  if (v === undefined || v === null || v === '') return d;
  return v === true || v === 'true' || v === 1 || v === '1';
}
function readSettings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  var ua = typeof s.user_agent === 'string' ? s.user_agent.replace(/^\s+|\s+$/g, '') : '';
  return {
    ua: ua || FX_DEF_UA,
    animeDub: fxBool(s.anime_dub, true),
    inlineSubs: fxBool(s.inline_subs, true)
  };
}
function onSettings() {
  return [
    { type: 'info', label: 'Nothing is required. fli.cx needs no account, login or cookie.' },
    { type: 'text', key: 'user_agent', label: 'User-Agent override', defaultValue: FX_DEF_UA,
      placeholder: FX_DEF_UA, description: 'Sent with every request. The site (and themoviedb.org) answer a plain non-browser User-Agent; a browser User-Agent gets a Cloudflare check. Change this only if the default stops working.' },
    { type: 'toggle', key: 'anime_dub', label: 'List ani.pm Dub for anime', description: 'Anime episodes also return the dubbed stream when ani.pm offers one. The subtitled stream is still listed.', defaultValue: true },
    { type: 'toggle', key: 'inline_subs', label: 'Inline English subtitles', description: 'Embeds fli.cx English VTT subtitles in the stream as data: URIs, because the subtitle URL answers a Cloudflare check to browser User-Agents. Turn off to pass the fli.cx URL instead.', defaultValue: true }
  ];
}

// ---------------------------------------------------------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------------------------------------------------------
function fxHdrs(ctx, extra) {
  var h = { 'User-Agent': (ctx && ctx.ua) || FX_DEF_UA };
  var k;
  if (extra) for (k in extra) if (extra.hasOwnProperty(k)) h[k] = extra[k];
  return h;
}
function fxShort(u) {
  var s = String(u || '');
  var i = s.indexOf('?');
  if (i >= 0) s = s.slice(0, i);
  i = s.indexOf('#');
  if (i >= 0) s = s.slice(0, i);
  if (s.length > 88) s = s.slice(0, 88) + '...';
  return s;
}
function fetchText(url, ctx, extra) {
  if (fxDeadline()) { log('deadline skip', fxShort(url)); return Promise.resolve({ ok: false, status: 0, text: '', url: url }); }
  var t = Date.now();
  return fetch(url, { headers: fxHdrs(ctx, extra) }).then(function (r) {
    var st = (r && r.status) || 0, finalUrl = (r && r.url) || url;
    if (!r || !r.text) { log('GET no body', st, fxShort(url)); return { ok: false, status: st, text: '', url: finalUrl }; }
    return r.text().then(function (txt) {
      log('GET', st, fxShort(url), (Date.now() - t) + 'ms', (txt || '').length + 'B');
      return { ok: !!(r && r.ok), status: st, text: txt || '', url: finalUrl };
    }, function (e) {
      log('GET read fail', st, fxShort(url), String(e && e.message || e));
      return { ok: false, status: st, text: '', url: finalUrl };
    });
  }).catch(function (e) {
    log('GET fail', fxShort(url), String(e && e.message || e));
    return { ok: false, status: 0, text: '', url: url };
  });
}
function fxParseJson(txt) { try { return JSON.parse(txt); } catch (e) { return null; } }
function fetchJson(url, ctx, extra) {
  return fetchText(url, ctx, extra).then(function (r) {
    if (!r.ok || !r.text) return null;
    var j = fxParseJson(r.text);
    if (j === null) log('bad JSON', fxShort(url));
    return j;
  });
}
// Cloudflare occasionally answers a non-browser request with a 403/429/5xx "Just a moment" page. Retry those once or twice
// with an alternate non-browser User-Agent (never a Chrome/Chrome-like one, which the site's rule challenges on purpose).
var FX_SIMPLE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
function fxMergeHdrs(a, b) {
  var o = {}, k;
  if (a) for (k in a) if (a.hasOwnProperty(k)) o[k] = a[k];
  if (b) for (k in b) if (b.hasOwnProperty(k)) o[k] = b[k];
  return o;
}
function fxRetryable(r) { return !!r && !r.ok && (r.status === 403 || r.status === 429 || r.status >= 500); }
function fetchTextTry(url, ctx, extra, alt, tries) {
  tries = tries || 2;
  return fetchText(url, ctx, extra).then(function (r) {
    if (!fxRetryable(r) || tries <= 1) return r;
    log('retry', r.status, fxShort(url));
    return fetchText(url, ctx, fxMergeHdrs(extra, alt)).then(function (r2) {
      if (!fxRetryable(r2) || tries <= 2) return r2;
      log('retry2', r2.status, fxShort(url));
      return fetchText(url, ctx, extra);
    });
  });
}
function fetchJsonTry(url, ctx, extra, alt, tries) {
  return fetchTextTry(url, ctx, extra, alt, tries).then(function (r) {
    if (!r.ok || !r.text) return null;
    var j = fxParseJson(r.text);
    if (j === null) log('bad JSON', fxShort(url));
    return j;
  });
}
function siteJson(url, ctx) {
  return fetchJsonTry(url, ctx, { 'Accept': 'application/json' }, { 'User-Agent': FX_SIMPLE_UA, 'Sec-Fetch-Site': 'same-origin' }, 2);
}
function fetchBytes(url, ctx, extra, max) {
  if (fxDeadline()) return Promise.resolve(null);
  var h = fxHdrs(ctx, extra);
  h['Range'] = 'bytes=0-' + (max - 1);
  var t = Date.now();
  return fetch(url, { headers: h }).then(function (r) {
    var st = (r && r.status) || 0;
    if (!r || (st !== 200 && st !== 206)) { log('bytes HTTP', st, fxShort(url)); return { status: st, bytes: null }; }
    return r.arrayBuffer().then(function (ab) {
      log('bytes', st, fxShort(url), (Date.now() - t) + 'ms', (ab && ab.byteLength) + 'B');
      return { status: st, bytes: new Uint8Array(ab) };
    }, function (e) {
      log('bytes read fail', st, fxShort(url), String(e && e.message || e));
      return { status: st, bytes: null };
    });
  }).catch(function (e) {
    log('bytes fail', fxShort(url), String(e && e.message || e));
    return { status: 0, bytes: null };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------------------------------------------------------
var FX_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function fxUtf8Bytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
      var d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}
function fxBase64(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    s += FX_B64.charAt(a >> 2) + FX_B64.charAt(((a & 3) << 4) | (b >> 4));
    s += i + 1 < bytes.length ? FX_B64.charAt(((b & 15) << 2) | (c >> 6)) : '=';
    s += i + 2 < bytes.length ? FX_B64.charAt(c & 63) : '=';
  }
  return s;
}
function fxB64Utf8(str) { return fxBase64(fxUtf8Bytes(String(str || ''))); }
function fxDecodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(+n); })
    .replace(/&#x([0-9a-f]+);/gi, function (m, n) { return String.fromCharCode(parseInt(n, 16)); });
}
function fxStripTags(s) { return String(s || '').replace(/<[^>]*>/g, ''); }
function fxNorm(s) {
  return fxDecodeHtml(String(s || '')).toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d]/g, "'")
    .replace(/^\s*the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}
function fxTitleBases(name) {
  var raw = String(name || ''), arr = [], a = fxNorm(raw), b = fxNorm(raw.split(':')[0]);
  if (a.length >= 3) arr.push(a);
  if (b.length >= 3 && arr.indexOf(b) < 0) arr.push(b);
  return arr;
}
function fxTitleMatches(title, name) {
  var nt = fxNorm(title), bases = fxTitleBases(name);
  if (!nt || !bases.length) return false;
  for (var i = 0; i < bases.length; i++) {
    if (nt === bases[i] || nt.indexOf(bases[i] + ' ') === 0) return true;
  }
  return false;
}
function fxAbsUrl(base, rel) {
  rel = String(rel || '').replace(/^\s+|\s+$/g, '');
  if (/^https?:\/\//i.test(rel)) return rel;
  var m = /^(https?:\/\/[^\/?#]+)([^?#]*)/i.exec(String(base || ''));
  if (!m) return rel;
  if (rel.indexOf('//') === 0) return base.slice(0, base.indexOf('//')) + rel;
  if (rel.charAt(0) === '/') return m[1] + rel;
  return m[1] + m[2].replace(/[^\/]*$/, '') + rel;
}
function fxOrigin(u) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(String(u || ''));
  return m ? m[1] : '';
}
function fxSwapOrigin(u, origin) {
  var m = /^https?:\/\/[^\/]+/i.exec(String(u || ''));
  if (!m || !origin) return u;
  return origin + String(u).slice(m[0].length);
}
function fxSiteUrl(p) {
  p = String(p || '');
  if (/^https?:\/\//i.test(p)) return p;
  return FX_SITE + (p.charAt(0) === '/' ? p : '/' + p);
}

// ---------------------------------------------------------------------------------------------------------------------------
// TMDB web page (key-free): JSON-LD gives the title, year and IMDb id. A plain non-browser User-Agent is required or
// Cloudflare answers "Just a moment...".
// ---------------------------------------------------------------------------------------------------------------------------
function fxParseTmdb(html) {
  var re = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g, m, ld = null;
  while ((m = re.exec(html))) {
    var j = fxParseJson(m[1]);
    if (j && (j['@type'] === 'Movie' || j['@type'] === 'TVSeries')) { ld = j; break; }
  }
  var name = '', year = 0, imdb = '', totalEps = 0;
  if (ld) {
    name = fxDecodeHtml(String(ld.name || '')).replace(/^\s+|\s+$/g, '');
    var d = String(ld.datePublished || ld.startDate || ld.dateCreated || '');
    var ym = /^(\d{4})/.exec(d);
    if (ym) year = +ym[1];
    var same = ld.sameAs;
    if (typeof same === 'string') same = [same];
    if (same && same.length) {
      for (var i = 0; i < same.length; i++) {
        var im = /imdb\.com\/title\/(tt\d+)/.exec(String(same[i] || ''));
        if (im) { imdb = im[1]; break; }
      }
    }
    totalEps = +ld.numberOfEpisodes || 0;
  }
  if (!name) {
    var tm = /<title>([\s\S]*?)<\/title>/.exec(html);
    if (tm) {
      var raw = fxDecodeHtml(fxStripTags(tm[1])).replace(/^\s+|\s+$/g, '');
      raw = raw.replace(/\s+—\s+The Movie Database.*$/i, '');
      var pm = /^(.*?)\s*\((?:TV Series\s*)?(\d{4})\)/.exec(raw);
      if (pm) { name = pm[1].replace(/^\s+|\s+$/g, ''); year = +pm[2]; }
      else name = raw;
    }
  }
  if (!imdb) {
    var im2 = /imdb\.com\/title\/(tt\d+)/.exec(html);
    if (im2) imdb = im2[1];
  }
  if (!name && !imdb) return null;
  return { name: name, year: year, imdb: imdb, totalEps: totalEps };
}
function tmdbInfo(ctx) {
  var url = FX_TMDB + '/' + (ctx.isTv ? 'tv' : 'movie') + '/' + encodeURIComponent(ctx.id) + '?language=en-US';
  return fetchTextTry(url, ctx, { 'Accept-Language': 'en-US,en;q=0.9' }, { 'User-Agent': 'curl/8.4.0' }, 2).then(function (r) {
    if (!r.ok) { log('TMDB', ctx.isTv ? 'tv' : 'movie', ctx.id, 'HTTP', r.status); return null; }
    var info = fxParseTmdb(r.text);
    if (!info) { log('TMDB parse failed'); return null; }
    log('TMDB', info.name, info.year || '?', info.imdb || 'no imdb');
    return info;
  }).catch(function (e) { log('TMDB fail', String(e && e.message || e)); return null; });
}
function fxGetSeasonCounts(ctx) {
  var url = FX_TMDB + '/tv/' + encodeURIComponent(ctx.id) + '/seasons';
  return fetchTextTry(url, ctx, { 'Accept-Language': 'en-US,en;q=0.9' }, { 'User-Agent': 'curl/8.4.0' }, 2).then(function (r) {
    if (!r.ok || !r.text) return null;
    var chunks = r.text.split('div class="season_wrapper"').slice(1), map = {}, next = 1;
    for (var i = 0; i < chunks.length; i++) {
      var c = chunks[i];
      var nm = /<h2><a[^>]*>([\s\S]*?)<\/a><\/h2>/.exec(c);
      var name = nm ? fxDecodeHtml(fxStripTags(nm[1])).replace(/^\s+|\s+$/g, '') : '';
      var em = /(\d+)\s+Episodes?/.exec(c);
      if (!name || !em) continue;
      var n = -1;
      var sm = /\/season\/(\d+)/.exec(c);
      if (sm) n = +sm[1];
      else if (/^specials?$/i.test(name)) n = 0;
      else { var mm = /Season\s+(\d+)/i.exec(name); if (mm) n = +mm[1]; }
      if (n < 0) { n = next; next++; }
      else if (n >= next) next = n + 1;
      map[n] = +em[1];
    }
    var keys = 0; for (var k in map) if (map.hasOwnProperty(k)) keys++;
    log('TMDB seasons', keys ? (keys + ' seasons') : 'none');
    return keys ? map : null;
  }).catch(function (e) { log('TMDB seasons fail', String(e && e.message || e)); return null; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// site search
// ---------------------------------------------------------------------------------------------------------------------------
function searchSite(ctx, query) {
  if (!query || fxDeadline()) return Promise.resolve([]);
  var url = FX_SITE + '/api/search?n=40&q=' + encodeURIComponent(query);
  return siteJson(url, ctx).then(function (j) {
    if (!j || !j.items || !j.items.length) { log('search none', query); return []; }
    log('search', query, j.items.length, 'of', j.total || '?');
    return j.items;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// HLS probe: master -> best variant -> first segment range bytes. A source that fails any step is dropped.
// ---------------------------------------------------------------------------------------------------------------------------
function fxParseVariants(text, base) {
  var lines = String(text || '').split(/\r?\n/), out = [];
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
    var j = i + 1;
    while (j < lines.length && (!lines[j] || lines[j].charAt(0) === '#')) j++;
    if (j >= lines.length) continue;
    var res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
    var bw = /BANDWIDTH=(\d+)/.exec(lines[i]);
    out.push({ url: fxAbsUrl(base, lines[j]), height: res ? +res[2] : 0, width: res ? +res[1] : 0, bw: bw ? +bw[1] : 0 });
  }
  return out;
}
function fxFirstSegment(text, base) {
  var lines = String(text || '').split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].replace(/^\s+|\s+$/g, '');
    if (l && l.charAt(0) !== '#') return fxAbsUrl(base, l);
  }
  return null;
}
function fxLooksMedia(b) {
  if (!b || b.length < 16) return '';
  var s = '';
  for (var i = 0; i < Math.min(64, b.length); i++) s += String.fromCharCode(b[i]);
  if (/^\s*<(!doctype|html)/i.test(s)) return '';
  if (b.length >= 189 && b[0] === 0x47 && (b.length < 377 || b[188] === 0x47)) return 'mpegts';
  var t = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (t === 'ftyp' || t === 'moof' || t === 'styp') return 'fmp4';
  if (b[0] === 0xff && (b[1] & 0xf0) === 0xf0) return 'aac';
  return '';
}
function probeHls(url, ctx, hintHeight) {
  if (fxDeadline()) { log('probe skip (deadline)', fxShort(url)); return Promise.resolve({ ok: true, height: hintHeight || 0, skipped: true }); }
  var t = Date.now();
  return fetchTextTry(url, ctx, null, { 'User-Agent': FX_SIMPLE_UA }, 2).then(function (m) {
    if (!m.ok || m.text.indexOf('#EXTM3U') < 0) return { ok: false, why: 'master HTTP ' + m.status };
    var base = m.url || url, vars = fxParseVariants(m.text, base);
    if (!vars.length) {
      var seg0 = fxFirstSegment(m.text, base);
      if (!seg0) return { ok: false, why: 'no segment' };
      return fetchBytes(seg0, ctx, null, 16384).then(function (b) {
        if (!b || !b.bytes || (b.status !== 200 && b.status !== 206)) return { ok: false, why: 'segment HTTP ' + (b ? b.status : 0) };
        var kind = fxLooksMedia(b.bytes);
        if (!kind) return { ok: false, why: 'segment not media' };
        log('probe ok', fxShort(url), (hintHeight || 0) + 'p', kind, (Date.now() - t) + 'ms');
        return { ok: true, height: hintHeight || 0, width: 0, kind: kind };
      });
    }
    vars.sort(function (a, b) { return (b.height - a.height) || (b.bw - a.bw); });
    var best = vars[0];
    return fetchTextTry(best.url, ctx, null, { 'User-Agent': FX_SIMPLE_UA }, 2).then(function (v) {
      if (!v.ok || v.text.indexOf('#EXTM3U') < 0) return { ok: false, why: 'variant HTTP ' + v.status };
      var seg = fxFirstSegment(v.text, v.url || best.url);
      if (!seg) return { ok: false, why: 'no segment' };
      return fetchBytes(seg, ctx, null, 16384).then(function (b) {
        if (!b || !b.bytes || (b.status !== 200 && b.status !== 206)) return { ok: false, why: 'segment HTTP ' + (b ? b.status : 0) };
        var kind = fxLooksMedia(b.bytes);
        if (!kind) return { ok: false, why: 'segment not media' };
        log('probe ok', fxShort(url), (best.height || hintHeight || 0) + 'p', kind, (Date.now() - t) + 'ms');
        return { ok: true, height: best.height || hintHeight || 0, width: best.width || 0, kind: kind };
      });
    });
  }).catch(function (e) {
    log('probe fail', fxShort(url), String(e && e.message || e));
    return { ok: false, why: String(e && e.message || e) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// CNO (movies and live-action TV)
// ---------------------------------------------------------------------------------------------------------------------------
function cnoSubs(siteId, ctx) {
  var url = FX_SITE + '/api/subs?id=' + encodeURIComponent(siteId) + (ctx.isTv ? '&s=' + ctx.season + '&e=' + ctx.episode : '');
  return siteJson(url, ctx).then(function (j) {
    var tracks = (j && j.tracks) || [], en = [];
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      if (!t || !t.src) continue;
      if (!/^en\b/i.test(String(t.language || '')) && !/english/i.test(String(t.label || ''))) continue;
      en.push(t);
    }
    en.sort(function (a, b) { return (a.sdh ? 1 : 0) - (b.sdh ? 1 : 0); });
    var picked = [], seen = {};
    for (i = 0; i < en.length && picked.length < FX_MAX_SUBS; i++) {
      if (seen[en[i].src]) continue;
      seen[en[i].src] = 1;
      picked.push(en[i]);
    }
    if (!picked.length) return [];
    var chain = Promise.resolve(), out = [];
    picked.forEach(function (t) {
      var label = t.label || 'English';
      if (t.sdh && !/sdh/i.test(label)) label += ' (SDH)';
      var abs = fxSiteUrl(t.src);
      chain = chain.then(function () {
        if (!ctx.inlineSubs || fxDeadline()) { out.push({ url: abs, lang: 'en', label: label }); return; }
        return fetchTextTry(abs, ctx, { 'Accept': '*/*' }, { 'User-Agent': FX_SIMPLE_UA, 'Sec-Fetch-Site': 'same-origin' }, 2).then(function (r) {
          if (r.ok && r.text && r.text.indexOf('WEBVTT') >= 0 && r.text.length < 700000) {
            out.push({ url: 'data:text/vtt;base64,' + fxB64Utf8(r.text), lang: 'en', label: label });
          } else {
            out.push({ url: abs, lang: 'en', label: label });
          }
        });
      });
    });
    return chain.then(function () { return out; });
  }).catch(function (e) { log('subs fail', String(e && e.message || e)); return []; });
}

function fxProbeCnoSource(s, ctx) {
  return probeHls(s.file, ctx, s.height || 0).then(function (pr) {
    if (pr && pr.ok) return { url: s.file, probe: pr };
    var also = s.also || [], chain = Promise.resolve(null);
    for (var k = 0; k < also.length; k++) {
      (function (alt) {
        chain = chain.then(function (found) {
          if (found) return found;
          var mirror = fxSwapOrigin(s.file, fxOrigin(alt));
          if (!mirror || mirror === s.file) return null;
          return probeHls(mirror, ctx, s.height || 0).then(function (p2) { return (p2 && p2.ok) ? { url: mirror, probe: p2 } : null; });
        });
      })(also[k]);
    }
    return chain;
  });
}
function getCnoStreams(siteId, ctx) {
  var playUrl = FX_SITE + '/api/play?id=' + encodeURIComponent(siteId) + (ctx.isTv ? '&s=' + ctx.season + '&e=' + ctx.episode : '');
  return siteJson(playUrl, ctx).then(function (j) {
    var srcs = (j && j.sources) || [];
    if (!srcs.length) { log('play empty', siteId); return []; }
    var raw = [], i;
    for (i = 0; i < srcs.length; i++) {
      var s = srcs[i];
      if (!s || !s.file) continue;
      raw.push(s);
    }
    if (!raw.length) return [];
    return cnoSubs(siteId, ctx).then(function (subs) {
      var chain = Promise.resolve(), cands = [];
      raw.forEach(function (s) {
        chain = chain.then(function () {
          if (fxDeadline()) return;
          return fxProbeCnoSource(s, ctx).then(function (hit) {
            if (!hit) { log('probe DROP CNO', siteId, fxShort(s.file)); return; }
            cands.push({ server: 'CNO', url: hit.url, kind: 'hls', height: hit.probe.height || s.height || 0, width: hit.probe.width || 0, headers: fxHdrs(ctx, null), subs: subs, audio: '' });
          });
        });
      });
      return chain.then(function () { return finalizeCands(cands, ctx); });
    });
  }).catch(function (e) { log('CNO fail', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Anime via /api/servers -> ani.pm embed -> partner session -> embed.settlar.io session -> media.settlar.io HLS
// ---------------------------------------------------------------------------------------------------------------------------
// ani.pm (and its own mirrors ani.vg / ani.nz / anipm.pk / lite.anipm.pk) sit behind Cloudflare. A plain request passes
// from Chromium and Node's native HTTPS client, but a host occasionally answers "Just a moment..." (403); another mirror
// serves the same embed page and session API, so the plugin walks this list when a host is challenged.
var FX_ANI_HOSTS = ['https://ani.pm', 'https://ani.vg', 'https://anipm.pk', 'https://lite.anipm.pk', 'https://ani.nz'];
var fxAniHostSeq = 0;
function fxAniPath(embed) {
  var m = /^https?:\/\/[^\/]+(\/.*)$/i.exec(String(embed || ''));
  if (m) return m[1];
  return String(embed || '').charAt(0) === '/' ? String(embed) : '/' + String(embed || '');
}
// Rotate the starting host so consecutive titles spread their requests over the mirrors instead of tripping one
// host's Cloudflare rate challenge; the preferred host (the one that just served the embed page) goes first.
function fxAniOrder(preferBase) {
  var order = [], i, n = FX_ANI_HOSTS.length;
  if (preferBase && FX_ANI_HOSTS.indexOf(preferBase) >= 0) order.push(preferBase);
  var start = fxAniHostSeq++ % n;
  for (i = 0; i < n; i++) {
    var h = FX_ANI_HOSTS[(start + i) % n];
    if (order.indexOf(h) < 0) order.push(h);
  }
  return order;
}
// No setTimeout in the runtime; this is used only after every mirror failed, to let a burst challenge clear.
function fxSpin(ms) { var end = Date.now() + ms; while (Date.now() < end) {} }
function fxFetchAniEmbed(embed, ctx) {
  var path = fxAniPath(embed), order = fxAniOrder(null), cycle = 0, k = 0;
  function go() {
    if (fxDeadline()) return Promise.resolve(null);
    if (k >= order.length) {
      if (cycle >= 1) return Promise.resolve(null);
      cycle++; k = 0; fxSpin(600);
      order = fxAniOrder(null);
    }
    var base = order[k++];
    var ex = { 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' };
    if (cycle > 0) ex['User-Agent'] = FX_SIMPLE_UA;
    return fetchText(base + path, ctx, ex).then(function (r) {
      if (r.ok && r.text.indexOf('anipm-embed-config') >= 0) return { base: base, r: r };
      log('anipm embed', base, 'HTTP', r.status);
      return go();
    });
  }
  return go();
}
function fxFetchAniSession(q, ctx, preferBase) {
  var order = fxAniOrder(preferBase), cycle = 0, k = 0;
  function go() {
    if (fxDeadline()) return Promise.resolve(null);
    if (k >= order.length) {
      if (cycle >= 1) return Promise.resolve(null);
      cycle++; k = 0; fxSpin(600);
      order = fxAniOrder(preferBase);
    }
    var base = order[k++];
    var ex = { 'Accept': 'application/json', 'Accept-Language': 'en-US,en;q=0.9', 'Origin': base, 'Referer': base + '/' };
    if (cycle > 0) ex['User-Agent'] = FX_SIMPLE_UA;
    return fetchJsonTry(base + '/api/partner/v1/session?' + q, ctx, ex, { 'User-Agent': FX_SIMPLE_UA }, 1).then(function (j) {
      if (j && j.embedUrl) return j;
      if (j && j.error && j.error !== 'nonce-expired') log('anipm session', base, j.error);
      return go();
    });
  }
  return go();
}
function animeLangCand(cfg, hitBase, src, ctx) {
  var t = Date.now();
  var am = /\/embed\/ani\/(\d+)\/(\d+)\/(sub|dub)/i.exec(String(src.src || ''));
  var anilist = (cfg.title && cfg.title.anilistId) || (am ? am[1] : 0);
  var ep = cfg.episode || (am ? am[2] : 1);
  var lang = (am && am[3].toLowerCase()) || String(src.lang || '') || (cfg.options && cfg.options.lang) || 'sub';
  var q = 'n=' + encodeURIComponent(cfg.nonce) + '&id=' + anilist + '&adult=1&ep=' + ep + '&lang=' + encodeURIComponent(lang) + '&hardsub=0';
  return fxFetchAniSession(q, ctx, hitBase).then(function (sj) {
    if (!sj) { log('anipm session failed on all hosts'); return null; }
    if (sj.availability && sj.availability[lang] === false) { log('anipm', lang, 'unavailable'); return null; }
    var embedUrl = String(sj.embedUrl || '');
    var tm = /[?&]t=([^&#]+)/.exec(embedUrl);
    var token = tm ? tm[1] : (sj.token || '');
    try { token = decodeURIComponent(token); } catch (e) {}
    if (!token) { log('anipm no token'); return null; }
    return fetchJsonTry(FX_SETTLAR + '/api/embed/session?t=' + encodeURIComponent(token), ctx, { 'Accept': 'application/json' }, { 'User-Agent': FX_SIMPLE_UA }, 2).then(function (st) {
      if (!st || !st.source) { log('settlar no source'); return null; }
      var kind = String(st.kind || 'hls');
      if (kind !== 'hls') { log('settlar kind', kind); return null; }
      return probeHls(st.source, ctx, 0).then(function (pr) {
        if (!pr || !pr.ok) { log('probe DROP', src && src.name, pr && pr.why || ''); return null; }
        var subs = [], list = st.subtitles || [];
        for (var i = 0; i < list.length && subs.length < FX_MAX_SUBS; i++) {
          var it = list[i];
          if (!it || !it.url) continue;
          var lbl = String(it.label || '');
          if (!/english/i.test(lbl)) continue;
          subs.push({ url: it.url, lang: 'en', label: lbl || 'English' });
        }
        var audio = st.audioLang === 'ja' ? 'Japanese audio' : (st.audioLang === 'en' ? 'English audio' : (st.audioLang ? String(st.audioLang) + ' audio' : ''));
        log('anime ok', (src && src.name) || lang, pr.height + 'p', pr.kind, (Date.now() - t) + 'ms');
        return {
          server: (src && src.name) || ('ani.pm ' + (lang === 'dub' ? 'Dub' : 'Sub')),
          url: st.source, kind: 'hls', height: pr.height, width: pr.width || 0,
          headers: fxHdrs(ctx, null), subs: subs, audio: audio
        };
      });
    });
  }).catch(function (e) { log('anime candid fail', String(e && e.message || e)); return null; });
}

function getAnimeStreamsFromServers(servers, ctx) {
  servers = servers || [];
  var valid = [], i;
  for (i = 0; i < servers.length; i++) {
    var src = servers[i];
    if (!src || !src.src) continue;
    // A title can list extra dedicated embeds (fli.cx "Player 1" is cinesrc.st, an iframe player with its own
    // challenge); only the ani.pm Sub/Dub embeds can be resolved here.
    if (!/\/embed\/ani\//i.test(String(src.src))) continue;
    var sl = String(src.lang || '').toLowerCase();
    if (sl === 'dub' && !ctx.animeDub) continue;
    valid.push(src);
  }
  if (!valid.length) return Promise.resolve([]);
  var firstEmbed = String(valid[0].src).replace(/\{t\}/g, '0');
  if (!/^https?:\/\//i.test(firstEmbed)) firstEmbed = FX_ANI + (firstEmbed.charAt(0) === '/' ? firstEmbed : '/' + firstEmbed);
  return fxFetchAniEmbed(firstEmbed, ctx).then(function (hit) {
    if (!hit) { log('anipm embed failed on all hosts'); return []; }
    var m = /id="anipm-embed-config">([\s\S]*?)<\/script>/.exec(hit.r.text);
    if (!m) { log('anipm config missing'); return []; }
    var cfg = fxParseJson(m[1]);
    if (!cfg || !cfg.nonce) { log('anipm bad config'); return []; }
    var chain = Promise.resolve(), cands = [];
    valid.forEach(function (src) {
      chain = chain.then(function () {
        if (fxDeadline()) return;
        return animeLangCand(cfg, hit.base, src, ctx).then(function (c) { if (c) cands.push(c); });
      });
    });
    return chain.then(function () { return finalizeCands(cands, ctx); });
  }).catch(function (e) { log('anime streams fail', String(e && e.message || e)); return []; });
}

function getAnimeMovieStreams(alId, ctx) {
  var url = FX_SITE + '/api/servers?id=' + encodeURIComponent(alId);
  return siteJson(url, ctx).then(function (j) {
    var srcs = (j && j.sources) || [];
    if (!srcs.length) return [];
    return getAnimeStreamsFromServers(srcs, ctx);
  }).catch(function (e) { log('anime movie fail', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// anime episode mapping: site entries are AniList seasons, TMDB seasons/episodes are mapped onto them
// ---------------------------------------------------------------------------------------------------------------------------
function fxPickAnimePool(items, info, specials) {
  var pool = [], seen = {}, i;
  for (i = 0; i < (items || []).length; i++) {
    var x = items[i];
    if (!x || !/^al\d+$/.test(String(x.id || '')) || !x.anime || x.k !== 1) continue;
    var fmt = String(x.fmt || '');
    if (specials) {
      if (!/^Special$/i.test(fmt)) continue;
    } else {
      if (fmt && !/^TV series$/i.test(fmt) && !/^TV$/i.test(fmt) && !/^ONA$/i.test(fmt)) continue;
      if (FX_SPIN.test(String(x.t || ''))) continue;
    }
    if (!x.n || x.n < 1) continue;
    if (!fxTitleMatches(x.t, info.name)) continue;
    // Keep a live-action remake from being mapped onto an anime adaptation with the same title (e.g. One Piece 2023
    // vs the 1999 anime); a run of a show can legitimately span a decade, so allow 12 years.
    if (info.year && +x.y && Math.abs(+x.y - info.year) > 12) continue;
    if (seen[x.id]) continue;
    seen[x.id] = 1;
    pool.push(x);
  }
  pool.sort(function (a, b) { return ((+a.y || 0) - (+b.y || 0)) || (parseInt(a.id.slice(2), 10) - parseInt(b.id.slice(2), 10)); });
  return pool;
}
function fxMapAnime(ctx, info, pool, specials, counts) {
  var season = ctx.season, ep = ctx.episode, i;
  if (season === 0) {
    var acc0 = 0;
    for (i = 0; i < specials.length; i++) {
      if (ep <= acc0 + specials[i].n) return { entry: specials[i], local: ep - acc0 };
      acc0 += specials[i].n;
    }
    return null;
  }
  if (!pool.length) return null;
  // Season 1: the entry whose title is the show title itself.
  if (season === 1) {
    for (i = 0; i < pool.length; i++) {
      if (fxNorm(pool[i].t) === fxNorm(info.name)) return { entry: pool[i], local: ep };
    }
    // no exact title: use cumulative mapping when counts are available, else the first main entry
  }
  // Validate against TMDB's own episode count for the requested season when known.
  if (counts && counts[season] != null && ep > counts[season]) return null;
  // Cumulative mapping: absolute TMDB episode number -> site entries in order.
  if (counts) {
    var abs = 0, ok = true, s;
    for (s = 1; s < season; s++) {
      if (counts[s] == null) { ok = false; break; }
      abs += counts[s];
    }
    if (ok) {
      abs += ep;
      var acc = 0;
      for (i = 0; i < pool.length; i++) {
        if (abs <= acc + pool[i].n) return { entry: pool[i], local: abs - acc };
        acc += pool[i].n;
      }
    }
  }
  // Explicit season titles ("Season 2", "2nd Season", "Final Season" for the last TMDB season).
  var pats = [new RegExp('season\\s*0?' + season + '\\b', 'i'), new RegExp('\\b' + season + '(?:st|nd|rd|th)\\s+season\\b', 'i')];
  var group = [];
  for (i = 0; i < pool.length; i++) {
    for (var p = 0; p < pats.length; p++) if (pats[p].test(pool[i].t)) { group.push(pool[i]); break; }
  }
  if (!group.length && counts && season > 1) {
    var maxS = 0;
    for (var k in counts) if (counts.hasOwnProperty(k) && +k > maxS) maxS = +k;
    if (season >= maxS) {
      for (i = 0; i < pool.length; i++) if (/final season/i.test(pool[i].t)) group.push(pool[i]);
    }
  }
  if (!group.length && !counts && season > 1) {
    for (i = 0; i < pool.length; i++) if (/final season/i.test(pool[i].t)) group.push(pool[i]);
  }
  if (group.length) {
    var acc2 = 0;
    for (i = 0; i < group.length; i++) {
      if (ep <= acc2 + group[i].n) return { entry: group[i], local: ep - acc2 };
      acc2 += group[i].n;
    }
  }
  // Single-entry pool or no TMDB counts: fall back to the season-th entry.
  if (season === 1) return { entry: pool[0], local: ep };
  if (pool.length === 1) return { entry: pool[0], local: ep };
  if (pool[season - 1] && ep <= pool[season - 1].n) return { entry: pool[season - 1], local: ep };
  return null;
}

function resolveAnimeTv(ctx, info, items) {
  var pool = fxPickAnimePool(items, info, false);
  var specials = fxPickAnimePool(items, info, true);
  if (!pool.length && !specials.length) return Promise.resolve([]);
  var countsP = ctx.season > 1 ? fxGetSeasonCounts(ctx) : Promise.resolve(null);
  return countsP.then(function (counts) {
    var mapped = fxMapAnime(ctx, info, pool, specials, counts);
    if (!mapped) { log('anime map: no entry', ctx.season + 'x' + ctx.episode); return []; }
    log('anime map', mapped.entry.id, mapped.entry.t, 'ep', mapped.local);
    var url = FX_SITE + '/api/servers?id=' + encodeURIComponent(mapped.entry.id) + '&s=1&e=' + mapped.local;
    return siteJson(url, ctx).then(function (j) {
      var srcs = (j && j.sources) || [];
      if (!srcs.length) { log('anime servers empty', mapped.entry.id, mapped.local); return []; }
      return getAnimeStreamsFromServers(srcs, ctx);
    });
  }).catch(function (e) { log('anime tv fail', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// title resolution
// ---------------------------------------------------------------------------------------------------------------------------
function fxPickAnimeMovie(items, info) {
  var exact = null, loose = null, i;
  var nb = fxNorm(info.name);
  for (i = 0; i < (items || []).length; i++) {
    var x = items[i];
    if (!x || !/^al\d+$/.test(String(x.id || '')) || !x.anime || x.k !== 0) continue;
    var nt = fxNorm(x.t);
    if (nt === nb) {
      if (!exact || (info.year && Math.abs((+x.y || 0) - info.year) < Math.abs((+exact.y || 0) - info.year))) exact = x;
    } else if (!loose && fxTitleMatches(x.t, info.name) && info.year && +x.y && Math.abs(+x.y - info.year) <= 1) {
      loose = x;
    }
  }
  return exact || loose;
}
function fxAltTt(items, info, isTv) {
  var out = [], i;
  for (i = 0; i < (items || []).length; i++) {
    var x = items[i];
    if (!x || !/^tt\d+$/.test(String(x.id || '')) || x.id === info.imdb) continue;
    if (x.anime) continue;
    if (isTv) { if (x.k !== 1) continue; } else { if (x.k !== 0) continue; }
    if (!fxTitleMatches(x.t, info.name)) continue;
    if (info.year && +x.y && Math.abs(+x.y - info.year) > 1) continue;
    out.push(x);
    if (out.length >= 2) break;
  }
  return out;
}
function fxTryAltTt(items, info, ctx) {
  var alts = fxAltTt(items, info, ctx.isTv), chain = Promise.resolve();
  for (var i = 0; i < alts.length; i++) {
    (function (alt) {
      chain = chain.then(function () {
        if (fxDeadline()) return null;
        return getCnoStreams(alt.id, ctx).then(function (streams) { return streams.length ? streams : null; });
      });
    })(alts[i]);
  }
  return chain.then(function (last) { return last || []; });
}

function resolveMovie(ctx, info) {
  var first = info.imdb ? getCnoStreams(info.imdb, ctx) : Promise.resolve([]);
  return first.then(function (streams) {
    if (streams.length) return streams;
    if (fxDeadline() || !info.name) return [];
    return searchSite(ctx, info.name).then(function (items) {
      if (!items.length) return [];
      var alts = fxAltTt(items, info, false), i;
      if (alts.length) {
        return getCnoStreams(alts[0].id, ctx).then(function (s) {
          if (s.length) return s;
          var am = fxPickAnimeMovie(items, info);
          if (am) return getAnimeMovieStreams(am.id, ctx);
          return [];
        });
      }
      var am = fxPickAnimeMovie(items, info);
      if (am) return getAnimeMovieStreams(am.id, ctx);
      return [];
    });
  }).catch(function (e) { log('movie fail', String(e && e.message || e)); return []; });
}

function resolveTv(ctx, info) {
  var first = info.imdb ? getCnoStreams(info.imdb, ctx) : Promise.resolve([]);
  return first.then(function (streams) {
    if (streams.length) return streams;
    if (fxDeadline() || !info.name) return [];
    return searchSite(ctx, info.name).then(function (items) {
      if (!items.length) return [];
      var pool = fxPickAnimePool(items, info, false);
      var specials = fxPickAnimePool(items, info, true);
      if (pool.length || specials.length) {
        return resolveAnimeTv(ctx, info, items).then(function (out) {
          if (out.length) return out;
          return fxTryAltTt(items, info, ctx);
        });
      }
      return fxTryAltTt(items, info, ctx);
    });
  }).catch(function (e) { log('tv fail', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// assemble streams
// ---------------------------------------------------------------------------------------------------------------------------
function fxServerRank(name) {
  name = String(name || '').toLowerCase();
  if (name === 'cno') return 60;
  if (name.indexOf('ani.pm') === 0 && name.indexOf('sub') >= 0) return 40;
  if (name.indexOf('ani.pm') === 0 && name.indexOf('dub') >= 0) return 30;
  return 20;
}
// Labels use Nuvio's quality ladder (its parser recognises 2160/1440/1080/720/480/360). Wide 4K scope files such as
// 3840x1600 get the 2160p label (width >= 3400), matching the site's own UHD badge and other providers' convention.
function fxQuality(c) {
  var h = Math.round(+c.height || 0), w = Math.round(+c.width || 0);
  if (h >= 2000 || w >= 3400) return '2160p';
  if (h >= 1400) return '1440p';
  if (h >= 1000) return '1080p';
  if (h >= 700) return '720p';
  if (h >= 440) return '480p';
  if (h > 0) return h + 'p';
  return 'Auto';
}
function fxToStream(c, auto) {
  var q = fxQuality(c), parts = [q === 'Auto' ? 'Auto quality' : q, 'HLS'];
  if (c.audio) parts.push(c.audio);
  if (c.subs && c.subs.length) parts.push(c.subs.length + ' sub' + (c.subs.length > 1 ? 's' : ''));
  return {
    name: auto ? (FX_NAME + ' - Auto (Best)') : c.server,
    title: (auto ? c.server + ' | ' : FX_NAME + ' | ') + parts.join(' | '),
    url: c.url, quality: q, headers: c.headers || {}, subtitles: c.subs || []
  };
}
function finalizeCands(cands, ctx) {
  var list = [], seen = {}, i;
  for (i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (!c || !c.url) continue;
    var key = c.url;
    if (seen[key]) continue;
    seen[key] = 1;
    c.height = Math.round(+c.height || 0);
    c._score = c.height * 10 + fxServerRank(c.server);
    list.push(c);
  }
  if (!list.length) { log('no streams'); return []; }
  list.sort(function (a, b) { return b._score - a._score; });
  var out = [fxToStream(list[0], true)];
  for (i = 0; i < list.length; i++) out.push(fxToStream(list[i], false));
  log('returning', out.length, 'streams; best', list[0].server, list[0].height + 'p');
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------------------------------------
var cache = {};
function getStreams(tmdbId, mediaType, season, episode) {
  try {
    FX_T0 = Date.now();
    var id = String(tmdbId == null ? '' : tmdbId).replace(/^\s+|\s+$/g, '');
    var isTv = mediaType === 'tv' || mediaType === 'series';
    var isMovie = mediaType === 'movie';
    if (!/^\d{1,9}$/.test(id) || (!isTv && !isMovie)) { log('bad id', JSON.stringify(tmdbId), mediaType); return Promise.resolve([]); }
    var s = 0, e = 0;
    if (isTv) {
      s = (season === 0 || season ? +season : 1);
      e = (episode === 0 || episode ? +episode : 1);
      if (!isFinite(s) || !isFinite(e) || s < 0 || e < 0 || Math.floor(s) !== s || Math.floor(e) !== e) { log('bad episode', season, episode); return Promise.resolve([]); }
    }
    var settings = readSettings();
    var key = [id, isTv ? 'tv' : 'movie', isTv ? s : '', isTv ? e : '', settings.ua, settings.animeDub ? 'd' : '', settings.inlineSubs ? 'i' : ''].join(':');
    var hit = cache[key];
    if (hit && Date.now() - hit.t < hit.ttl) { log('cache hit', key); return Promise.resolve(hit.v); }
    var ctx = { id: id, isTv: isTv, season: s, episode: e, ua: settings.ua, animeDub: settings.animeDub, inlineSubs: settings.inlineSubs };
    log('getStreams', id, isTv ? ('tv ' + s + 'x' + e) : 'movie');
    return tmdbInfo(ctx).then(function (info) {
      if (!info) { log('no TMDB entry'); return []; }
      return isTv ? resolveTv(ctx, info) : resolveMovie(ctx, info);
    }).then(function (out) {
      if (!out || !out.length) { log('empty result'); out = []; }
      cache[key] = { t: Date.now(), v: out, ttl: out.length ? FX_CACHE_MS : FX_EMPTY_CACHE_MS };
      return out;
    }).catch(function (e) {
      log('FATAL', String(e && e.message || e));
      cache[key] = { t: Date.now(), v: [], ttl: FX_EMPTY_CACHE_MS };
      return [];
    });
  } catch (e) {
    log('FATAL sync', String(e && e.message || e));
    return Promise.resolve([]);
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings };
else { global.getStreams = getStreams; global.onSettings = onSettings; }
