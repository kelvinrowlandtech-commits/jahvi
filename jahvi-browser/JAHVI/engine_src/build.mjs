// Builds the three engine modules into ../backend/engine_dist
//   analyze.js  (module Worker)  song measuring + beat model - onnxruntime-web + Mediabunny (plus ort.wasm)
//   detect.js   (Web Worker)     headshot cropping - Mediabunny
//   export.js   (ES module)   the export engine - Mediabunny + WebGL
// Our own code is obfuscated first (libraries are only minified). READABLE=1 skips obfuscation for debugging.
import * as esbuild from 'esbuild';
import JavaScriptObfuscator from 'javascript-obfuscator';
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve('../backend/engine_dist');
const TMP = path.resolve('.build');
const readable = process.env.READABLE === '1';

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

for (const file of fs.readdirSync('src')) {
  const code = fs.readFileSync(path.join('src', file), 'utf8');
  const result = readable ? code : JavaScriptObfuscator.obfuscate(code, {
    compact: true, simplify: true, target: 'browser',
    identifierNamesGenerator: 'hexadecimal',
    stringArray: true, stringArrayThreshold: 0.75, stringArrayEncoding: ['base64'], rotateStringArray: true, shuffleStringArray: true,
    controlFlowFlattening: false, deadCodeInjection: false, selfDefending: false, debugProtection: false,
    renameGlobals: false, renameProperties: false, transformObjectKeys: false,
  }).getObfuscatedCode();
  fs.writeFileSync(path.join(TMP, file), result);
}

const common = { bundle: true, platform: 'browser', target: ['es2022'], minify: true, legalComments: 'none', logLevel: 'warning',
  external: ['fs', 'path', 'crypto', 'ws'], define: { 'process.env.NODE_ENV': '"production"' } };

await esbuild.build({ ...common, entryPoints: [path.join(TMP, 'analyze_worker.js')], outfile: path.join(OUT, 'analyze.js'), format: 'esm',
  minify: false,   // minified, the audio loops ran ~17x slower in Chromium
  define: { 'import.meta.url': '"file:///jahvi-analyze.js"' },   // a blob: worker has no address of its own
  alias: { 'onnxruntime-web/wasm': path.resolve('node_modules/onnxruntime-web/dist/ort.wasm.bundle.min.mjs') } });
fs.copyFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', path.join(OUT, 'ort.wasm'));
fs.copyFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', path.join(OUT, 'ort.mjs'));
await esbuild.build({ ...common, entryPoints: [path.join(TMP, 'detect_worker.js')], outfile: path.join(OUT, 'detect.js'), format: 'iife' });
await esbuild.build({ ...common, entryPoints: [path.join(TMP, 'export.js')], outfile: path.join(OUT, 'export.js'), format: 'esm' });

fs.rmSync(TMP, { recursive: true, force: true });
for (const f of ['analyze.js', 'detect.js', 'export.js']) {
  console.log(f.padEnd(12), (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0).padStart(6), 'KB');
}
