'use strict';

// Fingerprinted asset URLs (src/assets.js).

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssets } = require('../src/assets');

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'marble-assets-')));
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
write('app.js', 'console.log(1)');
write('style.css', 'body{}');
write('logo.webp', 'RIFF');
write('vendor/lib.js', 'lib');
write('sub/page.html', '<script src="../app.js"></script><img src="pic.png"><script src="/vendor/lib.js"></script>');
write('sub/pic.png', 'PNG');
write('other.html', '<p>hi</p>');
fs.writeFileSync(path.join(dir, '..', 'outside-' + path.basename(dir) + '.js'), 'secret');

console.log('asset fingerprint tests\n');
const assets = createAssets(dir);
const h = (rel) => assets.hashOf(path.join(dir, rel));

check('local scripts, styles and images get their content hash; everything else is left alone', () => {
  const html = [
    '<link rel="stylesheet" href="style.css" />',
    "<script src='app.js'></script>",
    '<script src="/vendor/lib.js"></script>',
    '<img src="logo.webp" alt="">',
    '<a href="other.html">page</a>', // pages are not pinned
    '<link rel="canonical" href="https://marblerun.fun/app.js" />', // another origin
    '<script src="//cdn.example/app.js"></script>',
    '<script src="app.js?x=1"></script>', // already has a query
    '<img src="missing.png">', // no such file
    '<img src="data:image/png;base64,AAAA">',
    '<img src="${m.img}.png">', // a template placeholder in inline script
    '<script src="../outside-' + path.basename(dir) + '.js"></script>', // outside the public directory
    "<script>s.src = 'app.js'; t.href = \"style.css\";</script>", // script code, not markup
  ].join('\n');
  const { html: out, deps } = assets.stamp(html, dir);
  const lines = out.split('\n');
  assert.strictEqual(lines[0], `<link rel="stylesheet" href="style.css?v=${h('style.css')}" />`);
  assert.strictEqual(lines[1], `<script src='app.js?v=${h('app.js')}'></script>`);
  assert.strictEqual(lines[2], `<script src="/vendor/lib.js?v=${h('vendor/lib.js')}"></script>`);
  assert.strictEqual(lines[3], `<img src="logo.webp?v=${h('logo.webp')}" alt="">`);
  assert.deepStrictEqual(lines.slice(4), html.split('\n').slice(4), 'the rest is untouched');
  assert.strictEqual(deps.length, 4);
  assert.match(h('app.js'), /^[0-9a-f]{10}$/);
});

check('relative URLs resolve from the page\'s own directory', () => {
  const pg = assets.page(path.join(dir, 'sub', 'page.html'));
  assert.strictEqual(pg.body.toString(), `<script src="../app.js?v=${h('app.js')}"></script><img src="pic.png?v=${h('sub/pic.png')}"><script src="/vendor/lib.js?v=${h('vendor/lib.js')}"></script>`);
});

check('a changed asset changes its fingerprint, and the ETag of every page that names it', () => {
  const file = path.join(dir, 'sub', 'page.html');
  const before = assets.page(file);
  assert.strictEqual(assets.page(file), before, 'unchanged → served from cache');
  const old = h('app.js');
  assert.ok(assets.isCurrent(path.join(dir, 'app.js'), old));
  write('app.js', 'console.log(2) // longer');
  const now = h('app.js');
  assert.notStrictEqual(now, old);
  assert.ok(!assets.isCurrent(path.join(dir, 'app.js'), old), 'the old fingerprint is no longer pinned');
  assert.ok(assets.isCurrent(path.join(dir, 'app.js'), now));
  const after = assets.page(file);
  assert.notStrictEqual(after.etag, before.etag);
  assert.ok(after.body.toString().includes(`app.js?v=${now}`));
});

check('only real static files are ever pinned', () => {
  assert.ok(!assets.isCurrent(path.join(dir, 'app.js'), null));
  assert.ok(!assets.isCurrent(path.join(dir, 'app.js'), ''));
  assert.ok(!assets.isCurrent(path.join(dir, 'nope.js'), 'abc'));
  assert.ok(!assets.isCurrent(path.join(dir, 'other.html'), assets.hashOf(path.join(dir, 'other.html'))), 'pages are never pinned');
});

fs.rmSync(path.join(dir, '..', 'outside-' + path.basename(dir) + '.js'), { force: true });
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed`);
