import type { EventCombination, OceanEvent, OceanGridCell, OceanGridFrame, OceanVariable } from '../types';
import { combinationFor, eventLayers } from './eventLayers';

/** The event's representative point may be outside this date's surface footprint. */
export function eventFocusCenter(frame: OceanGridFrame, event: OceanEvent): OceanEvent['coordinates'] {
  const [lon,lat] = event.coordinates;
  const longitudeWeight = Math.cos(lat * Math.PI / 180);
  let center = event.coordinates;
  let best = Infinity;
  for (const cell of frame.cells) {
    if (!cell.valid || cell.affectedFraction === 0 || !cell.eventIds.includes(event.eventId)) continue;
    const delta = Math.abs(cell.longitude - lon);
    const distance = (Math.min(delta, 360 - delta) * longitudeWeight) ** 2 + (cell.latitude - lat) ** 2;
    if (distance < best) {
      best = distance;
      center = [cell.longitude,cell.latitude];
    }
  }
  return center;
}

export const surfaceFactors = ['thetao', 'o2', 'ph'] as const;
export type FactorColumns = Partial<Record<OceanVariable, Float64Array>>;
const combinationBits: Record<EventCombination,number> = {thetao:1,o2:2,ph:4,thetao_o2:3,thetao_ph:5,o2_ph:6,thetao_o2_ph:7};

function intensityFor(cell: OceanGridCell, combination: EventCombination, columns?:FactorColumns) {
  const measurements = cell.measurements;
  const bits = combinationBits[combination];
  let total = 0, count = 0;
  for (const [i, variable] of surfaceFactors.entries()) {
    if (!(bits & (1<<i))) continue;
    if (cell.factorRow!==undefined) {
      const score=columns?.[variable]?.[cell.factorRow];
      if (score===undefined)throw new Error('表层事件强度列未加载');
      if (Number.isNaN(score))return null;
      total+=score;
    } else if (cell.factorIntensities) {
      const score=cell.factorIntensities[i];
      if (score===null)return null;
      total+=score;
    } else if (measurements) {
      const std = measurements.referenceStd[i];
      if (std === null || !Number.isFinite(std) || std <= 0) return null;
      const excess = i === 0 ? measurements.values[i] - measurements.thresholds[i] : measurements.thresholds[i] - measurements.values[i];
      total += Math.max(excess, 0) / std;
    } else return undefined;
    count++;
  }
  return total / count;
}

/** Only recoloured cells need component strengths; their original colour lives in the core. */
export function requiredSurfaceFactors(base: OceanGridFrame, catalogue: OceanEvent[], layers: EventCombination[], needs:Uint8Array) {
  if (!layers.length || layers.length===eventLayers.length) return [];
  const choices=eventLayers.map(layer=>layer.key).filter(key=>layers.includes(key));
  const combinations=new Map(catalogue.map(event=>[event.eventId,combinationFor(event.variables)]));
  const groups=new Map<string[],number>();
  const possible=choices.reduce((mask,key)=>mask|combinationBits[key],0);
  let wanted=0;
  for(const cell of base.cells){
    if(cell.factorRow===undefined||!(needs[cell.factorRow]&possible&~wanted)||!cell.valid||cell.affectedFraction===0)continue;
    let mask=groups.get(cell.eventIds);
    if(mask===undefined){
      mask=0;
      for(const id of cell.eventIds){
        const combination=combinations.get(id);
        if(combination)mask|=1<<combinationBits[combination];
      }
      groups.set(cell.eventIds,mask);
    }
    if(choices.includes(cell.combination)&&(mask&(1<<combinationBits[cell.combination])))continue;
    const alternate=choices.find(key=>mask!&(1<<combinationBits[key]));
    if(alternate)wanted|=combinationBits[alternate];
    if(wanted===possible)break;
  }
  return surfaceFactors.filter((_,i)=>wanted&(1<<i));
}

/** Project the actual retained event memberships, independent of overview colour.
 * A compound colour alone never creates a missing single/pair tracking ID. */
export function selectEventFrame(base: OceanGridFrame, catalogue: OceanEvent[], layers: EventCombination[], columns?:FactorColumns) {
  const selected = new Set(layers);
  if (!selected.size) return {frame: {...base, cells: []}, events: []};
  const present = new Set<string>();
  if(selected.size===eventLayers.length){
    for(const cell of base.cells)if(cell.valid&&cell.affectedFraction!==0)for(const id of cell.eventIds)present.add(id);
    return {frame:base,events:catalogue.filter(event=>present.has(event.eventId))};
  }
  const combinations = new Map(catalogue.map(event => [event.eventId, combinationFor(event.variables)]));
  const cells: OceanGridCell[] = [];
  for (const cell of base.cells) {
    if (!cell.valid || cell.affectedFraction === 0) continue;
    const ids = cell.eventIds.filter(id => selected.has(combinations.get(id)!));
    if (!ids.length) continue;
    const available = new Set(ids.map(id => combinations.get(id)!));
    const combination = available.has(cell.combination) ? cell.combination : eventLayers.find(layer => available.has(layer.key))!.key;
    const original=combination===cell.combination;
    const intensity=original?cell.intensity:intensityFor(cell,combination,columns);
    cells.push({...cell, combination, eventIds: ids, intensity,
      measurements: original||!cell.measurements?cell.measurements:{...cell.measurements,intensity:intensity??null}});
    for (const id of ids) present.add(id);
  }
  return {
    frame: {...base, cells},
    events: catalogue.filter(event => selected.has(combinationFor(event.variables)) && present.has(event.eventId)),
  };
}
