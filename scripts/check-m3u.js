import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();

// Açık erişimli (FTA) Türkçe M3U kaynakları (istediğin başka M3U linklerini de ekleyebilirsin)
const M3U_SOURCES = [
  'https://iptv-org.github.io/iptv/countries/tr.m3u'
];

const CONCURRENCY = 15; // Aynı anda test edilecek kanal sayısı
const TIMEOUT_MS = 5000; // Kanal başına maksimum bekleme süresi (5 sn)

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseM3U(content) {
  const lines = content.split(/\r?\n/);
  const channels = [];
  let currentExtinf = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      currentExtinf = line;
    } else if (!line.startsWith('#') && currentExtinf) {
      channels.push({ extinf: currentExtinf, url: line });
      currentExtinf = null;
    }
  }
  return channels;
}

async function isStreamAlive(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    // Yayın yanıt veriyorsa gövdeyi indirmeden bağlantıyı kapat
    res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const allChannels = [];
  const seenUrls = new Set();

  for (const src of M3U_SOURCES) {
    console.log(`[M3U İNDİRİLİYOR] ${src}`);
    try {
      const text = await fetchText(src);
      for (const ch of parseM3U(text)) {
        if (!seenUrls.has(ch.url)) {
          seenUrls.add(ch.url);
          allChannels.push(ch);
        }
      }
    } catch (err) {
      console.warn(`[UYARI] M3U okunamadı (${src}): ${err.message}`);
    }
  }

  console.log(`[TEST BAŞLIYOR] Toplam ${allChannels.length} kanal kontrol ediliyor...`);
  const working = [];

  for (let i = 0; i < allChannels.length; i += CONCURRENCY) {
    const batch = allChannels.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async ch => ((await isStreamAlive(ch.url)) ? ch : null))
    );
    for (const item of results) {
      if (item) working.push(item);
    }
  }

  const outputLines = [
    '#EXTM3U url-tvg="https://iptv-org.github.io/epg/guides/tr/digiturk.com.tr.epg.xml"',
    ...working.flatMap(ch => [ch.extinf, ch.url])
  ];

  await fs.writeFile(path.join(ROOT, 'live-tr.m3u'), outputLines.join('\n') + '\n', 'utf-8');
  console.log(`[TAMAMLANDI] Çalışan kanal: ${working.length} / ${allChannels.length}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
