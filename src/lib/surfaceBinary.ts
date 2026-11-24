import type {CacheFrame, EventCombination, OceanEvent, OceanGridCell, OceanVariable} from '../types';
import {requestBinary} from './analysisRequests';

const combinations: readonly (EventCombination|undefined)[]=[undefined,'thetao','o2','thetao_o2','ph','thetao_ph','o2_ph','thetao_o2_ph'];
const factorBits:Record<OceanVariable,number>={thetao:1,o2:2,ph:4};
const factorOrder=['thetao','o2','ph'] as const;
const utf8=new TextDecoder('utf-8',{fatal:true});

function invalid(): never { throw new Error('表层二进制缓存未通过校验'); }

function frameKey(frame: CacheFrame) {
  const key=frame.surfaceCore;
  if(typeof key!=='string'||!/^[a-f0-9]{24}$/.test(key))return invalid();
  return key;
}

function envelope(bytes: Uint8Array, magic: string) {
  if(bytes.length<8||String.fromCharCode(bytes[0],bytes[1],bytes[2],bytes[3])!==magic)return invalid();
  const length=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(4,true);
  const body=8+length;
  if(!length||length>64*1024*1024||body>bytes.length)return invalid();
  let header: unknown;
  try {
    header=JSON.parse(utf8.decode(bytes.subarray(8,body)));
  } catch {return invalid();}
  if(!header||typeof header!=='object'||Array.isArray(header))return invalid();
  return {header:header as Record<string,unknown>,body};
}

function validAxis(axis: unknown, limit: number): axis is number[] {
  return Array.isArray(axis)&&axis.length>0&&axis.every((x,i)=>Number.isFinite(x)&&Math.abs(x)<=limit&&(i===0||axis[i-1]<x));
}

function validMembers(members: unknown): members is string[][] {
  return Array.isArray(members)&&members.length>0&&members.every(ids=>Array.isArray(ids)&&ids.length>0
    &&ids.every(id=>typeof id==='string'&&id.length>0));
}

function factorCode(value: unknown) {
  return value==='thetao'||value==='o2'||value==='ph'?factorBits[value]:0;
}

function readCatalogue(data: unknown, frame: CacheFrame) {
  if(!Array.isArray(data))return invalid();
  const codes=new Map<string,number>();
  const objects=new Set(frame.tiles.filter(t=>t.anomalyCells!==0).map(t=>t.object));
  for(const event of data as Partial<OceanEvent>[]) {
    if(typeof event?.eventId!=='string'||!/^[\w-]+$/.test(event.eventId)||codes.has(event.eventId)||!Array.isArray(event.variables)
      ||!event.variables.length||typeof event.detailUrl!=='string')return invalid();
    const path=event.detailUrl.split('/');
    if(path.length!==5||path[0]!==''||path[1]!=='api'||path[2]!=='analysis-objects'
      ||!objects.has(path[3])||path[4]!==`${event.eventId}.json`)return invalid();
    let code=0;
    for(const variable of event.variables) {
      const bit=factorCode(variable);
      if(!bit)return invalid();
      code|=bit;
    }
    codes.set(event.eventId,code);
  }
  return {events:data as OceanEvent[],codes};
}

/** Column of little-endian doubles, byte shuffled for transport compression. */
function float64Column(bytes: Uint8Array, offset: number, count: number) {
  const scalar=new Uint8Array(8), view=new DataView(scalar.buffer);
  return (row: number) => {
    for(let byte=0,index=offset+row;byte<8;byte++,index+=count)scalar[byte]=bytes[index];
    return view.getFloat64(0,true);
  };
}

function readInt32(bytes: Uint8Array, offset: number, count: number) {
  return bytes[offset]|(bytes[offset+count]<<8)|(bytes[offset+2*count]<<16)|(bytes[offset+3*count]<<24);
}

