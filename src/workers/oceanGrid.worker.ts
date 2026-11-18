import {eventBoundary,gridCellLookup,gridMapGeoJSON} from '../lib/oceanGrid';
import {MemoryCache} from '../lib/analysisRequests';
import type {OceanGridFrame} from '../types';
import type {GridRequest,GridResponse} from '../lib/gridWorkerProtocol';
const scope=self as unknown as {onmessage:(event:MessageEvent<GridRequest>)=>void;postMessage:(message:GridResponse)=>void};
let frame:OceanGridFrame|undefined,jobId=0;
let lookup:ReturnType<typeof gridCellLookup>=()=>undefined;
let boundaries=new MemoryCache<ReturnType<typeof eventBoundary>>(12*1024*1024,16);
scope.onmessage=({data:request})=>{
  try {
    if(request.type==='prepare') {
      const geojson=gridMapGeoJSON(request.frame);
      const nextLookup=gridCellLookup(request.frame);
      frame=request.frame;jobId=request.jobId;lookup=nextLookup;
      boundaries=new MemoryCache(12*1024*1024,16);
      scope.postMessage({type:'prepared',jobId,geojson});return;
    }
    if(!frame||request.jobId!==jobId) return;
    if(request.type==='hit') {
      let cell=lookup(request.longitude,request.latitude,request.layers);
      if(!cell)for(const point of request.points??[]) {cell=lookup(point[0],point[1],request.layers);if(cell)break;}
      scope.postMessage({type:'hit',jobId,requestId:request.requestId,cell,channel:request.channel,
        longitude:request.longitude,latitude:request.latitude});
    } else {
      let geojson=boundaries.get(request.eventId);
      if(!geojson){geojson=eventBoundary(frame,request.eventId);boundaries.set(request.eventId,geojson,geojson.features.length*200);}
      scope.postMessage({type:'boundary',jobId,requestId:request.requestId,geojson,channel:request.channel});
    }
  }catch(error){scope.postMessage({type:'error',jobId:request.jobId,
    requestId:'requestId' in request?request.requestId:undefined,message:(error as Error).message});}
};
