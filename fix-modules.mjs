// fix-modules.mjs
// Downloads all missing Framer runtime .mjs dependencies for an existing export.
// Usage: node fix-modules.mjs <export-folder>

import fs from 'fs';
import path from 'path';
import fetch from 'node-fetch';

const exportDir = process.argv[2];
if (!exportDir) {
  console.error('Usage: node fix-modules.mjs <export-folder>');
  process.exit(1);
}

const htmlPath = path.join(exportDir, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

// Find the framerusercontent.com base URL from any modulepreload link
const baseMatch = html.match(/modulepreload[^>]+href="(https:\/\/framerusercontent\.com\/sites\/[^"]+\/)/);
if (!baseMatch) {
  console.error('No framerusercontent modulepreload links found in index.html');
  process.exit(1);
}
const cdnBase = baseMatch[1]; // e.g. https://framerusercontent.com/sites/ABC123/
// Derive local output directory from the cdn path
const localSitesDir = path.join(exportDir, 'sites', new URL(cdnBase).pathname.replace('/sites/', '').replace(/\/$/, ''));
console.log(`CDN base  : ${cdnBase}`);
console.log(`Local dir : ${localSitesDir}\n`);
fs.mkdirSync(localSitesDir, { recursive: true });

const downloaded = new Set();

async function downloadMjs(url) {
  if (downloaded.has(url)) return;
  downloaded.add(url);

  const filename = path.basename(new URL(url).pathname);
  const localPath = path.join(localSitesDir, filename);

  if (fs.existsSync(localPath)) {
    console.log(`  skip (exists): ${filename}`);
  } else {
    try {
      const res = await fetch(url, { timeout: 20000 });
      if (!res.ok) { console.warn(`  ✗ ${filename} → HTTP ${res.status}`); return; }
      const txt = await res.text();
      fs.writeFileSync(localPath, txt, 'utf8');
      console.log(`  ↓ ${filename}`);
    } catch (err) {
      console.warn(`  ✗ ${filename} → ${err.message}`);
      return;
    }
  }

  // Recursively download any relative imports inside this module
  const src = fs.readFileSync(localPath, 'utf8');
  const importPattern = /from\s*["'](\.{1,2}\/[^"'\s]+)["']/g;
  let m;
  while ((m = importPattern.exec(src)) !== null) {
    const depUrl = new URL(m[1], url).href;
    if (depUrl.endsWith('.mjs') || depUrl.endsWith('.js')) {
      await downloadMjs(depUrl);
    }
  }
}

// Seed: collect all modulepreload .mjs hrefs from the HTML
const linkPattern = /modulepreload[^>]+href="(https:\/\/framerusercontent\.com[^"]+\.mjs)"/g;
let lm;
const seeds = [];
while ((lm = linkPattern.exec(html)) !== null) {
  seeds.push(lm[1]);
}

console.log(`Found ${seeds.length} modulepreload URL(s) to seed from\n`);
for (const url of seeds) {
  await downloadMjs(url);
}

// Also rewrite the HTML modulepreload hrefs to local paths
let fixedHtml = html;
for (const url of downloaded) {
  const filename = path.basename(new URL(url).pathname);
  const localRel = '/sites/' + new URL(cdnBase).pathname.replace('/sites/', '').replace(/\/$/, '') + '/' + filename;
  fixedHtml = fixedHtml.split(url).join(localRel);
}
fs.writeFileSync(htmlPath, fixedHtml, 'utf8');
console.log('\n✅ Rewrote modulepreload hrefs in index.html to local paths');
console.log(`\nTotal modules downloaded: ${[...downloaded].filter(u => !['skip'].includes(u)).length}`);
console.log('\nRefresh your localhost server — the site should now work fully.');
