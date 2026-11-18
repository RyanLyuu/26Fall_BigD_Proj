/** One budget for actual HTTP requests, including response decoding. */
const limit = 6;
let active = 0;
type Subscriber = {resolve:(value:unknown)=>void; reject:(error:unknown)=>void; cleanup:()=>void};
type Request = {url:string; controller:AbortController; subscribers:Set<Subscriber>; started:boolean};
const pending = new Map<string,Request>();
const queue:Request[] = [];
const aborted = () => new DOMException('Aborted','AbortError');
// A slice can have dozens of subscribers on one signal; keep a single native listener.
const cancellations=new WeakMap<AbortSignal,{callbacks:Set<()=>void>;listener:()=>void}>();
function subscribeAbort(signal:AbortSignal|undefined,cancel:()=>void):()=>void {
  if(!signal)return ()=>{};
  let group=cancellations.get(signal);
  if(!group) {
    const callbacks=new Set<()=>void>();
    const listener=()=>{for(const callback of [...callbacks])callback();};
    group={callbacks,listener};cancellations.set(signal,group);signal.addEventListener('abort',listener,{once:true});
  }
  group.callbacks.add(cancel);
  const current=group;
  return ()=>{current.callbacks.delete(cancel);if(!current.callbacks.size){signal.removeEventListener('abort',current.listener);cancellations.delete(signal);}};
}
function pump() {
  while(active < limit && queue.length) {
    const request = queue.shift()!;
    if(!request.subscribers.size) continue;
    request.started=true; active++;
    const timeout=setTimeout(()=>request.controller.abort(new Error('数据请求超时，请重试')),30000);
    void (async()=>{
      try {
        const response=await fetch(request.url,{signal:request.controller.signal,
          cache:request.url.startsWith('/api/analysis-objects/')?'default':'no-cache'});
        if(!response.ok) throw new Error(`数据缓存请求失败（${response.status}）`);
        if(!response.headers.get('content-type')?.includes('application/json')) throw new Error('服务尚未配置分析缓存接口');
        const data=await response.json();
        for(const sub of request.subscribers) {sub.cleanup();sub.resolve(data);}
      } catch(error) {
        for(const sub of request.subscribers) {sub.cleanup();sub.reject(error);}
      } finally {
        clearTimeout(timeout);
        request.subscribers.clear();
        if(pending.get(request.url)===request)pending.delete(request.url);
        active--;pump();
      }
    })();
  }
}
export function requestJSON<T>(url:string,signal?:AbortSignal):Promise<T> {
  if(signal?.aborted)return Promise.reject(aborted());
  let request=pending.get(url);
  if(!request) {
    request={url,controller:new AbortController(),subscribers:new Set(),started:false};
    pending.set(url,request);queue.push(request);
  }
  const shared=request;
  const result=new Promise<T>((resolve,reject)=>{
    const sub:Subscriber={resolve:value=>resolve(value as T),reject,cleanup:()=>{}};
    function cancel() {
      shared.subscribers.delete(sub);sub.cleanup();reject(aborted());
      if(!shared.subscribers.size) {
        shared.controller.abort();
        if(pending.get(url)===shared)pending.delete(url);
      }
    }
    shared.subscribers.add(sub);
    sub.cleanup=subscribeAbort(signal,cancel);
  });
  pump();return result;
}

/** Size bounded, access-ordered application cache. Weight is an estimated byte count. */
export class MemoryCache<T> {
  private entries=new Map<string,{value:T;weight:number}>();
  private size=0;
  constructor(private maxBytes:number,private maxEntries=256) {}
  get(key:string) {
    const entry=this.entries.get(key);
    if(entry){this.entries.delete(key);this.entries.set(key,entry);}
    return entry?.value;
  }
  set(key:string,value:T,weight:number) {
    const old=this.entries.get(key);
    if(old){this.size-=old.weight;this.entries.delete(key);}
    if(weight>this.maxBytes)return;
    this.entries.set(key,{value,weight});this.size+=weight;
    while(this.size>this.maxBytes||this.entries.size>this.maxEntries) {
      const key=this.entries.keys().next().value!;
      this.size-=this.entries.get(key)!.weight;this.entries.delete(key);
    }
  }
}
