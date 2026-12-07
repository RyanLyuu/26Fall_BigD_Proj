import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import maplibregl from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import type { FeatureCollection, LineString } from 'geojson';
import { AimOutlined, GlobalOutlined, MinusOutlined, PlusOutlined, SelectOutlined } from '@ant-design/icons';
import { useAnalysisStore } from '../store/useAnalysisStore';
import { eventLayers } from '../lib/eventLayers';
import { gridGeoJSON } from '../lib/oceanGrid';
import { getCellMeasurements } from '../lib/analysisApi';
import { createGridWorkerClient, type GridWorkerClient } from '../lib/gridWorkerClient';
import type { HitResponse } from '../lib/gridWorkerProtocol';
import { createGlobeLighting } from '../lib/globeLighting';
import type { OceanGridCell, OceanGridFrame } from '../types';
import type { AnalysisMapHandle } from '../lib/agentAnalysisHost';
import MapCoordinateTicks from './MapCoordinateTicks';

const emptyGeoJSON: FeatureCollection = {type:'FeatureCollection',features:[]};
import { smoothTiles } from '../lib/smoothTiles';
const landColor = '#505254';
// Shared by every map mount; the reader fetches only the viewed raster tiles.
maplibregl.addProtocol('pmtiles', new Protocol().tile);
const homeCenter: [number, number] = [95, 20];
type InteractionMode = 'rotate' | 'select';

function graticule(): FeatureCollection<LineString> {
  const features: FeatureCollection<LineString>['features'] = [];
  for (let lng = -180; lng < 180; lng += 30) {
    features.push({ type: 'Feature', properties: {}, geometry: {
      type: 'LineString', coordinates: Array.from({ length: 85 }, (_, i) => [lng, -84 + i * 2]),
    } });
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    features.push({ type: 'Feature', properties: {}, geometry: {
      type: 'LineString', coordinates: Array.from({ length: 181 }, (_, i) => [-180 + i * 2, lat]),
    } });
  }
  return { type: 'FeatureCollection', features };
}

// Keep the entire globe in view across desktop and narrow layouts.
function globeZoom(container: HTMLDivElement) {
  return Math.max(0, Math.log2(Math.min(container.clientWidth, container.clientHeight) / 140));
}

function syncEvents(map: maplibregl.Map, mode: InteractionMode) {
  if (!map.getLayer('event-cells')) return;
  const { selectedLayers } = useAnalysisStore.getState();
  const filter: maplibregl.FilterSpecification = ['in', ['get', 'combination'], ['literal', selectedLayers]];
  map.setFilter('event-cells', filter);
  for (const layer of ['event-hover-aura', 'event-hover-outline', 'event-selected-aura', 'event-selected-halo', 'event-outline']) {
    map.setLayoutProperty(layer, 'visibility', mode === 'select' ? 'visible' : 'none');
  }
  if(mode==='rotate')(map.getSource('selection') as maplibregl.GeoJSONSource).setData(emptyGeoJSON);
}

