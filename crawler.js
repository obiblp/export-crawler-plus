#!/usr/bin/env node
// Usage: node crawler.js <url>
// Exports a Framer (or any JS-rendered) site to a static folder + zip

const { chromium } = require('playwright');
const cheerio = require('cheerio');
const fetch = require('node-fetch');
const archiver = require('archiver');
const pLimit = require('p-limit');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ─── Config ────────────────────────────────────────────────────────────────
const INPUT_URL = process.argv[2];
if (!INPUT_URL) {
  console.error('Usage: node crawler.js <url>');
  process.exit(1);
}

const BASE_URL  = new URL(INPUT_URL).origin;
const HOSTNAME  = new URL(INPUT_URL).hostname;
const OUT_DIR   = path.resolve(`./export_${HOSTNAME.replace(/\./g, '_')}`);
const ZIP_PATH  = `${OUT_DIR}.zip`;
const CONCURRENCY = 3; // parallel pages/assets — lower if you get rate-limited

// ─── State ─────────────────────────────────────────────────────────────────
const visitedPages     = new Set();
const pageQueue        = [INPUT_URL];
const downloadedAssets = new Map(); // original url → local relative path
let browser;

// ─── Helpers ───────────────────────────────────────────────────────────────

function urlToLocalPath(urlStr) {
  const u = new URL(urlStr);
  let p = u.pathname;
  if (p.endsWith('/')) p += 'index.html';
  else if (!path.extname(p)) p += '/index.html';
  return path.join(OUT_DIR, p);
}

function urlToRelativePath(urlStr) {
  const u = new URL(urlStr);
  let p = u.pathname;
  if (p.endsWith('/')) p += 'index.html';
  else if (!path.extname(p)) p += '/index.html';
  return p;
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function isInternalPage(urlStr) {
  try {
    const u = new URL(urlStr);
    return (
      u.origin === BASE_URL &&
      !u.pathname.match(/\.(pdf|zip|xml|txt|json)$/i)
    );
  } catch { return false; }
}

function isAsset(urlStr) {
  try {
    const u = new URL(urlStr);
    return /\.(js|mjs|css|png|jpg|jpeg|gif|svg|webp|avif|woff|woff2|ttf|otf|eot|mp4|webm|ico|cur)$/i
      .test(u.pathname);
  } catch { return false; }
}

function resolveUrl(raw, pageUrl) {
  if (
    !raw ||
    raw.startsWith('data:') ||
    raw.startsWith('blob:') ||
    raw.startsWith('mailto:') ||
    raw.startsWith('tel:') ||
    raw.startsWith('#')
  ) return null;
  try { return new URL(raw, pageUrl).href; } catch { return null; }
}

// ─── HTML patcher ─────────────────────────────────────────────────────────
// Applied to every exported page: fixes viewport meta + injects breakpoint switcher

function patchHtml(html) {
  // 1. Ensure viewport has initial-scale=1
  if (!html.includes('initial-scale')) {
    html = html.replace(
      /(<meta name="viewport" content=")([^"]*?)(")/,
      (_, a, content, c) => `${a}${content.replace(/,?\s*$/, ', initial-scale=1')}${c}`
    );
  }

  // 2. Inject a tiny breakpoint class switcher before </body>
  //    Reads the breakpoints baked into data-framer-hydrate-v2 and applies the
  //    correct framer-XXXXXX class to [data-framer-root] based on matchMedia.
  //    This runs synchronously before Framer's React hydration, preventing a
  //    flash of the wrong breakpoint layout.
  const hydrateMatch = html.match(/data-framer-hydrate-v2="([^"]+)"/);
  if (hydrateMatch && !html.includes('applyFramerBreakpoint')) {
    let hydrateData;
    try { hydrateData = JSON.parse(hydrateMatch[1].replace(/&quot;/g, '"')); } catch { hydrateData = {}; }
    const breakpoints = hydrateData.breakpoints || [];
    if (breakpoints.length) {
      const switcherScript = `<script id="framer-bp-fix">
(function(){var bp=${JSON.stringify(breakpoints)};function applyFramerBreakpoint(){var root=document.querySelector('[data-framer-root]');if(!root)return;for(var i=0;i<bp.length;i++){if(window.matchMedia(bp[i].mediaQuery).matches){bp.forEach(function(b){root.classList.remove('framer-'+b.hash)});root.classList.add('framer-'+bp[i].hash);return;}}bp.forEach(function(b){root.classList.remove('framer-'+b.hash)});root.classList.add('framer-'+bp[0].hash);}applyFramerBreakpoint();window.addEventListener('resize',applyFramerBreakpoint);})();
</script>`;
      html = html.replace('</body>', switcherScript + '</body>');
    }
  }

  return html;
}

