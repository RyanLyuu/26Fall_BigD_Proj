import type { EventData, TimelinePoint } from '../types';

export function timelineDepths(data: EventData, representative: number) {
  const depths = new Set<number>();
  if (data.timeline.length) depths.add(representative);
  for (const profile of Object.values(data.profiles)) {
    for (const p of profile) if (Number.isFinite(p.depth) && [p.temperature, p.oxygen, p.ph].some(Number.isFinite)) depths.add(p.depth);
  }
  return [...depths].sort((a,b)=>a-b);
}

export function timelineAtDepth(data: EventData, depth: number, representative: number): TimelinePoint[] {
  if (depth === representative && data.timeline.length) return data.timeline;
  const dates = [...new Set([...data.timeline.map(p=>p.date), ...Object.keys(data.profiles)])].sort();
  return dates.map(date=>{
    const p = data.profiles[date]?.find(p=>p.depth===depth);
    return {date, temperature:p?.temperature??null, oxygen:p?.oxygen??null, ph:p?.ph??null};
  });
}
