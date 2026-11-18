import type {FeatureCollection} from 'geojson';
import type {OceanGridCell,OceanGridFrame,EventCombination} from '../types';
export type GridRequest =
  | {type:'prepare';jobId:number;frame:OceanGridFrame}
  | {type:'hit';jobId:number;requestId:number;longitude:number;latitude:number;layers:EventCombination[];channel?:'hover'|'click';points?:[number,number][]}
  | {type:'boundary';jobId:number;requestId:number;eventId:string;channel?:'hover'|'selection'};
export type GridResponse =
  | {type:'prepared';jobId:number;geojson:FeatureCollection}
  | {type:'hit';jobId:number;requestId:number;cell?:OceanGridCell;longitude:number;latitude:number;channel?:'hover'|'click'}
  | {type:'boundary';jobId:number;requestId:number;geojson:FeatureCollection;channel?:'hover'|'selection'}
  | {type:'error';jobId:number;requestId?:number;message:string};
export type HitResponse=Extract<GridResponse,{type:'hit'}>;
