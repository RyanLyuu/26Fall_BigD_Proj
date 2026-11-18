import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['src/lib/oceanGrid.ts'], bundle: true, write: false,
  platform: 'node', format: 'esm',
});
const { gridGeoJSON, gridMapGeoJSON, gridCellLookup, demoGrid, eventBoundary } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const selectionBundle = await build({entryPoints:['src/lib/eventSelection.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const { selectEventFrame } = await import(`data:text/javascript;base64,${Buffer.from(selectionBundle.outputFiles[0].text).toString('base64')}`);
const cell = { longitude: 122.125, latitude: 27.125, combination: 'thetao_o2_ph', eventIds: ['CE-001'], affectedFraction: 0.75, valid: true };
const frame = cells => ({ source: 'analysis', time: '2024-08-13', resolutionDegrees: 0.25, depthRange: [0, 50], cells });

test('uses service centers and full 0.25-degree cells without clipping or smoothing', () => {
  const feature = gridGeoJSON(frame([cell])).features[0];
  assert.deepEqual(feature.geometry.coordinates[0], [[122,27],[122.25,27],[122.25,27.25],[122,27.25],[122,27]]);
  assert.equal(feature.properties.color, '#414141');
});

test('missing support, zero affected fraction and pending fraction remain distinct', () => {
  assert.equal(gridGeoJSON(frame([{...cell,valid:false}])).features.length, 0);
  assert.equal(gridGeoJSON(frame([{...cell,affectedFraction:0}])).features.length, 0);
  const pending = gridGeoJSON(frame([{...cell,affectedFraction:null}])).features[0];
  assert.equal(pending.properties.fraction, null);
  assert.equal(pending.properties.color, '#a5a5a5');
});

test('rejects sub-quarter-degree grids and invalid measurements', () => {
  assert.throws(() => gridGeoJSON({...frame([cell]),resolutionDegrees:0.12}));
  assert.throws(() => gridGeoJSON(frame([{...cell,affectedFraction:1.1}])));
  assert.throws(() => gridGeoJSON(frame([{...cell,latitude:91}])));
});

test('each of the seven combinations has a separate color; selection is not part of the measurement', () => {
  const combinations = ['thetao','o2','ph','thetao_o2','thetao_ph','o2_ph','thetao_o2_ph'];
  const features = gridGeoJSON(frame(combinations.map(combination=>({...cell,combination})))).features;
  assert.equal(new Set(features.map(f=>f.properties.color)).size,7);
});

test('splits antimeridian cells into narrow polygons instead of spanning the world', () => {
  const features = gridGeoJSON(frame([{...cell,longitude:180}])).features;
  assert.equal(features.length,2);
  for (const f of features) {
    const longitudes = f.geometry.coordinates[0].map(p=>p[0]);
    assert.ok(Math.max(...longitudes)-Math.min(...longitudes)<=0.25);
    assert.ok(longitudes.every(lng=>lng>=-180&&lng<=180));
  }
});

test('synthetic fixture is reproducible, ocean-masked, exclusive and spans seven categories and depth fractions', () => {
  const demo = demoGrid();
  assert.equal(demo.source,'demo');
  assert.equal(demo.time,null);
  assert.ok(demo.cells.length>3000);
  assert.ok(demo.cells.every(c=>c.longitude*4%1===0.5&&c.latitude*4%1===0.5));
  assert.ok(demo.cells.every(c=>c.affectedFraction>0&&c.affectedFraction<=1));
  assert.equal(new Set(demo.cells.map(c=>c.combination)).size,7);
  assert.ok(new Set(demo.cells.map(c=>c.affectedFraction)).size>=8);
  assert.equal(new Set(demo.cells.map(c=>`${c.longitude},${c.latitude}`)).size,demo.cells.length);
  // Shanghai mainland must be excluded, and adjacent event pixels must differ.
  assert.ok(!demo.cells.some(c=>c.longitude===121.375&&c.latitude===31.125));
  const lookup=new Map(demo.cells.map(c=>[`${c.longitude},${c.latitude}`,c]));
  assert.ok(demo.cells.some(c=>{
    const neighbor=lookup.get(`${c.longitude+0.25},${c.latitude}`);
    return neighbor&&neighbor.combination!==c.combination;
  }));
});

test('selection keeps exterior edges and cancels internal grid lines', () => {
  const boundary=eventBoundary(frame([cell,{...cell,longitude:122.375}]),'CE-001');
  assert.equal(boundary.features.length,6);
  assert.ok(!boundary.features.some(f=>f.geometry.coordinates.every(p=>p[0]===122.25)));
});

test('fraction colors vary monotonically within a category and saturate at legend endpoints', () => {
  const colors=[0.25,0.35,0.5,0.65,0.75].map(affectedFraction=>gridGeoJSON(frame([{...cell,affectedFraction}])).features[0].properties.color);
  assert.equal(new Set(colors).size,5);
  const brightness=colors.map(color=>parseInt(color.slice(1,3),16));
  assert.deepEqual([...brightness].sort((a,b)=>b-a),brightness);
  assert.equal(gridGeoJSON(frame([{...cell,affectedFraction:1}])).features[0].properties.color,colors[4]);
});

test('measured intensity controls continuous colours, not constant 100% coverage', () => {
  const measurement=intensity=>({values:[30,180,7.9],thresholds:[29,200,8],referenceStd:[1,10,.1],intensity});
  const colors=[0,.25,.5,1,1.5,2].map(intensity=>gridGeoJSON({...frame([{...cell,affectedFraction:1,measurements:measurement(intensity)}]),colorMetric:'standardizedThresholdExcess'}).features[0].properties.color);
  assert.equal(new Set(colors).size,6);
  assert.equal(colors[0],'#eeeeee');
  assert.equal(colors[3],'#a5a5a5');
  assert.equal(colors[5],'#414141');
  const missing=gridGeoJSON({...frame([{...cell,measurements:measurement(null)}]),colorMetric:'standardizedThresholdExcess'}).features[0];
  assert.equal(missing.properties.color,'#c7cdd5');
  assert.equal(missing.properties.intensity,null);
  assert.equal(missing.properties.temperature,30);
  assert.equal(missing.properties.oxygenThreshold,200);
});


test('map batches preserve exact coloured coverage without copying measurements to tiles', () => {
  const cells=[cell,{...cell,longitude:122.375},{...cell,longitude:122.625,affectedFraction:.25},
    {...cell,longitude:180},{...cell,latitude:27.375}];
  const data=frame(cells);
  const original=gridGeoJSON(data);
  const batched=gridMapGeoJSON(data);
  assert.ok(batched.features.length<original.features.length);
  for (const feature of batched.features) assert.deepEqual(Object.keys(feature.properties).sort(),['color','combination']);
  const coverage=features=>{
    const result=new Map();
    for(const f of features) for(const polygon of (f.geometry.type==='Polygon'?[f.geometry.coordinates]:f.geometry.coordinates)) {
      const ring=polygon[0];
      const left=Math.min(...ring.map(p=>p[0])),right=Math.max(...ring.map(p=>p[0]));
      const south=Math.min(...ring.map(p=>p[1])),north=Math.max(...ring.map(p=>p[1]));
      for(let x=left+.0625;x<right;x+=.125)for(let y=south+.0625;y<north;y+=.125)result.set(`${x},${y}`,f.properties.color);
    }
    return result;
  };
  assert.deepEqual(coverage(batched.features),coverage(original.features));
});

test('cell hit testing retains original events and values after batching', () => {
  const adjacent={...cell,longitude:122.375,combination:'o2',eventIds:['oxygen']};
  const lookup=gridCellLookup(frame([cell,adjacent]));
  assert.equal(lookup(122.05,27.2),cell);
  assert.equal(lookup(122.3,27.2),adjacent);
  assert.equal(lookup(122.3,27.2,['thetao']),undefined);
  assert.equal(lookup(122.3,27.2,['thetao','o2']),adjacent);
  assert.equal(lookup(122.05,27.2,[]),undefined);
  assert.equal(lookup(123,27.2),undefined);
  const dateline=gridCellLookup(frame([{...cell,longitude:180}]));
  assert.equal(dateline(179.95,27.125)?.longitude,180);
  assert.equal(dateline(-179.95,27.125)?.longitude,180);
});

const memberships=['thetao','o2','ph','thetao_o2','thetao_ph','o2_ph','thetao_o2_ph'];
const catalogue=memberships.map(combination=>({eventId:`event-${combination}`,variables:combination.split('_')}));
const compoundCell={...cell,eventIds:catalogue.map(event=>event.eventId),measurements:{values:[32,170,7.9],thresholds:[30,200,8],referenceStd:[1,10,.1],intensity:2}};
const compoundFrame={...frame([compoundCell]),colorMetric:'standardizedThresholdExcess'};

test('a compound-only overview retains the same footprint and real tracking ID in every single and pair view',()=>{
  for(const combination of memberships) {
    const result=selectEventFrame(compoundFrame,catalogue,[combination]);
    assert.equal(result.frame.cells.length,1);
    assert.deepEqual(result.frame.cells[0].eventIds,[`event-${combination}`]);
    assert.equal(result.frame.cells[0].combination,combination);
    assert.equal(result.frame.cells[0].longitude,compoundCell.longitude);
    assert.deepEqual(result.events.map(event=>event.eventId),[`event-${combination}`]);
    assert.equal(gridCellLookup(result.frame)(122.125,27.125).eventIds[0],`event-${combination}`);
    assert.equal(eventBoundary(result.frame,`event-${combination}`).features.length,4);
    assert.equal(gridGeoJSON(result.frame).features[0].properties.combination,combination);
  }
});

test('switching a compound cell recalculates the selected variable intensity and colour',()=>{
  const oxygen=selectEventFrame(compoundFrame,catalogue,['o2']).frame;
  assert.equal(oxygen.cells[0].measurements.intensity,3);
  assert.equal(gridGeoJSON(oxygen).features[0].properties.color,'#327f9e');
  const pair=selectEventFrame(compoundFrame,catalogue,['thetao_o2']).frame;
  assert.equal(pair.cells[0].measurements.intensity,2.5);
  const unavailable={...compoundFrame,cells:[{...compoundCell,measurements:{...compoundCell.measurements,referenceStd:[1,null,.1]}}]};
  assert.equal(selectEventFrame(unavailable,catalogue,['o2']).frame.cells[0].measurements.intensity,null);
  assert.equal(compoundCell.measurements.intensity,2);
  assert.equal(compoundCell.combination,'thetao_o2_ph');
});

test('a compound colour cannot invent a single event without its actual retained membership',()=>{
  const withoutSingle={...compoundFrame,cells:[{...compoundCell,eventIds:['event-thetao_o2_ph']}]};
  const result=selectEventFrame(withoutSingle,catalogue,['o2']);
  assert.equal(result.frame.cells.length,0);
  assert.equal(result.events.length,0);
  assert.equal(selectEventFrame(compoundFrame,catalogue,[]).frame.cells.length,0);
  assert.equal(selectEventFrame(compoundFrame,catalogue,memberships).frame,compoundFrame);
  assert.deepEqual(compoundCell.eventIds,catalogue.map(event=>event.eventId));
});
