'use strict';

// public/vendor/three.min.js carries only the parts of three.js that are
// used (scripts/vendor-three.mjs). A page that starts using another class
// would get `undefined` at run time — this catches it at test time instead.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const ctx = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(root, 'public', 'vendor', 'three.min.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'public', 'vendor', 'GLTFLoader.js'), 'utf8'), ctx);
const THREE = ctx.THREE;

console.log('vendored three.js tests\n');

const missing = [];
let files = 0;
for (const dir of ['public', 'src', 'test']) {
  for (const f of fs.readdirSync(path.join(root, dir))) {
    if (!/\.(html|js|mjs)$/.test(f) || f === 'vendor.test.js') continue;
    files++;
    const text = fs.readFileSync(path.join(root, dir, f), 'utf8');
    for (const m of text.matchAll(/\bTHREE\.([A-Za-z_$][\w$]*)/g)) if (!(m[1] in THREE)) missing.push(`${dir}/${f}: THREE.${m[1]}`);
  }
}
const real = [...new Set(missing)];
assert.deepStrictEqual(real, [], 'used but not in the bundle — run `node scripts/vendor-three.mjs`:\n  ' + real.join('\n  '));
console.log(`  ✅ every THREE.* name used in ${files} files is in the bundle (${Object.keys(THREE).length} names, r${THREE.REVISION})`);

assert.strictEqual(typeof THREE.GLTFLoader, 'function');
assert.strictEqual(typeof new THREE.GLTFLoader().parse, 'function');
console.log('  ✅ the GLTF loader attaches to the same THREE and constructs');

console.log('\n2 passed');
