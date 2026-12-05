const PROVIDER = "CTGMovies";
const TMDB_API = "https://api.themoviedb.org/3";
const CTG_SITE = "https://ctgmovies.com";
const CTG_API = `${CTG_SITE}/api/v1`;

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const API_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "application/json",
    "Referer": `${CTG_SITE}/`,
    "Origin": CTG_SITE,
};

const STREAM_HEADERS = {
    "User-Agent": USER_AGENT,
    "Referer": `${CTG_SITE}/`,
};

const QUALITY_RANK = { "2160p": 5, "1440p": 4, "1080p": 3, "720p": 2, "480p": 1, "hd": 0 };
const MAX_RANK = 5;

// ---------------------------------------------------------------------------
// Runtime-safe helpers (Hermes / QuickJS may lack setTimeout or AbortSignal)
// ---------------------------------------------------------------------------

function sleep(ms) {
    if (typeof setTimeout === "function") {
        return new Promise(r => setTimeout(r, ms));
    }
    return Promise.resolve();
}

function createTimeoutSignal(ms) {
    if (typeof AbortController !== "undefined" && typeof setTimeout === "function") {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try { controller.abort(); } catch {}
        }, ms);
        return {
            signal: controller.signal,
            cleanup: () => {
                if (typeof clearTimeout === "function") {
                    try { clearTimeout(timer); } catch {}
                }
            },
        };
    }
    return { signal: undefined, cleanup: () => {} };
}

async function httpGetJson(url, headers, retries = 1, timeoutMs = 8000) {
    for (let i = 0; i <= retries; i++) {
        const { signal, cleanup } = createTimeoutSignal(timeoutMs);
        try {
            const res = await fetch(url, { headers, signal });
            cleanup();
            if (res.ok) return await res.json();
            // Only retry on server errors
            if (res.status < 500) return null;
        } catch {
            cleanup();
        }
        if (i < retries) await sleep(300);
    }
    return null;
}

const tmdbCache = new Map();
const detailCache = new Map();
const streamCache = new Map();

function cacheSet(map, key, val, max = 100) {
    if (map.size >= max) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, val);
}

// ---------------------------------------------------------------------------
// TMDB metadata
// ---------------------------------------------------------------------------

function getTmdbApiKey() {
    if (typeof TMDB_API_KEY !== "undefined" && TMDB_API_KEY) return TMDB_API_KEY;
    if (typeof globalThis !== "undefined" && globalThis.TMDB_API_KEY) return globalThis.TMDB_API_KEY;
    return "01926d2187b6a5d861eefc750e9df3e3";
}

async function getTmdbMeta(rawId, normType) {
    const cacheKey = `${normType}:${rawId}`;
    if (tmdbCache.has(cacheKey)) return tmdbCache.get(cacheKey);

    const apiKey = getTmdbApiKey();
    const headers = { "Accept": "application/json" };
    let tmdbId = rawId;
    let type = normType;

    // IMDb ID (e.g. "tt1375666") -> TMDB ID
    if (/^tt\d+$/i.test(rawId)) {
        const found = await httpGetJson(`${TMDB_API}/find/${rawId}?api_key=${apiKey}&external_source=imdb_id`, headers);
        const hit = (type === "tv" ? found?.tv_results?.[0] : found?.movie_results?.[0]) ||
            found?.tv_results?.[0] || found?.movie_results?.[0];
        if (!hit?.id) return null;
        tmdbId = String(hit.id);
        type = hit.first_air_date != null || hit.name != null ? "tv" : "movie";
    }

    const data = await httpGetJson(`${TMDB_API}/${type}/${tmdbId}?api_key=${apiKey}`, headers);
    if (!data) return null;

    const date = data.release_date || data.first_air_date || "";
    const meta = {
        tmdbId: Number(tmdbId),
        type,
        title: data.title || data.name || "",
        origTitle: data.original_title || data.original_name || "",
        year: date ? parseInt(date.slice(0, 4), 10) : null,
    };
    cacheSet(tmdbCache, cacheKey, meta);
    return meta;
}

// ---------------------------------------------------------------------------
// Title helpers
// ---------------------------------------------------------------------------

function normalizeTitle(str) {
    let s = String(str || "");
    if (typeof s.normalize === "function") s = s.normalize("NFD");
    return s
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .replace(/^(?:the|a|an) /, "")
        .trim();
}

function yearOf(dateStr) {
    const m = String(dateStr || "").match(/\b(19|20)\d{2}\b/);
    return m ? parseInt(m[0], 10) : null;
}

