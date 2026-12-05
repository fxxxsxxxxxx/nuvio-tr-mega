/*
 * Nuvio local scraper: Anime1.me  (https://anime1.me)
 * ---------------------------------------------------------------------------
 * Verified against the live sites on 2026-10-27 (see ../CONTRACT-NOTES.md).
 *
 * Flow
 *   TMDB id  ->  Chinese/Japanese title  ->  anime1.me category (cat id)
 *            ->  episode archive page (carries data-apireq inline)
 *            ->  POST https://v.anime1.me/api  ->  signed mp4/HLS URL + cookies
 *
 * Episode mapping (the hard part)
 *   anime1.me numbers episodes per category: "1-25", "13-24", "29-38" or
 *   "連載中(52)" in https://anime1.me/animelist.json, while TMDB sometimes
 *   merges several anime1 seasons into one season. The provider therefore:
 *     1. ranks categories by title similarity + numbering range + airing
 *        year/quarter of the requested episode,
 *     2. verifies the chosen episode against the episode's air date,
 *     3. falls back to "position from the start of the show" when the numbers
 *        do not line up, and returns nothing rather than a wrong episode.
 *
 * Compatibility
 *   Promise chains only (no async/await) and no require() -> runs on both the
 *   QuickJS runtime of the current Nuvio app and the older Hermes runtime.
 */

