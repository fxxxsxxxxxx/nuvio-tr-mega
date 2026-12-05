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

  // providers/ klasörü artık başta silinmiyor: tüm kaynaklar çökerse eski dosyalar korunur.
  // Eski/artık dosyalar en sonda, başarılı bir çalışmadan sonra temizlenir.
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

  // Hiç sağlayıcı toplanamadıysa (ağ/upstream sorunu) manifestleri boşla ezme
  if (collected.length === 0) {
    console.error('[HATA] Hiç sağlayıcı toplanamadı, mevcut dosyalar korunuyor.');
    process.exit(1);
  }

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');

  // Nuvio'nun okuduğu biçim: sadece "scrapers" dizisi, her girişte version.
  // Önceki sürüm aynı listeyi hem "providers" hem "scrapers" olarak yazıyordu
  // ve bazı girişlerde version yoktu; ikisi de depo eklenirken
  // "unrecognized format" hatasına yol açabilir.
  const finalizeScraper = (sc) => {
    const out = { ...sc };
    if (!out.version) out.version = '1.0.0';
    delete out.catalog_url;            // Nuvio manifest şemasında yok
    return out;
  };

  const buildManifest = (id, name, description, items) => ({
    id,
    name,
    version: today,
    description,
    scrapers: items
      .map(i => i.scraper)
      .filter(sc => sc.enabled !== false)   // devre dışı bırakılmışları dahil etme
      .map(finalizeScraper)
  });

  const trItems = collected.filter(i => i.meta.lang === 'tr');
  const globalItems = collected.filter(i => i.meta.lang === 'global');
  const animeItems = collected.filter(i => isAnimeScraper(i.scraper));

  // NuvioTR depo eklerken adresin TAM OLARAK ".../manifest.json" ile bitmesini istiyor
  // (manifest-tr.json, tr-manifest.json gibi adlar "unrecognized format" veriyor).
  // Bu yüzden her paket kendi klasöründe "manifest.json" adıyla duruyor.
  // Eklenti dosyaları ("providers/x.js") manifestin yanına göre çözüldüğü için
  // alt paketlerin her biri kendi providers/ kopyasını taşır; manifestteki
  // filename değerleri böylece hiç değişmeden çalışır.
  const writeBundle = async (dirName, manifest) => {
    const base = dirName ? path.join(ROOT, dirName) : ROOT;
    if (dirName) {
      await fs.rm(base, { recursive: true, force: true });
      await fs.mkdir(path.join(base, 'providers'), { recursive: true });
      for (const sc of manifest.scrapers) {
        await fs.copyFile(path.join(ROOT, sc.filename), path.join(base, sc.filename));
      }
    }
    await fs.writeFile(path.join(base, 'manifest.json'), JSON.stringify(manifest, null, 2));
  };

  await writeBundle('', buildManifest('nuvio_tr_mega', 'NuvioTR Mega (Tümü)', 'Türkçe ve Global kaynaklar', collected));
  await writeBundle('tr', buildManifest('nuvio_tr_only', 'NuvioTR (Sadece Türkçe)', 'Türkçe içerik sağlayıcıları', trItems));
  await writeBundle('global', buildManifest('nuvio_tr_global', 'NuvioTR Global (4K/HD)', 'Global 4K ve HD sağlayıcılar', globalItems));
  await writeBundle('anime', buildManifest('nuvio_tr_anime', 'NuvioTR Anime', 'Anime sağlayıcıları', animeItems));

  // Eski adlı, uygulamanın okuyamadığı dosyaları temizle
  for (const old of ['manifest-tr.json', 'manifest-global.json', 'manifest-anime.json',
                     'tr-manifest.json', 'global-manifest.json', 'anime-manifest.json']) {
    await fs.rm(path.join(ROOT, old), { force: true });
  }

  // Artık hiçbir manifestte olmayan eski provider dosyalarını sil
  const keep = new Set(collected.map(i => path.basename(i.scraper.filename)));
  for (const f of await fs.readdir(PROVIDERS_DIR)) {
    if (f.endsWith('.js') && !keep.has(f)) await fs.rm(path.join(PROVIDERS_DIR, f));
  }

  console.log(`\n[TAMAMLANDI] Tümü: ${collected.length} | TR: ${trItems.length} | Global: ${globalItems.length} | Anime: ${animeItems.length}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
