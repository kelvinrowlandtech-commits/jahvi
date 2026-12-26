import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIST = path.resolve('../backend/engine_dist');

for (const name of ['detect']) {
  test(`${name}.js loads as a worker script and listens for a message`, () => {
    const posted = [];
    const sandbox = { self: null, postMessage: (m) => posted.push(m), console, setTimeout, clearTimeout, TextDecoder, TextEncoder, URL, Blob, queueMicrotask,
      navigator: { userAgent: 'node' }, performance, Uint8Array, Float32Array };
    sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.window = undefined;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(DIST, `${name}.js`), 'utf8'), sandbox, { timeout: 60000 });
    assert.equal(typeof sandbox.onmessage, 'function');
  });
}

test('export.js is a module exposing runExport and supportReport', async () => {
  const mod = await import(pathToFileURL(path.join(DIST, 'export.js')).href);
  assert.equal(typeof mod.runExport, 'function');
  assert.equal(typeof mod.supportReport, 'function');
  assert.equal(mod.supportReport().ok, false);              // no WebCodecs in Node: reports it instead of crashing
});