(function () {
  'use strict';

  var SITE = 'https://anime1.me';
  var API_ENDPOINT = 'https://v.anime1.me/api';
  var ANIME_LIST_URL = SITE + '/animelist.json';
  var ANI_ZIP_BASE = 'https://api.ani.zip/mappings?';
  var TMDB_BASE = 'https://api.themoviedb.org/3';

  var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  var HTML_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-TW,zh;q=0.9,ja;q=0.8,en;q=0.7'
  };

  // Same UA as HTML_HEADERS, plus the client hints and fetch metadata a real
  // Chrome navigation sends. Used only to test whether the failure is header-driven.
  var BROWSER_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
    'Referer': 'https://anime1.me/',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"'
  };
  var AIRDATE_TOLERANCE_DAYS = 75;   // anime1 usually lags 0-14 days behind airing
  var CATEGORY_DATE_WINDOW_DAYS = 400;
  var REQUEST_TIMEOUT_MS = 12000;    // per HTTP request (a working connection answers in <2 s)
  var DEADLINE_MS = 45000;           // total budget (the app kills plugins at 60 s)
  var RETRY_DELAY_MS = 350;          // one retry, transient failures only
  var RETRY_TIMEOUT_MS = 5000;       // a retry that hangs gets a shorter cap
  // The signed-URL POST is the one request that can sit on a dead keep-alive
  // connection inside the app's shared HTTP/2 pool and never get headers back
  // (observed: 12 s, then success on the retry). It answers in ~0.4 s when the
  // connection is healthy, so it gets a much shorter cap plus a parallel hedge
  // instead of the generic 12 s budget.
  var API_TIMEOUT_MS = 4000;         // per-attempt cap for POST v.anime1.me/api
  var API_HEDGE_MS = 2000;           // start a second POST after this long, take the first answer
  var PROBE_TIMEOUT_MS = 4000;       // reachability probes, run in parallel
  var PROVIDER_VERSION = '1.10.0';    // shown in failure entries, so the loaded code is identifiable

  // ani.zip accepts these external id spaces (TVDB uses its own spelling there).
  var ANI_ZIP_ID_PARAM = {
    imdb: 'imdb_id',
    tvdb: 'thetvdb_id',
    anilist: 'anilist_id',
    mal: 'mal_id',
    kitsu: 'kitsu_id',
    anidb: 'anidb_id'
  };

  // Prefixes the app may pass through. Its own TmdbService.ensureTmdbId only
  // resolves `tmdb:`/digits/`tt` and returns everything else unchanged, so the
  // anime id spaces have to be understood here.
  var ID_PREFIXES = {
    tmdb: 'tmdb', movie: 'tmdb', series: 'tmdb', tv: 'tmdb',
    tvdb: 'tvdb', anilist: 'anilist', mal: 'mal', myanimelist: 'mal',
    kitsu: 'kitsu', anidb: 'anidb'
  };

  // Module scope is per invocation in the app (the runtime re-evaluates this
  // file for every call) and reset at the top of getStreams() for harnesses.
  var challengeSeen = false;
  // Transport diagnostics: distinguishes "the site never answered" (network) from
  // "the site answered and rejected us" (challenge/matching). Worst case without
  // this: the lookup burns its whole 45 s budget on requests that hang.
  var siteReachable = false;
  var siteTimeouts = 0;
  var requestCount = 0;
  var requestTimes = [];
  var callStart = 0;

  /* ------------------------------------------------------------------ */
  /* time guards (no AbortController: it is not guaranteed to exist)     */
  /* ------------------------------------------------------------------ */

  function now() {
    try { return Date.now(); } catch (e) { return 0; }
  }

  /**
   * Absolute wall-clock stamp (epoch milliseconds) for the opt-in timing entry.
   *
   * Why absolute times at all: the user measures the app-side window with a
   * stopwatch and a screenshot of the list. Two absolute plugin stamps let that
   * window be split into "before the plugin was invoked" and "after the plugin
   * returned", which is the only way to tell app overhead apart from plugin time
   * without a log (Nuvio has no user-visible plugin log).
   *
   * The runtime is not guaranteed to expose `Date`, so this must never throw: a
   * missing/broken Date degrades to the literal '-' and the lookup continues.
   */
  function absStamp() {
    try {
      if (typeof Date !== 'undefined' && Date && typeof Date.now === 'function') {
        var v = Date.now();
        if (typeof v === 'number' && isFinite(v)) return String(Math.floor(v));
      }
    } catch (e) { /* ignore: no Date in this runtime */ }
    return '-';
  }

  /**
   * Timers must never stay armed for long in a host runtime.
   *
   * Nuvio's plugin host implements setTimeout on top of a coroutine delay and its
   * clearTimeout only drops a JS-side flag, so the underlying job keeps running.
   * The host also refuses to finish evaluating a call while any of those jobs is
   * still active (QuickJs.awaitEvaluateResult waits for them). One setTimeout(12000)
   * therefore delays the *delivery* of an otherwise finished result by 12 s - that
   * was a measured 1.3 s lookup showing up as ~12 s in the app.
   *
   * Chaining short timers keeps at most one slice-sized job pending, so a result
   * is handed over within one slice of being ready, in every host. The chain
   * stops as soon as the work settles, so the number of timers created scales
   * with how long the request actually takes, not with the deadline: a 0.4 s
   * request arms ~8 of them, and only a request that really hangs pays for the
   * whole chain.
   */
  var TIMER_STEP_MS = 50;

  function withTimeout(promise, ms, label) {
    if (typeof setTimeout !== 'function') return promise;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var remaining = ms;
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        fn(value);
      }
      function tick() {
        if (settled) return;
        if (remaining <= 0) {
          finish(reject, new Error('request timed out after ' + ms + 'ms (' + label + ')'));
          return;
        }
        var step = Math.min(TIMER_STEP_MS, remaining);
        remaining -= step;
        setTimeout(tick, step);
      }
      tick();
      promise.then(function (v) { finish(resolve, v); }, function (e) { finish(reject, e); });
    });
  }

  function outOfTime(ctx) {
    return ctx && ctx.startTime && (now() - ctx.startTime) > DEADLINE_MS;
  }

  /*
   * anime1.me sits behind Cloudflare. From flagged networks (datacenter IPs,
   * VPNs, or after a burst of requests) every request answers 403 with
   * `cf-mitigated: challenge` and an HTML interstitial instead of content.
   * A plugin cannot solve that, so detect it and fail fast with an actionable
   * message instead of blaming the episode mapping.
   */
  function noteIfChallenged(res, body) {
    if (!res || challengeSeen) return;
    var status = res.status;
    if (status !== 403 && status !== 429 && status !== 503) return;
    var mitigated = null;
    try {
      if (res.headers && typeof res.headers.get === 'function') mitigated = res.headers.get('cf-mitigated');
    } catch (e) { /* ignore */ }
    var text = String(body || '');
    if (mitigated || status === 403 || text.indexOf('正在檢查') >= 0 ||
        text.indexOf('Just a moment') >= 0 || text.indexOf('Attention Required') >= 0) {
      challengeSeen = true;
      warn('anime1.me answered HTTP ' + status + ' with a Cloudflare challenge ' +
        '(cf-mitigated: ' + (mitigated || 'n/a') + '). This network/IP is being verified, so no ' +
        'streams can be resolved right now - retry in a few minutes with VPN/proxy off.');
    }
  }

  function elapsed(ctx) {
    return (ctx && ctx.startTime) ? ((now() - ctx.startTime) / 1000).toFixed(1) + 's' : '?';
  }

  /* ------------------------------------------------------------------ */
  /* helpers                                                            */
  /* ------------------------------------------------------------------ */

  function settings() {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.SCRAPER_SETTINGS) return globalThis.SCRAPER_SETTINGS;
    } catch (e) { /* ignore */ }
    return {};
  }

  function settingInt(key, fallback, min, max) {
    var v = parseInt(settings()[key], 10);
    if (isNaN(v)) return fallback;
    if (typeof min === 'number' && v < min) v = min;
    if (typeof max === 'number' && v > max) v = max;
    return v;
  }

  function settingBool(key, fallback) {
    var v = settings()[key];
    if (v === undefined || v === null || v === '') return fallback;
    if (typeof v === 'boolean') return v;
    v = String(v).toLowerCase();
    if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
    if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
    return fallback;
  }

  function settingString(key, fallback) {
    var v = settings()[key];
    if (v === undefined || v === null || v === '') return fallback;
    return String(v).trim();
  }

  function log() {
    try {
      var args = Array.prototype.slice.call(arguments);
      args.unshift('[Anime1]');
      console.log.apply(console, args);
    } catch (e) { /* ignore */ }
  }

  function warn() {
    try {
      var args = Array.prototype.slice.call(arguments);
      args.unshift('[Anime1]');
      if (console.warn) console.warn.apply(console, args);
      else console.log.apply(console, args);
    } catch (e) { /* ignore */ }
  }

  function stripTags(s) {
    return String(s == null ? '' : s).replace(/<[^>]*>/g, '');
  }

  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&#8211;/g, '-')
      .replace(/&#8212;/g, '-')
      .replace(/&#215;/g, 'x')
      .replace(/&#8216;|&#8217;/g, "'")
      .replace(/&#8230;/g, '...')
      .replace(/&#x([0-9a-f]+);/gi, function (m, hex) {
        try { return String.fromCharCode(parseInt(hex, 16)); } catch (e) { return m; }
      })
      .replace(/&#(\d+);/g, function (m, dec) {
        try { return String.fromCharCode(parseInt(dec, 10)); } catch (e) { return m; }
      });
  }

  function firstMatch(text, re) {
    var m = re.exec(text);
    return m ? m[1] : null;
  }

  function allMatches(text, re) {
    var out = [], m;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      out.push(m[1]);
      if (re.lastIndex === m.index) re.lastIndex++;
    }
    return out;
  }

  function uniqStrings(list) {
    var seen = {}, out = [];
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (!v || seen[v]) continue;
      seen[v] = 1;
      out.push(v);
    }
    return out;
  }

  function uniqNumbers(list) {
    var seen = {}, out = [];
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (typeof v !== 'number' || isNaN(v) || seen[v]) continue;
      seen[v] = 1;
      out.push(v);
    }
    return out;
  }

  function normTitle(s) {
    if (!s) return '';
    s = decodeEntities(s).toLowerCase();
    s = s.replace(/\s+/g, '');
    s = s.replace(/[×✕✖]/g, 'x');
    s = s.replace(/[!-/:-@\[-`{-~]/g, '');
    s = s.replace(/[，。、！？：；「」『』（）〈〉《》【】・·〜～―ー－’“”‘’]/g, '');
    return s;
  }

  var CJK_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  var ROMAN = { 'i': 1, 'ii': 2, 'iii': 3, 'iv': 4, 'v': 5, 'vi': 6, 'vii': 7, 'viii': 8, 'ix': 9, 'x': 10 };

  function parseCjkNumber(token) {
    if (!token) return null;
    if (/^\d+$/.test(token)) return parseInt(token, 10);
    if (CJK_NUM[token]) return CJK_NUM[token];
    var m = token.match(/^十([一二三四五六七八九])$/);
    if (m && CJK_NUM[m[1]]) return 10 + CJK_NUM[m[1]];
    m = token.match(/^([一二三四五六七八九])十([一二三四五六七八九])?$/);
    if (m && CJK_NUM[m[1]]) return CJK_NUM[m[1]] * 10 + (m[2] && CJK_NUM[m[2]] ? CJK_NUM[m[2]] : 0);
    return null;
  }

  function seasonNumberFromTitle(title) {
    if (!title) return null;
    var t = decodeEntities(title);
    var m = t.match(/第\s*([0-9一二三四五六七八九十]{1,3})\s*[季期部篇]/);
    if (m) {
      var n = parseCjkNumber(m[1]);
      if (n) return n;
    }
    m = t.match(/\bseason\s*([0-9]{1,2})\b/i);
    if (m) return parseInt(m[1], 10);
    m = t.match(/\b([0-9]{1,2})(?:st|nd|rd|th)\s+season\b/i);
    if (m) return parseInt(m[1], 10);
    m = t.match(/(?:^|[\s(（【])([IVX]{1,4})[)）】\s]*$/);
    if (m && ROMAN[m[1].toLowerCase()]) return ROMAN[m[1].toLowerCase()];
    m = t.match(/\bpart\s*([0-9]{1,2})\b/i);
    if (m) return parseInt(m[1], 10);
    return null;
  }

  function baseTitle(title) {
    if (!title) return '';
    var t = decodeEntities(title);
    t = t.replace(/第\s*[0-9一二三四五六七八九十]{1,3}\s*[季期部篇]/g, ' ');
    t = t.replace(/\bseason\s*[0-9]{1,2}\b/gi, ' ');
    t = t.replace(/\b[0-9]{1,2}(?:st|nd|rd|th)\s+season\b/gi, ' ');
    t = t.replace(/\bpart\s*[0-9]{1,2}\b/gi, ' ');
    t = t.replace(/[\s(（【]+[IVX]{1,4}[)）】\s]*$/g, ' ');
    return t.replace(/\s+/g, ' ').trim();
  }

  /**
   * OVAs, specials and movies of a franchise carry no season number, so they must
   * not be read as "season 1 is available" when deciding whether the site has the
   * requested season at all.
   */
  function isExtraEntry(title) {
    var t = String(title || '');
    if (/\b(OVA|OAD|ONA|SP)\b/i.test(t)) return true;
    return /劇場版|剧场版|電影版|电影版|特別篇|特别篇|特別編|特别编|總集編|总集编|番外/.test(t);
  }

  function bigrams(s) {
    var out = {};
    for (var i = 0; i < s.length - 1; i++) out[s.substr(i, 2)] = 1;
    return out;
  }

  // Characters that exist only in the Simplified script (the site indexes Traditional
  // Chinese), enough to tell which script a title is written in. Detection only -
  // it never rewrites a title.
  var SIMPLIFIED_MARKERS = '药医师语独术剑龙圣战门进爱实录兽猫鸟说动阵铁车轮转学观众无类头风飞岛与为这边间时会报书问见觉认识记谢请谁变币关兴军农决刘则刚创剧务势压双号吗听员图团场坏块坚担拟拥择挂挤换据数断旧显机杀杂权条来杨极构树样检楼欢欧残气汇汉汤洁济测温满灭灯点热状现环疗盖盘礼离种称积稳穷竞笔筑简签紧红约级纪纯纸线练组细织终经结给络绝统继绩维绿缓编缘缩网罚罗罢义习联聪肃肠胜脑脸艺节苏获营蓝虑虽补装规视讨让训议讲论设访证评诉词译试诗话详诸读课调谈贝负财责败货质购贴贵费资赏赞赢赵跃软轻载较辅辆辉输辞达迁过运还远近违连迟迹适选递逻遗邮邻释针钟钱铁银链锁错键镜长闪闭闲闻阅队阳阴阶际陆陈险随隐难雾静页顶项顺须预领题颜额飘饭饮饰饱馆马驱验骄骑骗鱼鲜鸡鸣鹰麦黄齐齿龟么从众优传伤体侠价伪伟侧儿仓';

  function looksSimplified(text) {
    var t = String(text == null ? '' : text);
    for (var i = 0; i < t.length; i++) {
      if (SIMPLIFIED_MARKERS.indexOf(t.charAt(i)) >= 0) return true;
    }
    return false;
  }

  function similarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) {
      var shorter = Math.min(a.length, b.length);
      var longer = Math.max(a.length, b.length);
      return 0.72 + 0.28 * (shorter / longer);
    }
    var A = bigrams(a), B = bigrams(b), inter = 0, keys = 0, k;
    for (k in A) { keys++; if (B[k]) inter++; }
    for (k in B) if (!A[k]) keys++;
    return keys === 0 ? 0 : (2 * inter) / keys;
  }

  function dayNumber(isoDate) {
    if (!isoDate) return null;
    var m = String(isoDate).match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    // Guarded like now()/absStamp(): a runtime without Date must degrade to "no day
    // arithmetic" (air-date checks are skipped, numbers still decide) instead of
    // throwing, which the app would turn into a bare empty list.
    try {
      return Math.floor(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)) / 86400000);
    } catch (e) { return null; }
  }

  function quarterOf(month) {
    if (!month) return null;
    if (month <= 3) return '冬';
    if (month <= 6) return '春';
    if (month <= 9) return '夏';
    return '秋';
  }

  /* ------------------------------------------------------------------ */
  /* http                                                               */
  /* ------------------------------------------------------------------ */

  function httpGet(url, headers) {
    return withRetry(function (timeoutMs) {
      return withTimeout(fetch(url, { headers: headers || HTML_HEADERS, redirect: 'follow' }).then(function (res) {
        return res.text().then(function (body) {
          noteIfChallenged(res, body);
          return {
            status: res.status,
            ok: res.status >= 200 && res.status < 300,
            body: body,
            url: res.url || url,
            headers: res.headers
          };
        });
      }), timeoutMs, url);
    }, url, 'GET').then(function (res) {
      noteSiteResult(url, true);
      return res;
    }, function (err) {
      noteSiteResult(url, false);
      throw err;
    });
  }

  function httpPostForm(url, body, headers, options) {
    var h = {}, k;

    for (k in (headers || {})) h[k] = headers[k];
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    return withRetry(function (timeoutMs) {
      return withTimeout(fetch(url, { method: 'POST', headers: h, body: body, redirect: 'follow' }).then(function (res) {
        return res.text().then(function (text) {
          noteIfChallenged(res, text);
          var setCookie = null;
          try {
            if (res.headers && typeof res.headers.get === 'function') setCookie = res.headers.get('set-cookie');
          } catch (e) { /* ignore */ }
          return { status: res.status, ok: res.status >= 200 && res.status < 300, body: text, setCookie: setCookie };
        });
      }), timeoutMs, url);
    }, url, 'POST', options).then(function (res) {
      noteSiteResult(url, true);
      return res;
    }, function (err) {
      noteSiteResult(url, false);
      throw err;
    });
  }

  /** Tracks whether anime1.me itself ever answered, for a decisive log. */
  function noteSiteResult(url, answered) {
    if (String(url).indexOf('anime1.me') < 0) return;
    if (answered) siteReachable = true;
    else siteTimeouts++;
  }

  /**
   * Retries once, and only for transient failures (network error, timeout, 429,
   * 5xx). A Cloudflare challenge is never retried: the whole network is being
   * verified, so retrying only burns the time budget and the request quota.
   */
  function isTimeout(err) {
    return /timed out|timeout/i.test(String((err && err.message) || err));
  }

  function retryable(err, res) {
    if (challengeSeen) return false;
    // Never spend more than half the budget on a second attempt.
    if (callStart && (now() - callStart) > (DEADLINE_MS / 2)) return false;
    if (err) return true;
    if (!res) return false;
    return res.status === 429 || res.status === 408 || res.status >= 500;
  }

  function delay(ms) {
    if (typeof setTimeout !== 'function') return Promise.resolve();
    // Chained like withTimeout: this is usually awaited before the next attempt,
    // but if the lookup gives up mid-wait the pending slice must not be long.
    return new Promise(function (resolve) {
      var remaining = ms;
      function tick() {
        if (remaining <= 0) { resolve(); return; }
        var step = Math.min(TIMER_STEP_MS, remaining);
        remaining -= step;
        setTimeout(tick, step);
      }
      tick();
    });
  }

  function shortUrl(url) {
    var s = String(url == null ? '' : url).replace(/^https?:\/\//, '');
    return s.length > 88 ? s.slice(0, 88) + '...' : s;
  }

  /**
   * One counted attempt: logs its status, duration and body size. Those lines are
   * the whole diagnosis story on a device: they separate "never answered"
   * (timeout/error) from "answered and rejected" (403 challenge, 5xx) from
   * "answered fine but nothing matched".
   */
  function singleAttempt(attempt, url, method, timeoutMs) {
    var label = (method || 'GET') + ' ' + shortUrl(url);
    requestCount++;
    var index = requestCount;
    var started = now();
    var timingRec = { label: label, started: started };
    requestTimes.push(timingRec);
    return attempt(timeoutMs).then(function (res) {
      timingRec.ms = now() - started;
      timingRec.status = res.status;
      log('#' + index + ' ' + label + ' -> HTTP ' + res.status + ' in ' +
        (now() - started) + 'ms, ' + (res.body ? res.body.length : 0) + ' bytes');
      return res;
    }, function (err) {
      log('#' + index + ' ' + label + ' -> FAILED after ' + (now() - started) + 'ms: ' +
        ((err && err.message) || err));
      throw err;
    });
  }

  /**
   * Two attempts in parallel, first answer wins.
   *
   * Why: the app fetches on behalf of plugins through one shared OkHttp client
   * with HTTP/2 enabled. A pooled connection that the server has already dropped
   * leaves the request waiting for response headers that never arrive, until the
   * request's own timeout fires (measured: 12 s on POST v.anime1.me/api, 60 s for
   * another addon). A plain timeout-and-retry pays that whole wait before it
   * starts over, so the hedge starts the second attempt early: if the first one
   * is stuck on a dead stream, the fresh connection usually answers in ~0.4 s.
   * Neither attempt is cancelled (there is no AbortController in the runtime);
   * the loser's result is dropped when it settles.
   */
  function hedgedAttempt(attempt, url, method, timeoutMs, hedgeMs) {
    if (!hedgeMs || typeof setTimeout !== 'function') {
      return singleAttempt(attempt, url, method, timeoutMs);
    }
    return new Promise(function (resolve, reject) {
      var settled = false;
      var startedAttempts = 0;
      var failedAttempts = 0;
      var hedgePending = true;
      // Same reason as withTimeout: the host cannot cancel a timer's underlying
      // job, so the wait is chained in TIMER_STEP_MS slices and stops itself as
      // soon as either attempt settles.
      var hedgeRemaining = hedgeMs;
      function hedgeTick() {
        if (settled || !hedgePending) return;
        if (hedgeRemaining <= 0) {
          hedgePending = false;
          log('no answer after ' + hedgeMs + 'ms, starting a parallel attempt (' + shortUrl(url) + ')');
          launch();
          return;
        }
        var step = Math.min(TIMER_STEP_MS, hedgeRemaining);
        hedgeRemaining -= step;
        setTimeout(hedgeTick, step);
      }
      hedgeTick();

      function settle(err, res) {
        if (settled) return;
        if (err) {
          failedAttempts++;
          // Reject only once every attempt that exists right now has failed; a
          // hedge that has not fired yet still counts as a live chance.
          if (failedAttempts < startedAttempts + (hedgePending ? 1 : 0)) return;
          settled = true;
          hedgePending = false;
          reject(err);
          return;
        }
        settled = true;
        hedgePending = false;
        resolve(res);
      }

      function launch() {
        startedAttempts++;
        singleAttempt(attempt, url, method, timeoutMs).then(function (res) {
          settle(null, res);
        }, function (err) {
          settle(err, null);
        });
      }

      launch();
    });
  }

  /**
   * Runs one request with a single guarded retry. `options.timeoutMs` overrides
   * the generic per-request cap and `options.hedgeMs` starts a parallel first
   * attempt (see hedgedAttempt).
   */
  function withRetry(attempt, url, method, options) {
    var opts = options || {};
    var timeoutMs = opts.timeoutMs || REQUEST_TIMEOUT_MS;
    function first() {
      return hedgedAttempt(attempt, url, method, timeoutMs, opts.hedgeMs);
    }
    return first().then(function (res) {
      if (!retryable(null, res)) return res;
      log('retrying once after HTTP ' + res.status + ' (' + shortUrl(url) + ')');
      return delay(RETRY_DELAY_MS).then(function () {
        return singleAttempt(attempt, url, method, timeoutMs);
      });
    }, function (err) {
      if (!retryable(err, null)) throw err;
      // A hang is retried too, but with a short cap: if the path is blackholed the
      // second attempt costs 5 s instead of another 15 s, and if it was a transient
      // stall a working connection still answers well inside 5 s.
      var cap = isTimeout(err) ? RETRY_TIMEOUT_MS : timeoutMs;
      log('retrying once with a ' + cap + 'ms cap after: ' + ((err && err.message) || err));
      return delay(RETRY_DELAY_MS).then(function () {
        return singleAttempt(attempt, url, method, cap);
      });
    });
  }

  function getJson(url, headers) {
    return httpGet(url, headers || { 'User-Agent': UA, 'Accept': 'application/json' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
      try { return JSON.parse(res.body); } catch (e) { throw new Error('Bad JSON from ' + url); }
    });
  }

  /* ------------------------------------------------------------------ */
  /* html parsing                                                       */
  /* ------------------------------------------------------------------ */

  function mainRegion(html) {
    var start = html.indexOf('<main');
    if (start < 0) return html;
    var end = html.indexOf('</main>', start);
    return end > start ? html.substring(start, end) : html.substring(start);
  }

  function episodeNumberFromTitle(title) {
    if (!title) return null;
    var m = title.match(/\[\s*(\d{1,4})\s*\]/);
    if (m) return parseInt(m[1], 10);
    m = title.match(/第\s*(\d{1,4})\s*[集話话]/);
    if (m) return parseInt(m[1], 10);
    m = title.match(/[（(]\s*(\d{1,4})\s*[)）]\s*$/);
    if (m) return parseInt(m[1], 10);
    return null;
  }

  function parseArticle(chunk) {
    var h2 = chunk.match(/<h2\s+class="entry-title">([\s\S]*?)<\/h2>/);
    var link = null, title = null;
    if (h2) {
      var a = h2[1].match(/<a\b([^>]*)>([\s\S]*?)<\/a>/);
      if (a) {
        var href = a[1].match(/href="([^"]+)"/);
        link = href ? decodeEntities(href[1]).trim() : null;
        title = decodeEntities(stripTags(a[2])).replace(/\s+/g, ' ').trim();
      }
    }
    return {
      postId: firstMatch(chunk, /id="post-(\d+)"/),
      link: link,
      title: title,
      date: firstMatch(chunk, /datetime="([^"]+)"/),
      catIds: uniqStrings(allMatches(chunk, /category-(\d+)/g)),
      catLinks: uniqStrings(allMatches(chunk, /href="(https?:\/\/anime1\.me\/category\/[^"]+)"/g)),
      apireq: firstMatch(chunk, /data-apireq="([^"]+)"/),
      number: episodeNumberFromTitle(title)
    };
  }

  function parseArticles(html) {
    var main = mainRegion(html);
    var chunks = main.match(/<article\b[\s\S]*?<\/article>/gi) || [];
    var out = [];
    for (var i = 0; i < chunks.length; i++) {
      var a = parseArticle(chunks[i]);
      if (a.postId || a.link) out.push(a);
    }
    return out;
  }

  function olderPageUrl(html) {
    var main = mainRegion(html);
    var m = main.match(/<div class="nav-previous">\s*<a[^>]+href="([^"]+)"/);
    return m ? decodeEntities(m[1]) : null;
  }

  function parseRange(range) {
    var res = { first: null, last: null, ongoing: false, isMovie: false };
    if (!range) return res;
    if (range.indexOf('劇場版') >= 0 || range.indexOf('剧场版') >= 0) { res.isMovie = true; return res; }
    var m = range.match(/(\d{1,4})\s*-\s*(\d{1,4})/);
    if (m) {
      res.first = parseInt(m[1], 10);
      res.last = parseInt(m[2], 10);
      return res;
    }
    m = range.match(/(\d{1,4})/);
    if (m) {
      res.last = parseInt(m[1], 10);
      res.ongoing = range.indexOf('連載') >= 0 || range.indexOf('连载') >= 0;
    }
    return res;
  }

  function parseAnimeList(rows) {
    var out = [];
    if (!rows || !rows.length) return out;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r || r.length < 2) continue;
      var title = decodeEntities(String(r[1])).replace(/\s+/g, ' ').trim();
      var range = decodeEntities(String(r[2] == null ? '' : r[2])).trim();
      var info = parseRange(range);
      out.push({
        catId: r[0] == null ? null : String(r[0]),
        title: title,
        range: range,
        firstNumber: info.first,
        lastNumber: info.last,
        ongoing: info.ongoing,
        isMovie: info.isMovie,
        year: r[3] ? parseInt(r[3], 10) : null,
        season: r[4] ? String(r[4]).trim() : null,
        // "2020/2021" and "2020夏/2021冬" cover more than one year/quarter, so the
        // ranking has to look at every token, not just the first one.
        yearList: String(r[3] || '').match(/\d{4}/g) || [],
        seasonList: String(r[4] || '').split('/').map(function (x) { return x.trim(); }),
        seasonNumber: seasonNumberFromTitle(title),
        norm: normTitle(title),
        normBase: normTitle(baseTitle(title))
      });
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* metadata (TMDB + ani.zip)                                          */
  /* ------------------------------------------------------------------ */

  function getTmdbKey() {
    var key = settings().tmdbApiKey;
    if (key) return String(key);
    try { if (typeof TMDB_API_KEY !== 'undefined' && TMDB_API_KEY) return String(TMDB_API_KEY); } catch (e) { /* ignore */ }
    try { if (globalThis.TMDB_API_KEY) return String(globalThis.TMDB_API_KEY); } catch (e) { /* ignore */ }
    return '';
  }

  /**
   * Parses the id handed to getStreams. Accepted forms:
   *   220542, tmdb:220542, movie:220542, series:220542   (TMDB id, no lookup)
   *   tt0388629                                          (IMDb)
   *   tvdb:81797, anilist:21, anilist-21, mal:21, kitsu:12, anidb:23
   * plus the Stremio suffix form (`tt0388629:1:5`, `220542:1:52`) whose trailing
   * numbers are used as season/episode when the app did not supply them.
   */
  function parseMediaId(rawId, seasonArg, episodeArg) {
    var out = { raw: rawId, kind: 'unknown', value: null, season: seasonArg, episode: episodeArg };
    var raw = rawId == null ? '' : String(rawId).trim();
    if (!raw) return out;

    var prefixKind = null;
    var prefixed = raw.match(/^([a-z]+)[:\-](.+)$/i);
    if (prefixed && ID_PREFIXES[prefixed[1].toLowerCase()]) {
      prefixKind = ID_PREFIXES[prefixed[1].toLowerCase()];
      raw = prefixed[2];
    }

    var seasonFromId = null, episodeFromId = null;
    var parts = raw.split(':');
    raw = parts[0];
    if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
      seasonFromId = parseInt(parts[1], 10);
      if (parts.length >= 3 && /^\d+$/.test(parts[2])) episodeFromId = parseInt(parts[2], 10);
    }

    var imdb = raw.match(/^tt(\d+)$/i);
    if (imdb) {
      out.kind = 'imdb';
      out.value = 'tt' + imdb[1];
    } else if (/^\d+$/.test(raw)) {
      out.kind = prefixKind && prefixKind !== 'tmdb' ? prefixKind : 'tmdb';
      out.value = raw;
    } else if (prefixKind) {
      out.kind = prefixKind;
      out.value = raw;
    } else {
      out.kind = 'unknown';
      out.value = raw;
    }

    // Last resort: the app is known to pass ids in shapes it does not normalise
    // (a bare number is fine, but prefixes/suffixes/slashes have shown up). Rather
    // than failing the lookup, accept the first plausible id found in the string.
    if (out.kind === 'unknown') {
      var tt = raw.match(/(tt\d{5,})/i);
      var digits = raw.match(/(\d{1,9})/);
      if (tt) {
        out.kind = 'imdb';
        out.value = tt[1].toLowerCase();
      } else if (digits) {
        out.kind = 'tmdb';
        out.value = digits[1];
      }
      if (out.kind !== 'unknown') {
        log('id "' + raw + '" is not a known form - using the ' + out.kind + ' id ' + out.value + ' found in it');
      }
    }

    if (out.season == null && seasonFromId != null) out.season = seasonFromId;
    if (out.episode == null && episodeFromId != null) out.episode = episodeFromId;
    return out;
  }

  function supportedIdHint() {
    return 'supported ids: tmdb id (220542), tmdb:220542, tt0388629 (IMDb), ' +
      'tvdb:81797, anilist:21, mal:21, kitsu:12, anidb:23';
  }

  /**
   * Resolves ctx.idKind/ctx.idValue to a TMDB id.
   *  - TMDB ids need no request.
   *  - IMDb and TVDB use TMDB /find when a key exists (tiny response).
   *  - AniList/MAL/Kitsu/AniDB (and IMDb/TVDB without a key) use ani.zip, which
   *    returns the TMDB id *and* the titles, so that one call does double duty
   *    and the metadata step never repeats it.
   */
  function resolveTmdbId(ctx) {
    if (ctx.idKind === 'tmdb') {
      ctx.tmdbId = String(ctx.idValue);
      return Promise.resolve(true);
    }

    var findSource = ctx.idKind === 'imdb' ? 'imdb_id' : (ctx.idKind === 'tvdb' ? 'tvdb_id' : null);
    if (findSource && ctx.tmdbKey) {
      var findUrl = TMDB_BASE + '/find/' + encodeURIComponent(ctx.idValue) +
        '?api_key=' + encodeURIComponent(ctx.tmdbKey) +
        '&external_source=' + findSource + '&language=zh-TW';
      return getJson(findUrl).then(function (data) {
        var list = ctx.mediaType === 'movie'
          ? (data && data.movie_results) || []
          : (data && data.tv_results) || [];
        if (!list.length) {
          list = ((data && data.movie_results) || []).concat((data && data.tv_results) || []);
        }
        var hit = list.length ? list[0] : null;
        if (!hit || !hit.id) {
          warn(ctx.idKind + ' ' + ctx.idValue + ' has no TMDB match (find returned nothing)');
          return false;
        }
        ctx.tmdbId = String(hit.id);
        ctx.findTitles = [];
        if (hit.name || hit.title) ctx.findTitles.push(hit.name || hit.title);
        if (hit.original_name || hit.original_title) ctx.findTitles.push(hit.original_name || hit.original_title);
        log('id: ' + ctx.idKind + ' ' + ctx.idValue + ' -> tmdb ' + ctx.tmdbId);
        return true;
      }).catch(function (e) {
        warn('TMDB /find failed for ' + ctx.idKind + ' ' + ctx.idValue + ': ' + (e && e.message));
        return false;
      });
    }

    var param = ANI_ZIP_ID_PARAM[ctx.idKind];
    if (!param) {
      warn('unsupported id "' + ctx.rawId + '" - ' + supportedIdHint());
      return Promise.resolve(false);
    }

    return fetchAniZipQuery(param + '=' + encodeURIComponent(ctx.idValue)).then(function (ani) {
      if (!ani) return false;
      ctx.aniZip = ani;
      ctx.aniZipFetched = true;
      var tmdb = (ani.mappings && ani.mappings.themoviedb_id) || null;
      if (!tmdb) {
        warn('ani.zip has no TMDB id for ' + ctx.idKind + ' ' + ctx.idValue);
        return false;
      }
      ctx.tmdbId = String(tmdb);
      log('id: ' + ctx.idKind + ' ' + ctx.idValue + ' -> tmdb ' + ctx.tmdbId);
      return true;
    });
  }

  /**
   * ani.zip returns the whole mapping document: for long shows the per-episode
   * block makes that 1.8 MB (612 KB gzipped, up to ~10 s on a slow link) while
   * `titles` - the part this provider mostly wants - is under 1 KB. Hence
   * fetchAniZipQuery is called lazily (see buildMetadata / escalateWithAniZip).
   */
  function fetchAniZipQuery(query) {
    return httpGet(ANI_ZIP_BASE + query).then(function (res) {
      if (!res.ok) {
        log('ani.zip ' + query + ' -> HTTP ' + res.status);
        return null;
      }
      var data = null;
      try {
        data = JSON.parse(res.body);
      } catch (e) {
        data = salvageAniZip(res.body);
        if (!data) {
          warn('ani.zip answered ' + res.body.length + ' bytes that are not valid JSON - ' +
            'the response was probably cut off by the app; titles unavailable');
          return null;
        }
        warn('ani.zip response was not valid JSON (' + res.body.length + ' bytes, likely cut off) - ' +
          'salvaged its titles/mappings from the partial body');
      }
      return {
        titles: (data && data.titles) || {},
        episodes: (data && data.episodes) || {},
        mappings: (data && data.mappings) || {}
      };
    }).catch(function (e) {
      log('ani.zip lookup failed: ' + (e && e.message));
      return null;
    });
  }

  /**
   * ani.zip answers with the whole mapping document (up to 1.8 MB for long shows).
   * If that body arrives truncated, JSON.parse fails and the small blocks we need
   * would be lost with it - so pick `titles` and `mappings` (both flat objects,
   * both near the top) out of the partial text instead.
   */
  function salvageAniZip(body) {
    var text = String(body == null ? '' : body);
    var out = {};
    var found = false;
    var titles = text.match(/"titles"\s*:\s*(\{[^{}]*\})/);
    var mappings = text.match(/"mappings"\s*:\s*(\{[^{}]*\})/);
    if (titles) { try { out.titles = JSON.parse(titles[1]); found = true; } catch (e) { /* ignore */ } }
    if (mappings) { try { out.mappings = JSON.parse(mappings[1]); found = true; } catch (e) { /* ignore */ } }
    return found ? out : null;
  }

  function fetchAniZip(tmdbId) {
    return fetchAniZipQuery('themoviedb_id=' + encodeURIComponent(tmdbId));
  }

  function fetchTmdb(tmdbId, mediaType, key) {
    if (!key) return Promise.resolve(null);
    var kind = mediaType === 'movie' ? 'movie' : 'tv';
    var url = TMDB_BASE + '/' + kind + '/' + encodeURIComponent(tmdbId) +
      '?api_key=' + encodeURIComponent(key) + '&language=zh-TW&append_to_response=alternative_titles';
    return getJson(url).catch(function (e) {
      log('TMDB lookup failed: ' + (e && e.message));
      return null;
    });
  }

  function fetchTmdbEpisodeAirDate(tmdbId, season, episode, key) {
    if (!key || !season || !episode) return Promise.resolve(null);
    var url = TMDB_BASE + '/tv/' + encodeURIComponent(tmdbId) + '/season/' + encodeURIComponent(season) +
      '?api_key=' + encodeURIComponent(key) + '&language=zh-TW';
    return getJson(url).then(function (data) {
      var eps = (data && data.episodes) || [];
      for (var i = 0; i < eps.length; i++) {
        if (parseInt(eps[i].episode_number, 10) === parseInt(episode, 10)) {
          return { airDate: eps[i].air_date || null, name: eps[i].name || null };
        }
      }
      return null;
    }).catch(function (e) {
      log('TMDB episode lookup failed: ' + (e && e.message));
      return null;
    });
  }

  /** ani.zip air date, exact (season, episode) match only - no key guessing. */
  function aniZipEpisodeAirDate(ctx, ani) {
    if (!ani || !ani.episodes || ctx.mediaType === 'movie') return null;
    var eps = ani.episodes;
    var wantSeason = ctx.seasonNumber == null ? 1 : parseInt(ctx.seasonNumber, 10);
    var wantEpisode = parseInt(ctx.episode, 10);
    if (isNaN(wantEpisode)) return null;
    for (var key in eps) {
      var e = eps[key];
      if (!e) continue;
      var s = e.seasonNumber == null ? null : parseInt(e.seasonNumber, 10);
      if (parseInt(e.episodeNumber, 10) !== wantEpisode) continue;
      if (s === wantSeason) return e.airDate || null;
      if (wantSeason === 1 && (s === null || s === 0 || s === 1)) return e.airDate || null;
    }
    return null;
  }

  function resolveAirDate(ctx) {
    if (ctx.mediaType === 'movie') {
      ctx.airDate = (ctx.tmdb && ctx.tmdb.release_date) || null;
      ctx.airDateExact = !!ctx.airDate;
      log('air date (movie release): ' + ctx.airDate);
      return Promise.resolve(ctx);
    }
    var aniExact = aniZipEpisodeAirDate(ctx, ctx.aniZip);
    if (ctx.tmdbEpisodeInfo) {
      var preAir = ctx.tmdbEpisodeInfo.airDate || aniExact || null;
      ctx.airDate = preAir;
      ctx.airDateExact = (ctx.tmdbEpisodeInfo.airDate || aniExact) ? true : false;
      if (!ctx.airDate) seasonFallbackDate(ctx);
      log('air date: ' + ctx.airDate + (ctx.airDateExact ? ' (exact)' : ' (season-level)'));
      return Promise.resolve(ctx);
    }
    if (ctx.tmdbKey && ctx.season && ctx.episode) {
      return fetchTmdbEpisodeAirDate(ctx.tmdbId, ctx.season, ctx.episode, ctx.tmdbKey).then(function (info) {
        ctx.airDate = (info && info.airDate) || aniExact || null;
        ctx.airDateExact = !!((info && info.airDate) || aniExact);
        if (!ctx.airDate) seasonFallbackDate(ctx);
        log('air date: ' + ctx.airDate + (ctx.airDateExact ? ' (exact)' : ' (season-level)'));
        return ctx;
      });
    }
    ctx.airDate = aniExact || null;
    ctx.airDateExact = !!aniExact;
    if (!ctx.airDate) seasonFallbackDate(ctx);
    log('air date: ' + ctx.airDate + (ctx.airDateExact ? ' (exact)' : ' (weak)'));
    return Promise.resolve(ctx);
  }

  function seasonFallbackDate(ctx) {
    var seasons = ctx.seasons || [];
    for (var i = 0; i < seasons.length; i++) {
      if (seasons[i].number === ctx.seasonNumber && seasons[i].airDate) {
        ctx.airDate = seasons[i].airDate;
        ctx.airDateExact = false;
        return;
      }
    }
    if (ctx.tmdb && ctx.tmdb.first_air_date) {
      ctx.airDate = ctx.tmdb.first_air_date;
      ctx.airDateExact = false;
    }
  }

  function buildMetadata(ctx) {
    ctx.tmdbKey = getTmdbKey();
    var aniZipMode = settingString('useAniZip', 'auto');

    return resolveTmdbId(ctx).then(function (resolved) {
      if (!resolved) {
        warn('cannot resolve "' + ctx.rawId + '" to a TMDB id - ' + supportedIdHint());
      }
      var wantEpisodeDate = resolved && ctx.mediaType !== 'movie' && ctx.season && ctx.episode && ctx.tmdbKey;
      // The air-date lookup is started here but *not* awaited: it is the slowest of
      // the three calls, and its result only matters when the episode number alone
      // cannot decide. Waiting for it delayed every lookup by a full round trip.
      ctx.airDatePromise = wantEpisodeDate
        ? fetchTmdbEpisodeAirDate(ctx.tmdbId, ctx.season, ctx.episode, ctx.tmdbKey).then(function (info) {
            ctx.tmdbEpisodeInfo = info;
            ctx.airDateReady = true;
            resolveAirDate(ctx);
            return info;
          }).catch(function () { ctx.airDateReady = true; return null; })
        : null;
      return Promise.all([
        // `always` keeps the old behaviour (ani.zip in parallel); `auto` defers it.
        (aniZipMode === 'always' && !ctx.aniZipFetched) ? fetchAniZip(ctx.tmdbId) : Promise.resolve(ctx.aniZip || null),
        resolved ? fetchTmdb(ctx.tmdbId, ctx.mediaType, ctx.tmdbKey) : Promise.resolve(null)
      ]).then(function (res) {
        if (res[0]) { ctx.aniZip = res[0]; ctx.aniZipFetched = true; }
        ctx.tmdb = res[1];
        collectTitles(ctx);
        if (!ctx.titles.length) {
          // Nothing usable from settings/TMDB - ani.zip is the only title source left.
          return ensureAniZip(ctx, 'no titles from TMDB or settings').then(function () { return ctx; });
        }
        if (!ctx.airDatePromise) resolveAirDate(ctx);
        return ctx;
      });
    });
  }

  /** Assembles and de-duplicates every candidate title used for matching. */
  function collectTitles(ctx) {
    var ani = ctx.aniZip;
    var titles = [];
    var override = settings().titleOverride;
    if (override) titles.push({ text: String(override), source: 'setting' });
    if (ani && ani.titles) {
      if (ani.titles['zh-Hant']) titles.push({ text: ani.titles['zh-Hant'], source: 'ani.zip zh-Hant' });
      if (ani.titles['zh-Hans']) titles.push({ text: ani.titles['zh-Hans'], source: 'ani.zip zh-Hans' });
    }
    var tmdb = ctx.tmdb;
    if (tmdb) {
      if (tmdb.name || tmdb.title) titles.push({ text: tmdb.name || tmdb.title, source: 'tmdb zh-TW' });
      if (tmdb.original_name || tmdb.original_title) titles.push({ text: tmdb.original_name || tmdb.original_title, source: 'tmdb original' });
      var alts = (tmdb.alternative_titles && tmdb.alternative_titles.results) || [];
      for (var i = 0; i < alts.length; i++) {
        var iso = String(alts[i].iso_3166_1 || '');
        if (!/^zh/i.test(iso) && iso !== 'TW' && iso !== 'HK' && iso !== 'CN' && iso !== 'SG') continue;
        titles.push({ text: alts[i].title, source: 'tmdb alt ' + iso });
      }
    }
    var fromFind = ctx.findTitles || [];
    for (var f = 0; f < fromFind.length; f++) {
      titles.push({ text: fromFind[f], source: 'tmdb find' });
    }
    if (ani && ani.titles) {
      if (ani.titles['ja']) titles.push({ text: ani.titles['ja'], source: 'ani.zip ja' });
      if (ani.titles['x-jat']) titles.push({ text: ani.titles['x-jat'], source: 'ani.zip x-jat' });
      if (ani.titles['en']) titles.push({ text: ani.titles['en'], source: 'ani.zip en' });
    }

    var seen = {}, unique = [];
    for (var j = 0; j < titles.length; j++) {
      var t = titles[j];
      if (!t.text) continue;
      t.text = String(t.text).replace(/\s+/g, ' ').trim();
      if (!t.text) continue;
      var k = normTitle(t.text);
      if (!k || seen[k]) continue;
      seen[k] = 1;
      unique.push(t);
    }

    ctx.titles = unique;
    if (tmdb && tmdb.seasons) {
      var seasons = [];
      for (var s = 0; s < tmdb.seasons.length; s++) {
        var sn = tmdb.seasons[s];
        if (parseInt(sn.season_number, 10) === 0 && (sn.episode_count || 0) <= 1) continue;
        seasons.push({
          number: parseInt(sn.season_number, 10),
          episodes: parseInt(sn.episode_count, 10) || 0,
          airDate: sn.air_date || null
        });
      }
      ctx.seasons = seasons;
    }
    log('titles: ' + unique.slice(0, 4).map(function (x) { return x.text + ' (' + x.source + ')'; }).join(' | '));
    return ctx;
  }

  /**
   * Fetches ani.zip at most once per call, only when it can still help.
   *
   * ani.zip answers with the whole mapping document; for long shows the episode
   * table makes that 1.8 MB (612 KB gzipped, 4-12 s observed) while `titles` -
   * what this provider mostly needs - is under 1 KB. It is authoritative for
   * TVDB's zh-Hant name and for per-episode air dates, so it stays available as
   * a fallback rather than being dropped.
   */
  function ensureAniZip(ctx, reason) {
    if (ctx.aniZipFetched || !ctx.tmdbId) return Promise.resolve(false);
    if (settingString('useAniZip', 'auto') === 'never') return Promise.resolve(false);
    if (challengeSeen || outOfTime(ctx)) return Promise.resolve(false);
    log('fetching ani.zip (' + reason + ')');
    return fetchAniZip(ctx.tmdbId).then(function (ani) {
      ctx.aniZipFetched = true;
      if (!ani) return false;
      ctx.aniZip = ani;
      collectTitles(ctx);
      return resolveAirDate(ctx).then(function () { return true; });
    });
  }

  /* ------------------------------------------------------------------ */
  /* failure diagnostics                                                */
  /* ------------------------------------------------------------------ */

  /**
   * Nuvio has no user-visible plugin log, so when nothing from anime1.me ever
   * answers the user is left with a bare "no streams". This runs four tiny probes
   * in parallel and hands the outcome back as a stream entry, which is the one
   * place the user actually looks.
   *
   * The probes are chosen to separate the possible causes:
   *   /cdn-cgi/trace           Cloudflare itself - answers if the connection works at all
   *   /animelist.json          the file the provider needs most
   *   /animelist.json (browser headers)  is the failure header-driven?
   *   /                        a plain HTML page, in case only data files are blocked
   */
  function reachabilityReport(ctx) {
    var targets = [
      { label: 'cloudflare trace', url: SITE + '/cdn-cgi/trace', headers: HTML_HEADERS },
      { label: 'animelist.json', url: ANIME_LIST_URL, headers: HTML_HEADERS },
      { label: 'animelist.json + browser headers', url: ANIME_LIST_URL, headers: BROWSER_HEADERS },
      { label: 'homepage html', url: SITE + '/', headers: HTML_HEADERS }
    ];
    return Promise.all(targets.map(function (t) {
      var t0 = now();
      return withTimeout(fetch(t.url, { headers: t.headers, redirect: 'follow' }).then(function (res) {
        return res.text().then(function (body) {
          return t.label + ' -> HTTP ' + res.status + ' in ' + (now() - t0) + 'ms, ' +
            (body ? body.length : 0) + 'B';
        });
      }), PROBE_TIMEOUT_MS, t.label).catch(function (e) {
        return t.label + ' -> ' + ((e && e.message) || e) + ' (' + (now() - t0) + 'ms)';
      });
    })).then(function (lines) {
      var summary = lines.join(' | ');
      var verdict;
      ctx.probeSummary = summary;
      if (/cloudflare trace -> HTTP 2/.test(summary)) {
        verdict = 'Cloudflare answers this device, so the site is refusing this client (bot check or dropped connection)';
      } else if (/-> HTTP 4\d\d/.test(summary)) {
        verdict = 'the site answered and refused the request (HTTP 4xx: challenge or block)';
      } else if (/-> HTTP 2/.test(summary)) {
        verdict = 'part of the site answered - see the per-request results';
      } else {
        verdict = 'no answer from any host: connections from this app never complete (Private DNS, VPN proxy mode, or another network)';
      }
      log('diagnostics: ' + summary);
      return lines.join(' | ');
    });
  }

  /**
   * The app renders `[getStreams()]` in the stream list, and both the app wrapper
   * and this provider's own catch turn any exception into an empty array - which
   * is invisible. Every failure route therefore ends here instead, so a failed
   * lookup always says what failed, with the provider version so the loaded code
   * is identifiable.
   */
  var B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  function utf8Bytes(text) {
    var s = String(text == null ? '' : text), out = [], i, c, c2, cp;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        c2 = s.charCodeAt(i + 1);
        cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        i++;
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
    }
    return out;
  }

  /**
   * The app renders only a stream entry's name, not its description, so the full
   * report travels in the entry's URL instead - the one field the user can copy.
   * base64url keeps it one token, and keeps Chinese titles intact.
   */
  function toBase64Url(text) {
    var bytes = utf8Bytes(text), out = '', i, b0, b1, b2;
    for (i = 0; i < bytes.length; i += 3) {
      b0 = bytes[i];
      b1 = bytes[i + 1];
      b2 = bytes[i + 2];
      out += B64URL.charAt(b0 >> 2);
      out += B64URL.charAt(((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4));
      if (b1 === undefined) break;
      out += B64URL.charAt(((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 6));
      if (b2 === undefined) break;
      out += B64URL.charAt(b2 & 63);
    }
    return out;
  }

  /** Appends a line to the per-attempt trail that failure entries carry. */
  function note(ctx, text) {
    if (!ctx) return;
    if (!ctx.tryDebug) ctx.tryDebug = [];
    if (ctx.tryDebug.length < 8) ctx.tryDebug.push(text);
  }

  /** The most specific explanation available, with a challenge taking precedence. */
  function reasonFor(fallback) {
    if (challengeSeen) {
      return 'anime1.me answered a Cloudflare challenge on every request (retry later, or with VPN/proxy off)';
    }
    return fallback;
  }

  /** One readable phase name per request, for the opt-in timing entry. */
  function phaseName(label) {
    var t = String(label == null ? '' : label).replace(/^(GET|POST)\s+/, '');
    var host = t.replace(/^https?:\/\//, '').split('/')[0];
    if (host.indexOf('themoviedb') >= 0) return t.indexOf('season') >= 0 ? 'tmdb season' : 'tmdb details';
    if (host.indexOf('ani.zip') >= 0) return 'ani.zip';
    if (host.indexOf('v.anime1.me') >= 0) return 'video API';
    if (t.indexOf('animelist.json') >= 0) return 'site index';
    if (t.indexOf('?cat=') >= 0 || t.indexOf('/category/') >= 0) return 'archive page';
    if (t.indexOf('?s=') >= 0) return 'site search';
    return host || 'request';
  }

  /**
   * Opt-in: one entry naming where the seconds went. The app renders only names, and
   * a successful lookup has no diagnostics entry, so this is the only way to see the
   * on-device breakdown - and to tell plugin time apart from app overhead.
   *
   * The name also carries two absolute epoch-ms stamps: t0 is taken at the very
   * start of getStreams (before the first await, so it is as close to "the app
   * called the plugin" as the plugin can observe) and t1 when this report is
   * built. Against a stopwatch/screenshot measurement of the app-side window they
   * split it into "before the plugin ran" vs "after it returned".
   */
  function timingEntry(ctx, streams) {
    if (!settingBool('showTiming', false)) return [];
    if (!streams || !streams.length || streams[0].quality === 'diagnostic') return [];
    // elapsed() formats for logs; the timing entry needs the raw number.
    var total = now() - (ctx && ctx.startTime ? ctx.startTime : now());
    var t0 = (ctx && ctx.t0) || '-';
    var t1 = absStamp();
    var parts = requestTimes.map(function (t) {
      // An attempt that never settled (the losing half of a hedge, a request
      // still in flight) has no duration: say so instead of printing 0.0s.
      if (typeof t.ms !== 'number') return phaseName(t.label) + ' (in flight)';
      return phaseName(t.label) + ' ' + (t.ms / 1000).toFixed(1) + 's';
    });
    var head = 'Anime1 timing: ' + (total / 1000).toFixed(1) + 's over ' + requestCount +
      ' request(s) - ' + parts.join(', ') + ' | t0=' + t0 + ' t1=' + t1;
    var report = 'timing ' + total + 'ms | t0=' + t0 + ' t1=' + t1 + ' | ' + parts.join(' | ');
    return [{
      name: head,
      title: 'phase timings for this lookup (opt-in; turn off "Show a timing entry after each lookup")',
      url: SITE + '/diagnostics.mp4?r=' + toBase64Url(report),
      quality: 'diagnostic',
      headers: {}
    }];
  }

  function failureEntry(ctx, overrideReason, withProbes) {
    var reason = overrideReason || ctx.reason || 'unknown';
    var state = 'requests ' + requestCount + ', site answered: ' + (siteReachable ? 'yes' : 'no') +
      ', challenge: ' + (challengeSeen ? 'yes' : 'no');
    var head = 'Anime1 diagnostics v' + PROVIDER_VERSION + ' (not a video): ' + reason;
    // What the name alone can carry, since the description is not rendered.
    var facts = [];
    if (ctx && ctx.tryDebug && ctx.tryDebug.length) facts.push(ctx.tryDebug[0]);
    if (ctx && ctx.matchDebug) {
      facts.push('candidates ' + ctx.matchDebug.candidates + ' of ' + ctx.matchDebug.entries);
    }
    if (ctx && ctx.titles && ctx.titles.length) {
      facts.push('title "' + ctx.titles[0].text + '"' + (looksSimplified(ctx.titles[0].text) ? '(SIMPLIFIED!)' : ''));
    }
    if (facts.length) head += ' [' + facts.join(' | ') + ']';
    head += ' - copy this entry\'s link for the full report';
    var body = 'reason: ' + reason + ' | ' + state +
      ' | id ' + (ctx && ctx.rawId) + ' s' + (ctx && ctx.season) + 'e' + (ctx && ctx.episode);
    if (ctx && ctx.titles && ctx.titles.length) {
      body += ' | titles: ' + ctx.titles.slice(0, 4).map(function (t) {
        return String(t.text) + ' [' + String(t.source) + ']' + (looksSimplified(t.text) ? '(SIMPLIFIED!)' : '');
      }).join(' / ');
    }
    if (ctx && ctx.matchDebug) {
      body += ' | animelist ' + ctx.matchDebug.entries + ' entries, probe "' + ctx.matchDebug.probe +
        '", candidates ' + ctx.matchDebug.candidates + ', nearest: ' + ctx.matchDebug.near.map(function (n) {
          return n.title + ' ' + Math.round(n.sim * 100) / 100;
        }).join(' / ');
    }
    if (ctx && ctx.tryDebug && ctx.tryDebug.length) {
      body += ' | attempts: ' + ctx.tryDebug.join(' ;; ');
    }
    if (ctx && ctx.searchDebug) {
      body += ' | site search: ' + ctx.searchDebug.hits + ' result(s) for ' + ctx.searchDebug.queries + ' quer' + (ctx.searchDebug.queries === 1 ? 'y' : 'ies');
    }
    function entry(fullBody) {
      return [{
        name: head,
        title: fullBody,
        url: SITE + '/diagnostics.mp4?r=' + toBase64Url(fullBody),
        quality: 'diagnostic',
        headers: {}
      }];
    }
    if (!withProbes) return Promise.resolve(entry(body));
    return reachabilityReport(ctx).then(function (summary) {
      return entry(body + ' | ' + summary);
    });
  }

  /* ------------------------------------------------------------------ */
  /* category discovery                                                 */
  /* ------------------------------------------------------------------ */

  function candidateNumbers(ctx, category) {
    var out = [];
    var raw = parseInt(ctx.episode, 10);
    if (isNaN(raw)) return out;
    out.push(raw);
    if (ctx.seasons && ctx.seasons.length) {
      var total = 0, found = false, i;
      for (i = 0; i < ctx.seasons.length; i++) {
        if (ctx.seasons[i].number === ctx.seasonNumber) { found = true; break; }
        if (ctx.seasons[i].number > 0) total += ctx.seasons[i].episodes || 0;
      }
      // The app may number per season while the site counts from the start of the
      // show (Apothecary: season 1 has 52, so site #52 is season 3's fifth episode).
      if (found && total > 0) out.push(total + raw);
      // ...or the other way round: the app counts from the start of the show while
      // this category restarts at 1 (Re:Zero: s1e46 is 第二季 #21 when season 1
      // has 25 episodes). Only trust it when the numbers actually line up.
      if (category && category.seasonNumber) {
        var before = 0, known = false, j;
        for (j = 0; j < ctx.seasons.length; j++) {
          if (ctx.seasons[j].number === category.seasonNumber) { known = true; break; }
          if (ctx.seasons[j].number > 0) before += ctx.seasons[j].episodes || 0;
        }
        if (known && before > 0 && raw > before) out.push(raw - before);
      }
    }
    if (category && category.firstNumber && category.firstNumber > 1) {
      out.push(category.firstNumber + raw - 1);
    }
    return uniqNumbers(out);
  }

  function rangeContains(row, numbers) {
    for (var i = 0; i < numbers.length; i++) {
      var n = numbers[i];
      if (row.firstNumber && row.lastNumber) {
        if (n >= row.firstNumber && n <= row.lastNumber) return true;
      } else if (row.lastNumber) {
        if (n <= row.lastNumber && n > row.lastNumber - 250) return true;
      }
    }
    return false;
  }

  /**
   * Waits for the air-date lookup only when it can change the outcome: with an
   * exact episode number and a clear winning candidate, the dates are a tie-breaker
   * that has nothing to break. A failed optimistic pass re-checks with them.
   */
  function datesCouldDecide(ctx, episodes, numbers, candidateCount, topMargin) {
    if (!ctx.airDatePromise || ctx.airDateReady) return false;
    var exact = false;
    for (var i = 0; i < episodes.length && !exact; i++) {
      for (var j = 0; j < numbers.length; j++) {
        if (episodes[i].number === numbers[j]) { exact = true; break; }
      }
    }
    if (!exact) return true;
    return !(candidateCount === 1 || topMargin >= 25);
  }

  function expectedWindow(ctx) {
    var day = dayNumber(ctx.airDate);
    if (day === null) return null;
    var d = new Date(day * 86400000);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, quarter: quarterOf(d.getUTCMonth() + 1), day: day, exact: !!ctx.airDateExact };
  }

  function scoreCategoryRow(ctx, row, numbers, expect) {
    var hit = null;
    for (var i = 0; i < ctx.titles.length; i++) {
      var cand = ctx.titles[i];
      var simFull = similarity(normTitle(cand.text), row.norm);
      var simBase = similarity(normTitle(baseTitle(cand.text)), row.normBase);
      var sim = Math.max(simFull, simBase);
      if (hit === null || sim > hit) hit = sim;
    }
    if (hit === null) return null;
    var score = hit * 100;

    var wantedSeason = ctx.seasonNumber ? parseInt(ctx.seasonNumber, 10) : 1;
    var rowSeason = row.seasonNumber || 1;
    if (rowSeason === wantedSeason) score += 22;
    else if (row.seasonNumber) score -= 14;          // explicit mismatch on a season-marked title

    if (rangeContains(row, numbers)) score += 45;
    else if (row.lastNumber) score -= 25;

    // A season-level (inexact) air date must not steer ranking: it would favour
    // the wrong season of long running shows.
    if (expect && expect.exact) {
      var years = row.yearList && row.yearList.length ? row.yearList.map(Number) : (row.year ? [row.year] : []);
      if (years.length) {
        score += (years.indexOf(expect.year) >= 0) ? 14 : -12;
        if (expect.quarter) {
          var seasons = row.seasonList && row.seasonList.length ? row.seasonList : (row.season ? [row.season] : []);
          var quarterHit = false, qi;
          for (qi = 0; qi < seasons.length; qi++) {
            if (seasons[qi] && seasons[qi].indexOf(expect.quarter) >= 0) { quarterHit = true; break; }
          }
          score += quarterHit ? 18 : -14;
        }
      }
    }
    // An OVA/special is almost never the answer to a regular episode request, and it
    // used to outrank the right season because its title matches the base exactly.
    if (ctx.mediaType !== 'movie' && isExtraEntry(row.title) && !row.isMovie) score -= 55;
    if (row.isMovie && ctx.mediaType === 'movie') score += 20;
    if (row.isMovie && ctx.mediaType !== 'movie') score -= 10;
    return { row: row, score: score, titleSim: hit, contains: rangeContains(row, numbers) };
  }

  /** Starts the 138 KB site index early so it overlaps the metadata requests. */
  function prefetchAnimeList() {
    return httpGet(ANIME_LIST_URL).then(function (res) {
      return res;
    }, function (err) {
      return { ok: false, status: 0, error: err && err.message, body: '' };
    });
  }

  function discoverFromAnimeList(ctx) {
    var listPromise = ctx.animeListPromise || httpGet(ANIME_LIST_URL);
    return listPromise.then(function (res) {
      if (!res.ok) throw new Error('animelist.json HTTP ' + res.status);
      var rows = JSON.parse(res.body);
      var list = parseAnimeList(rows);
      var expect = expectedWindow(ctx);
      var scored = [];
      var prefilter = ctx.titles[0] ? normTitle(baseTitle(ctx.titles[0].text)) : '';
      for (var i = 0; i < list.length; i++) {
        if (prefilter && similarity(prefilter, list[i].normBase) < 0.34) continue;
        var s = scoreCategoryRow(ctx, list[i], candidateNumbers(ctx, list[i]), expect);
        if (s && s.titleSim >= 0.45) scored.push(s);
      }
      scored.sort(function (a, b) { return b.score - a.score; });
      // Does the site carry the requested season at all? A franchise like Re:Zero is
      // listed as 第二季/第三季/第四季 + OVA only, so a season-1 request can never
      // match and the report has to say so instead of blaming the matching.
      if (prefilter) {
        var family = [], present = [], hasUnmarked = false, fi;
        for (fi = 0; fi < list.length; fi++) {
          if (similarity(prefilter, list[fi].normBase) >= 0.8) family.push(list[fi]);
        }
        for (fi = 0; fi < family.length; fi++) {
          var fRow = family[fi];
          if (fRow.isMovie || isExtraEntry(fRow.title)) continue;   // OVAs are not a season
          if (fRow.seasonNumber) {
            if (present.indexOf(fRow.seasonNumber) < 0) present.push(fRow.seasonNumber);
          } else {
            hasUnmarked = true;                                      // a plain title is season 1
          }
        }
        present.sort(function (a, b) { return a - b; });
        var wantedSeason = ctx.seasonNumber || 1;
        if (!hasUnmarked && present.length && present.indexOf(wantedSeason) < 0) {
          ctx.seasonGap = {
            wanted: wantedSeason,
            present: present,
            sample: family.slice(0, 4).map(function (r) { return r.title; })
          };
        }
      }
      log('animelist candidates: ' + scored.slice(0, 5).map(function (x) {
        return x.row.catId + ':' + x.row.title + ' [' + x.row.range + '] ' + Math.round(x.score);
      }).join(' | '));
      // Record how close the nearest entries were, so a failure entry can show
      // whether the titles are wrong or the threshold is.
      if (settingBool('diagnosticEntry', true)) {
        var near = [];
        for (var n = 0; n < list.length; n++) {
          near.push({ title: list[n].title, catId: list[n].catId, sim: similarity(prefilter, list[n].normBase) });
        }
        near.sort(function (a, b) { return b.sim - a.sim; });
        ctx.matchDebug = {
          entries: list.length,
          probe: prefilter,
          near: near.slice(0, 4),
          candidates: scored.length
        };
      }
      return scored;
    }).catch(function (e) {
      warn('animelist discovery failed: ' + (e && e.message));
      return [];
    });
  }

  function articleSeriesTitle(postTitle) {
    if (!postTitle) return null;
    var t = postTitle.replace(/\s*\[\s*\d{1,4}\s*\][\s\S]*$/, '');
    t = t.replace(/\s*第\s*\d{1,4}\s*[集話话][\s\S]*$/, '');
    t = t.replace(/\s+/g, ' ').trim();
    return t || null;
  }

  function discoverFromSearch(ctx) {
    var queries = ctx.titles.slice(0, 3);
    var tasks = queries.map(function (q) {
      return httpGet(SITE + '/?s=' + encodeURIComponent(q.text)).then(function (res) {
        return res.ok ? parseArticles(res.body) : [];
      }).catch(function () { return []; });
    });
    return Promise.all(tasks).then(function (groups) {
      var hits = 0;
      for (var h = 0; h < groups.length; h++) hits += groups[h].length;
      ctx.searchDebug = { queries: tasks.length, hits: hits };
      var byLink = {}, key;
      for (var g = 0; g < groups.length; g++) {
        var articles = groups[g];
        for (var i = 0; i < articles.length; i++) {
          var a = articles[i];
          var series = articleSeriesTitle(a.title);
          if (!series) continue;
          for (var c = 0; c < a.catLinks.length; c++) {
            var link = a.catLinks[c];
            if (!byLink[link]) byLink[link] = { link: link, catId: a.catIds && a.catIds.length ? a.catIds[0] : null, counts: {} };
            byLink[link].counts[series] = (byLink[link].counts[series] || 0) + 1;
          }
        }
      }
      var rows = [];
      for (key in byLink) {
        var c2 = byLink[key], best = null, t2;
        for (t2 in c2.counts) if (best === null || c2.counts[t2] > c2.counts[best]) best = t2;
        if (!best) continue;
        var range = null;
        rows.push({
          catId: c2.catId,
          title: best,
          range: '',
          firstNumber: null,
          lastNumber: null,
          ongoing: true,
          isMovie: false,
          year: null,
          season: null,
          seasonNumber: seasonNumberFromTitle(best),
          norm: normTitle(best),
          normBase: normTitle(baseTitle(best)),
          link: c2.link
        });
      }
      var expect = expectedWindow(ctx);
      var scored = [];
      for (var r = 0; r < rows.length; r++) {
        var s = scoreCategoryRow(ctx, rows[r], candidateNumbers(ctx, rows[r]), expect);
        if (s && s.titleSim >= 0.45) scored.push(s);
      }
      scored.sort(function (a, b) { return b.score - a.score; });
      log('search candidates: ' + scored.slice(0, 5).map(function (x) {
        return (x.row.catId || x.row.link) + ':' + x.row.title + ' ' + Math.round(x.score);
      }).join(' | '));
      return scored;
    });
  }

  /* ------------------------------------------------------------------ */
  /* episode archive pages                                              */
  /* ------------------------------------------------------------------ */

  function categoryPageUrl(row, page) {
    var base = row.link || (row.catId ? SITE + '/?cat=' + encodeURIComponent(row.catId) : null);
    if (!base) return null;
    if (!page || page <= 1) return base;
    var clean = String(base).replace(/\/page\/\d+\/?$/, '').replace(/\/&paged=\d+/, '').replace(/\/+$/, '');
    if (row.catId && clean.indexOf('?') >= 0) {
      // Query-form category URLs paginate with &paged=N. The /page/N form 404s on
      // them - verified against the site: https://anime1.me/?cat=874/page/2 -> 404
      // while https://anime1.me/?cat=874&paged=2 -> 200.
      return clean + '&paged=' + page;
    }
    return clean + '/page/' + page;
  }

  /** Highest archive page the pager advertises on this page, if any. */
  function lastPageNumber(html) {
    if (!html) return null;
    var highest = null;
    var re = /(?:\/page\/|&paged=|\?paged=)(\d{1,3})/g;
    var m;
    while ((m = re.exec(String(html))) !== null) {
      var n = parseInt(m[1], 10);
      if (n >= 2 && (highest === null || n > highest)) highest = n;
    }
    return highest;
  }

  function loadCategoryPage(row, page) {
    var url = categoryPageUrl(row, page);
    if (!url) return Promise.resolve(null);
    return httpGet(url).then(function (res) {
      if (!res.ok) {
        warn('archive page HTTP ' + res.status + ' for ' + url);
        // Pass the status through: a 404 is the category simply ending, which is
        // not a transport failure and must not be reported as one.
        return { failed: true, status: res.status, url: url };
      }
      return {
        url: url,
        finalUrl: res.url || url,
        html: res.body,
        episodes: parseArticles(res.body),
        older: olderPageUrl(res.body)
      };
    }).catch(function (e) {
      warn('archive page failed: ' + url + ' ' + (e && e.message));
      return null;
    });
  }

  function numbersOnPage(episodes) {
    var out = [];
    for (var i = 0; i < episodes.length; i++) {
      if (typeof episodes[i].number === 'number') out.push(episodes[i].number);
    }
    return out;
  }

  function pageFound(episodes, numbers) {
    var onPage = numbersOnPage(episodes);
    for (var i = 0; i < onPage.length; i++) {
      for (var j = 0; j < numbers.length; j++) if (onPage[i] === numbers[j]) return true;
    }
    return false;
  }

  function guessPage(episodes, numbers) {
    var nums = numbersOnPage(episodes);
    if (!nums.length || !numbers.length) return null;
    nums.sort(function (a, b) { return b - a; });
    // Every article counts towards the page size, including half episodes such as
    // [21.5] that carry no plain number; otherwise the guess overshoots.
    var pageSize = episodes.length || nums.length;
    var lowest = nums[nums.length - 1];
    var target = numbers[0];
    if (target >= lowest) return 1;
    return Math.ceil((lowest - target) / pageSize) + 1;
  }

  function collectEpisodes(ctx, row) {
    var maxPages = settingInt('maxPages', 3, 1, 8);
    var numbers = candidateNumbers(ctx, row);
    var collected = [], seen = {}, pagesLoaded = 0;

    function append(list) {
      for (var i = 0; i < list.length; i++) {
        var ep = list[i];
        var key = ep.postId || ep.link;
        if (key && seen[key]) continue;
        if (key) seen[key] = 1;
        collected.push(ep);
      }
    }

    function loadPage(page, canonical) {
      var target = { catId: row.catId, link: canonical || row.link || null };
      // Keyed by category + page, so a second discovery pass reuses the page even
      // when it arrives through a different URL form.
      var cacheKey = String(row.catId || row.link || '') + '#' + page;
      if (ctx.pageCache && ctx.pageCache[cacheKey]) {
        log('reusing archive page ' + page + ' from this call');
        return Promise.resolve(ctx.pageCache[cacheKey]);
      }
      return loadCategoryPage(target, page).then(function (res) {
        if (!res) return null;
        if (res.failed) return res;
        pagesLoaded++;
        if (!ctx.pageCache) ctx.pageCache = {};
        ctx.pageCache[cacheKey] = res;
        if (res.finalUrl) ctx.categoryUrl = String(res.finalUrl).replace(/\/page\/\d+\/?$/, '').replace(/\/+$/, '');
        append(res.episodes);
        res.pageNumber = page;
        return res;
      });
    }

    var noted = false;
    function done() {
      if (!noted && settingBool('diagnosticEntry', true)) {
        noted = true;
        var seen = numbersOnPage(collected);
        if (seen.length) {
          seen.sort(function (a, b) { return a - b; });
          note(ctx, 'archive: ' + collected.length + ' episode(s) seen, numbers ' +
            seen[0] + '-' + seen[seen.length - 1] + ' over ' + pagesLoaded + ' page(s)');
        }
      }
      return collected;
    }
    return loadPage(1, null).then(function (first) {
      if (!first) return done();
      if (first.failed) {
        note(ctx, 'category page 1 could not be loaded (HTTP ' + first.status + ')');
        return done();
      }
      if (pageFound(collected, numbers)) return done();
      // Visit the guessed page first when it is affordable, then fill in the rest:
      // a wrong guess must never end paging, which is what hid episode 1 of a
      // 23-episode series whose first page only listed episodes 13-23.
      var jump = guessPage(first.episodes, numbers);
      var plan = [];
      // The pager states how many pages exist; walking past the last one only buys
      // a 404 round trip.
      var lastPage = lastPageNumber(first.html);
      var limit = lastPage ? Math.min(maxPages, lastPage) : maxPages;
      if (jump && jump > 1 && jump <= limit) plan.push(jump);
      for (var page = 2; page <= limit; page++) {
        if (plan.indexOf(page) < 0) plan.push(page);
      }
      log('archive plan: pages ' + plan.join(',') + ' (jump=' + jump + ')');
      function step(i) {
        if (i >= plan.length) return done();
        if (pageFound(collected, numbers)) return done();
        if (outOfTime(ctx)) {
          note(ctx, 'paging stopped: out of time');
          return done();
        }
        var target = plan[i];
        // Follow the site's own "older posts" link when it is the next page.
        var link = (target === 2 && first.older) ? first.older : null;
        return loadPage(target, link || ctx.categoryUrl || null).then(function (res) {
          if (!res) {
            note(ctx, 'archive page ' + target + ' could not be loaded');
            return step(i + 1);
          }
          if (res.failed) {
            // A page past the end of the category is expected for short categories
            // and must not look like a broken connection in the report.
            if (res.status === 404 || res.status === 400) {
              note(ctx, 'category ends before page ' + target + ' (HTTP ' + res.status + ')');
              return done();
            }
            note(ctx, 'archive page ' + target + ' could not be loaded (HTTP ' + res.status + ')');
            return step(i + 1);
          }
          if (pageFound(collected, numbers)) return done();
          if (!res.episodes.length && !res.older) return done();
          return step(i + 1);
        });
      }
      return step(0);
    });
  }

  /* ------------------------------------------------------------------ */
  /* episode selection                                                  */
  /* ------------------------------------------------------------------ */

  function dateDelta(ep, expect) {
    var air = ep.date ? dayNumber(ep.date) : null;
    if (air === null || !expect || !expect.exact) return null;
    return air - expect.day;
  }

  function pickEpisode(ctx, row, episodes) {
    var numbers = candidateNumbers(ctx, row);
    var expect = expectedWindow(ctx);
    var scored = [];

    for (var i = 0; i < episodes.length; i++) {
      var ep = episodes[i];
      var score = 0, numberHit = false, hitRank = -1;
      for (var j = 0; j < numbers.length; j++) {
        if (ep.number === numbers[j]) {
          numberHit = true;
          hitRank = j;
          score += (j === 0 ? 100 : (j === 1 ? 80 : 60));
        }
      }
      var delta = dateDelta(ep, expect);
      // Closer dates must win ties: when the app counts episodes cumulatively and the
      // site restarts per season, several episodes can fall inside the tolerance
      // window (Re:Zero s1e46 -> 第二季 [21], one day out, beats [22], seven days out).
      if (numberHit && delta !== null) {
        if (delta < -1) score -= 70;
        else if (delta <= 21) score += 25 - Math.min(Math.abs(delta), 20) * 0.25;
        else if (delta <= AIRDATE_TOLERANCE_DAYS) score += 10 - Math.min(Math.abs(delta), 60) * 0.1;
        else score -= 60;
      } else if (!numberHit && delta !== null) {
        if (delta >= -1 && delta <= 10) score += 45 - Math.abs(delta);
        else if (delta >= -1 && delta <= AIRDATE_TOLERANCE_DAYS) score += 15 - Math.min(Math.abs(delta), 70) * 0.1;
        else score -= 30;
      }
      if (ep.apireq) score += 3;                       // playable without an extra request
      scored.push({ ep: ep, score: score, numberHit: numberHit, hitRank: hitRank, delta: delta });
    }

    scored.sort(function (a, b) { return b.score - a.score; });
    var best = scored.length ? scored[0] : null;
    if (!best) return null;

    var acceptable;
    if (best.numberHit) {
      acceptable = (best.delta === null) ||
        (best.delta >= -1 && best.delta <= AIRDATE_TOLERANCE_DAYS);
    } else {
      acceptable = (best.delta !== null && best.delta >= -1 && best.delta <= 10);
    }
    ctx.lastPick = 'best "' + (best.ep.title || '') + '" numberHit=' + best.numberHit +
      ' delta=' + best.delta + ' acceptable=' + acceptable;
    if (!acceptable && numbers.length) {
      // The request was for a number past everything this category has: the episode
      // simply has not been published yet, which is worth saying plainly.
      var newest = null, ni;
      for (ni = 0; ni < episodes.length; ni++) {
        if (typeof episodes[ni].number !== 'number') continue;
        if (newest === null || episodes[ni].number > newest.number) newest = episodes[ni];
      }
      if (newest && numbers[0] > newest.number) {
        ctx.unpublished = {
          wanted: numbers[0],
          newest: newest.number,
          title: newest.title || '',
          category: row.title
        };
      }
    }
    log('episode pick: "' + (best.ep.title || '') + '" score=' + best.score +
      ' numberHit=' + best.numberHit + ' delta=' + best.delta +
      ' candidates=' + numbers.join('/') + ' acceptable=' + acceptable);
    return acceptable ? best.ep : null;
  }

  /**
   * Cheap sanity gate: the newest post of a category must be within a plausible
   * window of the requested episode's air date, otherwise the category is a
   * different season (typical for long running franchises).
   */
  function categoryDatePlausible(ctx, episodes) {
    var expect = expectedWindow(ctx);
    if (!expect || !expect.exact || ctx.mediaType === 'movie') return true;
    var newest = null;
    for (var i = 0; i < episodes.length; i++) {
      var d = dayNumber(episodes[i].date);
      if (d === null) continue;
      if (newest === null || d > newest) newest = d;
    }
    if (newest === null) return true;
    var diff = Math.abs(newest - expect.day);
    var ok = diff <= CATEGORY_DATE_WINDOW_DAYS;
    if (!ok) log('category rejected: newest post ' + diff + ' days away from air date');
    return ok;
  }

  function pickMoviePost(ctx, episodes) {
    var best = null;
    var relDay = dayNumber(ctx.airDate);
    for (var i = 0; i < episodes.length; i++) {
      var ep = episodes[i];
      if (!ep.title) continue;
      var s = 0;
      for (var j = 0; j < ctx.titles.length; j++) {
        var sim = similarity(normTitle(ctx.titles[j].text), normTitle(articleSeriesTitle(ep.title) || ep.title));
        if (sim > s) s = sim;
      }
      var air = dayNumber(ep.date);
      if (air !== null && relDay !== null) {
        var delta = air - relDay;
        if (delta >= -2 && delta <= 90) s += 0.3;
        else if (Math.abs(delta) <= 500) s += 0.05;
      }
      if (s > (best ? best.score : -1)) best = { ep: ep, score: s };
    }
    if (best) log('movie pick: "' + best.ep.title + '" sim=' + best.score);
    return best && best.score >= 0.4 ? best.ep : null;
  }

  /* ------------------------------------------------------------------ */
  /* stream resolution                                                  */
  /* ------------------------------------------------------------------ */

  function ensureApireq(ep) {
    if (ep.apireq || !ep.link) return Promise.resolve(ep);
    return httpGet(ep.link).then(function (res) {
      if (res.ok) {
        var ap = firstMatch(res.body, /data-apireq="([^"]+)"/);
        if (ap) ep.apireq = ap;
      }
      return ep;
    }).catch(function () { return ep; });
  }

  function cookiesFromHeader(setCookie) {
    if (!setCookie) return '';
    var pairs = [], names = ['e', 'p', 'h'], i;
    for (i = 0; i < names.length; i++) {
      var re = new RegExp('(?:^|[,;]\\s*)' + names[i] + '=([^;,\\s]+)');
      var m = setCookie.match(re);
      if (m) pairs.push(names[i] + '=' + m[1]);
    }
    return pairs.join('; ');
  }

  function episodeLabel(ctx, ep) {
    var parts = [];
    parts.push(articleSeriesTitle(ep.title) || ep.title || 'Anime1');
    if (ep.number && !/\[\s*\d+\s*\]/.test(parts[0])) parts.push('[' + ep.number + ']');
    return parts.join(' ');
  }

  function resolveStreams(ctx, ep) {
    return ensureApireq(ep).then(function (episode) {
      if (!episode.apireq) {
        warn('no data-apireq found for ' + (episode.link || episode.title));
        return [];
      }
      var referer = episode.link || (SITE + '/?p=' + episode.postId);
      return httpPostForm(API_ENDPOINT, 'd=' + episode.apireq, {
        'User-Agent': UA,
        'Referer': referer,
        'Origin': SITE,
        'Accept': '*/*'
      }, {
        // Healthy answer: ~0.4 s. A dead pooled connection: no headers until the
        // cap, which is why this one gets a short cap and a parallel hedge.
        timeoutMs: API_TIMEOUT_MS,
        hedgeMs: API_HEDGE_MS
      }).then(function (res) {
        if (!res.ok) {
          warn('video API HTTP ' + res.status + ' for ' + referer);
          return [];
        }
        var data = null;
        try { data = JSON.parse(res.body); } catch (e) { data = null; }
        if (!data || !data.s || !data.s.length) {
          warn('video API returned no source: ' + String(res.body).slice(0, 160));
          return [];
        }
        var cookie = cookiesFromHeader(res.setCookie);
        if (!cookie) warn('no playback cookies in response headers - playback may 403');
        var streams = [];
        for (var i = 0; i < data.s.length; i++) {
          var src = data.s[i] || {};
          var url = src.src || src.url || src.file;
          if (!url) continue;
          if (url.indexOf('//') === 0) url = 'https:' + url;
          var type = String(src.type || '');
          var quality = src.q || src.quality || src.label || null;
          var headers = { 'User-Agent': UA, 'Referer': SITE + '/' };
          if (cookie) headers['Cookie'] = cookie;
          var suffix = type.indexOf('mpegurl') >= 0 ? ' (HLS)' : (type.indexOf('mp4') >= 0 ? ' (MP4)' : '');
          streams.push({
            name: 'Anime1',
            title: episodeLabel(ctx, episode) + suffix,
            url: url,
            quality: quality,
            headers: headers
          });
        }
        log('streams: ' + streams.length + ' source(s), cookies=' + (cookie ? 'yes' : 'no'));
        return streams.concat(timingEntry(ctx, streams));
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* entry point                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Discovery + candidate loop. Extracted so the entry point can run it twice:
   * once with the cheap sources, and once more with ani.zip titles if the first
   * pass found nothing (escalation instead of paying ani.zip on every lookup).
   */
  function discoverAndPick(ctx) {
    return (settingBool('useAnimeList', true) ? discoverFromAnimeList(ctx) : Promise.resolve([]))
      .then(function (scored) {
        if (scored && scored.length) return scored;
        if (challengeSeen) return [];
        if (!siteReachable && siteTimeouts > 0) {
          ctx.reason = 'no answer from any host: connections from this app never complete ' +
            '(Private DNS, VPN proxy mode, or another network)';
          warn('anime1.me never answered (' + siteTimeouts + ' request(s) timed out or failed). ' +
            'That is a transport problem rather than a title problem - check VPN/proxy settings ' +
            '(Nuvio bypasses system proxies for plugin requests) and retry');
          return [];
        }
        log('falling back to site search for category discovery');
        return discoverFromSearch(ctx);
      })
      .then(function (scored) {
        var maxCandidates = settingInt('maxCategories', 3, 1, 5);
        var picked = (scored || []).slice(0, maxCandidates);
        // What the report should say when nothing was found, most specific first.
        function missReason() {
          if (ctx.seasonGap) {
            return 'anime1.me has no season ' + ctx.seasonGap.wanted + ' of this show - it lists season ' +
              ctx.seasonGap.present.join('/') + ' (' + ctx.seasonGap.sample.join(' / ') + ')';
          }
          if (ctx.unpublished) {
            return 'episode ' + ctx.unpublished.wanted + ' is not published on anime1.me yet - the newest in "' +
              ctx.unpublished.category + '" is #' + ctx.unpublished.newest +
              (ctx.unpublished.title ? ' ("' + ctx.unpublished.title + '")' : '');
          }
          return null;
        }
        if (!picked.length) {
          // Only if nothing more specific was recorded earlier: a transport abort
          // reaches this stage too and must not be relabelled as a matching miss.
          if (!ctx.reason) {
            var earlyMiss = missReason();
            ctx.reason = reasonFor(earlyMiss || ('the site answered, but no category matched: ' +
              (ctx.titles.length ? ctx.titles[0].text : 'no title resolved')));
          }
          warn('no matching anime1.me category');
          return [];
        }

        var datesTriedWithDates = false;
        var tried = 0, dateRejections = 0;
        function tryCandidate(index) {
          if (index >= picked.length) {
            // Every miss so far was "this category's dates do not match": that is a
            // cheap, decisive rejection, so look a little further before giving up.
            // Long franchises (Re:Zero, Apothecary) are otherwise lost to the
            // maxCategories budget while wrong seasons sit at the top of the list.
            if (tried > 0 && dateRejections === tried && picked.length < maxCandidates + 3 &&
                scored.length > picked.length && !challengeSeen && !outOfTime(ctx)) {
              picked = picked.concat(scored.slice(picked.length, picked.length + 2));
              log('extending candidates to ' + picked.length + ': every miss was an air-date mismatch');
              return tryCandidate(index);
            }
            if (!ctx.reason) {
              var lateMiss = missReason();
              if (lateMiss) ctx.reason = reasonFor(lateMiss);
            }
            return Promise.resolve(null);
          }
          if (challengeSeen) {
            warn('stopping: anime1.me is challenging this network');
            note(ctx, 'stopped: challenge');
            return Promise.resolve(null);
          }
          if (outOfTime(ctx)) {
            warn('time budget spent (' + elapsed(ctx) + '), stopping before candidate ' + index);
            note(ctx, 'stopped: out of time after ' + elapsed(ctx));
            return Promise.resolve(null);
          }
          var row = picked[index].row;
          var catTag = 'cat ' + (row.catId || row.link) + ' (' + row.title + ' [' + row.range + ']): ';
          log('trying category ' + (row.catId || row.link) + ' "' + row.title + '" (score ' + Math.round(picked[index].score) + ')');
          return collectEpisodes(ctx, row).then(function (episodes) {
            if (!episodes.length) {
              note(ctx, catTag + 'no episode listing parsed');
              return tryCandidate(index + 1);
            }
            if (!categoryDatePlausible(ctx, episodes)) {
              tried++;
              dateRejections++;
              note(ctx, catTag + 'air date implausible (listed ' + (episodes[0] && episodes[0].date) + ')');
              return tryCandidate(index + 1);
            }
            tried++;
            var waitForDates = !datesTriedWithDates &&
              datesCouldDecide(ctx, episodes, candidateNumbers(ctx, row), picked.length,
                picked.length > 1 ? picked[0].score - picked[1].score : 99);
            var decided = waitForDates
              ? ctx.airDatePromise.then(function () { datesTriedWithDates = true; return episodes; })
              : Promise.resolve(episodes);
            return decided.then(function () {
            var ep = (ctx.mediaType === 'movie')
              ? pickMoviePost(ctx, episodes)
              : pickEpisode(ctx, row, episodes);
            if (!ep) {
              log('no confident episode match in category ' + (row.catId || row.link));
              note(ctx, catTag + (ctx.lastPick || 'no confident episode match'));
              return tryCandidate(index + 1);
            }
            return resolveStreams(ctx, ep).then(function (streams) {
              if (streams && streams.length) return streams;
              note(ctx, catTag + 'stream lookup returned nothing for "' + (ep.title || '') + '"');
              return tryCandidate(index + 1);
            });
            });
          });
        }

        note(ctx, 'looking for episode number(s) ' + candidateNumbers(ctx, picked[0].row).join(',') +
          ' for s' + ctx.season + 'e' + ctx.episode);
        return tryCandidate(0);
      });
  }

  function getStreams(tmdbId, mediaType, season, episode) {
    // Absolute wall-clock stamp at the very start of the invocation, paired with the
    // stamp taken in timingEntry(): the user times the app-side window with a
    // stopwatch/screenshot, and these two split it into "before the plugin was
    // invoked" vs "after the plugin returned". Guarded (see absStamp).
    var t0 = absStamp();
    var parsed = parseMediaId(tmdbId, season, episode);
    var ctx = {
      rawId: tmdbId,
      idKind: parsed.kind,
      idValue: parsed.value,
      tmdbId: parsed.kind === 'tmdb' ? String(parsed.value) : null,
      mediaType: mediaType === 'movie' ? 'movie' : 'tv',
      season: parsed.season == null ? null : parsed.season,
      episode: parsed.episode == null ? null : parsed.episode,
      titles: [],
      seasons: null,
      aniZipFetched: false
    };
    ctx.t0 = t0;
    if (ctx.mediaType === 'tv' && ctx.season == null) ctx.season = 1;
    ctx.seasonNumber = ctx.season == null ? 1 : parseInt(ctx.season, 10);
    if (isNaN(ctx.seasonNumber)) ctx.seasonNumber = 1;
    ctx.startTime = now();
    callStart = ctx.startTime;
    challengeSeen = false;
    requestCount = 0;
    requestTimes = [];
    siteReachable = false;
    siteTimeouts = 0;
    log('request: id=' + tmdbId + ' (' + ctx.idKind + ') type=' + ctx.mediaType + ' s=' + ctx.season + ' e=' + ctx.episode);
    // Diagnostic (off by default): answer with a synthetic entry before touching
    // the network, so the app-side cost of "provider returned" -> "card on screen"
    // can be measured with zero provider work. If a lookup is still slow with this
    // on, the wait is entirely in the app, not in this provider.
    if (settingBool('instantProbe', false)) {
      log('instant probe: answering without any request');
      return Promise.resolve([{
        name: 'Anime1 instant probe (not a video)',
        title: 'synthetic entry: this lookup made no request at all, so any delay you see is app-side',
        url: SITE + '/instant-probe.mp4',
        quality: 'diagnostic',
        headers: {}
      }]);
    }
    if (settingBool('useAnimeList', true)) ctx.animeListPromise = prefetchAnimeList();

    return buildMetadata(ctx)
      .then(function () {
        if (!ctx.titles.length) {
          // An explanation, not an exception: the app turns exceptions into an empty
          // list, and this is a user-fixable situation worth naming.
          ctx.reason = reasonFor('no title could be resolved for id ' + ctx.rawId +
            ' - the TMDB lookup and ani.zip both came back empty (set a title override in the plugin settings)');
          warn(ctx.reason);
          return [];
        }
        var hasChinese = false;
        for (var i = 0; i < ctx.titles.length && !hasChinese; i++) {
          if (/[\u3400-\u9fff]/.test(ctx.titles[i].text)) hasChinese = true;
        }
        if (!hasChinese) {
          warn('only non-Chinese titles available; anime1.me search does not match them, ' +
            'results may be empty (set a TMDB API key or title override)');
        }
        return discoverAndPick(ctx);
      })
      .then(function (streams) {
        if (streams && streams.length) return streams;
        if (challengeSeen || !siteReachable || outOfTime(ctx)) return streams || [];
        if ((now() - ctx.startTime) > (DEADLINE_MS / 2)) {
          warn('no streams and more than half the budget is gone - skipping the ani.zip retry');
          return streams || [];
        }
        return ensureAniZip(ctx, 'first pass found nothing').then(function (fetched) {
          if (!fetched) return streams || [];
          log('retrying discovery with ani.zip titles');
          return discoverAndPick(ctx);
        });
      })
      .then(function (streams) {
        if (!streams || !streams.length) {
          var withProbes = challengeSeen || (!siteReachable && siteTimeouts > 0);
          if (!ctx.reason) {
            ctx.reason = challengeSeen
              ? 'anime1.me answered a Cloudflare challenge on every request (retry later, or without VPN/proxy)'
              : 'nothing matched among the tried categories - anime1.me may list this show under a different ' +
                'season or story-arc name, or not host it at all';
          }
          if (settingBool('diagnosticEntry', true)) {
            log('done: ' + requestCount + ' request(s), ' + elapsed(ctx));
            return failureEntry(ctx, null, withProbes);
          }
        }
        log('done: ' + requestCount + ' request(s), ' + elapsed(ctx));
        return streams || [];
      })
      .catch(function (err) {
        var message = (err && err.message ? err.message : String(err));
        warn('failed: ' + message);
        // The app wrapper reports an exception as an empty list, which is invisible.
        if (settingBool('diagnosticEntry', true)) {
          return failureEntry(ctx, 'the provider hit an error: ' + message, false);
        }
        return [];
      });
  }

  function onSettings() {
    return [
      { type: 'header', label: 'Anime1.me' },
      {
        type: 'text',
        key: 'titleOverride',
        label: 'Title override (optional)',
        placeholder: 'e.g. 藥師少女的獨語 第三季',
        description: 'Force the exact anime1.me series title when automatic matching picks the wrong show.'
      },
      {
        type: 'text',
        key: 'tmdbApiKey',
        label: 'TMDB API key (optional)',
        placeholder: 'leave empty to use the app key',
        description: 'Only needed when the app does not inject a TMDB key. Used for Chinese titles and air dates.'
      },
      {
        type: 'select',
        key: 'maxPages',
        label: 'Archive pages to scan',
        options: [
          { label: '1 (fastest)', value: '1' },
          { label: '3 (default)', value: '3' },
          { label: '5', value: '5' },
          { label: '8 (deep)', value: '8' }
        ],
        defaultValue: '3'
      },
      {
        type: 'select',
        key: 'maxCategories',
        label: 'Categories to try',
        options: [
          { label: '1', value: '1' },
          { label: '2', value: '2' },
          { label: '3 (default)', value: '3' },
          { label: '4', value: '4' }
        ],
        defaultValue: '3'
      },
      {
        type: 'toggle',
        key: 'useAnimeList',
        label: 'Use the site index (animelist.json)',
        description: 'Faster and more accurate season matching. Turn off to fall back to the site search only.',
        defaultValue: true
      },
      {
        type: 'select',
        key: 'useAniZip',
        label: 'ani.zip metadata (extra titles + air dates)',
        options: [
          { label: 'Only when needed (fastest)', value: 'auto' },
          { label: 'Always (slow: up to 1.8 MB per lookup)', value: 'always' },
          { label: 'Never (TMDB titles only)', value: 'never' }
        ],
        defaultValue: 'auto'
      },
      {
        type: 'toggle',
        key: 'showTiming',
        label: 'Show a timing entry after each lookup',
        description: 'Adds one non-video entry naming the phases and their seconds, so plugin time can be told apart from app overhead.',
        defaultValue: false
      },
      {
        type: 'toggle',
        key: 'instantProbe',
        label: 'Instant probe (diagnostics: answer without any request)',
        description: 'Returns one synthetic entry before any network call. Use it to measure app-side latency: if a lookup is still slow with this on, the wait is in the app, not in this provider.',
        defaultValue: false
      },
      {
        type: 'toggle',
        key: 'diagnosticEntry',
        label: 'Show a diagnostic entry when the site cannot be reached',
        description: 'Adds one clearly-labelled non-video entry to the stream list explaining what failed, instead of showing nothing.',
        defaultValue: true
      }
    ];
  }

  module.exports = { getStreams: getStreams, onSettings: onSettings };
  if (typeof globalThis !== 'undefined') {
    globalThis.getStreams = getStreams;
    globalThis.onSettings = onSettings;
  }
})();
