import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const REPO_FULL_NAME = process.env.GITHUB_REPOSITORY; // örn: fxxxsxxxxxx/nuvio-tr-mega

const SEARCH_QUERIES = [
  'nuvio-tr in:name,description,topics',
  'nuvio plugin tr in:name,description',
  'nuvio-scraper in:name,description,topics'
];

async function ghFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'nuvio-tr-mega-discover-bot',
      ...(GITHUB_TOKEN ? { 'Authorization': `Bearer ${GITHUB_TOKEN}` } : {}),
      ...(options.headers || {})
    }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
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
      // Bu dalda geçerli manifest yok, devam et
    }
  }
  return null;
}

async function main() {
  const sources = JSON.parse(await fs.readFile(path.join(ROOT, 'config/sources.json'), 'utf-8'));
  const blacklist = JSON.parse(await fs.readFile(path.join(ROOT, 'config/blacklist.json'), 'utf-8'));

  const knownUrls = new Set([
    ...(sources.directManifests || []).map(s => s.url.toLowerCase()),
    ...(blacklist.blockedUrls || []).map(u => u.toLowerCase())
  ]);

  // Daha önce açılmış Issue'ları çek ki aynı repo için tekrar açmasın
  const existingIssues = await ghFetch(
    `https://api.github.com/repos/${REPO_FULL_NAME}/issues?state=all&per_page=100`
  );
  const issueTitles = new Set(existingIssues.map(i => i.title));

  const seenRepos = new Set([REPO_FULL_NAME.toLowerCase()]);
  let foundCount = 0;

  for (const q of SEARCH_QUERIES) {
    const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&per_page=20`;
    const result = await ghFetch(searchUrl);

    for (const repo of result.items || []) {
      const fullName = repo.full_name;
      if (seenRepos.has(fullName.toLowerCase())) continue;
      seenRepos.add(fullName.toLowerCase());

      const manifest = await findManifestUrl(fullName, repo.default_branch);
      if (!manifest) continue;
      if (knownUrls.has(manifest.url.toLowerCase())) continue;

      const title = `[Yeni Kaynak Keşfi] ${fullName}`;
      if (issueTitles.has(title)) continue;

      const prefix = repo.name.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 14);
      const snippet = JSON.stringify({
        prefix,
        label: repo.name,
        lang: 'tr',
        priority: 2,
        url: manifest.url
      }, null, 2);

      const body = [
        `GitHub üzerinde geçerli bir Nuvio manifesti içeren yeni bir depo bulundu:`,
        ``,
        `- **Depo:** https://github.com/${fullName}`,
        `- **Açıklama:** ${repo.description || 'Belirtilmemiş'}`,
        `- **Manifest URL:** ${manifest.url}`,
        `- **Eklenti Sayısı:** ${manifest.count}`,
        ``,
        `### Onaylamak İçin`,
        `Aşağıdaki bloğu \`config/sources.json\` içindeki \`directManifests\` dizisine ekleyebilirsin:`,
        '```json',
        snippet,
        '```'
      ].join('\n');

      await ghFetch(`https://api.github.com/repos/${REPO_FULL_NAME}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title, body })
      });

      console.log(`[ISSUE AÇILDI] ${fullName} (${manifest.count} eklenti)`);
      foundCount++;
    }
  }

  console.log(`[TAMAMLANDI] Yeni keşfedilen kaynak sayısı: ${foundCount}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
