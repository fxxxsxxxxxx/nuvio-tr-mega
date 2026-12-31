const cheerio = require('cheerio');
const pageSize = 24;
const browser = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';
const requestHeaders = { 'User-Agent': browser };

function webUrl(raw, base) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw, base);
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function siteUrl(raw, base, pattern) {
  const url = webUrl(raw, base);
  if (!url || url.origin !== new URL(base).origin || !pattern.test(url.pathname)) return null;
  url.hash = '';
  return url;
}

async function request(url, allowMissing = false, headers = requestHeaders) {
  const response = await fetch(String(url), { headers });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  return response;
}

async function documentAt(url, options = {}) {
  const response = await request(url, options.allowMissing, options.headers);
  return response && cheerio.load(await response.text(), options.xml ? { xmlMode: true } : undefined);
}

function image(node, base) {
  return webUrl(node.attr('data-original') || node.attr('data-src') || node.attr('src'), base)?.href;
}

function openGraph($, name) {
  return $(`meta[property="og:${name}"]`).first().attr('content');
}

function clean(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function textMatches(title, query) {
  const normalize = (value) => clean(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return normalize(query).split(' ').every((word) => normalize(title).includes(word));
}

function unique(items, field = 'id') {
  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item[field])) return false;
    seen.add(item[field]);
    return true;
  });
}

function paginate(items, page) {
  return items.slice((page - 1) * pageSize, page * pageSize);
}

function series(id, name, poster) {
  return { id, name: clean(name), poster };
}

function chapter(id, title, episode) {
  return { id, title: clean(title), episode };
}

function issueNumber(title) {
  const number = /\bIssue\s*#?\s*(-?\d+(?:\.\d+)?)(?:\s|$)/i.exec(title);
  return number ? Number(number[1]) : undefined;
}

function pagesFrom(urls, referer) {
  return unique(urls.filter(Boolean).map((url) => ({
    url,
    headers: { ...requestHeaders, Referer: referer },
  })), 'url');
}

function stripSource({ base, path, archive, read, searchMatches = true }) {
  const stripUrl = (raw) => siteUrl(raw, base, path);
  return {
    async catalog({ page, search, catalogId }) {
      const items = await archive({ search, catalogId });
      const matches = search && searchMatches ? items.filter((item) => textMatches(item.name, search)) : items;
      return paginate(unique(matches), page);
    },
    async meta(id) {
      const url = stripUrl(id);
      if (!url) return null;
      const strip = await read(url);
      if (!strip.images.length) return null;
      return {
        ...series(id, strip.title, strip.images[0]),
        description: strip.description,
        videos: [chapter(id, strip.title)],
      };
    },
    async pages(id) {
      const url = stripUrl(id);
      return url ? pagesFrom((await read(url)).images, url.href) : [];
    },
  };
}

function htmlStrips({ base, archive, path, anchors, title, images, cover, order, readTitle, listUrl }) {
  return stripSource({
    base,
    path,
    async archive({ catalogId, search }) {
      const address = listUrl?.({ catalogId, search }) || archive;
      const $ = await documentAt(address);
      const items = $(anchors).toArray().flatMap((node) => {
        const anchor = $(node);
        const url = siteUrl(anchor.attr('href'), base, path);
        const name = clean(title(anchor, url));
        return url && name ? [series(url.href, name, cover?.(anchor, url))] : [];
      });
      return order ? order(items) : items;
    },
    async read(url) {
      const $ = await documentAt(url, { allowMissing: true });
      if (!$) return { images: [] };
      return {
        title: clean(readTitle?.($, url) || openGraph($, 'title') || $('h1').first().text() || $('title').text()),
        description: openGraph($, 'description'),
        images: images($, url),
      };
    },
  });
}

const xkcd = 'https://xkcd.com';
const loadingArtist = 'https://loadingartist.com';
const oatmeal = 'https://theoatmeal.com';
const explosm = 'https://explosm.net';
const smbc = 'https://www.smbc-comics.com';

