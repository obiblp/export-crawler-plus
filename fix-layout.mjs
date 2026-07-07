// fix-layout.mjs
// Patches an exported Framer site's index.html for correct local rendering:
//   1. Adds initial-scale=1 to viewport meta
//   2. Injects a tiny breakpoint-class-switcher script (runs before Framer hydrates)
//   3. Downloads all missing framerusercontent.com font .woff2 files
// Usage: node fix-layout.mjs <export-folder>

import fs from 'fs';
import path from 'path';
import fetch from 'node-fetch';

const exportDir = process.argv[2];
if (!exportDir) {
  console.error('Usage: node fix-layout.mjs <export-folder>');
  process.exit(1);
}

const htmlPath = path.join(exportDir, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');

// ─── 1. Fix viewport meta ───────────────────────────────────────────────────
if (!html.includes('initial-scale')) {
  html = html.replace(
    '<meta name="viewport" content="width=device-width">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">'
  );
  console.log('✓ Added initial-scale=1 to viewport meta');
} else {
  console.log('  viewport already has initial-scale');
}

// ─── 2. Inject breakpoint class switcher ────────────────────────────────────
// Reads the breakpoints from data-framer-hydrate-v2 and applies the correct
// class to [data-framer-root] based on matchMedia, BEFORE React hydrates.
// This prevents a flash of the wrong breakpoint layout.
const hydrateMatch = html.match(/data-framer-hydrate-v2="([^"]+)"/);
if (hydrateMatch) {
  const hydrateData = JSON.parse(hydrateMatch[1].replace(/&quot;/g, '"'));
  const breakpoints = hydrateData.breakpoints || [];

  const switcherScript = `<script>
(function(){
  var bp=${JSON.stringify(breakpoints)};
  var root=document.querySelector('[data-framer-root]');
  if(!root||!bp.length)return;
  function applyBreakpoint(){
    for(var i=0;i<bp.length;i++){
      if(window.matchMedia(bp[i].mediaQuery).matches){
        // Remove all breakpoint hash classes, add the matching one
        bp.forEach(function(b){root.classList.remove('framer-'+b.hash)});
        root.classList.add('framer-'+bp[i].hash);
        return;
      }
    }
    // No media query matched — use the first (largest/desktop) breakpoint
    bp.forEach(function(b){root.classList.remove('framer-'+b.hash)});
    root.classList.add('framer-'+bp[0].hash);
  }
  applyBreakpoint();
  window.addEventListener('resize',applyBreakpoint);
})();
</script>`;

  if (!html.includes('applyBreakpoint')) {
    // Inject right after the opening <body> tag
    html = html.replace('<body>', '<body>' + switcherScript);
    console.log('✓ Injected breakpoint class switcher script');
  } else {
    console.log('  breakpoint switcher already present');
  }
} else {
  console.log('  could not find hydrate data — skipping breakpoint fix');
}

// ─── 3. Download missing woff2 fonts from framerusercontent.com ─────────────
const fontsDir = path.join(exportDir, 'assets');
fs.mkdirSync(fontsDir, { recursive: true });

const fontUrls = [...new Set(
  [...html.matchAll(/https:\/\/framerusercontent\.com\/assets\/[^"'\s)]+\.woff2/g)]
    .map(m => m[0])
)];

console.log(`\nDownloading ${fontUrls.length} font file(s)...`);
let fontCount = 0;
for (const url of fontUrls) {
  const filename = path.basename(new URL(url).pathname);
  const localPath = path.join(fontsDir, filename);
  const localHref = `/assets/${filename}`;

  if (!fs.existsSync(localPath)) {
    try {
      const res = await fetch(url, { timeout: 15000 });
      if (!res.ok) { console.warn(`  ✗ ${filename} → HTTP ${res.status}`); continue; }
      const buf = await res.buffer();
      fs.writeFileSync(localPath, buf);
      fontCount++;
    } catch (err) {
      console.warn(`  ✗ ${filename} → ${err.message}`);
      continue;
    }
  }
  // Rewrite the URL in the HTML
  html = html.split(url).join(localHref);
}
console.log(`  ↓ ${fontCount} new font(s) downloaded, all references rewritten`);

// ─── Save ────────────────────────────────────────────────────────────────────
fs.writeFileSync(htmlPath, html, 'utf8');
console.log('\n✅ index.html patched. Hard-refresh your browser (Cmd+Shift+R).');
