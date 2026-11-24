import {clamp, depthHeight, type GridPoint, type GridProjector, type GridVolume} from './rawGridProjection';

type XY = [number,number];
const pretty = (n:number) => String(Number(n.toFixed(3)));
const deg = (x:number,lat:boolean) => {
  const n = lat ? x : ((x+180)%360+360)%360-180;
  return pretty(Math.abs(n))+'°'+(n===0||Math.abs(n)===180?'':lat?(n<0?'S':'N'):(n<0?'W':'E'));
};

export function drawAxes(ctx:CanvasRenderingContext2D, v:GridVolume, view:GridProjector, width:number, height:number) {
  const {screen,near} = view;
  const nx=near[0]>=0?v.hx:-v.hx, ny=near[1]>=0?v.hy:-v.hy;
  const floor = v.minDepth===v.maxDepth ? 0 : -v.hz, lid=-floor;
  const line=(a:GridPoint,b:GridPoint,color:string) => {
    ctx.strokeStyle=color; ctx.beginPath();ctx.moveTo(...screen(...a));ctx.lineTo(...screen(...b));ctx.stroke();
  };
  const wall=(corners:GridPoint[],color:string) => {
    ctx.fillStyle=color;ctx.beginPath();ctx.moveTo(...screen(...corners[0]));
    for(const p of corners.slice(1))ctx.lineTo(...screen(...p));
    ctx.closePath();ctx.fill();
  };
  const faint='rgba(126,155,170,.18)', border='rgba(110,138,156,.48)';
  wall([[-nx,-ny,floor],[nx,-ny,floor],[nx,ny,floor],[-nx,ny,floor]],'rgba(219,231,239,.38)');
  if(lid!==floor) {
    wall([[-nx,-ny,floor],[nx,-ny,floor],[nx,-ny,lid],[-nx,-ny,lid]],'rgba(225,236,241,.22)');
    wall([[-nx,-ny,floor],[-nx,ny,floor],[-nx,ny,lid],[-nx,-ny,lid]],'rgba(232,240,244,.22)');
  }
  for(let i=0;i<=4;i++) {
    const x=v.hx*(i/2-1), y=v.hy*(i/2-1);
    line([x,-ny,floor],[x,ny,floor],faint);line([-nx,y,floor],[nx,y,floor],faint);
    line([x,-ny,floor],[x,-ny,lid],faint);line([-nx,y,floor],[-nx,y,lid],faint);
  }
  // Water layers use their real, potentially irregular vertical spacing.
  for(const d of v.levels) {
    const z=depthHeight(v,d);
    line([-nx,-ny,z],[nx,-ny,z],faint);line([-nx,-ny,z],[-nx,ny,z],faint);
  }
  line([-nx,ny,floor],[nx,ny,floor],border);line([nx,-ny,floor],[nx,ny,floor],border);
  const left = ([[-nx,ny],[nx,-ny]] as XY[]).sort((a,b)=>screen(...a,0)[0]-screen(...b,0)[0])[0];
  line([...left,floor],[...left,lid],border);
  const compact=width<520 || height<310;
  const occupied:{l:number;r:number;t:number;b:number}[]=[];
  function label(s:string,x:number,y:number,align:CanvasTextAlign,major=false) {
    ctx.font=(major?'600 ':'')+(compact?'11px':'12px')+' system-ui, sans-serif';
    const tw=ctx.measureText(s).width;
    const l=x-(align==='right'?tw:align==='center'?tw/2:0);
    const box={l:l-3,r:l+tw+3,t:y-8,b:y+8};
    if(box.l<0||box.r>width||box.t<0||box.b>height||occupied.some(o=>o.l<box.r&&o.r>box.l&&o.b>box.t&&o.t<box.b))return;
    occupied.push(box);
    ctx.fillStyle=major?'#3e5166':'#64778b';ctx.textAlign=align;ctx.textBaseline='middle';ctx.fillText(s,x,y);
  }

  const midpoint=screen(0,0,floor);
  const axis=(xAxis:boolean) => {
    const mid=screen(xAxis?0:nx,xAxis?ny:0,floor);
    const a=screen(xAxis?-v.hx:nx,xAxis?ny:-v.hy,floor), b=screen(xAxis?v.hx:nx,xAxis?ny:v.hy,floor);
    let dx=-(b[1]-a[1]), dy=b[0]-a[0];
    const n=Math.hypot(dx,dy)||1; dx/=n; dy/=n;
    if(dx*(mid[0]-midpoint[0])+dy*(mid[1]-midpoint[1])<0){dx=-dx;dy=-dy;}
    return {mid,a,b,dx,dy,xAxis,length:n};
  };
  const axes=[axis(true),axis(false)];
  const midLabelDist=compact?34:44;
  for(const {mid,dx,dy,xAxis} of axes) label(xAxis?'经度':'纬度',mid[0]+dx*midLabelDist,mid[1]+dy*midLabelDist,'center',true);

  const atTop=screen(...left,lid);
  label('深度 (m)',atTop[0]-6,atTop[1]-17,'center',true);
  // Prefer the first and last levels if neighboring labels collide.
  const zTicks = v.levels.length<2 ? v.levels : [v.minDepth,v.maxDepth,...v.levels.slice(1,-1)];
  for(const z of zTicks) {
    const p=screen(...left,depthHeight(v,z));label(pretty(z),p[0]-8,p[1],'right');
  }
  for(const {a,b,dx,dy,xAxis,length} of axes) {
    const [lo,hi]=xAxis?[v.west,v.east]:[v.south,v.north];
    const ticks = lo===hi ? [.5] : length>245 && !compact ? [0,1,.5,.25,.75] : [0,1,.5];
    for(const t of ticks) {
      const x=a[0]+t*(b[0]-a[0]), y=a[1]+t*(b[1]-a[1]);
      ctx.strokeStyle=border;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x+4*dx,y+4*dy);ctx.stroke();
      label(deg(lo+t*(hi-lo),!xAxis),x+dx*(compact?13:17),y+dy*(compact?13:17),'center');
    }
  }
}