const sources = {
  xkcd: stripSource({
    base: xkcd,
    path: /^\/\d+\/$/,
    async archive() {
      const $ = await documentAt(xkcd + '/archive/');
      return $('#middleContainer a[href^="/"]').toArray().map((node) =>
        series(new URL($(node).attr('href'), xkcd).href, $(node).text()));
    },
    async read(url) {
      const response = await request(url.href + 'info.0.json', true);
      if (!response) return { images: [] };
      const strip = await response.json();
      return { title: strip.title, description: strip.alt, images: [webUrl(strip.img, xkcd)?.href].filter(Boolean) };
    },
  }),
  loadingartist: htmlStrips({
    base: loadingArtist,
    archive: loadingArtist + '/comic/',
    path: /^\/comic\/[\w-]+\/$/,
    anchors: 'a.comic-thumb[href]',
    title: (a) => a.find('img').attr('alt'),
    cover: (a) => image(a.find('img'), loadingArtist),
    images: ($, url) => $('.main-image-container picture img').toArray().map((node) => image($(node), url)).filter(Boolean),
  }),
  oatmeal: htmlStrips({
    base: oatmeal,
    archive: oatmeal + '/comics',
    path: /^\/comics\/[\w-]+$/,
    anchors: '.comics_list a[href^="/comics/"]:has(img)',
    title: (a, url) => a.find('img').attr('alt') || url?.pathname.split('/').pop().replace(/_/g, ' '),
    cover: (a) => image(a.find('img'), oatmeal),
    listUrl: ({ catalogId }) => catalogId === 'popular' ? oatmeal + '/tag/popular' : null,
    readTitle: ($) => $('title').text().replace(/ - The Oatmeal$/, ''),
    images: ($, url) => $('#comic img[src*="/comics/"]').toArray().map((node) => image($(node), url)).filter(Boolean),
  }),
  explosm: htmlStrips({
    base: explosm,
    archive: explosm + '/comics',
    path: /^\/comics\/[\w-]+$/,
    anchors: '[class*="ComicArchive__ComicTitle"] a[href^="/comics/"]',
    title: (_a, url) => url?.pathname.split('/').pop().replace(/-/g, ' '),
    order: (items) => items.reverse(),
    readTitle: ($, url) => url.pathname.split('/').pop().replace(/-/g, ' '),
    images: ($, url) => $('[class*="MainComic__ComicImage"] img[src^="https://static.explosm.net/"]').toArray()
      .map((node) => image($(node), url)).filter(Boolean),
  }),
  smbc: stripSource({
    base: smbc,
    path: /^\/comic\/[\w-]+$/,
    searchMatches: false,
    async archive({ search }) {
      if (search) {
        const $ = await documentAt(smbc + '/comic/search/' + encodeURIComponent(search));
        return $('.cc-searchbox a[href]').toArray().flatMap((node) => {
          const a = $(node);
          const url = siteUrl(a.attr('href'), smbc, /^\/comic\/[\w-]+$/);
          const title = clean(a.find('.cc-searchcomicname').text());
          return url && title ? [series(url.href, title, image(a.find('img'), smbc))] : [];
        });
      }
      return feedItems(smbc + '/comic/rss', smbc, /^\/comic\/[\w-]+$/);
    },
    async read(url) {
      const $ = await documentAt(url);
      return {
        title: $('title').text().replace(/^Saturday Morning Breakfast Cereal\s*-\s*/, ''),
        images: [image($('#cc-comic'), url)].filter(Boolean),
      };
    },
  }),
};

const xoxo = 'https://xoxocomic.com';
const comicHub = 'https://comichubfree.com';
const oceComic = 'https://ocecomic.com';
const readComics = 'https://readcomicsonline.lol';
const comicFury = 'https://comicfury.com';
const kingdom = 'https://comicskingdom.com';
const tapas = 'https://tapas.io';
const tapasHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
};
const duck = 'https://www.theduckwebcomics.com';
const internetArchive = 'https://archive.org';
const archiveItemPath = /^\/details\/[\w.-]+$/;

const seriesPath = /^\/comic\/[\w-]+\/?$/;
const issuePath = /^\/comic\/[\w-]+\/[\w.-]+\/?$/;

