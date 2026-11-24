import type { FeatureCollection, LineString, MultiPolygon, Polygon } from 'geojson';
import type { OceanGridCell, OceanGridFrame, EventCombination } from '../types';
import preview from '../mock/grid-demo.json';
import { colorFor, eventLayers, intensityColor } from './eventLayers';

export const MIN_GRID_DEGREES = 0.25;

/** Preserve the service's actual cell centers, resolution and missing data. */
function* gridPolygons(frame: OceanGridFrame) {
  if (!Number.isFinite(frame.resolutionDegrees) || frame.resolutionDegrees < MIN_GRID_DEGREES || frame.resolutionDegrees > 180) {
    throw new Error('Grid resolution must be at least 0.25 degrees');
  }
  if (!frame.depthRange.every(Number.isFinite) || frame.depthRange[0] < 0 || frame.depthRange[1] <= frame.depthRange[0]) {
    throw new Error('Invalid depth interval');
  }
  const half = frame.resolutionDegrees / 2;
  for (const [index, cell] of frame.cells.entries()) {
    // Unknown values and valid zeros are different. Neither creates an event fill.
    if (!cell.valid || cell.affectedFraction === 0) continue;
    if (!Number.isFinite(cell.longitude) || !Number.isFinite(cell.latitude) ||
        cell.latitude < -90 || cell.latitude > 90 ||
        cell.longitude < -180 || cell.longitude > 180 ||
        (cell.affectedFraction !== null && (!Number.isFinite(cell.affectedFraction) || cell.affectedFraction < 0 || cell.affectedFraction > 1))) {
      throw new Error(`Invalid ocean grid cell ${index}`);
    }
    const west = cell.longitude - half;
    const east = cell.longitude + half;
    const south = Math.max(-90, cell.latitude - half);
    const north = Math.min(90, cell.latitude + half);
    // Split antimeridian cells rather than drawing a polygon across the globe.
    const intervals = west < -180 ? [[west + 360, 180], [-180, east]]
      : east > 180 ? [[west, 180], [-180, east - 360]] : [[west, east]];
    for (const [left, right] of intervals) yield {cell, coordinates: [[
      [left, south], [right, south], [right, north], [left, north], [left, south],
    ]]};
  }
}

function cellColor(frame: OceanGridFrame, cell: OceanGridCell) {
  return frame.colorMetric === 'standardizedThresholdExcess'
    ? intensityColor(cell.combination, cell.intensity ?? cell.measurements?.intensity ?? null)
    : colorFor(cell.combination, cell.affectedFraction);
}

export function gridGeoJSON(frame: OceanGridFrame): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: Array.from(gridPolygons(frame), ({cell, coordinates}) => ({
      type: 'Feature' as const,
      properties: {
        combination: cell.combination,
        label: eventLayers.find(layer => layer.key === cell.combination)?.label,
        color: cellColor(frame, cell),
        eventIds: cell.eventIds,
        // A plain string is convenient for MapLibre filter expressions.
        eventKeys: `|${cell.eventIds.join('|')}|`,
        longitude: cell.longitude,
        latitude: cell.latitude,
        fraction: cell.affectedFraction,
        intensity: cell.intensity ?? cell.measurements?.intensity ?? null,
        temperature: cell.measurements?.values[0],
        oxygen: cell.measurements?.values[1],
        ph: cell.measurements?.values[2],
        temperatureThreshold: cell.measurements?.thresholds[0],
        oxygenThreshold: cell.measurements?.thresholds[1],
        phThreshold: cell.measurements?.thresholds[2],
      },
      geometry: { type: 'Polygon' as const, coordinates },
    })),
  };
}

/** Batch identical fills within small geographic blocks, without resampling cells.
 * Measurements and event IDs stay in the store instead of every worker tile. */
export function gridMapGeoJSON(frame: OceanGridFrame): FeatureCollection<MultiPolygon> {
  const groups = new Map<string, FeatureCollection<MultiPolygon>['features'][number]>();
  const sorted = {...frame, cells: [...frame.cells].sort((a,b) => a.latitude-b.latitude || a.longitude-b.longitude)};
  let previous: {key:string; ring:number[][]} | undefined;
  for (const {cell, coordinates} of gridPolygons(sorted)) {
    const color = cellColor(frame, cell);
    const ring = coordinates[0];
    const key = `${cell.combination}:${color}:${Math.floor(ring[0][0]/5)}:${Math.floor(ring[0][1]/5)}`;
    if (previous?.key === key && previous.ring[0][1] === ring[0][1] && previous.ring[2][1] === ring[2][1]
        && Math.abs(previous.ring[1][0]-ring[0][0]) < 1e-8) {
      previous.ring[1][0] = previous.ring[2][0] = ring[1][0];
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = {type:'Feature', properties:{combination:cell.combination,color}, geometry:{type:'MultiPolygon',coordinates:[]}};
      groups.set(key, group);
    }
    group.geometry.coordinates.push(coordinates);
    previous = {key, ring};
  }
  return {type:'FeatureCollection',features:[...groups.values()]};
}

/** Hit-test the original cells, independent of batched render geometry. */
export function gridCellLookup(frame: OceanGridFrame) {
  const resolution = frame.resolutionDegrees;
  const width = Math.ceil(360/resolution)+1;
  const bucket = (longitude:number, latitude:number) => Math.floor((latitude+90)/resolution)*width+Math.floor((longitude+180)/resolution);
  const cells = new Map<number, OceanGridCell>();
  for (const cell of frame.cells) if (cell.valid && cell.affectedFraction !== 0) cells.set(bucket(cell.longitude,cell.latitude),cell);
  return (longitude:number, latitude:number, selectedLayers?:readonly EventCombination[]) => {
    longitude = ((longitude+180)%360+360)%360-180;
    const half = resolution/2;
    const longitudes = [longitude];
    if (longitude < -180+resolution) longitudes.push(longitude+360);
    if (longitude > 180-resolution) longitudes.push(longitude-360);
    for (const query of longitudes) for (let y=-1;y<=1;y++) for (let x=-1;x<=1;x++) {
      const cell=cells.get(bucket(query+x*resolution,latitude+y*resolution));
      if (!cell || (selectedLayers && !selectedLayers.includes(cell.combination))) continue;
      const distance=Math.abs(cell.longitude-longitude);
      if (Math.min(distance,360-distance)<=half && Math.abs(cell.latitude-latitude)<=half) return cell;
    }
    return undefined;
  };
}

/** Synthetic display fixture, independent of service frames and date controls. */
export function demoGrid(): OceanGridFrame {
  return preview as OceanGridFrame;
}

/** Cancel shared cell edges so selection outlines the footprint, not every pixel. */
export function eventBoundary(frame: OceanGridFrame, eventId: string): FeatureCollection<LineString> {
  const edges = new Map<string, number[][]>();
  for (const {coordinates} of gridPolygons({ ...frame, cells: frame.cells.filter(cell => cell.eventIds.includes(eventId)) })) {
    const ring = coordinates[0];
    for (let i = 0; i < ring.length - 1; i++) {
      const a = ring[i].map(value => Number(value.toFixed(8)));
      const b = ring[i + 1].map(value => Number(value.toFixed(8)));
      const key = [a.join(','), b.join(',')].sort().join(':');
      if (edges.has(key)) edges.delete(key);
      else edges.set(key, [a, b]);
    }
  }
  return { type: 'FeatureCollection', features: [...edges.values()].map(coordinates => ({
    type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates },
  })) };
}
