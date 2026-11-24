import type { CacheFrame } from '../types';

const cache = new WeakMap<CacheFrame[], Record<CacheFrame['mode'], CacheFrame[]>>();

// The published levels define the surface, even on days with zero detected events.
export function surfaceFrames(frames: CacheFrame[], mode: CacheFrame['mode']) {
  let byMode = cache.get(frames);
  if (!byMode) {
    const dates = {recent: new Map<string, CacheFrame>(), historical: new Map<string, CacheFrame>()};
    for (const frame of frames) {
      const previous = dates[frame.mode].get(frame.date);
      if (!previous || frame.depth < previous.depth) dates[frame.mode].set(frame.date, frame);
    }
    const sorted = (entries: Map<string, CacheFrame>) => [...entries.values()].sort((a,b)=>a.date.localeCompare(b.date));
    byMode = {recent: sorted(dates.recent), historical: sorted(dates.historical)};
    cache.set(frames, byMode);
  }
  return byMode[mode];
}
