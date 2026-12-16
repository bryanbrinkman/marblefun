// Rebuilds the vendored three.js bundles in public/vendor from the npm package.
//
// The game page is one classic (non-module) script that expects a global
// `THREE`, and three.js has shipped only ES modules since r160. This bundles
// the module build into a classic script exposing everything on `THREE`, and
// the GLTF loader (examples/jsm) into a second classic script that attaches
// itself as `THREE.GLTFLoader` — loaded on demand, only when a marble wears a
// 3D model.
//
//   npm install --no-save three@0.187.0 esbuild
//   node scripts/vendor-three.mjs
//
// Changing the three.js version can change the look (and, in principle, the
// curve maths the physics leans on): after a rebuild run `npm run test:replay`
// — recorded races must replay identically — and compare screenshots.
import { build } from 'esbuild';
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

await build({
  ...common,
  // A plain, extensible object (not the frozen-looking module namespace), so
  // the loader below can attach itself.
  stdin: { contents: "import * as T from 'three'; globalThis.THREE = Object.assign({}, T);", resolveDir: root },
  outfile: path.join(out, 'three.min.js'),
});
await build({
  ...common,
  stdin: { contents: "import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'; globalThis.THREE.GLTFLoader = GLTFLoader;", resolveDir: root },
  plugins: [{ name: 'jsm', setup(b) { b.onResolve({ filter: /^three\/examples\// }, (a) => ({ path: path.join(root, 'node_modules', a.path) })); } }, useGlobalThree],
  outfile: path.join(out, 'GLTFLoader.js'),
});
console.log('wrote public/vendor/three.min.js and public/vendor/GLTFLoader.js');
