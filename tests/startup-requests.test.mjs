import assert from 'node:assert/strict';
import test from 'node:test';
import {freshModule, deferred, turn, eventually, json, fakeFetch, tile, native, values, route} from './helpers/startup.mjs';

// No real network and no elapsed-time speed assertions. Held promises establish causality.
test('2: a stalled optional status request must not delay a complete published frame', async t => {
  const {useAnalysisStore:store} = await freshModule('src/store/useAnalysisStore.ts');
  const status = deferred();
  fakeFetch(t, url => url.endsWith('/status.json') ? status.promise : Promise.resolve(json(route(url))));
  const refresh = store.getState().refresh();
  try {
    await eventually(() => store.getState().gridFrame.cells.length === 1,
      'Published grid must render before status.json resolves');
    assert.equal(store.getState().gridFrame.time, native.time);
    assert.equal(store.getState().isRunning, false);
  } finally {
    status.resolve(json({status:'complete',phase:'published'}));
    await refresh;
  }
});

test('2: native geometry and aligned values start together, but commit only after both arrive', async t => {
  const {getCells} = await freshModule('src/lib/analysisApi.ts');
  const geometry = deferred(), measurements = deferred(), calls = [];
  fakeFetch(t, url => {
    calls.push(url);
    return url.endsWith('-native.json') ? geometry.promise : measurements.promise;
  });
  let committed = false;
  const task = getCells([tile], undefined, 1).then(cells => { committed = true; return cells; });
  try {
    await eventually(() => calls.length === 2, 'Values download must start while geometry is still pending');
    measurements.resolve(json(values));
    await turn();
    assert.equal(committed, false, 'A half-loaded tile must not be published');
    geometry.resolve(json(native));
    assert.deepEqual((await task)[0].measurements.values, [30,170,7.9]);
  } finally {
    geometry.resolve(json(native)); measurements.resolve(json(values)); await task;
  }
});

test('2: one six-request budget covers geometry, values, catalogues and event details', async t => {
  const api = await freshModule('src/lib/analysisApi.ts');
  const gate = deferred();
  let active = 0, maximum = 0;
  const calls = [];
  fakeFetch(t, async url => {
    calls.push(url); maximum = Math.max(maximum, ++active);
    await gate.promise;
    active--;
    return json(url.endsWith('/detail.json') ? {timeline:[],profiles:{}} : route(url));
  });
  const tiles = Array.from({length:10}, (_, i) => ({...tile, object:i.toString(16).padStart(24,'0')}));
  const work = [api.getCells(tiles, undefined, 1), ...tiles.map(api.getCatalogue),
    ...tiles.map(item => api.getJSON(api.objectURL(item, 'detail')))];
  try {
    await eventually(() => calls.length >= 6, 'Independent downloads should fill the six request slots');
    assert.equal(active, 6, 'Catalogue/detail downloads must share the limit with tiles');
  } finally {
    gate.resolve(); await Promise.allSettled(work);
  }
  assert.equal(maximum, 6);
  assert.equal(calls.length, 40, 'Every native/value/catalogue/detail resource must eventually load');
});

test('2: concurrent readers of the same versioned resource share one HTTP request', async t => {
  const {getJSON, objectURL} = await freshModule('src/lib/analysisApi.ts');
  const gate = deferred(); let calls = 0;
  fakeFetch(t, async () => { calls++; await gate.promise; return json(native); });
  const requests = [getJSON(objectURL(tile,'same-native')), getJSON(objectURL(tile,'same-native'))];
  try {
    await eventually(() => calls > 0, 'Resource request should start');
    assert.equal(calls, 1, 'Duplicate subscribers must not consume two network slots');
  } finally { gate.resolve(); await Promise.allSettled(requests); }
  assert.deepEqual(...await Promise.all(requests));
});

test('2: aborting one shared-resource subscriber preserves the other reader', async t => {
  const {getJSON, objectURL} = await freshModule('src/lib/analysisApi.ts');
  const gate = deferred(), controller = new AbortController(); let calls = 0;
  fakeFetch(t, async (_url, options = {}) => {
    calls++;
    await Promise.race([gate.promise, new Promise((_, reject) => {
      if (options.signal?.aborted) reject(new DOMException('Aborted','AbortError'));
      else options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted','AbortError')), {once:true});
    })]);
    return json(native);
  });
  const first = getJSON(objectURL(tile,'shared-native'), controller.signal);
  const second = getJSON(objectURL(tile,'shared-native'));
  const cancelled = assert.rejects(first, {name:'AbortError'});
  try {
    await eventually(() => calls > 0, 'Download should start');
    controller.abort(); gate.resolve();
    await cancelled;
    assert.deepEqual(await second, native);
    assert.equal(calls, 1, 'Surviving reader should reuse the original download');
  } finally { controller.abort(); gate.resolve(); await Promise.allSettled([cancelled, first, second]); }
});

test('2: an already aborted request performs no network IO', async t => {
  const {getCells} = await freshModule('src/lib/analysisApi.ts');
  let calls = 0;
  fakeFetch(t, async () => { calls++; return json(native); });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(getCells([tile], controller.signal, 1), {name:'AbortError'});
  assert.equal(calls, 0);
});