// ─── Asset downloader ──────────────────────────────────────────────────────

async function downloadAsset(urlStr) {
  if (downloadedAssets.has(urlStr)) return downloadedAssets.get(urlStr);

  const u = new URL(urlStr);
  const localPath    = path.join(OUT_DIR, u.pathname);
  const relativePath = u.pathname;

  // Mark early to prevent concurrent duplicate downloads
  downloadedAssets.set(urlStr, relativePath);

  try {
    if (!fs.existsSync(localPath)) {
      ensureDir(localPath);
      const res = await fetch(urlStr, { timeout: 20000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.buffer();
      fs.writeFileSync(localPath, buf);
      console.log(`  ↓  ${relativePath}`);
    }

    // Scan CSS files for nested url() references
    if (/\.css$/i.test(urlStr)) {
      await processCssAssets(localPath, urlStr);
    }
    // Scan JS/MJS modules for relative ES import statements
    if (/\.m?js$/i.test(urlStr)) {
      await processModuleImports(localPath, urlStr);
    }
  } catch (err) {
    console.warn(`  ✗  failed: ${urlStr} — ${err.message}`);
  }

  return relativePath;
}

// Scan a downloaded JS/MJS module for relative ES import statements and download them
async function processModuleImports(jsFilePath, jsUrl) {
  const src = fs.readFileSync(jsFilePath, 'utf8');
  // Match: import ... from "./foo.mjs"  or  import("./foo.mjs")
  const importPattern = /(?:import\s+[^"']*from\s+|import\s*\()\s*["'](\.{1,2}\/[^"']+)["']/g;
  const imports = [];
  let m;
  while ((m = importPattern.exec(src)) !== null) {
    const resolved = resolveUrl(m[1], jsUrl);
    if (resolved && isAsset(resolved)) imports.push(resolved);
  }
  const limit = pLimit(CONCURRENCY);
  await Promise.all(imports.map(u => limit(() => downloadAsset(u))));
}

// Scan a downloaded CSS file and download any url(...) referenced assets
async function processCssAssets(cssFilePath, cssUrl) {
  let css = fs.readFileSync(cssFilePath, 'utf8');
  const urlPattern = /url\(\s*['"]?([^'"\s)]+)['"]?\s*\)/g;
  const replacements = [];
  let match;

  while ((match = urlPattern.exec(css)) !== null) {
    const raw = match[1];
    const resolved = resolveUrl(raw, cssUrl);
    if (resolved && isAsset(resolved)) {
      replacements.push({ raw, resolved, full: match[0] });
    }
  }

  const limit = pLimit(CONCURRENCY);
  await Promise.all(
    replacements.map(({ resolved, raw, full }) =>
      limit(async () => {
        const localRel = await downloadAsset(resolved);
        css = css.split(full).join(full.replace(raw, localRel));
      })
    )
  );

  fs.writeFileSync(cssFilePath, css, 'utf8');
}

// ─── HTML rewriter ─────────────────────────────────────────────────────────

function rewriteHtml($, pageUrl) {
  // Attributes that may hold asset or page URLs
  const attrTargets = [
    ['img',    'src'],
    ['img',    'srcset'],
    ['source', 'src'],
    ['source', 'srcset'],
    ['link',   'href'],
    ['script', 'src'],
    ['video',  'src'],
    ['audio',  'src'],
    ['use',    'href'],
    ['use',    'xlink:href'],
  ];

  for (const [tag, attr] of attrTargets) {
    $(tag).each((_, el) => {
      const val = $(el).attr(attr);
      if (!val) return;

      if (attr === 'srcset') {
        const rewritten = val.split(',').map(part => {
          const trimmed = part.trim();
          const spaceIdx = trimmed.search(/\s/);
          const urlPart  = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
          const desc     = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx);
          const resolved = resolveUrl(urlPart, pageUrl);
          if (resolved && downloadedAssets.has(resolved)) {
            return `${downloadedAssets.get(resolved)}${desc}`;
          }
          return part;
        }).join(', ');
        $(el).attr(attr, rewritten);
      } else {
        const resolved = resolveUrl(val, pageUrl);
        if (resolved && downloadedAssets.has(resolved)) {
          $(el).attr(attr, downloadedAssets.get(resolved));
        }
      }
    });
  }

  // Rewrite inline style background-image url(...)
  $('[style]').each((_, el) => {
    let style = $(el).attr('style');
    if (!style) return;
    style = style.replace(/url\(\s*['"]?([^'"\s)]+)['"]?\s*\)/g, (match, raw) => {
      const resolved = resolveUrl(raw, pageUrl);
      if (resolved && downloadedAssets.has(resolved)) {
        return match.replace(raw, downloadedAssets.get(resolved));
      }
      return match;
    });
    $(el).attr('style', style);
  });

  // Remove Framer platform runtime / telemetry scripts
  $('script').each((_, el) => {
    const src   = $(el).attr('src') || '';
    const inner = $(el).html() || '';
    if (
      (src.includes('framer.com') && src.includes('static')) ||
      inner.includes('framer.com/events') ||
      inner.includes('__framer_require__') ||
      inner.includes('framerusercontent.com/sites')
    ) {
      $(el).remove();
    }
  });

  return $.html();
}

// ─── Asset extractor ───────────────────────────────────────────────────────

function extractAssetUrls($, pageUrl) {
  const assets = new Set();

  const selectors = [
    ['img',                       'src'],
    ['source',                    'src'],
    ['link[rel="stylesheet"]',    'href'],
    ['link[rel="preload"]',       'href'],
    ['link[rel="modulepreload"]', 'href'],
    ['link[rel="icon"]',          'href'],
    ['link[rel="apple-touch-icon"]', 'href'],
    ['script[src]',               'src'],
    ['video',                     'src'],
    ['audio',                     'src'],
  ];

  for (const [sel, attr] of selectors) {
    $(sel).each((_, el) => {
      const resolved = resolveUrl($(el).attr(attr), pageUrl);
      if (resolved) assets.add(resolved);
    });
  }

  // srcset
  $('[srcset]').each((_, el) => {
    const srcset = $(el).attr('srcset') || '';
    for (const part of srcset.split(',')) {
      const [u] = part.trim().split(/\s+/);
      const resolved = resolveUrl(u, pageUrl);
      if (resolved) assets.add(resolved);
    }
  });

  // Inline style url()
  $('[style]').each((_, el) => {
    const style = $(el).attr('style') || '';
    const urlPattern = /url\(\s*['"]?([^'"\s)]+)['"]?\s*\)/g;
    let m;
    while ((m = urlPattern.exec(style)) !== null) {
      const resolved = resolveUrl(m[1], pageUrl);
      if (resolved) assets.add(resolved);
    }
  });

  return [...assets];
}

// ─── Link extractor ────────────────────────────────────────────────────────

function extractLinks($, pageUrl) {
  const links = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const resolved = resolveUrl(href, pageUrl);
    if (resolved && isInternalPage(resolved)) {
      const clean = new URL(resolved);
      clean.hash = '';
      clean.search = '';
      links.push(clean.href);
    }
  });
  return links;
}

