'use strict';
const assert = require('node:assert/strict');
const { Worker: NodeWorker } = require('node:worker_threads');
const { resolveObjectURL } = require('node:buffer');
const P = require('../js/photo3d.js');

// Run the exact Blob worker source in a real Node thread, adapting only the Web
// Worker transport. This also exercises buildAsync's browser-side lifecycle.
const createURL = URL.createObjectURL, revokeURL = URL.revokeObjectURL;
const urls = new Set();
let live = 0;
URL.createObjectURL = blob => { const url = createURL(blob); urls.add(url); return url; };
URL.revokeObjectURL = url => { urls.delete(url); revokeURL(url); };
class BrowserWorker {
  constructor(url) {
    this.closed = false; this.queue = []; live++;
    resolveObjectURL(url).text().then(source => {
      if (this.closed) return;
      const shim = `const {parentPort} = require('node:worker_threads');
        globalThis.self = {postMessage: (data, transfer) => parentPort.postMessage(data, transfer)};
        parentPort.on('message', data => self.onmessage({data}));\n`;
      this.thread = new NodeWorker(shim + source, { eval: true });
      this.thread.on('message', data => this.onmessage?.({ data }));
      this.thread.on('error', err => this.onerror?.({ message: err.message, preventDefault() {} }));
      for (const data of this.queue) this.thread.postMessage(data);
      this.queue = [];
    }).catch(err => this.onerror?.({ message: err.message }));
  }
  postMessage(data) {
    const copy = structuredClone(data);
    if (this.thread) this.thread.postMessage(copy); else this.queue.push(copy);
  }
  terminate() {
    if (this.closed) return;
    this.closed = true; live--; this.thread?.terminate();
  }
}
const mask = (w, h) => ({ w, h, a: new Uint8Array(w * h).fill(1) });
const views = { left: { mask: mask(20, 10), flip: true }, front: { mask: mask(8, 10) } };
const clean = () => { assert.equal(live, 0, 'workers terminated'); assert.equal(urls.size, 0, 'Blob URLs revoked'); };
(async () => {
  global.Worker = BrowserWorker;
  const options = { cells: 24, name: 'Worker test' };
  const expected = P.build(views, 4.5, options), progress = [];
  const actual = await P.buildAsync(views, 4.5, options, { onProgress: p => progress.push(p) });
  assert.deepEqual(actual, expected);
  assert.deepEqual(progress.map(p => p.value), [0, 1, 2, 3]);
  assert.ok(progress.every(p => typeof p.stage === 'string' && p.stage.length));
  assert.equal(views.left.mask.a.byteLength, 200, 'preview masks not detached');
  assert.ok(views.left.mask.a.every(v => v === 1), 'preview masks unchanged');
  clean();
  console.log('PASS real worker matches synchronous build, reports stages and preserves input masks');

  await assert.rejects(P.buildAsync({}, 4.5), /side or a top picture/);
  clean();
  // A failed job must not prevent a subsequent build.
  assert.deepEqual(await P.buildAsync(views, 4.5, options), expected);
  clean();
  console.log('PASS worker build errors propagate and a fresh build succeeds');

  const before = new AbortController(); before.abort();
  await assert.rejects(P.buildAsync(views, 4.5, options, { signal: before.signal }), { name: 'AbortError' });
  clean();
  const during = new AbortController();
  await assert.rejects(P.buildAsync(views, 4.5, options, {
    signal: during.signal, onProgress() { during.abort(); },
  }), { name: 'AbortError' });
  clean();
  console.log('PASS cancellation before and during the worker build cleans up resources');

  await assert.rejects(P.buildAsync(views, 4.5, { bad: () => {} }), /clone/i);
  clean();
  global.Worker = class { constructor() { throw new Error('Worker blocked'); } };
  await assert.rejects(P.buildAsync(views, 4.5), /Worker blocked/);
  clean();
  delete global.Worker;
  await assert.rejects(P.buildAsync(views, 4.5), /Web Worker/);
  clean();
  console.log('PASS serialization, startup and unsupported-worker errors reject without a blocking fallback');
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => {
  delete global.Worker;
  URL.createObjectURL = createURL; URL.revokeObjectURL = revokeURL;
});
