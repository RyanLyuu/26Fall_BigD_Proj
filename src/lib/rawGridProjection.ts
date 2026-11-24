export type VolumeBounds = [number, number, number, number]; // west, east, south, north
export type GridPoint = [number, number, number]; // longitude, latitude, depth in metres
export interface Camera { yaw: number; elevation: number; zoom: number }
export const homeCamera: Readonly<Camera> = {yaw: .64, elevation: .43, zoom: 1};
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function gridVolume([west, east, south, north]: VolumeBounds, depths: readonly number[]) {
  if (east < west) east += 360;
  const levels = [...new Set(depths.filter(z => Number.isFinite(z) && z >= 0))].sort((a, b) => a-b);
  const minDepth = levels[0] ?? 0, maxDepth = levels[levels.length-1] ?? 0;
  const left = west === east ? west-.125 : west, right = west === east ? east+.125 : east;
  const bottom = south === north ? south-.125 : south, top = south === north ? north+.125 : north;
  const longitudeScale = Math.max(.01, Math.cos((top+bottom)*Math.PI/360));
  const horizontalScale = Math.max((right-left)*longitudeScale, top-bottom);
  // Horizontal distances share a local scale. Depth is magnified independently.
  return {west, east, south, north, left, right, bottom, top, minDepth, maxDepth, levels,
    hx:(right-left)*longitudeScale/horizontalScale, hy:(top-bottom)/horizontalScale, hz:.48};
}
export type GridVolume = ReturnType<typeof gridVolume>;

export function gridVertices(v: GridVolume, points: readonly GridPoint[]) {
  const vertices = new Float32Array(points.length*3);
  const cx = (v.left+v.right)/2, cy = (v.bottom+v.top)/2;
  let i=0;
  for (const [rawLon,lat,z] of points) {
    if (!Number.isFinite(rawLon) || !Number.isFinite(lat) || !Number.isFinite(z)) continue;
    const lon = rawLon >= v.west && rawLon <= v.east ? rawLon : rawLon + 360*Math.round((cx-rawLon)/360);
    if (lon<v.west-1e-7 || lon>v.east+1e-7 || lat<v.south-1e-7 || lat>v.north+1e-7 || z<v.minDepth || z>v.maxDepth) continue;
    vertices[i++] = 2*v.hx*(lon-cx)/(v.right-v.left);
    vertices[i++] = 2*v.hy*(lat-cy)/(v.top-v.bottom);
    vertices[i++] = depthHeight(v,z);
  }
  return vertices.subarray(0,i);
}

export function depthHeight(v: GridVolume, z:number) {
  return v.maxDepth===v.minDepth ? 0 : v.hz*(1-2*(z-v.minDepth)/(v.maxDepth-v.minDepth));
}

export function gridProjector(v: GridVolume, camera: Camera, width: number, height: number) {
  const ca=Math.cos(camera.yaw), sa=Math.sin(camera.yaw), ce=Math.cos(camera.elevation), se=Math.sin(camera.elevation);
  const h = Math.hypot(v.hx, v.hy);
  // Fit the default orbit at any azimuth; changing the angle must not auto-zoom.
  const edges = width < 460 ? 43 : 76, padY = height < 300 ? 34 : 58;
  const halfHeight = h*Math.sin(homeCamera.elevation) + v.hz*Math.cos(homeCamera.elevation);
  const scale = Math.max(1,Math.min((width-2*edges)/(2*h), (height-2*padY)/(2*halfHeight)))*camera.zoom;
  const ox=width/2, oy=height/2-4;
  const horizontal: GridPoint=[ca,-sa,0], vertical: GridPoint=[sa*se,ca*se,-ce], near: GridPoint=[sa*ce,ca*ce,se];
  function screen(x:number,y:number,z:number):[number,number] {
    return [ox+scale*(horizontal[0]*x+horizontal[1]*y), oy+scale*(vertical[0]*x+vertical[1]*y+vertical[2]*z)];
  }
  return {horizontal, vertical, near, screen, ox, oy, scale};
}
export type GridProjector = ReturnType<typeof gridProjector>;