// ─── Sitemap discovery ─────────────────────────────────────────────────────

async function discoverSitemapUrls() {
  try {
    const res = await fetch(`${BASE_URL}/sitemap.xml`, { timeout: 10000 });
    if (!res.ok) return [];
    const xml = await res.text();
    const matches = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)];
    return matches
      .map(m => m[1].trim())
      .filter(u => isInternalPage(u));
  } catch {
    return [];
  }
}

// ─── Page renderer ─────────────────────────────────────────────────────────

async function renderPage(url) {
  // Always render at 1440px wide — matches Framer's desktop breakpoint
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    // Block known analytics/tracking to speed up crawl
    await page.route(/(google-analytics\.com|googletagmanager\.com|hotjar\.com|segment\.com|clarity\.ms)/, route => route.abort());

    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });

    // Extra wait for any deferred JS (animations, lazy loaders)
    await page.waitForTimeout(800);

    return await page.content();
  } finally {
    await page.close();
    await context.close();
  }
}

// ─── Core page crawler ─────────────────────────────────────────────────────

async function crawlPage(url) {
  const normalUrl = (() => {
    const u = new URL(url);
    u.hash = '';
    u.search = '';
    return u.href;
  })();

  if (visitedPages.has(normalUrl)) return;
  visitedPages.add(normalUrl);

  console.log(`\n📄 ${normalUrl}`);

  let html;
  try {
    html = await renderPage(normalUrl);
  } catch (err) {
    console.error(`  ✗ render failed: ${err.message}`);
    return;
  }

  const $ = cheerio.load(html);

  // Enqueue newly discovered internal pages
  for (const link of extractLinks($, normalUrl)) {
    if (!visitedPages.has(link)) pageQueue.push(link);
  }

  // Download all assets referenced on this page
  const assetUrls = extractAssetUrls($, normalUrl);
  const limit     = pLimit(CONCURRENCY);
  await Promise.all(assetUrls.map(u => limit(() => downloadAsset(u))));

  // Rewrite HTML and save
  let rewrittenHtml = rewriteHtml($, normalUrl);
  rewrittenHtml = patchHtml(rewrittenHtml);
  const localPath     = urlToLocalPath(normalUrl);
  ensureDir(localPath);
  fs.writeFileSync(localPath, rewrittenHtml, 'utf8');
  console.log(`  ✓ saved  ${urlToRelativePath(normalUrl)}`);
}

