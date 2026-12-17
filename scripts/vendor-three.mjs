// Rebuilds the vendored three.js bundles in public/vendor from the npm package.
//
// The game page is one classic (non-module) script that expects a global
// `THREE`, and three.js has shipped only ES modules since r160. This bundles
// the module build into a classic script exposing `THREE`, and the GLTF
// loader (examples/jsm) into a second classic script that attaches itself as
// `THREE.GLTFLoader` — loaded on demand, only when a marble wears a 3D model.
//
// Only the parts of three.js that are actually used go in: every `THREE.Name`
// written in the pages, scripts, server and tests, plus what the GLTF loader
// imports. The rest is left for the bundler to drop. So a page that starts
// using a new class needs this re-run — test/vendor.test.js fails until it is.
//
//   npm install --no-save three@0.187.0 esbuild
//   node scripts/vendor-three.mjs
//
// Changing the three.js version can change the look (and, in principle, the
// curve maths the physics leans on): after a rebuild run `npm run test:replay`
// — recorded races must replay identically — and compare screenshots.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public', 'vendor');
// `three` imports inside the loader resolve to the page's global, so the
// loader shares the one copy of the library the game already loaded.
const useGlobalThree = {
  name: 'three-global',
  setup(b) {
    b.onResolve({ filter: /^three$/ }, () => ({ path: 'three-global', namespace: 'three-global' }));
    b.onLoad({ filter: /.*/, namespace: 'three-global' }, () => ({ contents: 'module.exports = globalThis.THREE;', loader: 'js' }));
  },
};
const common = { bundle: true, format: 'iife', minify: true, legalComments: 'inline', logLevel: 'warning' };

// Which names does anything here ask of THREE?
const three = await import('three');
const used = new Set();
const scan = (dir) => {
  for (const f of fs.readdirSync(path.join(root, dir))) {
    if (!/\.(html|js|mjs)$/.test(f) || f === 'vendor.test.js') continue;
    const text = fs.readFileSync(path.join(root, dir, f), 'utf8');
    for (const m of text.matchAll(/\bTHREE\.([A-Za-z_$][\w$]*)/g)) used.add(m[1]);
  }
};
['public', 'src', 'test'].forEach(scan);
// …and of the `three` module, in the loader and the helpers it pulls in.
for (const f of ['loaders/GLTFLoader.js', 'utils/BufferGeometryUtils.js', 'utils/SkeletonUtils.js']) {
  const text = fs.readFileSync(path.join(root, 'node_modules', 'three', 'examples', 'jsm', f), 'utf8');
  for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'three'/g)) for (const n of m[1].split(',')) if (n.trim()) used.add(n.trim());
}
used.delete('GLTFLoader'); // attached by the second bundle
used.add('REVISION'); // so a running page can say which three.js it has
const names = [...used].filter((n) => n in three).sort();
const unknown = [...used].filter((n) => !(n in three)).sort();
if (unknown.length) console.log('not in three.js (ignored):', unknown.join(', '));

await build({
  ...common,
  // A plain, extensible object (not the frozen-looking module namespace), so
  // the loader below can attach itself.
  stdin: { contents: `import { ${names.join(', ')} } from 'three'; globalThis.THREE = { ${names.join(', ')} };`, resolveDir: root },
  outfile: path.join(out, 'three.min.js'),
});
await build({
  ...common,
  stdin: { contents: "import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'; globalThis.THREE.GLTFLoader = GLTFLoader;", resolveDir: root },
  plugins: [{ name: 'jsm', setup(b) { b.onResolve({ filter: /^three\/examples\// }, (a) => ({ path: path.join(root, 'node_modules', a.path) })); } }, useGlobalThree],
  outfile: path.join(out, 'GLTFLoader.js'),
});
console.log(`wrote public/vendor/three.min.js (${names.length} names) and public/vendor/GLTFLoader.js`);
