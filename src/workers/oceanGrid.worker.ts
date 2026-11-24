import {eventBoundary,gridCellLookup,gridMapGeoJSON} from '../lib/oceanGrid';
import {MemoryCache} from '../lib/analysisRequests';
import type {OceanGridFrame} from '../types';
import type {GridRequest,GridResponse} from '../lib/gridWorkerProtocol';
import {createDisplaySurface,tileWindow} from '../lib/smoothGrid';
type RasterPort={type:'raster-port';port:MessagePort};
let hasRasterPort=false,smoothBoundaries=false;
let surface:ReturnType<typeof createDisplaySurface>|undefined;
const scope=self as unknown as {onmessage:(event:MessageEvent<GridRequest|RasterPort>)=>void;postMessage:(message:GridResponse)=>void};
let frame:OceanGridFrame|undefined,jobId=0;
let lookup:ReturnType<typeof gridCellLookup>|undefined;
let boundaries=new MemoryCache<ReturnType<typeof eventBoundary>>(12*1024*1024,16);
scope.onmessage=({data:request})=>{
  if(request.type==='raster-port'){
    const port=request.port;
    hasRasterPort=true;
    port.onmessage=async({data:{id,job,z,x,y,type}})=>{
      if(type==='native-fallback'){
        if(frame&&job===jobId)port.postMessage({type,job,geometry:gridMapGeoJSON(frame)});
        return;
      }
      if(!frame||job!==jobId){port.postMessage({id});return;}
      try{
        surface??=createDisplaySurface(frame);
        const canvas=new OffscreenCanvas(256,256),ctx=canvas.getContext('2d')!;
        const image=ctx.createImageData(256,256);image.data.set(surface.raster(tileWindow(z,x,y)));ctx.putImageData(image,0,0);
        const png=await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer();
        port.postMessage({id,png},[png]);
      }catch{
        if(job===jobId){smoothBoundaries=false;boundaries=new MemoryCache(12*1024*1024,16);}
        port.postMessage({id});
      }
    };
    return;
  }
  try {
    if(request.type==='prepare') {
      const geojson=hasRasterPort?{type:'FeatureCollection' as const,features:[]}:gridMapGeoJSON(request.frame);
      smoothBoundaries=hasRasterPort;surface=undefined;frame=request.frame;jobId=request.jobId;lookup=undefined;
      boundaries=new MemoryCache(12*1024*1024,16);
      scope.postMessage({type:'prepared',jobId,geojson});return;
    }
    if(!frame||request.jobId!==jobId) return;
    if(request.type==='hit') {
      lookup??=gridCellLookup(frame);
      let cell=lookup(request.longitude,request.latitude,request.layers);
      if(!cell)for(const point of request.points??[]) {cell=lookup(point[0],point[1],request.layers);if(cell)break;}
      scope.postMessage({type:'hit',jobId,requestId:request.requestId,cell,channel:request.channel,
        longitude:request.longitude,latitude:request.latitude});
    } else {
      let geojson=boundaries.get(request.eventId);
      if(!geojson){geojson=smoothBoundaries?(surface??=createDisplaySurface(frame)).boundary(request.eventId):eventBoundary(frame,request.eventId);boundaries.set(request.eventId,geojson,geojson.features.reduce((sum,f)=>sum+160+f.geometry.coordinates.length*32,0));}
      scope.postMessage({type:'boundary',jobId,requestId:request.requestId,geojson,channel:request.channel});
    }
  }catch(error){scope.postMessage({type:'error',jobId:request.jobId,
    requestId:'requestId' in request?request.requestId:undefined,message:(error as Error).message});}
};
