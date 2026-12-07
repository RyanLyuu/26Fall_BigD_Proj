import type { Map } from 'maplibre-gl';

type Axis = 'longitude' | 'latitude';
export type CoordinateTick = { axis: Axis; label: string; position: number };
type Camera = Pick<Map, 'getCenter' | 'getBounds' | 'project' | 'unproject'>;

const intervals = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90];
const wrapLongitude = (degrees: number) => ((degrees + 180) % 360 + 360) % 360 - 180;

function formatDegrees(value: number, axis: Axis) {
  const degrees = Number(Math.abs(value).toFixed(2));
  const suffix = degrees === 0 || (axis === 'longitude' && degrees === 180)
    ? '' : axis === 'longitude' ? (value < 0 ? 'W' : 'E') : (value < 0 ? 'S' : 'N');
  return `${degrees}°${suffix}`;
}

export function getMapCoordinateTicks(camera: Camera, width: number, height: number): CoordinateTick[] {
  if (!width || !height) return [];
  const center = camera.getCenter();
  const bounds = camera.getBounds();
  const west = bounds.getWest(), east = bounds.getEast();
  const span = Math.min(360, east >= west ? east - west : east + 360 - west);
  const middle = west + span / 2;
  const westNearCenter = span === 360 ? center.lng - 180 : west + 360 * Math.round((center.lng - middle) / 360);
  const origin = camera.project([center.lng, center.lat]);

  function axisTicks(axis: Axis, min: number, max: number, size: number, gap: number, start: number, end: number) {
    if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) return [];
    const horizontal = axis === 'longitude';
    const along = horizontal ? center.lng : center.lat;
    const nearby = horizontal ? camera.project([center.lng + 0.1, center.lat])
      : camera.project([center.lng, center.lat + (center.lat >= 0 ? -0.1 : 0.1)]);
    const pixelsPerDegree = 10 * Math.abs(horizontal ? nearby.x - origin.x : nearby.y - origin.y);
    // A visible pole can make the bounds span 360°, even though the center
    // parallel only covers part of that range. Use its local scale as well.
    const desired = Math.min((max - min) / Math.max(2, size / (1.35 * gap)), 1.35 * gap / pixelsPerDegree);
    const step = intervals.find(interval => interval >= desired) ?? 90;
    const reach = step * (Math.ceil(size / gap) + 2);
    const candidates: CoordinateTick[] = [];
    const first = Math.ceil(Math.max(min, along - reach) / step);
    const last = Math.floor(Math.min(max, along + reach) / step);
    for (let index = first; index <= last; index += 1) {
      const degrees = index * step;
      // On the globe, place the ticks using the parallel and meridian through
      // the camera center. Round-tripping rejects projections of the far side.
      const longitude = horizontal ? degrees : center.lng;
      const latitude = horizontal ? center.lat : degrees;
      const point = camera.project([longitude, latitude]);
      const position = horizontal ? point.x : point.y;
      if (!(position >= start && position <= size - end
        && point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height)) continue;
      const visible = camera.unproject([point.x, point.y]);
      if (!(Math.abs(wrapLongitude(visible.lng - longitude)) < 0.01 && Math.abs(visible.lat - latitude) < 0.01)) continue;
      candidates.push({ axis, label: formatDegrees(horizontal ? wrapLongitude(degrees) : degrees, axis),
        position: Math.round(position) });
    }
    const ticks: CoordinateTick[] = [];
    // Favor the center in crowded views, where globe projections compress
    // nearby graduations against the limb.
    for (const tick of candidates.sort((a, b) => Math.abs(a.position - size / 2) - Math.abs(b.position - size / 2))) {
      if (ticks.every(other => tick.label !== other.label && Math.abs(tick.position - other.position) >= gap)) ticks.push(tick);
    }
    return ticks.sort((a, b) => a.position - b.position);
  }

  return [
    ...axisTicks('longitude', westNearCenter, westNearCenter + span, width, 58, 56, 30),
    ...axisTicks('latitude', Math.max(-85, bounds.getSouth()), Math.min(85, bounds.getNorth()), height, 34, 16, 32),
  ];
}
