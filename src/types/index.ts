export type EventType = '高温事件' | '低氧事件' | '高酸度事件' | '双要素复合事件' | '三要素复合事件';
export interface OceanEvent { variables:OceanVariable[]; eventId:string; type:EventType; startTime:string; endTime:string; durationDays:number; depthRange:[number,number]; areaKm2:number; temperaturePeak:number|null; oxygenMinimum:number|null; phMinimum:number|null; dataSources:string[]; confidence:string; coordinates:[number,number]; summary:string; durationSteps?:number; timeScale?:'daily'|'monthly'; representativeDepth?:number; detailUrl?:string; }
export interface TimelinePoint { date:string; temperature:number|null; oxygen:number|null; ph:number|null; thresholds?:(number|null)[]; }
export interface DepthPoint { depth:number; temperature:number|null; oxygen:number|null; ph:number|null; }
export interface EventData extends OceanEvent { timeline:TimelinePoint[]; profiles:Record<string, DepthPoint[]>; }
export interface CacheTile { anomalyCells?:number; tile:string; bounds:[number,number,number,number]; object:string; name:string; }
export interface CacheFrame { mode:'recent'|'historical'; date:string; depth:number; knownCells:number; anomalyCells:number; forecast:boolean; tiles:CacheTile[]; surface?:string; surfaceMap?:string; surfaceCore?:string; }
export interface CacheIndex { schema:number; revision:string; generatedAt:string; gridStage:'ocetrac_processed_events'; mapValuesVersion?:1; rawVolumeVersion?:1; rawVolumeObjects?:string[]; nativeResolution:number; depths:number[]; frames:CacheFrame[]; limitations:string[]; }

export type OceanVariable = 'thetao' | 'o2' | 'ph';
export type EventCombination = 'thetao' | 'o2' | 'ph' | 'thetao_o2' | 'thetao_ph' | 'o2_ph' | 'thetao_o2_ph';

/** Grid centers are provided by the service; their origin must not be snapped. */
export interface OceanGridCell {
  longitude: number;
  latitude: number;
  combination: EventCombination;
  eventIds: string[];
  /** Fraction of the selected depth interval, in [0, 1]; null means unavailable. */
  affectedFraction: number | null;
  /** Lightweight surface colour data; factor scores allow switching to a retained component. */
  intensity?: number | null;
  factorIntensities?: [number|null,number|null,number|null];
  /** Row in the binary surface package's optional factor columns. */
  factorRow?: number;
  /** Actual model values and their detection references, not inferred colours. */
  measurements?: { values:[number,number,number]; thresholds:[number,number,number];
    referenceStd:[number|null,number|null,number|null]; intensity:number|null };
  valid: boolean;
}

export interface OceanGridFrame {
  source: 'demo' | 'analysis';
  /** ISO date for an actual time slice; null for the synthetic display demonstration. */
  time: string | null;
  resolutionDegrees: number;
  depthRange: [number, number];
  cells: OceanGridCell[];
  /** Native analysis resolution, identical to the displayed cell size. */
  nativeResolution?: number;
  fractionMeaning?: 'horizontalCoverage';
  colorMetric?: 'standardizedThresholdExcess';
  /** Identifies the immutable source tiles for lazy hover measurements. */
  measurementFrame?: CacheFrame;
}
