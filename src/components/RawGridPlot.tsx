import {useLayoutEffect, useMemo, useRef} from 'react';
import {clamp, gridProjector, gridVertices, gridVolume, homeCamera, type Camera, type GridPoint, type VolumeBounds} from '../lib/rawGridProjection';
import {dotDiameter, drawAxes, gpuDots} from '../lib/rawGridDrawing';

export interface RawGridPlotProps {
  bounds:VolumeBounds;
  depths:number[];
  points:GridPoint[];
  color:string;
  resetKey:number;
  resolution?:number;
}

const canvasStyle = {position:'absolute', inset:0, width:'100%', height:'100%', pointerEvents:'none'} as const;
type XY = [number,number];

export function RawGridPlot({bounds,depths,points,color,resetKey,resolution=.25}:RawGridPlotProps) {
  const volume = useMemo(()=>gridVolume(bounds,depths),[bounds,depths]);
  const vertices = useMemo(()=>gridVertices(volume,points),[volume,points]);
  const rgb = useMemo(()=>{
    const hex=/^#[0-9a-f]{6}$/i.test(color)?color:'#327f9e';
    return [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255);
  },[color]);
  const data=useRef({volume,vertices,color,rgb,resolution});
  const camera=useRef<Camera>({...homeCamera});
  const wrapper=useRef<HTMLDivElement>(null), axes=useRef<HTMLCanvasElement>(null), dots=useRef<HTMLCanvasElement>(null);
  const redraw=useRef<()=>void>(()=>{});

  useLayoutEffect(()=>{
    data.current={volume,vertices,color,rgb,resolution};
    redraw.current();
  },[volume,vertices,color,rgb,resolution]);
  useLayoutEffect(()=>{
    camera.current={...homeCamera};
    redraw.current();
  },[resetKey]);

  useLayoutEffect(()=>{
    const host=wrapper.current!, back=axes.current!, front=dots.current!;
    const ctx=back.getContext('2d');
    if(!ctx)return;
    let gpu=gpuDots(front), raf=0;
    const contacts=new Map<number,XY>();
    const schedule=()=>{if(!raf)raf=requestAnimationFrame(render);};
    function render() {
      raf=0;
      const width=host.clientWidth,height=host.clientHeight;
      if(!width||!height)return;
      const dpr=Math.min(window.devicePixelRatio||1,2);
      for(const c of [back,front]) {
        if(c.width!==Math.round(width*dpr))c.width=Math.round(width*dpr);
        if(c.height!==Math.round(height*dpr))c.height=Math.round(height*dpr);
      }
      const {volume,vertices,color,rgb,resolution}=data.current;
      const view=gridProjector(volume,camera.current,width,height);
      ctx!.setTransform(dpr,0,0,dpr,0,0);ctx!.clearRect(0,0,width,height);
      drawAxes(ctx!,volume,view,width,height);
      const diameter=dotDiameter(volume,view,resolution);
      if(gpu)gpu.draw(vertices,view,width,height,dpr,rgb,diameter);
      else {
        // A software canvas still exposes all samples when GPU creation fails or the context is lost.
        ctx!.fillStyle=color;
        const side=diameter*.85;
        for(let i=0;i<vertices.length;i+=3) {
          const [x,y]=view.screen(vertices[i],vertices[i+1],vertices[i+2]);
          ctx!.fillRect(x-side/2,y-side/2,side,side);
        }
      }
    }
    const rotate=(dx:number,dy:number) => {
      const c=camera.current;
      c.yaw-=dx*.0075;c.elevation=clamp(c.elevation+dy*.006,.04,1.50);schedule();
    };
    const zoom=(factor:number)=>{
      camera.current.zoom=clamp(camera.current.zoom*factor,.48,5);schedule();
    };
    const onDown=(e:PointerEvent)=>{
      if(e.button!==0)return;
      host.focus({preventScroll:true});host.setPointerCapture(e.pointerId);
      contacts.set(e.pointerId,[e.clientX,e.clientY]);host.style.cursor='grabbing';
    };
    const onMove=(e:PointerEvent)=>{
      const prev=contacts.get(e.pointerId);
      if(!prev)return;
      contacts.set(e.pointerId,[e.clientX,e.clientY]);
      if(contacts.size===1)rotate(e.clientX-prev[0],e.clientY-prev[1]);
      else if(contacts.size===2) {
        const other=[...contacts].find(([id])=>id!==e.pointerId)![1];
        const from=Math.hypot(other[0]-prev[0],other[1]-prev[1]);
        const to=Math.hypot(other[0]-e.clientX,other[1]-e.clientY);
        if(from>5&&to>5)zoom(to/from);
      }
    };
    const onUp=(e:PointerEvent)=>{
      contacts.delete(e.pointerId);if(!contacts.size)host.style.cursor='grab';
    };
    const onWheel=(e:WheelEvent)=>{
      e.preventDefault();
      const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?host.clientHeight:1);
      zoom(Math.exp(-clamp(delta,-300,300)*.0017));
    };
    const onKey=(e:KeyboardEvent)=>{
      if(e.altKey || e.ctrlKey || e.metaKey)return;
      switch(e.key) {
        case 'ArrowUp':rotate(0,12);break;
        case 'ArrowDown':rotate(0,-12);break;
        case 'ArrowLeft':rotate(-14,0);break;
        case 'ArrowRight':rotate(14,0);break;
        case '+':case '=':zoom(1.15);break;
        case '-':zoom(1/1.15);break;
        case 'Home':camera.current={...homeCamera};schedule();break;
        default:return;
      }
      e.preventDefault();e.stopPropagation();
    };
    const onLost=(e:Event)=>{e.preventDefault();gpu=null;schedule();};
    const onRestore=()=>{gpu=gpuDots(front);schedule();};
    const resize=new ResizeObserver(schedule);resize.observe(host);
    host.addEventListener('pointerdown',onDown);host.addEventListener('pointermove',onMove);
    host.addEventListener('lostpointercapture',onUp);
    host.addEventListener('wheel',onWheel,{passive:false});host.addEventListener('keydown',onKey);
    front.addEventListener('webglcontextlost',onLost);front.addEventListener('webglcontextrestored',onRestore);
    redraw.current=schedule;schedule();
    return ()=>{
      redraw.current=()=>{};cancelAnimationFrame(raf);resize.disconnect();gpu?.release();
      host.removeEventListener('pointerdown',onDown);host.removeEventListener('pointermove',onMove);
      host.removeEventListener('lostpointercapture',onUp);host.removeEventListener('wheel',onWheel);host.removeEventListener('keydown',onKey);
      front.removeEventListener('webglcontextlost',onLost);front.removeEventListener('webglcontextrestored',onRestore);
    };
  },[]);

  return <div ref={wrapper} role="img" tabIndex={0}
    aria-label={`三维原始异常格点图，当前显示 ${vertices.length/3} 个格点。拖拽或用方向键旋转，滚轮、双指或加减键缩放，Home 键恢复视角。`}
    style={{position:'relative',width:'100%',height:'100%',minWidth:0,minHeight:0,overflow:'hidden',touchAction:'none',cursor:'grab'}}>
    <canvas ref={axes} aria-hidden="true" style={canvasStyle}/>
    <canvas ref={dots} aria-hidden="true" style={canvasStyle}/>
  </div>;
}

export default RawGridPlot;
