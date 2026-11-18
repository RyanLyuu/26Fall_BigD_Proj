import assert from 'node:assert/strict';
import { build } from 'esbuild';

let instance = 0;
const bundles = new Map();
// Fresh module state per test: queues, caches and Zustand state cannot leak.
export async function freshModule(path) {
  if (!bundles.has(path)) bundles.set(path, build({
    entryPoints: [path], bundle: true, write: false, platform: 'node', format: 'esm',
  }).then(result => Buffer.from(result.outputFiles[0].text).toString('base64')));
  return import(`data:text/javascript;base64,${await bundles.get(path)}#test-${++instance}`);
}
export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export const turn = () => new Promise(resolve => setImmediate(resolve));
// Event-loop turns, not an elapsed-time performance threshold.
export async function eventually(predicate, message) {
  for (let i = 0; i < 40; i++) {
    if (predicate()) return;
    await turn();
  }
  assert.ok(predicate(), message);
}
export const json = data => new Response(JSON.stringify(data), { headers: {'content-type': 'application/json'} });
export function fakeFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}
export const revision = 'a'.repeat(24);
export const tile = {tile: 'y000-x000', bounds: [120,121,25,26], object: 'b'.repeat(24), name: '2026-10-02-20'};
export const native = {time:'2026-10-02', depth:20, gridStage:'ocetrac_processed_events', cells:[[120.125,25.125,2,['oxygen'],1]]};
export const values = {time:native.time, depth:20, version:1, metric:'mean_positive_threshold_excess_std',
  cells:[[120.125,25.125,30,170,7.9,29,200,8,1,10,.1,3]]};
export const index = {schema:1, revision, gridStage:'ocetrac_processed_events', generatedAt:'2026-10-03T00:00:00Z',
  nativeResolution:.25, depths:[20], limitations:[], frames:[{
    mode:'recent', date:native.time, depth:20, knownCells:1, anomalyCells:1, forecast:false, tiles:[tile],
  }]};
export function route(url) {
  if (url.endsWith('/status.json')) return {status:'complete',phase:'published'};
  if (url.endsWith('/latest.json')) return {revision,index:`generations/${revision}.json`};
  if (url.includes('/generations/')) return index;
  const slice = url.match(/\/(\d{4}-\d{2}-\d{2})-(\d+)-(native|values-v1)\.json$/);
  if (slice) return {...(slice[3] === 'native' ? native : values),time:slice[1],depth:Number(slice[2])};
  if (url.endsWith('/events.json')) return [];
  throw new Error(`Unexpected test request: ${url}`);
}
