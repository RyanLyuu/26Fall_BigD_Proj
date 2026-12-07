import { useEffect, useState } from 'react';
import type { Map } from 'maplibre-gl';
import { getMapCoordinateTicks, type CoordinateTick } from '../lib/mapCoordinateTicks';

export default function MapCoordinateTicks({ map }: { map: Map | null }) {
  const [ticks, setTicks] = useState<CoordinateTick[]>([]);

  useEffect(() => {
    if (!map) return;
    let frame: number | undefined;
    const schedule = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const { clientWidth, clientHeight } = map.getContainer();
        setTicks(getMapCoordinateTicks(map, clientWidth, clientHeight));
      });
    };
    const events = ['load', 'move', 'resize', 'projectiontransition'] as const;
    for (const event of events) map.on(event, schedule);
    schedule();
    return () => {
      for (const event of events) map.off(event, schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [map]);

  return <div className="map-coordinate-ticks" aria-hidden="true">
    {ticks.map(({ axis, label, position }) => <span key={`${axis}:${label}`}
      className={`map-coordinate-tick map-coordinate-${axis}`}
      style={axis === 'longitude' ? { left: position } : { top: position }}>{label}</span>)}
  </div>;
}
