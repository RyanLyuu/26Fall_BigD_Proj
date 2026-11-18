export interface AnalysisStorage {
  get(key:string):Promise<unknown>;
  set(key:string,value:unknown,weight?:number):Promise<void>;
}
const MAX_BYTES=256*1024*1024;
/** Payloads and eviction metadata are separate: pruning never decodes every cached grid. */
export function createAnalysisStorage():AnalysisStorage {
  let opening:Promise<IDBDatabase>|undefined;
  function open() {
    if(!opening) opening=new Promise<IDBDatabase>((resolve,reject)=>{
      if(typeof indexedDB==='undefined'){reject(new Error('Persistent cache unavailable'));return;}
      let expired=false;
      const request=indexedDB.open('ocean-analysis-cache',2);
      const timer=setTimeout(()=>{expired=true;reject(new Error('Persistent cache open timed out'));},1500);
      request.onupgradeneeded=()=>{
        const db=request.result;
        // This is a disposable performance cache, not user-authored data.
        if(db.objectStoreNames.contains('records'))db.deleteObjectStore('records');
        db.createObjectStore('records');
        db.createObjectStore('metadata',{keyPath:'key'}).createIndex('used','used');
      };
      request.onsuccess=()=>{
        clearTimeout(timer);
        const db=request.result;
        if(expired){db.close();return;}
        db.onversionchange=()=>{db.close();opening=undefined;};
        resolve(db);
      };
      request.onerror=()=>{clearTimeout(timer);reject(request.error);};
      request.onblocked=()=>{clearTimeout(timer);expired=true;reject(new Error('Persistent cache upgrade blocked'));};
    });
    return opening;
  }
  async function transact<T>(work:(payloads:IDBObjectStore,metadata:IDBObjectStore,answer:(value:T)=>void)=>void):Promise<T> {
    const db=await open();
    return new Promise<T>((resolve,reject)=>{
      const tx=db.transaction(['records','metadata'],'readwrite');let value:T;
      const timer=setTimeout(()=>{tx.abort();reject(new Error('Persistent cache transaction timed out'));},1500);
      tx.oncomplete=()=>{clearTimeout(timer);resolve(value);};
      tx.onerror=tx.onabort=()=>{clearTimeout(timer);reject(tx.error??new Error('Persistent cache transaction failed'));};
      try{work(tx.objectStore('records'),tx.objectStore('metadata'),result=>{value=result;});}
      catch(error){clearTimeout(timer);tx.abort();reject(error);}
    });
  }
  return {
    get:key=>transact<unknown>((payloads,metadata,answer)=>{
      const request=payloads.get(key);
      request.onsuccess=()=>answer(request.result);
      const meta=metadata.get(key);
      meta.onsuccess=()=>{if(meta.result)metadata.put({...meta.result,used:Date.now()});};
    }),
    set:(key,value,weight=1024)=>transact<void>((payloads,metadata,answer)=>{
      if(weight>MAX_BYTES){answer();return;}
      payloads.put(value,key);metadata.put({key,weight,used:Date.now()});
      const entries:{key:IDBValidKey;weight:number}[]=[];
      let total=0;
      const cursor=metadata.index('used').openCursor();
      cursor.onsuccess=()=>{
        const row=cursor.result;
        if(row){entries.push({key:row.primaryKey,weight:row.value.weight});total+=row.value.weight;row.continue();return;}
        while(total>MAX_BYTES||entries.length>512){const oldest=entries.shift()!;payloads.delete(oldest.key);metadata.delete(oldest.key);total-=oldest.weight;}
        answer();
      };
    }),
  };
}
export const analysisStorage=createAnalysisStorage();