function itemTitle(item) {
    return item.title || item.name || item.english_title || "";
}

function itemYear(item) {
    if (typeof item.year === "number") return item.year;
    return yearOf(item.release_date) || yearOf(item.first_air_date);
}

// The /movies search also returns TV shows, so detect them by shape
function isTvShaped(item) {
    return item.first_air_date != null || item.number_of_seasons != null || (!item.title && !!item.name);
}

function buildQueries(meta) {
    const queries = [];
    const add = q => {
        const t = String(q || "").trim();
        if (t && !queries.includes(t)) queries.push(t);
    };
    add(meta.title);
    add(meta.origTitle);
    // Drop the subtitle ("Spider-Man: Across the Spider-Verse" -> "Spider-Man")
    for (const t of [meta.title, meta.origTitle]) {
        const head = String(t || "").split(/\s*[:—–]\s*|\s+-\s+/)[0];
        if (head && head.length >= 3) add(head);
    }
    return queries;
}

// ---------------------------------------------------------------------------
// CTGMovies API
// ---------------------------------------------------------------------------

function listFromResponse(json, key) {
    if (Array.isArray(json)) return json;
    if (json && typeof json === "object") {
        return json[key] || json.results || json.data || [];
    }
    return [];
}

async function ctgSearch(endpoint, query) {
    const json = await httpGetJson(`${CTG_API}/${endpoint}?search=${encodeURIComponent(query)}`, API_HEADERS);
    return listFromResponse(json, endpoint).filter(x => x && (x.id || x._id));
}

async function ctgDetail(endpoint, id) {
    const key = `${endpoint}:${id}`;
    if (detailCache.has(key)) return detailCache.get(key);
    const json = await httpGetJson(`${CTG_API}/${endpoint}/${encodeURIComponent(id)}`, API_HEADERS);
    if (json) cacheSet(detailCache, key, json, 50);
    return json;
}

function titleMatches(item, meta) {
    const t = normalizeTitle(itemTitle(item));
    if (!t) return false;
    const wanted = [meta.title, meta.origTitle].map(normalizeTitle).filter(Boolean);
    return wanted.includes(t);
}

function yearClose(a, b) {
    return !a || !b || Math.abs(a - b) <= 1;
}

async function findMovie(meta) {
    for (const query of buildQueries(meta)) {
        const results = (await ctgSearch("movies", query)).filter(x => !isTvShaped(x));

        // Exact TMDB ID match (year check guards against movie/TV ID collisions)
        let hit = results.find(x => Number(x.tmdb_id) === meta.tmdbId && yearClose(itemYear(x), meta.year));
        // Fallback for entries missing tmdb_id: exact title + year
        if (!hit) hit = results.find(x => !x.tmdb_id && titleMatches(x, meta) && itemYear(x) === meta.year);
        if (hit) return ctgDetail("movies", hit.id || hit._id);
    }
    return null;
}

async function findSeries(meta) {
    for (const query of buildQueries(meta)) {
        const [tv, anime] = await Promise.all([
            ctgSearch("tv", query).catch(() => []),
            ctgSearch("anime", query).catch(() => []),
        ]);
        const candidates = [
            ...tv.map(item => ({ endpoint: "tv", item })),
            ...anime.map(item => ({ endpoint: "anime", item })),
        ];

        // Direct hit when the search result already carries the TMDB ID
        const direct = candidates.find(c => Number(c.item.tmdb_id) === meta.tmdbId);
        if (direct) return ctgDetail(direct.endpoint, direct.item.id || direct.item._id);

        // /tv search omits tmdb_id: open title-matching candidates and confirm on the detail
        const likely = candidates
            .filter(c => !c.item.tmdb_id && titleMatches(c.item, meta) && yearClose(itemYear(c.item), meta.year))
            .slice(0, 3);
        for (const c of likely) {
            const detail = await ctgDetail(c.endpoint, c.item.id || c.item._id);
            if (!detail) continue;
            if (detail.tmdb_id == null || Number(detail.tmdb_id) === meta.tmdbId) return detail;
        }
    }
    return null;
}