sources.xoxocomics = {
  async catalog({ page, search, catalogId }) {
    const path = search ? '/search-comic' : catalogId === 'latest' ? '/comic-update' : '/hot-comic';
    const url = new URL(path, xoxo);
    url.searchParams.set('page', page);
    if (search) url.searchParams.set('keyword', search);
    const $ = await documentAt(url, { allowMissing: true });
    if (!$ || (page > 1 && clean($('.pagination .active').first().text()) !== String(page))) return [];
    return unique($('h3 a.jtip').toArray().flatMap((node) => {
      const anchor = $(node);
      const link = siteUrl(anchor.attr('href'), xoxo, seriesPath);
      const cover = anchor.closest('figure, li.row').find('img').first();
      return link ? [series(link.href, anchor.text(), image(cover, xoxo))] : [];
    }));
  },
  async meta(id) {
    const url = siteUrl(id, xoxo, seriesPath);
    if (!url) return null;
    const chapters = [];
    const visited = new Set();
    let next = url;
    let meta;
    while (next && !visited.has(next.href)) {
      visited.add(next.href);
      const $ = await documentAt(next);
      meta ??= {
        ...series(id, $('.title-detail').first().text().replace(/\s+Comic\s*$/, ''), openGraph($, 'image')),
        description: openGraph($, 'description'),
      };
      for (const node of $('.list-chapter .chapter a[href]').toArray()) {
        const anchor = $(node);
        const issue = siteUrl(anchor.attr('href'), xoxo, issuePath);
        if (!issue || !issue.pathname.startsWith(url.pathname.replace(/\/$/, '') + '/')) continue;
        chapters.push(chapter(issue.href, anchor.text(), issueNumber(anchor.text())));
      }
      next = siteUrl($('.list-chapter a[rel="next"], ul.pagination a[rel="next"]').first().attr('href'), xoxo, seriesPath);
      if (next?.pathname !== url.pathname) break;
    }
    return { ...meta, videos: unique(chapters) };
  },
  async pages(id) {
    const url = siteUrl(id, xoxo, issuePath);
    if (!url) return [];
    const reader = url.origin + url.pathname.replace(/\/$/, '') + '/all';
    const $ = await documentAt(reader);
    return pagesFrom($('.reading-detail .page-chapter img').toArray().map((node) => image($(node), reader)), reader);
  },
};

sources.comichubfree = {
  async catalog({ page, search, catalogId }) {
    const latest = !search && catalogId === 'latest';
    const url = new URL(search ? '/search-comic' : latest ? '/comic-updates' : '/popular-comic', comicHub);
    if (search) url.searchParams.set('key', search);
    url.searchParams.set('page', page);
    const $ = await documentAt(url, { allowMissing: true });
    if (!$ || (page > 1 && clean($('.pagination .active').first().text()) !== String(page))) return [];
    return unique($(latest ? '.hl-box' : '.cartoon-box').toArray().flatMap((node) => {
      const card = $(node);
      const anchor = card.find(latest ? '.hlb-name' : 'h3 a').first();
      const link = siteUrl(anchor.attr('href'), comicHub, seriesPath);
      return link ? [series(comicHub + link.pathname.replace(/\/$/, ''), anchor.text(), image(card.find('img').first(), comicHub))] : [];
    }));
  },
  async meta(id) {
    const url = siteUrl(id, comicHub, seriesPath);
    if (!url) return null;
    const slug = url.pathname.split('/')[2];
    const $ = await documentAt(url);
    const name = $('.series-info .btn-read').first().attr('title')
      || $('.movie-title .title-1').first().text().replace(/^Read\s+|\s+Comics Online for Free$/gi, '');
    const videos = $('.chapter-list tr td:first-child a').toArray().flatMap((node) => {
      const anchor = $(node);
      const link = siteUrl(anchor.attr('href'), comicHub, /^\/[\w-]+\/[\w.-]+\/?$/);
      const title = clean(anchor.text());
      return link?.pathname.split('/')[1] === slug && title
        ? [chapter(comicHub + link.pathname.replace(/\/$/, ''), title, issueNumber(title))]
        : [];
    });
    return {
      ...series(id, name, image($('.series-info .movie-image img').first(), comicHub)),
      description: clean($('#film-content').first().text()),
      videos: unique(videos),
    };
  },
  async pages(id) {
    const url = siteUrl(id, comicHub, /^\/[\w-]+\/[\w.-]+$/);
    if (!url) return [];
    const reader = url.origin + url.pathname + '/all';
    const $ = await documentAt(reader);
    return pagesFrom($('.chapter-all .page-chapter img.chapter_img').toArray().map((node) => image($(node), reader)), reader);
  },
};

const oceComicPath = /^\/comic\/\d+\/[^/]+\/?$/;

