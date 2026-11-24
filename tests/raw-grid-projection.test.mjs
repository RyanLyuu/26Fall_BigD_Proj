import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule} from './helpers/startup.mjs';
const {gridVolume, gridVertices, gridProjector, homeCamera} = await freshModule('src/lib/rawGridProjection.ts');

test('跨日期变更点集不会改变跨日界线事件的位置或跨度', () => {
  const volume = gridVolume([179.5, -179.5, 10, 12], [1, 5, 20, 50]);
  const a = gridVertices(volume, [[179.75, 11, 1], [-179.75, 11, 1]]);
  const b = gridVertices(volume, [[-179.75, 11, 1]]);
  assert.equal(volume.east - volume.west, 1);
  assert.ok(a[0] < a[3]);
  assert.deepEqual(Array.from(a.slice(3)), Array.from(b));
});

test('实际水层间距按米线性映射，任何常用观察角都保持深度向下', () => {
  const volume = gridVolume([121, 123, 44, 45], [1, 5, 20]);
  const vertices = gridVertices(volume, [[122, 44.5, 1], [122, 44.5, 5], [122, 44.5, 20]]);
  for (const yaw of [-Math.PI, 0, Math.PI/2]) {
    const project = gridProjector(volume, {...homeCamera, yaw}, 900, 520).screen;
    const y = [0, 3, 6].map(i => project(vertices[i], vertices[i+1], vertices[i+2])[1]);
    assert.ok(y[0] < y[1] && y[1] < y[2]);
    assert.ok(Math.abs((y[1]-y[0])/(y[2]-y[0])-4/19) < 1e-6);
  }
});

test('单经纬点、单水层仍能定位；缺测或越界点不会落到图上', () => {
  const volume = gridVolume([138, 138, 52, 52], [0]);
  const vertices = gridVertices(volume, [[138, 52, 0], [NaN, 52, 0], [140, 52, 0]]);
  assert.equal(vertices.length, 3);
  assert.ok([...vertices].every(Number.isFinite));
  assert.ok(gridProjector(volume, homeCamera, 320, 225).screen(...vertices).every(Number.isFinite));
});