function episodeLinks(detail, season, episode) {
    const episodes = Array.isArray(detail?.episodes) ? detail.episodes : [];
    const num = (v) => (v == null || v === "" ? null : parseInt(v, 10));

    let matches = episodes.filter(ep => (num(ep.season_number) ?? 1) === season && num(ep.episode_number) === episode);

    // Anime is often numbered absolutely (TMDB "S1E900" vs a site split into seasons).
    // Only for anime, so a missing S2E3 of a normal show never resolves to S1E3.
    if (matches.length === 0 && detail.is_anime === true) {
        matches = episodes.filter(ep => num(ep.absolute_number) === episode);
    }

    const links = [];
    for (const ep of matches) {
        for (const link of ep.links || []) links.push(link);
    }
    // Some series attach links at the top level with season/episode numbers
    for (const link of detail?.links || []) {
        if (num(link.season_number) === season && num(link.episode_number) === episode) links.push(link);
    }
    return links;
}

// ---------------------------------------------------------------------------
// Stream formatting
// ---------------------------------------------------------------------------

function safeDecode(str) {
    try { return decodeURIComponent(str); } catch { return str; }
}

function resolveUrl(url) {
    if (!url) return "";
    if (url.startsWith("//")) return "https:" + url;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("/")) return CTG_SITE + url;
    return `${CTG_SITE}/${url}`;
}

function parseQuality(str) {
    const s = (str || "").toLowerCase();
    if (s.includes("2160p") || /\b4k\b/.test(s) || s.includes("uhd")) return "2160p";
    if (s.includes("1440p")) return "1440p";
    if (s.includes("1080p")) return "1080p";
    if (s.includes("720p")) return "720p";
    if (s.includes("480p")) return "480p";
    return "hd";
}

function parseSource(str) {
    const s = (str || "").toLowerCase();
    if (/blu-?ray|bdrip|brrip/.test(s)) return "Blu-ray";
    if (/web-?rip|hdrip/.test(s)) return "WEB-Rip";
    if (/hdtv/.test(s)) return "HDTV";
    if (/web-?dl/.test(s)) return "WEB-DL";
    return "";
}

function parseLanguages(link, text) {
    const raw = `${link.language || ""} ${(link.audio_tracks || []).map(a => a.label || a.language).join(" ")} ${text}`;
    const langs = [];
    if (/\b(?:english|eng)\b/i.test(raw)) langs.push("English");
    if (/\b(?:hindi|hin)\b/i.test(raw)) langs.push("Hindi");
    if (/\b(?:bangla|bengali|ben)\b/i.test(raw)) langs.push("Bangla");
    if (/\b(?:japanese|jpn|jap)\b/i.test(raw)) langs.push("Japanese");
    if (/\b(?:korean|kor)\b/i.test(raw)) langs.push("Korean");
    if (/\b(?:tamil|tam)\b/i.test(raw)) langs.push("Tamil");
    if (/\b(?:telugu|tel)\b/i.test(raw)) langs.push("Telugu");
    return langs;
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    const gb = bytes / (1024 * 1024 * 1024);
    if (gb >= 1) return gb.toFixed(2) + " GB";
    return (bytes / (1024 * 1024)).toFixed(0) + " MB";
}

function getSortTag(rank) {
    const inv = Math.max(0, MAX_RANK - rank);
    let bin = inv.toString(2);
    while (bin.length < 20) bin = "0" + bin;
    return bin.split("").map(b => b === "1" ? "﻿" : "​").join("");
}

function buildSubtitles(link) {
    const subs = [];
    const seen = new Set();
    for (const key of ["subtitle_tracks", "subtitles", "captions"]) {
        const list = link[key];
        if (!Array.isArray(list)) continue;
        for (const t of list) {
            const url = resolveUrl(t && (t.url || t.file || t.src));
            if (!url || seen.has(url)) continue;
            seen.add(url);
            subs.push({ url, lang: t.label || t.language || "Subtitle" });
        }
    }
    return subs;
}