sources.ocecomic = {
  async catalog({ page, search, catalogId }) {
    const query = search?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    if (search && !query) return [];
    const path = query ? '/search/' + encodeURIComponent(query) + '/popular'
      : '/comic/all/' + (catalogId === 'popular' ? 'popular' : 'latest');
    const $ = await documentAt(oceComic + path + '/page/' + page, { allowMissing: true });
    if (!$) return [];
    const results = $('.items[data-page]').first();
    if (results.attr('data-page') !== String(page)) return [];
    return unique(results.find('.item').toArray().flatMap((node) => {
      const card = $(node);
      const anchor = card.find('h2 a').first();
      const link = siteUrl(anchor.attr('href'), oceComic, oceComicPath);
      const name = clean(anchor.attr('title') || anchor.text());
      return link && name ? [series(oceComic + link.pathname, name, image(card.find('figure img').first(), oceComic))] : [];
    }));
  },
  async meta(id) {
    const url = siteUrl(id, oceComic, oceComicPath);
    if (!url) return null;
    const $ = await documentAt(url);
    const details = $('.page.home .detail').first();
    const title = clean(details.find('h1').first().text());
    if (!title) return null;
    const prefix = url.pathname.split('/').slice(0, 3).join('/') + '/';
    const videos = $('.issues a.issue-link').toArray().flatMap((node) => {
      const anchor = $(node);
      const issue = siteUrl(anchor.attr('href'), oceComic, oceComicPath);
      const name = clean(anchor.text());
      return issue?.pathname.startsWith(prefix) && name
        ? [chapter(oceComic + issue.pathname, name, issueNumber(name))]
        : [];
    });
    return {
      ...series(id, title, image($('.page.home figure img').first(), url)),
      description: clean(details.find('.about').first().text()),
      videos: unique(videos),
    };
  },
  async pages(id) {
    const url = siteUrl(id, oceComic, oceComicPath);
    if (!url) return [];
    const $ = await documentAt(url);
    const pages = $('.page.issue > figure[id]').toArray().map((node) => ({
      index: Number($(node).attr('id')),
      url: image($(node).find('img').first(), url),
    })).filter(({ index, url }) => Number.isSafeInteger(index) && index > 0 && url?.startsWith('https://'));
    pages.sort((a, b) => a.index - b.index);
    return pagesFrom(pages.map((page) => page.url), url.href);
  },
};

// Next.js sends JSON records in script tags. Parse the records without executing site code.
function flightArray($, key) {
  const chunks = [];
  for (const node of $('script').toArray()) {
    const script = $(node).text();
    const match = /^self\.__next_f\.push\((\[1,"[\s\S]*"\])\)\s*;?$/.exec(script);
    if (match) chunks.push(JSON.parse(match[1])[1]);
  }
  const marker = '"' + key + '":[';
  for (const record of chunks.join('').split('\n')) {
    if (!record.includes(marker)) continue;
    let root;
    try {
      root = JSON.parse(record.replace(/^[0-9a-f]+:/, ''));
    } catch {
      continue;
    }
    const nodes = [root];
    while (nodes.length) {
      const item = nodes.pop();
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item[key])) return item[key];
      nodes.push(...Object.values(item));
    }
  }
  return [];
}

sources.readcomicsonlinelol = {
  async catalog({ page, search, catalogId }) {
    if (!search && catalogId === 'latest') {
      const url = new URL('/api/comics/browse', readComics);
      url.searchParams.set('tab', 'latest');
      url.searchParams.set('offset', (page - 1) * pageSize);
      url.searchParams.set('limit', pageSize);
      const response = await request(url);
      const data = await response.json();
      return data.comics.map((item) =>
        series(new URL('/comic/' + encodeURIComponent(item.slug), readComics).href, item.title, item.cover));
    }
    const url = search ? readComics + '/search?q=' + encodeURIComponent(search) : readComics + '/comics';
    const $ = await documentAt(url);
    return paginate(unique($('a[href^="/comic/"]:has(img[alt$=" comic cover"])').toArray().flatMap((node) => {
      const anchor = $(node);
      const link = siteUrl(anchor.attr('href'), readComics, seriesPath);
      const cover = anchor.find('img').first();
      return link ? [series(link.href, cover.attr('alt').replace(/ comic cover$/, ''), image(cover, readComics))] : [];
    })), page);
  },
  async meta(id) {
    const url = siteUrl(id, readComics, seriesPath);
    if (!url) return null;
    const $ = await documentAt(url);
    const data = $('script[type="application/ld+json"]').toArray().map((node) => {
      try { return JSON.parse($(node).text()); } catch { return null; }
    }).find((item) => item?.['@type'] === 'ComicSeries');
    if (!data) return null;
    const videos = flightArray($, 'issues').flatMap((issue) => {
      const link = siteUrl(url.href.replace(/\/$/, '') + '/' + encodeURIComponent(issue.slug), readComics, issuePath);
      const number = /^-?\d+(?:\.\d+)?$/.test(issue.slug) ? Number(issue.slug) : undefined;
      return link ? [chapter(link.href, issue.title, number)] : [];
    });
    return { ...series(id, data.name, data.image), description: data.description, videos };
  },
  async pages(id) {
    const url = siteUrl(id, readComics, issuePath);
    if (!url) return [];
    const $ = await documentAt(url);
    const images = flightArray($, 'pages').map((page) => webUrl(page.url, url)?.href);
    return pagesFrom(images, url.href);
  },
};