// Draw one physical sample per point. A single GPU buffer can be reprojected at every drag frame.
export function gpuDots(canvas:HTMLCanvasElement) {
  const gl=canvas.getContext('webgl',{alpha:true,antialias:true,depth:true,premultipliedAlpha:true});
  if(!gl)return null;
  const program=gl.createProgram(), buffer=gl.createBuffer();
  if(!program||!buffer)return null;
  const shaders:WebGLShader[]=[];
  const shader=(type:number,src:string) => {
    const s=gl.createShader(type);
    if(!s)return false;
    shaders.push(s);gl.shaderSource(s,src);gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))return false;
    gl.attachShader(program,s);return true;
  };
  const release=()=>{gl.deleteBuffer(buffer);gl.deleteProgram(program);shaders.forEach(s=>gl.deleteShader(s));};
  if(!shader(gl.VERTEX_SHADER,`
    attribute vec3 a; uniform vec3 h,v,n; uniform vec2 scale,offset; uniform float size;
    varying float tone;
    void main(){
      gl_Position=vec4(vec2(dot(a,h),dot(a,v))*scale+offset, -dot(a,n)*.35, 1.);
      gl_PointSize=size; tone=clamp(.87+dot(a,n)*.13,.68,1.);
    }`) || !shader(gl.FRAGMENT_SHADER,`
    precision mediump float; uniform vec3 color; varying float tone;
    void main(){
      float r=length(gl_PointCoord-.5)*2.;
      if(r>=1.)discard;
      float alpha=1.-smoothstep(.76,1.,r);
      gl_FragColor=vec4(mix(color, vec3(.98,.99,1.), 1.-tone)*alpha,alpha);
    }`)) {release();return null;}
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS)){release();return null;}
  const pos=gl.getAttribLocation(program,'a'), u=(name:string)=>gl.getUniformLocation(program,name);
  const h=u('h'), v=u('v'), n=u('n'), s=u('scale'), o=u('offset'), c=u('color'), z=u('size');
  let loaded:Float32Array|null=null;
  return {
    draw(vertices:Float32Array, view:GridProjector, width:number, height:number, dpr:number, color:number[], diameter:number) {
      gl.viewport(0,0,canvas.width,canvas.height);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      if(!vertices.length)return;
      gl.useProgram(program);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      if(vertices!==loaded){gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.STATIC_DRAW);loaded=vertices;}
      gl.enableVertexAttribArray(pos);gl.vertexAttribPointer(pos,3,gl.FLOAT,false,0,0);
      gl.enable(gl.DEPTH_TEST);gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform3fv(h,view.horizontal);gl.uniform3fv(v,view.vertical);gl.uniform3fv(n,view.near);
      gl.uniform2f(s,2*view.scale/width,-2*view.scale/height);
      gl.uniform2f(o,2*view.ox/width-1,1-2*view.oy/height);gl.uniform3fv(c,color);gl.uniform1f(z,diameter*dpr);
      gl.drawArrays(gl.POINTS,0,vertices.length/3);
    },release,
  };
}

export function dotDiameter(v:GridVolume, view:GridProjector, resolution:number) {
  const pitch=Math.min(2*v.hx*resolution/(v.right-v.left),2*v.hy*resolution/(v.top-v.bottom));
  return clamp(view.scale*pitch*.52,1.45,7.5);
}
