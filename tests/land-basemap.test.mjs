import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import test from 'node:test';
import { PMTiles, TileType } from 'pmtiles';

const maps = new URL('../public/maps/', import.meta.url);

function tileFor(zoom, longitude, latitude) {
  const size = 2 ** zoom;
  const x = Math.floor(size * (longitude + 180) / 360);
  const y = Math.floor(size * (1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2);
  return [zoom, x, y];
}

test('local WebP atlas supplies distinct relief at close zoom and compact empty ocean tiles', async t => {
  const file = await open(new URL('land-shade-v2.pmtiles', maps));
  t.after(() => file.close());
  const archive = new PMTiles({
    getKey: () => 'test:land-shade-v2',
    async getBytes(offset, length) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      return {data: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytesRead)};
    },
  });
  const header = await archive.getHeader();
  assert.equal(header.tileType, TileType.Webp);
  assert.equal(header.minZoom, 0);
  assert.equal(header.maxZoom, 6);

  const read = async (...coords) => Buffer.from((await archive.getZxy(...coords)).data);
  const [overview, detail, ocean, anotherOcean] = await Promise.all([
    read(...tileFor(3, 89, 29)), read(...tileFor(6, 89, 29)),
    read(...tileFor(6, 60, -38)), read(...tileFor(6, -122, -45)),
  ]);
  for (const image of [overview, detail, ocean]) assert.equal(image.toString('ascii', 8, 12), 'WEBP');
  assert.notDeepEqual(overview, detail);
  assert.ok(detail.length > 1024);
  assert.ok(ocean.length < 128);
  assert.deepEqual(ocean, anotherOcean);
});

test('local linework includes rivers and boundaries with only styling attributes', async () => {
  const data = JSON.parse(await readFile(new URL('land-linework-v1.geojson', maps), 'utf8'));
  assert.deepEqual([...new Set(data.features.map(f => f.properties.kind))].sort(), ['boundary', 'river']);
  assert.ok(data.features.every(f => ['LineString', 'MultiLineString'].includes(f.geometry.type) && Number.isFinite(f.properties.rank)));
});