sources.comicfury = {
  async catalog({ page, search }) {
    const url = new URL('/search.php', comicFury);
    url.searchParams.set('vr', '1');
    url.searchParams.set('sort', 'popular');
    if (search) url.searchParams.set('combinedquery', search);
    if (page > 1) url.searchParams.set('page', page);
    const $ = await documentAt(url);
    return $('.webcomic-result').toArray().flatMap((node) => {
      const row = $(node);
      const anchor = row.find('.webcomic-result-title a').first();
      const link = siteUrl(anchor.attr('href'), comicFury, /^\/comicprofile\.php$/);
      return link ? [series(link.href, anchor.text(), image(row.find('.webcomic-result-avatar img'), comicFury))] : [];
    });
  },
  async meta(id) {
    const url = siteUrl(id, comicFury, /^\/comicprofile\.php$/);
    const slug = url?.searchParams.get('url') || '';
    if (!/^[\w-]+$/.test(slug)) return null;
    const archive = new URL('/read/' + slug + '/archive', comicFury);
    const [$, list$] = await Promise.all([documentAt(url), documentAt(archive)]);
    const videos = list$('.archive-comics a[href]').toArray().flatMap((node) => {
      const anchor = list$(node);
      const link = siteUrl(anchor.attr('href'), comicFury, /^\/read\/[\w-]+\/comics\/\d+$/);
      if (!link || !link.pathname.startsWith('/read/' + slug + '/')) return [];
      return [chapter(link.href, anchor.find('.archive-comic-title').text())];
    }).reverse();
    return { ...series(id, $('title').text().split(' - Webcomic profile')[0]), description: openGraph($, 'description'), videos };
  },
  async pages(id) {
    const url = siteUrl(id, comicFury, /^\/read\/[\w-]+\/comics\/\d+$/);
    if (!url) return [];
    const $ = await documentAt(url);
    const number = url.pathname.split('/').pop();
    const images = $(`#comic-${number} .is--image-segments img`).toArray().map((node) => image($(node), url));
    return pagesFrom(images, url.href);
  },
};

sources.comicskingdom = {
  async catalog({ page, search }) {
    const $ = await documentAt(kingdom + '/features');
    const items = $('.index a[href]').toArray().flatMap((node) => {
      const anchor = $(node);
      const url = siteUrl(anchor.attr('href'), kingdom, /^\/[\w-]+\/\d{4}-\d\d-\d\d$/);
      const name = clean(anchor.text());
      return url && name && (!search || textMatches(name, search)) ? [series(kingdom + url.pathname.split('/').slice(0, 2).join('/'), name)] : [];
    });
    return paginate(unique(items), page);
  },
  async meta(id) {
    const url = siteUrl(id, kingdom, /^\/[\w-]+$/);
    if (!url) return null;
    const $ = await documentAt(url);
    const current = siteUrl($('.feature-navigation a[href*="' + url.pathname + '/"]').first().attr('href'), kingdom, /^\/[\w-]+\/\d{4}-\d\d-\d\d$/);
    const reader = current ? await documentAt(current) : $;
    const videos = reader('.comic-reader-item[data-published-date]').toArray().flatMap((node) => {
      const date = reader(node).attr('data-published-date');
      return /^\d{4}-\d\d-\d\d$/.test(date) && reader(node).find('.ck-panel img, .sa__viewport img').length
        ? [chapter(url.href + '/' + date, date)]
        : [];
    });
    return {
      ...series(id, $('h1').first().text(), openGraph($, 'image')),
      description: openGraph($, 'description'),
      videos: unique(videos),
    };
  },
  async pages(id) {
    const url = siteUrl(id, kingdom, /^\/[\w-]+\/\d{4}-\d\d-\d\d$/);
    if (!url) return [];
    const $ = await documentAt(url);
    const date = url.pathname.split('/').pop();
    const urls = $(`.comic-reader-item[data-published-date="${date}"] .ck-panel img, .comic-reader-item[data-published-date="${date}"] .sa__viewport img`).toArray().map((node) => {
      const src = webUrl($(node).attr('src'), kingdom);
      return src?.pathname === '/_next/image' ? webUrl(src.searchParams.get('url'), kingdom)?.href : src?.href;
    });
    return pagesFrom(urls, url.href);
  },
};

