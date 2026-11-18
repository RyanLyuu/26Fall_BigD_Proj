import type { EventCombination, OceanEvent, OceanGridCell, OceanGridFrame } from '../types';
import { combinationFor, eventLayers } from './eventLayers';

function intensityFor(cell: OceanGridCell, combination: EventCombination) {
  const measurements = cell.measurements;
  if (!measurements) return undefined;
  let total = 0, count = 0;
  for (const [i, variable] of (['thetao', 'o2', 'ph'] as const).entries()) {
    if (!combination.split('_').includes(variable)) continue;
    const std = measurements.referenceStd[i];
    if (std === null || !Number.isFinite(std) || std <= 0) return {...measurements, intensity: null};
    const excess = i === 0 ? measurements.values[i] - measurements.thresholds[i] : measurements.thresholds[i] - measurements.values[i];
    total += Math.max(excess, 0) / std;
    count++;
  }
  return {...measurements, intensity: total / count};
}

/** Project the actual retained event memberships, independent of overview colour.
 * A compound colour alone never creates a missing single/pair tracking ID. */
export function selectEventFrame(base: OceanGridFrame, catalogue: OceanEvent[], layers: EventCombination[]) {
  const selected = new Set(layers);
  if (!selected.size) return {frame: {...base, cells: []}, events: []};
  const combinations = new Map(catalogue.map(event => [event.eventId, combinationFor(event.variables)]));
  const present = new Set<string>();
  const all = selected.size === eventLayers.length;
  const cells: OceanGridCell[] = [];
  for (const cell of base.cells) {
    if (!cell.valid || cell.affectedFraction === 0) continue;
    if (all) {
      cells.push(cell);
      for (const id of cell.eventIds) present.add(id);
      continue;
    }
    const ids = cell.eventIds.filter(id => selected.has(combinations.get(id)!));
    if (!ids.length) continue;
    const available = new Set(ids.map(id => combinations.get(id)!));
    const combination = available.has(cell.combination) ? cell.combination : eventLayers.find(layer => available.has(layer.key))!.key;
    cells.push({...cell, combination, eventIds: ids,
      measurements: combination === cell.combination ? cell.measurements : intensityFor(cell, combination)});
    for (const id of ids) present.add(id);
  }
  return {
    frame: all ? base : {...base, cells},
    events: catalogue.filter(event => selected.has(combinationFor(event.variables)) && present.has(event.eventId)),
  };
}
