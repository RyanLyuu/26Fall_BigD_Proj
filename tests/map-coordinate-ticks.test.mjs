import assert from 'node:assert/strict';
import test from 'node:test';
import { freshModule } from './helpers/startup.mjs';

const { getMapCoordinateTicks } = await freshModule('src/lib/mapCoordinateTicks.ts');
const bounds = (west, south, east, north) => ({
  getWest: () => west, getSouth: () => south, getEast: () => east, getNorth: () => north,
});

function flatCamera({ lng, lat, width, height, scale, wrapBounds = false }) {
  const span = width / (2 * scale);
  return {
    getCenter: () => ({ lng, lat }),
    getBounds: () => bounds(lng - span, lat - height / (2 * scale),
      lng + span - (wrapBounds ? 360 : 0), lat + height / (2 * scale)),
    project: ([x, y]) => ({ x: width / 2 + (x - lng) * scale, y: height / 2 - (y - lat) * scale }),
    unproject: ([x, y]) => ({ lng: lng + (x - width / 2) / scale, lat: lat - (y - height / 2) / scale }),
  };
}

test('edge labels straddle the antimeridian, preserving projected positions', () => {
  const size = { width: 600, height: 500 };
  const camera = flatCamera({ ...size, lng: 180, lat: -20, scale: 12, wrapBounds: true });
  const ticks = getMapCoordinateTicks(camera, size.width, size.height);
  const longitudes = ticks.filter(tick => tick.axis === 'longitude');
  assert.deepEqual(longitudes.map(tick => tick.label), ['160°E', '170°E', '180°', '170°W', '160°W']);
  assert.deepEqual(longitudes.map(tick => tick.position), [60, 180, 300, 420, 540]);
  assert.ok(ticks.some(tick => tick.label === '20°S' && tick.position === 250));
});

test('zoom switches to finer marks without clipping the map corners', () => {
  const size = { width: 600, height: 500 };
  const camera = flatCamera({ ...size, lng: -155.5, lat: -25.5, scale: 180 });
  const ticks = getMapCoordinateTicks(camera, size.width, size.height);
  const longitudes = ticks.filter(tick => tick.axis === 'longitude');
  assert.ok(longitudes.some(tick => tick.label === '155.5°W'));
  assert.ok(longitudes.every(tick => tick.position >= 56 && tick.position <= size.width - 30));
  assert.ok(ticks.some(tick => tick.label === '25.5°S'));
  assert.deepEqual(getMapCoordinateTicks(camera, 0, size.height), []);
});

test('globe ticks reject points projected from the far hemisphere', () => {
  const width = 700, height = 550;
  const radians = Math.PI / 180;
  const camera = {
    getCenter: () => ({ lng: 0, lat: 0 }),
    getBounds: () => bounds(-180, -85, 180, 85),
    project: ([x, y]) => ({ x: 350 + 200 * Math.sin(x * radians), y: 275 - 2 * y }),
    unproject: ([x, y]) => ({ lng: Math.asin((x - 350) / 200) / radians, lat: (275 - y) / 2 }),
  };
  const ticks = getMapCoordinateTicks(camera, width, height);
  assert.deepEqual(ticks.filter(tick => tick.axis === 'longitude').map(tick => tick.label),
    ['60°W', '30°W', '0°', '30°E', '60°E']);
  assert.ok(ticks.some(tick => tick.label === '30°N'));
});