const darkLegacy = 'https://www.darklegacycomics.com';
const existential = 'https://existentialcomics.com';
const egs = 'https://www.egscomics.com';
const extraFabulous = 'https://www.extrafabulouscomics.com';
const exo = 'https://www.exocomics.com';
const realLife = 'https://www.reallifecomics.com';
const swords = 'https://swordscomic.com';
const studio = 'https://comic.studio';

sources.darklegacycomics = htmlStrips({
  base: darkLegacy,
  archive: darkLegacy + '/archive',
  path: /^\/\d+$/,
  anchors: '#archive_container .descending a[href]:has(.archive_link)',
  title: (a) => a.find('.name').text(),
  images: ($, url) => $('#gallery img').toArray().map((node) => image($(node), url)).filter(Boolean),
});

sources.existentialcomics = htmlStrips({
  base: existential,
  archive: existential + '/archive',
  path: /^\/comic\/\d+$/,
  anchors: '#content.page .column a[href*="/comic/"]',
  title: (a) => a.text(),
  order: (items) => items.sort((a, b) => Number(b.id.split('/').pop()) - Number(a.id.split('/').pop())),
  readTitle: ($) => $('title').text().replace(/ - Existential Comics$/, ''),
  images: ($, url) => $('img.comicImg').toArray().map((node) => image($(node), url)).filter(Boolean),
});
async function feedItems(address, base, path) {
  const $ = await documentAt(address, { xml: true });
  return $('item').toArray().flatMap((node) => {
    const item = $(node);
    const url = siteUrl(item.find('link').text(), base, path);
    return url ? [series(url.href, item.find('title').text())] : [];
  });
}

sources.egscomics = stripSource({
  base: egs,
  path: /^\/comic\/[\w-]+$/,
  async archive() {
    const $ = await documentAt(egs + '/comic/archive');
    return $('select option[value^="comic/"]').toArray().reverse().map((node) =>
      series(new URL('/' + $(node).attr('value'), egs).href, $(node).text()));
  },
  async read(url) {
    const $ = await documentAt(url);
    const comic = $('#cc-comic');
    const title = comic.attr('title') || url.pathname.split('/').pop();
    return { title, images: [image(comic, url)].filter(Boolean) };
  },
});

sources.extrafabulouscomics = htmlStrips({
  base: extraFabulous,
  archive: extraFabulous + '/archive',
  path: /^\/\d+$/,
  anchors: 'a:has([data-hook="post-list-item__title"])',
  title: (a) => a.find('[data-hook="post-list-item__title"]').text(),
  images: ($, url) => [webUrl(openGraph($, 'image'), url)?.href].filter(Boolean),
});

sources.exocomics = htmlStrips({
  base: exo,
  archive: exo + '/archive/',
  path: /^\/\d+\/$/,
  anchors: '.archive a[href]:has(img)',
  title: (a, url) => url && `#${url.pathname.split('/')[1]} ${a.attr('title') || ''}`,
  cover: (a) => image(a.find('img'), exo),
  readTitle: ($) => $('#main-comic img').attr('title'),
  images: ($, url) => [image($('#main-comic img'), url)].filter(Boolean),
});

sources.reallifecomics = htmlStrips({
  base: realLife,
  archive: realLife + '/archive-mobile.php',
  path: /^\/comic(?:-mobile)?\.php$/,
  anchors: '.archiveUL a[href*="comic="]',
  title: (a) => a.text(),
  readTitle: ($) => $('#comic img').first().attr('title'),
  images: ($, url) => $('#comic img').toArray().map((node) => image($(node), url)).filter(Boolean),
});

sources.swordscomic = stripSource({
  base: swords,
  path: /^\/comic\/[A-Z0-9]+\/$/,
  archive: () => feedItems(swords + '/comic/feed/', swords, /^\/comic\/[A-Z0-9]+\/$/),
  async read(url) {
    const $ = await documentAt(url);
    return {
      title: $('h1').first().text() || $('title').text().replace(/^Swords\s*\|\s*/, ''),
      images: [image($('#comic-image'), url)].filter(Boolean),
    };
  },
});