// ─── ZIP ───────────────────────────────────────────────────────────────────

function createZip() {
  return new Promise((resolve, reject) => {
    const output  = fs.createWriteStream(ZIP_PATH);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(OUT_DIR, false);
    archive.finalize();
  });
}

// ─── Entry point ───────────────────────────────────────────────────────────

async function run() {
  console.log(`\n🕷  Exporting: ${INPUT_URL}`);
  console.log(`   Output    : ${OUT_DIR}`);
  console.log(`   ZIP       : ${ZIP_PATH}\n`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Use the full Chrome for Testing binary (already downloaded) so that
  // the separate chromium-headless-shell binary is not required.
  let executablePath;
  try {
    const cacheDir = path.join(
      process.env.HOME || process.env.USERPROFILE || '',
      'Library', 'Caches', 'ms-playwright'
    );
    const dirs = fs.readdirSync(cacheDir)
      .filter(d => d.startsWith('chromium-') && !d.includes('headless'))
      .sort()
      .reverse(); // newest first
    for (const dir of dirs) {
      // Try both arm64 (Apple Silicon) and x64 (Intel)
      for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64']) {
        const candidate = path.join(
          cacheDir, dir, arch,
          'Google Chrome for Testing.app', 'Contents', 'MacOS',
          'Google Chrome for Testing'
        );
        if (fs.existsSync(candidate)) { executablePath = candidate; break; }
      }
      if (executablePath) break;
    }
  } catch { /* fall back to Playwright default */ }

  if (executablePath) {
    console.log(`   Browser: ${executablePath}`);
  }

  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  // Seed from sitemap
  const sitemapUrls = await discoverSitemapUrls();
  if (sitemapUrls.length > 0) {
    console.log(`📋 Sitemap: ${sitemapUrls.length} URL(s) found`);
    for (const u of sitemapUrls) {
      if (!visitedPages.has(u)) pageQueue.push(u);
    }
  } else {
    console.log('📋 No sitemap found — crawling from root only');
  }

  // BFS over all discovered pages
  const limit = pLimit(CONCURRENCY);
  while (pageQueue.length > 0) {
    const batch = pageQueue.splice(0, CONCURRENCY);
    await Promise.all(batch.map(url => limit(() => crawlPage(url))));
  }

  await browser.close();

  // Package
  console.log(`\n📦 Creating ZIP...`);
  await createZip();

  console.log(`\n✅ Export complete`);
  console.log(`   Pages  : ${visitedPages.size}`);
  console.log(`   Assets : ${downloadedAssets.size}`);
  console.log(`   Folder : ${OUT_DIR}`);
  console.log(`   ZIP    : ${ZIP_PATH}`);
  console.log(`\n   → Drag the ZIP to netlify.com/drop  or  run: npx vercel ${OUT_DIR} --prod\n`);
}

run().catch(err => {
  console.error('\n💥 Fatal error:', err.message);
  process.exit(1);
});
