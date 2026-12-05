import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const REPO_FULL_NAME = process.env.GITHUB_REPOSITORY || '';

const SEARCH_QUERIES = [
  'nuvio-tr in:name,description,topics',
  'nuvio plugin tr in:name,description',
  'nuvio-scraper in:name,description,topics'
];

// Sadece istemediğin yabancı dilleri eler (+18/NSFW dahil hepsi açık)
const IGNORE_REGEX = /arabic|fr-scraper/i;
const TR_REGEX = /\btr\b|turk|türk|nuviotr|dizipal|filmcehennemi/i;

async function ghFetch(url) {
  const res = await fetch(url, {
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'nuvio-tr-mega-discover-bot',
      ...(GITHUB_TOKEN ? { 'Authorization': `Bearer ${GITHUB_TOKEN}` } : {})
    }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  return res.json();
}

async function findManifestUrl(fullName, defaultBranch) {
  const branches = [...new Set([defaultBranch || 'main', 'main', 'master'])];
  for (const branch of branches) {
    const url = `https://raw.githubusercontent.com/${fullName}/${branch}/manifest.json`;
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = await res.json();
      const scrapers = Array.isArray(data) ? data : data.scrapers;
      if (Array.isArray(scrapers) && scrapers.length > 0) {
        return { url, count: scrapers.length };
      }
    } catch {
      // Geçerli manifest yok
    }
  }
  return null;
}

async function main() {
  const sourcesPath = path.join(ROOT, 'config/sources.json');
  const sources = JSON.parse(await fs.readFile(sourcesPath, 'utf-8'));
  const blacklist = JSON.parse(await fs.readFile(path.join(ROOT, 'config/blacklist.json'), 'utf-8'));

  sources.directManifests = sources.directManifests || [];

  const knownUrls = new Set([
    ...sources.directManifests.map(s => s.url.toLowerCase()),
    ...(blacklist.blockedUrls || []).map(u => u.toLowerCase())
  ]);

  const seenRepos = new Set([REPO_FULL_NAME.toLowerCase()]);
  let addedCount = 0;

  for (const q of SEARCH_QUERIES) {
    const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&per_page=20`;
    const result = await ghFetch(searchUrl);

    for (const repo of result.items || []) {
      const fullName = repo.full_name;
      if (seenRepos.has(fullName.toLowerCase())) continue;
      seenRepos.add(fullName.toLowerCase());

      const metaText = `${fullName} ${repo.description || ''}`;
      if (IGNORE_REGEX && IGNORE_REGEX.test(metaText)) continue;

      const manifest = await findManifestUrl(fullName, repo.default_branch);
      if (!manifest || knownUrls.has(manifest.url.toLowerCase())) continue;

      const isTr = TR_REGEX.test(metaText);
      const prefix = repo.name.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 14);

      sources.directManifests.push({
        prefix,
        label: repo.name,
        lang: isTr ? 'tr' : 'global',
        priority: isTr ? 2 : 3,
        url: manifest.url
      });

      knownUrls.add(manifest.url.toLowerCase());
      addedCount++;
      console.log(`[OTO EKLENDİ] (${isTr ? 'tr' : 'global'}) ${fullName} -> ${manifest.count} eklenti`);
    }
  }

  if (addedCount > 0) {
    await fs.writeFile(sourcesPath, JSON.stringify(sources, null, 2) + '\n', 'utf-8');
    console.log(`\n[TAMAMLANDI] ${addedCount} yeni kaynak config/sources.json dosyasına eklendi.`);
  } else {
    console.log('\n[TAMAMLANDI] Eklenecek yeni kaynak bulunamadı.');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