sources.comicstudio = htmlStrips({
  base: studio,
  archive: studio,
  path: /^\/c\/[\w-]+$/,
  anchors: 'a[href*="/c/"]:has(img.card-img-top)',
  title: (a) => a.find('.animation-tag').text().trim() === 'Animation' ? '' : a.find('img').attr('alt'),
  cover: (a) => image(a.find('img'), studio),
  listUrl: ({ search }) => search ? studio + '/browse?q=' + encodeURIComponent(search) : null,
  readTitle: ($) => $('h1').first().text(),
  images: ($, url) => {
    const slides = $('.comic-pages-slide img').toArray().map((node) => image($(node), url)).filter(Boolean);
    if (slides.length) return slides;
    const picture = webUrl(openGraph($, 'image'), url);
    return picture?.hostname === 'comicstud.io' && picture.pathname.startsWith('/c/') ? [picture.href] : [];
  },
});

sources.theduckwebcomics = {
  async catalog({ page, search }) {
    const url = search ? duck + '/search/?search=' + encodeURIComponent(search) : duck;
    const $ = await documentAt(url);
    const cards = search ? $('#maincontent a.size24[href]') : $('#topten-pics li.comicThumb a[href], #latest-pics li.comicThumb a[href]');
    return paginate(unique(cards.toArray().flatMap((node) => {
      const anchor = $(node);
      const link = siteUrl(anchor.attr('href'), duck, /^\/[\w-]+\/$/);
      const cover = search ? anchor.parent().parent().find('img').first() : anchor.find('img');
      const name = clean(search ? anchor.text() : cover.attr('alt'));
      return link && name ? [series(link.href, name, image(cover, duck))] : [];
    })), page);
  },
  async meta(id) {
    const url = siteUrl(id, duck, /^\/[\w-]+\/$/);
    if (!url) return null;
    const $ = await documentAt(url);
    const videos = $('#page_dropdown option[value]').toArray().flatMap((node) => {
      const index = $(node).attr('value');
      return /^\d+$/.test(index) ? [chapter(url.href + index + '/', $(node).text().replace(/^\s*-\s*/, ''))] : [];
    });
    return { ...series(id, $('#titleofcomic h1').text(), openGraph($, 'image')), videos };
  },
  async pages(id) {
    const url = siteUrl(id, duck, /^\/[\w-]+\/\d+\/$/);
    if (!url) return [];
    const $ = await documentAt(url);
    return pagesFrom([image($('#comic img.page-image'), url)], url.href);
  },
};