export default function OceanMap({initialCenter,viewportRef}:{initialCenter?:[number,number];viewportRef?:Ref<AnalysisMapHandle>}) {
  const startCenter=useRef(initialCenter).current;
  const ref = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [coordinateMap, setCoordinateMap] = useState<maplibregl.Map | null>(null);
  const [mode, setMode] = useState<InteractionMode>(startCenter?'select':'rotate');
  const modeRef = useRef<InteractionMode>(mode);
  const workerRef = useRef<GridWorkerClient | null>(null);
  const preparedFrame=useRef<OceanGridFrame|undefined>(undefined);
  const syncSelectionRef = useRef<() => void>(() => {});
  const [workerError,setWorkerError]=useState(false);
  const surface=useRef<ReturnType<typeof smoothTiles>|null>(null);
  const clearHoverRef = useRef<() => void>(() => {});
  const [mapError, setMapError] = useState(false);
  const s = useAnalysisStore();
  const showDepthFraction = s.gridFrame.colorMetric !== 'standardizedThresholdExcess'
    && s.gridFrame.fractionMeaning !== 'horizontalCoverage'
    && s.gridFrame.cells.some(cell => cell.valid && cell.affectedFraction !== null);

  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: {
          version: 8,
          projection: { type: 'globe' },
          light: { anchor: 'viewport', position: [1.5, 0, 0] },
          // Let the card's stage show through the space around the globe.
          // The atmosphere is rendered separately from the sky background.
          sky: {
            'sky-color': 'transparent', 'horizon-color': 'transparent', 'atmosphere-blend': 1,
          },
          sources: {
            land: { type: 'geojson', data: `${import.meta.env.BASE_URL}maps/land.geojson`, attribution: 'Natural Earth' },
            'land-detail': { type: 'geojson', data: `${import.meta.env.BASE_URL}maps/land-detail.geojson`, attribution: 'Natural Earth', tolerance: 0.1, maxzoom: 9 },
            'land-linework': { type: 'geojson', data: `${import.meta.env.BASE_URL}maps/land-linework-v1.geojson`, tolerance: 0.2, maxzoom: 9 },
            relief: {
              type: 'raster', tileSize: 512, minzoom: 0, maxzoom: 6,
              url: `pmtiles://${new URL(`${import.meta.env.BASE_URL}maps/land-shade-v2.pmtiles`, window.location.href)}`,
            },
            grid: { type: 'geojson', data: graticule() },
            cells: { type: 'geojson', data: emptyGeoJSON, maxzoom: 7, buffer: 0, tolerance: 0 },
            selection: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, maxzoom: 7, buffer: 32 },
            hover: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, maxzoom: 7, buffer: 32 },
          },
          layers: [
            { id: 'ocean', type: 'background', paint: { 'background-color': '#eef0f2' } },
            { id: 'graticule', type: 'line', source: 'grid', paint: {
              'line-color': '#fff', 'line-width': 0.5, 'line-opacity': 0.04,
            } },
            { id: 'event-cells', type: 'fill', source: 'cells', paint: {
              'fill-color': ['get', 'color'], 'fill-opacity': 1, 'fill-antialias': false,
            } },
            { id: 'event-hover-aura', type: 'line', source: 'hover', paint: {
              'line-color': '#66c9ff', 'line-width': 9, 'line-blur': 5, 'line-opacity': 0.55,
            } },
            { id: 'event-hover-outline', type: 'line', source: 'hover', paint: {
              'line-color': '#8ddaff', 'line-width': 1.4, 'line-opacity': 0.9,
            } },
            { id: 'event-selected-aura', type: 'line', source: 'selection', paint: {
              'line-color': '#417aff', 'line-width': 12, 'line-blur': 6, 'line-opacity': 0.5,
            } },
            { id: 'event-selected-halo', type: 'line', source: 'selection', paint: {
              'line-color': '#c9e3ff', 'line-width': 4, 'line-blur': 1, 'line-opacity': 0.85,
            } },
            { id: 'event-outline', type: 'line', source: 'selection', paint: {
              'line-color': '#2864df', 'line-width': 1.8, 'line-opacity': 0.95,
            } },
            // Both land masks clip the event surface at the coastline.
            { id: 'land', type: 'fill', source: 'land', maxzoom: 3, paint: { 'fill-color': landColor } },
            { id: 'detail-land', type: 'fill', source: 'land-detail', minzoom: 3, paint: {
              'fill-color': landColor,
            } },
            // Sea pixels in these tiles are transparent: relief can sit above
            // the land mask without covering ocean events at any zoom level.
            { id: 'terrain-relief', type: 'raster', source: 'relief', paint: {
              'raster-opacity': 1,
              'raster-resampling': 'linear',
              'raster-fade-duration': 0,
            } },
            { id: 'land-rivers', type: 'line', source: 'land-linework', filter: ['==', ['get', 'kind'], 'river'], paint: {
              'line-color': '#b6bdbf',
              'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.55, 4, 0.8, 7, 1.1],
              'line-opacity': ['interpolate', ['linear'], ['zoom'], 1, ['step', ['get', 'rank'], 0.38, 4, 0], 5, 0.44],
            } },
            { id: 'land-boundaries', type: 'line', source: 'land-linework', filter: ['==', ['get', 'kind'], 'boundary'], paint: {
              'line-color': '#aaadaf',
              'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.52, 4, 0.75, 7, 1],
              'line-opacity': ['interpolate', ['linear'], ['zoom'], 1, 0.4, 7, 0.49],
            } },
            { id: 'detail-coastline', type: 'line', source: 'land-detail', minzoom: 3, paint: {
              'line-color': '#55595c', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.25, 6, 0.7],
              'line-opacity': 0.8,
            } },
          ],
        },
        center: startCenter ?? homeCenter,
        zoom: startCenter ? 3.7 : globeZoom(container),
        minZoom: 0,
        maxZoom: 7,
        maxPitch: 0,
        dragRotate: false,
        touchPitch: false,
        pitchWithRotate: false,
        renderWorldCopies: false,
        attributionControl: false,
      });
    } catch {
      setMapError(true);
      return;
    }
    mapRef.current = map;
    setCoordinateMap(map);
    const lighting = createGlobeLighting();
    map.once('style.load', () => {
      try {
        map.addLayer(lighting.layer);
      } catch (error) {
        // Keep the basemap and native atmosphere usable on unsupported GPUs.
        if (map.getLayer(lighting.layer.id)) map.removeLayer(lighting.layer.id);
        console.warn('Globe surface lighting unavailable', error);
      }
    });
    map.touchZoomRotate.disableRotation();
    if (modeRef.current === 'select') {
      map.dragPan.disable();
      map.keyboard.disable();
      map.getCanvas().style.cursor = 'crosshair';
    }
    map.getCanvas().setAttribute('aria-label', modeRef.current === 'rotate'
      ? '海洋事件地球仪，可拖动旋转，使用加减按钮缩放'
      : '海洋事件地球仪，点击事件查看详情，使用加减按钮缩放');
    let preparedData:FeatureCollection=emptyGeoJSON;
    map.on('load', () => {
      (map.getSource('cells') as maplibregl.GeoJSONSource).setData(preparedData);
      syncEvents(map, modeRef.current);
      syncSelectionRef.current();
      lighting.revealSurface();
    });
    // Hover and click resolve overlapping event memberships in the same order.
    const eventForCell = (cell: OceanGridCell, point: {x: number; y: number}) => {
      return useAnalysisStore.getState().events.filter(item => cell.eventIds.includes(item.eventId)).sort((a, b) => {
        const aExact = a.variables.join('_') === cell.combination;
        const bExact = b.variables.join('_') === cell.combination;
        if (aExact !== bExact) return aExact ? -1 : 1;
        const pa = map.project(a.coordinates), pb = map.project(b.coordinates);
        return Math.hypot(pa.x - point.x, pa.y - point.y) - Math.hypot(pb.x - point.x, pb.y - point.y);
      })[0];
    };
    let hoveredId: string | null = null;
    const showHover = (eventId: string | null) => {
      if (eventId === hoveredId) return;
      const source = map.getSource('hover') as maplibregl.GeoJSONSource | undefined;
      if (!source) return;
      hoveredId = eventId;
      workerRef.current?.clearBoundary('hover');
      source.setData(emptyGeoJSON);
      if(eventId)workerRef.current?.boundary(eventId,'hover');
    };
    const onClick = (message:HitResponse) => {
      const cell=message.cell;
      if(!cell||modeRef.current!=='select'||map.isMoving())return;
      const selected=eventForCell(cell,map.project([message.longitude,message.latitude]));
      if(!selected)return;
      if(map.getZoom()<3.5) {
        map.flyTo({center:[cell.longitude,cell.latitude],zoom:3.7,duration:900});
        return;
      }
      clearHover();
      void useAnalysisStore.getState().selectEvent(selected);
    };
    map.on('click',event=>{
      if(modeRef.current!=='select')return;
      const {x,y}=event.point;
      const points:[number,number][]=[[-6,0],[6,0],[0,-6],[0,6]].map(([dx,dy])=>{
        const point=map.unproject([x+dx,y+dy]);return [point.lng,point.lat];
      });
      workerRef.current?.click(event.lngLat.lng,event.lngLat.lat,useAnalysisStore.getState().selectedLayers,points);
    });
    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, className: 'grid-popup' });
    let tooltipCell: OceanGridCell|undefined, tooltipFrame: OceanGridFrame|undefined;
    let measurementTimer: ReturnType<typeof setTimeout>|undefined;
    let measurementRequest: AbortController|undefined;
    const stopMeasurements = () => {
      clearTimeout(measurementTimer);
      measurementRequest?.abort();
      measurementRequest=undefined;
    };
    const hideHover = () => {
      stopMeasurements();tooltipCell=undefined;tooltipFrame=undefined;
      popup.remove();showHover(null);
      map.getCanvas().style.cursor=modeRef.current==='select'?'crosshair':'grab';
    };
    const clearHover = () => {workerRef.current?.clearHover();hideHover();};
    clearHoverRef.current=clearHover;
    const onHover = (message:HitResponse|null) => {
      const hit=message?.cell;
      if(!hit||!message||modeRef.current!=='select'||map.isMoving()||useAnalysisStore.getState().isRunning){hideHover();return;}
      const state=useAnalysisStore.getState();
      const event={point:map.project([message.longitude,message.latitude]),lngLat:new maplibregl.LngLat(message.longitude,message.latitude)};
      map.getCanvas().style.cursor='pointer';
      const hovered = eventForCell(hit, event.point);
      showHover(hovered && hovered.eventId !== state.currentEvent?.eventId ? hovered.eventId : null);
      if(tooltipFrame===state.gridFrame&&tooltipCell?.longitude===hit.longitude&&tooltipCell.latitude===hit.latitude){
        popup.setLngLat(event.lngLat);
        return;
      }
      stopMeasurements();tooltipCell=hit;tooltipFrame=state.gridFrame;
      const cell = gridGeoJSON({...state.gridFrame,cells:[hit]}).features[0].properties!;
      const text = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = String(cell.label);
      const coordinates = document.createElement('span');
      const longitude = Number(cell.longitude);
      const latitude = Number(cell.latitude);
      coordinates.textContent = `${Math.abs(longitude).toFixed(3)}°${longitude < 0 ? 'W' : 'E'} · ${Math.abs(latitude).toFixed(3)}°${latitude < 0 ? 'S' : 'N'}`;
      text.append(title, coordinates);
      if (state.gridFrame.colorMetric === 'standardizedThresholdExcess') {
        const score = document.createElement('span');
        score.textContent = cell.intensity === null || cell.intensity === undefined
          ? '标准化强度不可用（参考波动不足）'
          : `标准化超阈强度 ${Number(cell.intensity).toFixed(2)}`;
        text.append(score);
        const appendValues = ({values,thresholds}:NonNullable<OceanGridCell['measurements']>) => {
          const labels=['温度','溶解氧','pH'], units=['°C','mmol/m³',''];
          values.forEach((value,i)=>{
            const line=document.createElement('span'), decimals=i===2?3:2;
            line.textContent=`${labels[i]} ${value.toFixed(decimals)} ${units[i]} · 阈值 ${thresholds[i].toFixed(decimals)}`;
            text.append(line);
          });
        };
        if(hit.measurements)appendValues(hit.measurements);
        else if(state.gridFrame.measurementFrame){
          const frame=state.gridFrame.measurementFrame;
          const status=document.createElement('span');
          status.textContent='正在读取格点数值…';
          text.append(status);
          // A brief dwell avoids sending a request for each cell crossed.
          measurementTimer=setTimeout(()=>{
            const controller=new AbortController();
            measurementRequest=controller;
            void getCellMeasurements(frame,hit,controller.signal).then(values=>{
              if(controller.signal.aborted)return;
              status.remove();appendValues(values);
            }).catch(()=>{
              if(!controller.signal.aborted)status.textContent='格点数值暂不可用';
            });
          },180);
        }
      } else {
        const fraction = document.createElement('span');
        fraction.textContent = cell.fraction === null || cell.fraction === undefined
          ? '占比不可用' : `${useAnalysisStore.getState().gridFrame.source === 'demo' ? '演示占比' : '显示网格异常覆盖'} ${(Number(cell.fraction) * 100).toFixed(0)}%`;
        text.append(fraction);
      }
      popup.setLngLat(event.lngLat).setDOMContent(text).addTo(map);
    };
    syncSelectionRef.current=()=>{
      workerRef.current?.clearBoundary('selection');
      (map.getSource('selection') as maplibregl.GeoJSONSource|undefined)?.setData(emptyGeoJSON);
      const current=useAnalysisStore.getState().currentEvent;
      if(modeRef.current==='select'&&current)workerRef.current?.boundary(current.eventId,'selection');
    };
    try {
      const worker=new Worker(new URL('../workers/oceanGrid.worker.ts',import.meta.url),{type:'module'});
      if(typeof OffscreenCanvas!=='undefined'&&new URLSearchParams(location.search).get('grid')!=='native')
        surface.current=smoothTiles(map,worker,maplibregl,geojson=>{
          preparedData=geojson;
          (map.getSource('cells') as maplibregl.GeoJSONSource|undefined)?.setData(geojson);
        });
      workerRef.current=createGridWorkerClient(worker,{
        onFrame:message=>{
          surface.current?.frame(message.jobId,preparedFrame.current);
          preparedData=message.geojson;
          (map.getSource('cells') as maplibregl.GeoJSONSource|undefined)?.setData(preparedData);
          syncEvents(map,modeRef.current);syncSelectionRef.current();setWorkerError(false);
        },
        onHover,onClick,
        onBoundary:message=>{
          if(modeRef.current!=='select')return;
          (map.getSource(message.channel==='hover'?'hover':'selection') as maplibregl.GeoJSONSource|undefined)?.setData(message.geojson);
        },
        onError:error=>{hideHover();setWorkerError(true);console.warn('地图数据计算失败',error);},
      });
      workerRef.current.setMode(modeRef.current);

    }catch(error){setWorkerError(true);console.warn('地图计算线程无法启动',error);}
    map.on('mousemove',event=>{
      if(modeRef.current!=='select'||map.isMoving()||useAnalysisStore.getState().isRunning){clearHover();return;}
      workerRef.current?.hover(event.lngLat.lng,event.lngLat.lat,useAnalysisStore.getState().selectedLayers);
    });
    map.getCanvas().addEventListener('mouseleave', clearHover);
    map.on('movestart', clearHover);
    let overviewZoom = globeZoom(container);
    const observer = new ResizeObserver(() => {
      const isOverview = Math.abs(map.getZoom() - overviewZoom) < 0.05;
      map.resize();
      overviewZoom = globeZoom(container);
      if (isOverview) map.setZoom(overviewZoom);
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      map.getCanvas().removeEventListener('mouseleave', clearHover);
      clearHoverRef.current = () => {};
      surface.current?.dispose();surface.current=null;
      syncSelectionRef.current=()=>{};workerRef.current?.dispose();workerRef.current=null;
      stopMeasurements();popup.remove();
      mapRef.current = null;
      map.remove();
    };
  }, []);

  useEffect(() => {
    clearHoverRef.current();
    if (mapRef.current) syncEvents(mapRef.current, modeRef.current);
    syncSelectionRef.current();
  }, [s.currentEvent, s.selectedLayers]);

  useEffect(() => {
    clearHoverRef.current();
    preparedFrame.current=s.gridFrame;surface.current?.reset();workerRef.current?.prepare(s.gridFrame);
  }, [s.gridFrame]);
  useEffect(() => {if(s.isRunning)clearHoverRef.current();}, [s.isRunning]);

  function changeMode(next: InteractionMode) {
    modeRef.current = next;
    workerRef.current?.setMode(next);
    clearHoverRef.current();
    setMode(next);
    const map = mapRef.current;
    if (!map) return;
    map.stop();
    syncEvents(map, next);
    syncSelectionRef.current();
    if (next === 'rotate') {
      map.dragPan.enable();
      map.keyboard.enable();
      map.getCanvas().style.cursor = 'grab';
    } else {
      map.dragPan.disable();
      map.keyboard.disable();
      map.getCanvas().style.cursor = 'crosshair';
    }
    map.getCanvas().setAttribute('aria-label', next === 'rotate'
      ? '海洋事件地球仪，可拖动旋转，使用加减按钮缩放'
      : '海洋事件地球仪，点击事件查看详情，使用加减按钮缩放');
  }

  useImperativeHandle(viewportRef, () => ({
    getBounds() {
      const bounds = mapRef.current?.getBounds();
      if (!bounds) return undefined;
      const west = bounds.getWest(), east = bounds.getEast();
      const lon = (value: number) => value > 180 || value < -180 ? ((value + 180) % 360 + 360) % 360 - 180 : value;
      const south = Math.max(-90, bounds.getSouth()), north = Math.min(90, bounds.getNorth());
      return east - west >= 360 ? [-180, south, 180, north] : [lon(west), south, lon(east), north];
    },
    fitBounds(bounds) {
      const map = mapRef.current;
      if (!map || !ref.current || !ref.current.clientWidth || !ref.current.clientHeight) return false;
      // A short, synchronous camera update gives the assistant real bounds to
      // acknowledge. MapLibre's camera accounts for limits and screen aspect.
      const world = bounds[2] - bounds[0] >= 360;
      const camera = world
        ? { center: homeCenter, zoom: globeZoom(ref.current), bearing: 0, pitch: 0 }
        : map.cameraForBounds(new maplibregl.LngLatBounds(bounds).adjustAntiMeridian(), { padding: 28, maxZoom: 7 });
      if (!camera?.center || !Number.isFinite(camera.zoom)) return false;
      map.stop().jumpTo(camera);
      return true;
    },
    focusEvent(center) {
      const map = mapRef.current;
      if (!map) return;
      if (modeRef.current !== 'select') changeMode('select');
      map.stop().jumpTo({ center, zoom: Math.max(3.7, map.getZoom()) });
    },
  }));

  function resetView() {
    if (!ref.current) return;
    const map = mapRef.current;
    if (!map) return;
    map.stop();
    map.resize();
    map.flyTo({ center: homeCenter, zoom: globeZoom(ref.current), bearing: 0, pitch: 0, duration: 1100 });
  }

  return <section className={`map-wrap panel mode-${mode}`} aria-label="事件空间分布">
    <div className="map-toolbar">
      <h2>复合极端事件分布</h2>
      <button className="mode-switch" onClick={() => changeMode(mode === 'rotate' ? 'select' : 'rotate')} aria-pressed={mode === 'select'}
        title={mode === 'rotate' ? '切换为事件点击模式' : '切换为地球旋转模式'}>
        {mode === 'rotate' ? <GlobalOutlined/> : <SelectOutlined/>}
        <span>{mode === 'rotate' ? '旋转模式' : '事件模式'}</span>
        <span className="switch-track" aria-hidden="true"><span/></span>
      </button>
    </div>
    <div className="map-body">
      <div className="map-stage">
        <div ref={ref} className="map-canvas"/>
        <MapCoordinateTicks map={coordinateMap}/>
        {workerError && !mapError && <div className="map-error" role="alert">地图数据计算失败，请刷新页面重试。</div>}
        {mapError && <div className="map-error" role="alert">地球仪暂时无法显示，请使用支持 WebGL 的浏览器。</div>}
        <div className="map-view-controls" role="group" aria-label="地球视角控制">
          <button type="button" title="回到地球全景" aria-label="回到地球全景" onClick={resetView}><AimOutlined/></button>
          <button type="button" title="放大" aria-label="放大" onClick={() => mapRef.current?.zoomIn()}><PlusOutlined/></button>
          <button type="button" title="缩小" aria-label="缩小" onClick={() => mapRef.current?.zoomOut()}><MinusOutlined/></button>
        </div>
      </div>
      <div className="map-legend" aria-label="事件图层筛选">
        <div className="legend-heading">
          <span title={s.gridFrame.colorMetric==='standardizedThresholdExcess'?'颜色区分事件类型，深浅表示对应要素的标准化超阈强度，灰色表示强度不可用。':undefined}>{showDepthFraction ? `${s.gridFrame.depthRange[0]}–${s.gridFrame.depthRange[1]} m 受影响水层占比` : (s.gridFrame.colorMetric==='standardizedThresholdExcess'?'事件类型 · 超阈强度':'事件类型')}</span>
          <span className="legend-note">{s.gridFrame.source === 'demo' ? '合成演示 · 非观测数据' : s.gridFrame.time}</span>
          <button className={s.selectedLayers.length === eventLayers.length ? 'active' : ''}
            aria-pressed={s.selectedLayers.length === eventLayers.length} onClick={() => s.setEventFactors(s.selectedLayers.length === eventLayers.length ? [] : ['all'])}>全选</button>
        </div>
        <div className="legend-categories">
          {eventLayers.map(layer => <button key={layer.key}
            className={s.selectedLayers.length < eventLayers.length && s.selectedLayers.includes(layer.key) ? 'active' : ''} aria-pressed={s.selectedLayers.includes(layer.key)}
            disabled={s.selectedLayers.length === eventLayers.length}
            aria-label={layer.label} onClick={() => s.setSelectedLayers(s.selectedLayers.includes(layer.key) ? [] : [layer.key])}>
            <span className="legend-ramp" aria-hidden="true">
              <span className="legend-swatches" style={{ background: `linear-gradient(to right, ${layer.colors.join(',')})` }}/>
              {showDepthFraction && <span className="legend-ticks"><span>25</span><span>75%</span></span>}
            </span>
            <span className="legend-label">{layer.label}</span>
          </button>)}
        </div>
      </div>
    </div>
    <dl className="map-status" aria-label="地球仪数据切片">
      <div><dt>当前日期</dt><dd>{(s.gridFrame.time ?? s.date) || '—'}</dd></div>
      <div><dt>{s.gridFrame.source==='demo'?'演示水层':'表层'}</dt><dd>{s.gridFrame.source==='demo'?s.gridFrame.depthRange.join('–')+' m':s.gridFrame.time?s.depth+' m':'—'}</dd></div>
      <div><dt>空间格点</dt><dd>{s.gridFrame.resolutionDegrees}°</dd></div>
    </dl>
  </section>;
}
