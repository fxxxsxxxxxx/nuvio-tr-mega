import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const PROVIDERS_DIR = path.join(ROOT, 'providers');

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(raw);
}

async function fetchWithTimeout(url, asJson = false, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return asJson ? await res.json() : await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function sanitize(str) {
  return String(str).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

function isAnimeScraper(scraper) {
  const text = `${scraper.id} ${scraper.name} ${scraper.description || ''}`.toLowerCase();
  const types = (scraper.supportedTypes || []).map(t => t.toLowerCase());
  return types.includes('anime') || /anime|anizm|turkanime|tranime|diziwatch/.test(text);
}

async function discoverUpstreamManifests(directoryUrls, blockedUrls) {
  const discovered = [];
  for (const dirUrl of directoryUrls) {
    try {
      const data = await fetchWithTimeout(dirUrl, true);
      const list = Array.isArray(data) ? data : (data.repos || data.repositories || []);
      for (const item of list) {
        const url = item.manifestUrl || item.manifest || item.url;
        if (!url || !url.endsWith('.json') || blockedUrls.includes(url)) continue;
        const name = item.name || item.id || 'upstream';
        discovered.push({
          prefix: sanitize(name).slice(0, 16),
          label: name,
          lang: 'tr',
          priority: 2,
          url
        });
      }
    } catch (err) {
      console.warn(`[UYARI] Upstream dizin okunamadı (${dirUrl}): ${err.message}`);
    }
  }
  return discovered;
}

async function main() {
  const sources = await readJson(path.join(ROOT, 'config/sources.json'));
  const blacklist = await readJson(path.join(ROOT, 'config/blacklist.json'));
  const blockedIds = new Set(blacklist.blockedIds || []);
  const blockedUrls = blacklist.blockedUrls || [];

  await fs.rm(PROVIDERS_DIR, { recursive: true, force: true });
  await fs.mkdir(PROVIDERS_DIR, { recursive: true });

  const upstreamList = await discoverUpstreamManifests(sources.upstreamDirectories || [], blockedUrls);
  const combinedSources = [...(sources.directManifests || []), ...upstreamList];

  // URL bazlı tekilleştir ve önceliğe (priority: 1 -> 2 -> 3) göre sırala
  const uniqueSources = [];
  const seenUrls = new Set();
  for (const src of combinedSources) {
    if (!src.url || seenUrls.has(src.url) || blockedUrls.includes(src.url)) continue;
    seenUrls.add(src.url);
    uniqueSources.push({
      ...src,
      lang: src.lang || 'tr',
      priority: Number(src.priority) || 2
    });
  }
  uniqueSources.sort((a, b) => a.priority - b.priority);

  const collected = [];
  const seenIds = new Set();

  for (const src of uniqueSources) {
    console.log(`[İŞLENİYOR] (P${src.priority}/${src.lang}) ${src.label} -> ${src.url}`);
    try {
      const manifest = await fetchWithTimeout(src.url, true);
      const scrapers = Array.isArray(manifest) ? manifest : (manifest.scrapers || []);

      for (const sc of scrapers) {
        if (!sc.id || !sc.filename) continue;
        if (blockedIds.has(sc.id)) continue;

        const uniqueId = `${src.prefix}_${sanitize(sc.id)}`;
        if (seenIds.has(uniqueId) || blockedIds.has(uniqueId)) continue;

        const jsUrl = new URL(sc.filename, src.url).href;
        try {
          const jsCode = await fetchWithTimeout(jsUrl, false);
          const localFilename = `providers/${uniqueId}.js`;
          await fs.writeFile(path.join(ROOT, localFilename), jsCode, 'utf-8');

          seenIds.add(uniqueId);
          collected.push({
            meta: { lang: src.lang },
            scraper: {
              ...sc,
              id: uniqueId,
              name: `[${src.label}] ${sc.name || sc.id}`,
              filename: localFilename
            }
          });
        } catch (jsErr) {
          console.warn(`  [ATLANDI] JS indirilemedi (${jsUrl}): ${jsErr.message}`);
        }
      }
    } catch (err) {
      console.warn(`[HATA] Manifest okunamadı (${src.url}): ${err.message}`);
    }
  }

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  const buildManifest = (name, items) => ({
    name,
    version: today,
    scrapers: items.map(i => i.scraper)
  });

  const trItems = collected.filter(i => i.meta.lang === 'tr');
  const globalItems = collected.filter(i => i.meta.lang === 'global');
  const animeItems = collected.filter(i => isAnimeScraper(i.scraper));

  await Promise.all([
    fs.writeFile(path.join(ROOT, 'manifest.json'), JSON.stringify(buildManifest('NuvioTR Mega (Tümü)', collected), null, 2)),
    fs.writeFile(path.join(ROOT, 'manifest-tr.json'), JSON.stringify(buildManifest('NuvioTR (Sadece Türkçe)', trItems), null, 2)),
    fs.writeFile(path.join(ROOT, 'manifest-global.json'), JSON.stringify(buildManifest('NuvioTR Global (4K/HD)', globalItems), null, 2)),
    fs.writeFile(path.join(ROOT, 'manifest-anime.json'), JSON.stringify(buildManifest('NuvioTR Anime', animeItems), null, 2))
  ]);

  console.log(`\n[TAMAMLANDI] Tümü: ${collected.length} | TR: ${trItems.length} | Global: ${globalItems.length} | Anime: ${animeItems.length}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});