function makeStream(link, displayTitle) {
    const url = resolveUrl(link.url || link.file || link.src || link.hls_url);
    if (!url) return null;

    const filename = safeDecode(url.split("?")[0].split("/").pop() || "");
    const text = `${link.quality || ""} ${filename}`;
    const lower = text.toLowerCase();

    let quality = parseQuality(link.quality);
    if (quality === "hd") quality = parseQuality(filename);
    const source = parseSource(text);
    const codec = /x265|hevc|h\.?265/.test(lower) ? "HEVC" : "";
    const hdr = /\bhdr10\+?|\bhdr\b/.test(lower) ? "HDR" : "";
    const tenBit = /\b10bit\b/.test(lower) ? "10Bit" : "";

    const qualityLabel = quality.toUpperCase();
    const topLine = [qualityLabel, source, codec, hdr, tenBit].filter(Boolean).join(" • ");

    const langs = parseLanguages(link, filename);
    const audioLine = langs.length > 1 ? `Multi Audio • ${langs.join(" + ")}` : (langs[0] || "Original Audio");
    const sizeLine = formatBytes(link.size_bytes);

    const rank = QUALITY_RANK[quality] ?? 0;

    // Mirror dhakaflix.js: Nuvio TV needs `quality`, Mobile/PC duplicates it
    const isMobileOrPC = typeof __plugin_sleep !== "undefined" || typeof __crypto_md5 !== "undefined";

    const stream = {
        name: getSortTag(rank) + topLine,
        title: displayTitle,
        size: [displayTitle, audioLine, sizeLine].filter(Boolean).join("\n"),
        url,
        headers: STREAM_HEADERS,
        _rank: rank,
        _size: link.size_bytes || 0,
    };
    const subtitles = buildSubtitles(link);
    if (subtitles.length) stream.subtitles = subtitles;
    if (!isMobileOrPC) stream.quality = qualityLabel;
    return stream;
}

function buildStreams(links, displayTitle) {
    const seen = new Set();
    const streams = [];
    for (const link of links) {
        if (!link || link.broken === true) continue;
        const stream = makeStream(link, displayTitle);
        if (!stream || seen.has(stream.url)) continue;
        seen.add(stream.url);
        streams.push(stream);
    }
    streams.sort((a, b) => (b._rank - a._rank) || (b._size - a._size));
    for (const s of streams) {
        delete s._rank;
        delete s._size;
    }
    return streams;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function getStreams(tmdbIdOrOpts, mediaTypeArg, seasonArg, episodeArg) {
    try {
        let tmdbId = tmdbIdOrOpts;
        let mediaType = mediaTypeArg;
        let season = seasonArg;
        let episode = episodeArg;

        if (tmdbIdOrOpts && typeof tmdbIdOrOpts === "object") {
            tmdbId = tmdbIdOrOpts.tmdbId || tmdbIdOrOpts.id;
            mediaType = tmdbIdOrOpts.mediaType || tmdbIdOrOpts.type;
            season = tmdbIdOrOpts.season;
            episode = tmdbIdOrOpts.episode;
        }

        const normType = (mediaType === "series" || mediaType === "tv" || (mediaType === "anime" && season != null)) ? "tv" : "movie";
        let rawId = String(tmdbId || "").trim().replace(/^(?:series|movie|tv|anime):/i, "").replace(/^tmdb:/i, "");
        let reqSeason = season != null ? parseInt(season, 10) : null;
        let reqEpisode = episode != null ? parseInt(episode, 10) : null;

        if (rawId.includes(":")) {
            const parts = rawId.split(":");
            rawId = parts[0];
            if (reqSeason == null && parts[1]) reqSeason = parseInt(parts[1], 10);
            if (reqEpisode == null && parts[2]) reqEpisode = parseInt(parts[2], 10);
        }
        if (!rawId) return [];
        if (normType === "tv" && (reqSeason == null || reqEpisode == null)) return [];

        const cacheKey = `${normType}:${rawId}:${reqSeason ?? 0}:${reqEpisode ?? 0}`;
        if (streamCache.has(cacheKey)) return streamCache.get(cacheKey);

        const meta = await getTmdbMeta(rawId, normType);
        if (!meta || !meta.title) return [];

        let streams = [];
        if (meta.type === "tv") {
            const detail = await findSeries(meta);
            if (detail) {
                const pad = n => String(n).padStart(2, "0");
                const label = `${meta.title} • S${pad(reqSeason)}E${pad(reqEpisode)}`;
                streams = buildStreams(episodeLinks(detail, reqSeason, reqEpisode), label);
            }
        } else {
            const detail = await findMovie(meta);
            if (detail) {
                const label = meta.year ? `${meta.title} • ${meta.year}` : meta.title;
                streams = buildStreams(detail.links || [], label);
            }
        }

        cacheSet(streamCache, cacheKey, streams);
        return streams;
    } catch {
        return [];
    }
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        getStreams,
        normalizeTitle,
        isTvShaped,
        buildQueries,
        episodeLinks,
        parseQuality,
        parseSource,
        parseLanguages,
        PROVIDER,
    };
}
if (typeof globalThis !== "undefined") {
    globalThis.getStreams = getStreams;
}
if (typeof global !== "undefined") {
    global.getStreams = getStreams;
}
