import {MemoryCache} from './analysisRequests';
import type {FeatureCollection} from 'geojson';
import type {OceanGridFrame} from '../types';
import type maplibregl from 'maplibre-gl';

let serial=0;
const source='intensity-surface';
// The source is replaced on a frame change so MapLibre never shows an old
// tile under a new date or filter.
export function smoothTiles(map:maplibregl.Map,worker:Worker,protocols:Pick<typeof maplibregl,'addProtocol'|'removeProtocol'>,onNative?:(geometry:FeatureCollection)=>void) {
  const scheme='oceansmooth'+(++serial),channel=new MessageChannel();
  worker.postMessage({type:'raster-port',port:channel.port2},[channel.port2]);
  let frameId=0,sequence=0,enabled=false;
  const frameKeys=new WeakMap<OceanGridFrame,number>(),pngs=new MemoryCache<ArrayBuffer>(32*1024*1024,1024);
  let nextKey=0,cacheKey=0;
  const pending=new Map<number,{finish:(data?:ArrayBuffer)=>void}>();
  channel.port1.onmessage=({data})=>{
    if(data.type==='native-fallback'){
      if(!enabled&&data.job===frameId&&data.geometry)onNative?.(data.geometry);
      return;
    }
    const request=pending.get(data.id);
    if(!request)return; // cancelled or belongs to a previous frame
    request.finish(data.png);
    if(!data.png){
      enabled=false;clear();nativeVisible(true);
      channel.port1.postMessage({type:'native-fallback',job:frameId});
      console.warn('平滑瓦片不可用，已恢复原始格点图层');
    }
  };
  function nativeVisible(visible:boolean){
    if(map.getLayer('event-cells'))map.setLayoutProperty('event-cells','visibility',visible?'visible':'none');
  }
  protocols.addProtocol(scheme,async({url},controller)=>{
    const [job,z,x,y]=url.slice(scheme.length+3).split('/').map(Number);
    if(job!==frameId||controller.signal.aborted)throw new DOMException('Aborted','AbortError');
    const key=[cacheKey,z,x,y].join('/');
    const hit=pngs.get(key);if(hit)return {data:hit.slice(0)};
    return new Promise<{data:ArrayBuffer}>((resolve,reject)=>{
      const id=++sequence,abort=()=>finish();
      function finish(data?:ArrayBuffer) {
        pending.delete(id);controller.signal.removeEventListener('abort',abort);
        if(data){pngs.set(key,data.slice(0),data.byteLength);resolve({data});}else reject(new DOMException('Raster unavailable','AbortError'));
      }
      pending.set(id,{finish});controller.signal.addEventListener('abort',abort,{once:true});
      channel.port1.postMessage({id,job,z,x,y});
    });
  });
  function clear(){
    if(map.getLayer(source))map.removeLayer(source);
    if(map.getSource(source))map.removeSource(source);
    for(const item of pending.values())item.finish();
  }
  function install(){
    if(!enabled||!map.getLayer('event-hover-aura')||map.getSource(source))return;
    map.addSource(source,{type:'raster',tiles:[scheme+'://'+frameId+'/{z}/{x}/{y}'],tileSize:256,minzoom:0,maxzoom:8});
    map.addLayer({type:'raster',id:source,source,paint:{'raster-resampling':'linear','raster-fade-duration':0}},'event-hover-aura');
    nativeVisible(false);
  }
  map.on('load',install);
  return {reset(){enabled=false;frameId=0;clear();nativeVisible(false);},frame(job:number,frame?:OceanGridFrame){clear();frameId=job;
      cacheKey=frame&&frameKeys.get(frame)||++nextKey;if(frame)frameKeys.set(frame,cacheKey);
      enabled=true;install();},
    dispose(){map.off('load',install);clear();channel.port1.close();protocols.removeProtocol(scheme);}};
}