sources.tapas = {
  async catalog({ page, search }) {
    if (search) {
      const url = new URL('/search', tapas);
      url.searchParams.set('t', 'COMICS');
      url.searchParams.set('pageNumber', page);
      url.searchParams.set('q', search);
      const $ = await documentAt(url, { headers: tapasHeaders });
      return unique($('.search-item-wrap').toArray().flatMap((node) => {
        const item = $(node);
        const anchor = item.find('.title a').first();
        const id = anchor.attr('data-series-id');
        const name = clean(anchor.text().replace(/#\/?_h_i_g_h_L_i_g_h_t_#/g, ''));
        const cover = image(item.find('.item__thumb img, a.thumb-wrap img').first(), tapas);
        return /^\d+$/.test(id) && name ? [series(tapas + '/series/' + id, name, cover)] : [];
      }));
    }
    const response = await request('https://story-api.tapas.io/cosmos/api/v1/landing/ranking?category_type=COMIC&subtab_id=17&size=24&page=' + (page - 1));
    const body = await response.json();
    return (body.data?.items || []).filter((item) => !item.mature).map((item) =>
      series(tapas + '/series/' + item.seriesId, item.title, item.thumbnailImage?.path));
  },
  async meta(id) {
    const url = siteUrl(id, tapas, /^\/series\/[\w-]+(?:\/info)?\/?$/);
    if (!url) return null;
    url.pathname = url.pathname.replace(/\/$/, '').replace(/(?:\/info)?$/, '/info');
    const seriesId = /^\/series\/(\d+)\/info$/.exec(url.pathname)?.[1];
    if (!seriesId) return null;
    const started = Date.now();
    const episodeUrl = tapas + '/series/' + seriesId + '/episodes?sort=OLDEST&large=true&last_access=0&page=';
    const readEpisodes = async (page) => (await (await request(episodeUrl + page)).json()).data;
    const [$, first] = await Promise.all([documentAt(url, { headers: tapasHeaders }), readEpisodes(1)]);
    const episodes = [...first.episodes];
    const pageCount = Math.ceil(first.pagination.total / first.pagination.limit);
    for (let page = 2; page <= pageCount && Date.now() - started < 10000; page += 4) {
      const pages = Array.from({ length: Math.min(4, pageCount - page + 1) }, (_, offset) => readEpisodes(page + offset));
      for (const result of await Promise.allSettled(pages)) {
        if (result.status === 'fulfilled') episodes.push(...result.value.episodes);
      }
    }
    const videos = unique(episodes.filter((episode) => episode.free && !episode.scheduled && !episode.mature).map((episode) =>
      chapter(tapas + '/episode/' + episode.id, episode.title, episode.scene)));
    return {
      ...series(id, $('.info__right .title').first().text(), openGraph($, 'image')),
      description: openGraph($, 'description'),
      videos,
    };
  },
  async pages(id) {
    const url = siteUrl(id, tapas, /^\/episode\/\d+$/);
    if (!url) return [];
    const $ = await documentAt(url, { headers: tapasHeaders });
    const images = $('.viewer__body img.content__img[data-src]').toArray().map((node) => image($(node), url));
    return pagesFrom(images, url.href);
  },
};

sources.internetarchivecomics = {
  async catalog({ page, search }) {
    const scope = 'collection:comics AND mediatype:texts AND format:"Single Page Processed JP2 ZIP" AND NOT access-restricted-item:true';
    const title = search && clean(search.replace(/["\\]/g, ' '));
    const query = title ? `${scope} AND title:"${title}"` : scope;
    const url = new URL('/advancedsearch.php', internetArchive);
    url.searchParams.set('q', query);
    url.searchParams.append('fl[]', 'identifier');
    url.searchParams.append('fl[]', 'title');
    url.searchParams.set('sort[]', search ? 'downloads desc' : 'addeddate desc');
    url.searchParams.set('rows', pageSize);
    url.searchParams.set('page', page);
    url.searchParams.set('output', 'json');
    const response = await request(url);
    const body = await response.json();
    return (body.response?.docs || []).flatMap(({ identifier, title: name }) => {
      if (!/^[\w.-]+$/.test(identifier) || !clean(name)) return [];
      return [series(internetArchive + '/details/' + identifier, name, internetArchive + '/services/img/' + identifier)];
    });
  },
  async meta(id) {
    const url = siteUrl(id, internetArchive, archiveItemPath);
    if (!url) return null;
    const identifier = url.pathname.split('/').pop();
    const response = await request(internetArchive + '/metadata/' + identifier);
    const { metadata = {}, files = [], is_dark: isDark } = await response.json();
    const restricted = String(metadata['access-restricted-item']).toLowerCase();
    if (!metadata.title || isDark || restricted === 'true' || !files.some((file) =>
      file.format === 'Single Page Processed JP2 ZIP' && String(file.private).toLowerCase() !== 'true')) return null;
    return {
      ...series(id, metadata.title, internetArchive + '/services/img/' + identifier),
      description: cheerio.load(clean(metadata.description)).text(),
      videos: [chapter(id, metadata.title)],
    };
  },
  async pages(id) {
    const url = siteUrl(id, internetArchive, archiveItemPath);
    if (!url) return [];
    const identifier = url.pathname.split('/').pop();
    const response = await request('https://iiif.archive.org/iiif/3/' + identifier + '/manifest.json');
    const manifest = await response.json();
    const images = (manifest.items || []).flatMap((canvas) => (canvas.items || []).flatMap((page) =>
      (page.items || []).flatMap((annotation) => {
        const imageUrl = webUrl(annotation.body?.id, response.url);
        if (annotation.motivation !== 'painting' || imageUrl?.origin !== 'https://iiif.archive.org') return [];
        imageUrl.pathname = imageUrl.pathname.replace(/\/full\/max\/0\/default\.jpg$/, '/full/!1200,1600/0/default.jpg');
        return [imageUrl.href];
      })));
    return pagesFrom(images, url.href);
  },
};

exports.getCatalog = async (args) => ({ metas: await sources[SCRAPER_ID].catalog(args) });
exports.getMeta = async ({ id }) => ({ meta: await sources[SCRAPER_ID].meta(id) });
exports.getStreams = (id) => sources[SCRAPER_ID].pages(id);