export function decodeSurfaceCore(buffer: ArrayBuffer, frame: CacheFrame) {
  const bytes=new Uint8Array(buffer);
  const {header,body}=envelope(bytes,'OSM3');
  const {longitudes,latitudes,memberships,events,memberBytes,scoreBytes,fraction,factors}=header;
  const count=frame.anomalyCells;
  if(header.version!==3||header.key!==frameKey(frame)||header.mode!==frame.mode||header.date!==frame.date
    ||header.depth!==frame.depth||header.cellCount!==count||!Number.isSafeInteger(count)||count<=0
    ||!validAxis(longitudes,180)||!validAxis(latitudes,90)||!validMembers(memberships)
    ||(memberBytes!==2&&memberBytes!==4)||(scoreBytes!==4&&scoreBytes!==8)||(fraction!=='one'&&fraction!=='f64'))return invalid();

  const width=longitudes.length, positions=width*latitudes.length, bitmapBytes=Math.ceil(positions/8);
  const memberStart=body+bitmapBytes, scoreStart=memberStart+memberBytes*count, fractionStart=scoreStart+scoreBytes*count;
  if(!Number.isSafeInteger(positions)||count>positions||bytes.length!==fractionStart+(fraction==='f64'?8*count:0))return invalid();
  const catalogue=readCatalogue(events,frame);
  const memberCodes=new Uint8Array(memberships.length);
  const alternatives=new Uint8Array(memberships.length*8);
  for(const [member,ids] of memberships.entries())for(const id of ids) {
    const code=catalogue.codes.get(id);
    if(!code)return invalid();
    memberCodes[member]|=1<<code;
    for(let primary=1;primary<=7;primary++)if(primary!==code)alternatives[member*8+primary]|=code;
  }
  const readFloatScore=scoreBytes===8?float64Column(bytes,scoreStart,count):undefined;
  const readFraction=fraction==='f64'?float64Column(bytes,fractionStart,count):undefined;
  const factorNeeds=new Uint8Array(count), cells=new Array<OceanGridCell>(count);
  let row=0, usedFactors=0;
  for(let index=0;index<bitmapBytes;index++) {
    let bits=bytes[body+index];
    while(bits) {
      const mask=bits&-bits, position=8*index+31-Math.clz32(mask);
      bits^=mask;
      if(row>=count||position>=positions)return invalid();
      const memberOffset=memberStart+row;
      const packed=memberBytes===2?bytes[memberOffset]|(bytes[memberOffset+count]<<8):readInt32(bytes,memberOffset,count)>>>0;
      const code=packed&7, member=packed>>>3, combination=combinations[code], ids=memberships[member];
      if(!combination||!ids||!(memberCodes[member]&(1<<code)))return invalid();
      let intensity: number|null;
      if(readFloatScore) {
        const score=readFloatScore(row);
        if(!Number.isNaN(score)&&(!Number.isFinite(score)||score<0))return invalid();
        intensity=Number.isNaN(score)?null:score;
      } else {
        const score=readInt32(bytes,scoreStart+row,count);
        if(score < -1)return invalid();
        intensity=score===-1?null:score/1_000_000;
      }
      const value=readFraction?readFraction(row):1;
      if(!Number.isNaN(value)&&(!Number.isFinite(value)||value<0||value>1))return invalid();
      const affectedFraction=Number.isNaN(value)?null:value;
      cells[row]={longitude:longitudes[position%width],latitude:latitudes[Math.floor(position/width)],combination,
        eventIds:ids,affectedFraction,intensity,factorRow:row,valid:true};
      factorNeeds[row]=alternatives[packed];
      usedFactors|=factorNeeds[row];
      row++;
    }
  }
  const expectedFactors=factorOrder.filter(factor=>usedFactors&factorBits[factor]);
  if(row!==count||!Array.isArray(factors)||expectedFactors.length!==factors.length
    ||expectedFactors.some((factor,i)=>factors[i]!==factor))return invalid();
  return {cells,events:catalogue.events,factorNeeds};
}

export async function getSurfaceCore(frame: CacheFrame, signal: AbortSignal) {
  const buffer=await requestBinary(`/api/analysis/surface/${frameKey(frame)}-surface-v3.bin`,signal);
  signal.throwIfAborted();
  return decodeSurfaceCore(buffer,frame);
}

export async function getSurfaceFactor(frame: CacheFrame, factor: OceanVariable, factorNeeds: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const key=frameKey(frame), bit=factorBits[factor], count=factorNeeds.length;
  if(!bit||count!==frame.anomalyCells)return invalid();
  let valueCount=0;
  for(let i=0;i<count;i++)if(factorNeeds[i]&bit)valueCount++;
  const values=new Float64Array(count).fill(NaN);
  if(!valueCount)return values;

  const bytes=new Uint8Array(await requestBinary(`/api/analysis/surface/${key}-surface-v3-${factor}.bin`,signal));
  signal.throwIfAborted();
  const {header,body}=envelope(bytes,'OSF3');
  if(header.version!==3||header.key!==key||header.factor!==factor||header.cellCount!==count||header.valueCount!==valueCount
    ||bytes.length!==body+8*valueCount)return invalid();
  const read=float64Column(bytes,body,valueCount);
  let row=0;
  for(let i=0;i<count;i++)if(factorNeeds[i]&bit) {
    const value=read(row++);
    if(!Number.isNaN(value)&&(!Number.isFinite(value)||value<0))return invalid();
    values[i]=value;
  }
  return values;
}
