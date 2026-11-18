import assert from 'node:assert/strict';
import test from 'node:test';
import {requirePlannedModule} from './helpers/planned-module.mjs';
import {index} from './helpers/startup.mjs';

// Proposed port: createSnapshotCache(storage).save(snapshot) / load().
// storage.get/set are async structured-clone operations; one snapshot is one atomic record.
// This is NOT an IndexedDB browser integration test (see STARTUP_TESTS.md).
const snapshot = () => ({schema:1,index:structuredClone(index),date:'2026-10-02',depth:20,timeMode:'recent',
  frame:{source:'analysis',time:'2026-10-02',resolutionDegrees:.25,depthRange:[19.5,20.5],
    cells:[{longitude:120.125,latitude:25.125,combination:'o2',eventIds:['oxygen'],affectedFraction:1,valid:true}]},
  events:[],complete:true});
function storage() {
  const records = new Map();
  return {
    async get(key) {return structuredClone(records.get(key));},
    async set(key,value) {records.set(key,structuredClone(value));},
  };
}

test('4: a new cache instance restores a complete snapshot from persistent storage', async () => {
  const {createSnapshotCache} = await requirePlannedModule('src/lib/analysisSnapshotCache.ts');
  const disk = storage(), expected = snapshot();
  await createSnapshotCache(disk).save(expected);
  const restored = await createSnapshotCache(disk).load();
  assert.deepEqual(restored,expected);
  restored.frame.cells.length = 0;
  assert.equal((await createSnapshotCache(disk).load()).frame.cells.length,1,'Readers must not mutate the stored snapshot');
});

test('4: incomplete or mismatched snapshots never replace the last complete snapshot', async () => {
  const {createSnapshotCache} = await requirePlannedModule('src/lib/analysisSnapshotCache.ts');
  const cache = createSnapshotCache(storage()), valid = snapshot();
  await cache.save(valid);
  for (const invalid of [
    {...snapshot(),complete:false},
    {...snapshot(),date:'2026-10-03'},
    {...snapshot(),depth:50},
    {...snapshot(),schema:999},
  ]) {
    await assert.rejects(cache.save(invalid));
    assert.deepEqual(await cache.load(),valid);
  }
});

test('4: unavailable or full persistent storage is nonfatal and reads as a cache miss', async () => {
  const {createSnapshotCache} = await requirePlannedModule('src/lib/analysisSnapshotCache.ts');
  const cache = createSnapshotCache({
    async get() {throw new Error('Storage disabled');},
    async set() {throw new DOMException('Storage full','QuotaExceededError');},
  });
  assert.equal(await cache.load(),null);
  await assert.doesNotReject(cache.save(snapshot()));
});
