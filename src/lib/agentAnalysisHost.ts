import type { AnalysisContext, BoundingBox, EventRef, ViewResult, ViewUpdate } from '../../ocean_agent/frontend/contracts';
import type { AnalysisHost } from '../../ocean_agent/frontend/workflow';
import { useAnalysisStore, visibleLayers } from '../store/useAnalysisStore';
import type { CacheFrame, EventCombination, OceanEvent, OceanVariable } from '../types';
import { combinationFor, eventLayers } from './eventLayers';
import { eventFocusCenter, surfaceFactors } from './eventSelection';
import { surfaceFrames } from './surfaceFrames';

/** The map's camera is independent of the published analysis cache. */
export interface AnalysisMapHandle {
  getBounds(): BoundingBox | undefined;
  fitBounds(bounds: BoundingBox): boolean;
  focusEvent(center: OceanEvent['coordinates']): void;
}

interface AnalysisPage {
  getMap(): AnalysisMapHandle | null;
  isVisible(): boolean;
  reveal(): void;
}

type AnalysisState = ReturnType<typeof useAnalysisStore.getState>;

const sameValues = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every(value => b.includes(value));
const variablesFor = (layers: EventCombination[]) => surfaceFactors.filter(variable => layers.some(layer => layer.split('_').includes(variable)));

function shardFor(event: OceanEvent): string | undefined {
  const path = /^\/api\/analysis-objects\/([a-f0-9]{24})\/([\w-]+)\.json$/.exec(event.detailUrl ?? '');
  return path?.[2] === event.eventId ? path[1] : undefined;
}

function matchesRef(event: OceanEvent | null, ref: EventRef) {
  return event?.eventId === ref.event_id && shardFor(event) === ref.shard_id;
}

function isEventRef(value: unknown): value is EventRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Partial<EventRef>;
  return typeof ref.event_id === 'string' && /^[\w-]+$/.test(ref.event_id)
    && typeof ref.shard_id === 'string' && /^[a-f0-9]{24}$/.test(ref.shard_id)
    && typeof ref.data_revision === 'string' && /^[a-f0-9]{24}$/.test(ref.data_revision);
}

function isBounds(value: unknown): value is BoundingBox {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite)
    && Math.abs(value[0]) <= 180 && Math.abs(value[2]) <= 180
    && Math.abs(value[1]) <= 90 && Math.abs(value[3]) <= 90 && value[1] <= value[3];
}

function isLoaded(state: AnalysisState) {
  return state.sourceMode === 'live' && !!state.index && !!state.gridFrame.time
    && state.gridFrame.time === state.date && !state.isRunning && !state.retryFrame;
}

function displayedEvent(state: AnalysisState): EventRef | null {
  if (!isLoaded(state) || !state.currentEvent) return null;
  const shard = shardFor(state.currentEvent);
  // A pinned event may be outside the current date, but it must still belong
  // to this publication. Demo events have no reference on the server.
  if (!shard || !state.index!.frames.some(frame => frame.tiles.some(tile => tile.object === shard))) return null;
  return { event_id: state.currentEvent.eventId, data_revision: state.index!.revision, shard_id: shard };
}

/** Attach the agent's browser tools to the existing analysis controls. */
export function createAnalysisHost(page: AnalysisPage): AnalysisHost {
  function getAnalysisContext(): AnalysisContext {
    const state = useAnalysisStore.getState();
    const layers = visibleLayers(state);
    const settled = isLoaded(state) || state.sourceMode === 'demo';
    return {
      source_mode: state.sourceMode,
      data_revision: state.sourceMode === 'live' ? state.index?.revision ?? null : null,
      bbox: page.getMap()?.getBounds(),
      time_mode: settled ? state.timeMode : state.gridFrame.measurementFrame?.mode,
      date: state.gridFrame.time ?? (state.sourceMode === 'demo' ? state.date : null),
      depth: settled ? state.depth : state.gridFrame.measurementFrame?.depth,
      layers,
      variables: variablesFor(layers),
      selected_event: displayedEvent(state),
      chart_type: page.isVisible() ? state.chartType : null,
    };
  }

  async function applyAnalysisView(params: ViewUpdate): Promise<ViewResult> {
    const state = useAnalysisStore.getState();
    const requested = Object.keys(params);
    const unapplied: Record<string, string> = Object.create(null);
    const reject = (field: string, reason: string) => { unapplied[field] = reason; };
    const known = ['bbox', 'time_mode', 'date', 'depth', 'layers', 'variables', 'event_ref', 'chart_type'];
    for (const field of requested) if (!known.includes(field)) reject(field, '当前页面不支持此操作。');

    const live = isLoaded(state);
    const demo = state.sourceMode === 'demo';
    const revision = state.index?.revision;
    let targetMode = state.timeMode;
    let targetDate = state.date;
    let targetFrame: CacheFrame | undefined;
    if (params.time_mode != null) {
      if (params.time_mode !== 'recent' && params.time_mode !== 'historical') reject('time_mode', '时间模式无效。');
      else if (!live && !(demo && params.time_mode === state.timeMode)) reject('time_mode', '没有可切换的已加载数据。');
      else targetMode = params.time_mode;
    }
    if (live) {
      const frames = surfaceFrames(state.index!.frames, targetMode);
      if (params.date != null) {
        targetFrame = frames.find(frame => frame.date === params.date);
        if (!targetFrame || unapplied.time_mode) reject('date', '指定日期在所选时间模式下没有可用的表层切片。');
      } else if (targetMode !== state.timeMode) {
        targetFrame = (targetMode === 'recent' ? frames.filter(frame => !frame.forecast).slice(-1)[0] : undefined) ?? frames.slice(-1)[0];
      } else {
        targetFrame = frames.find(frame => frame.date === state.date);
      }
      // Changing a mode alongside an unavailable date should not silently open
      // the most recent date in that mode instead.
      if (!targetFrame || unapplied.date) {
        if (params.time_mode != null && targetMode !== state.timeMode) reject('time_mode', '无法同时应用所请求的日期和时间模式。');
        targetMode = state.timeMode;
        targetFrame = surfaceFrames(state.index!.frames, targetMode).find(frame => frame.date === state.date);
      }
      if (targetFrame) targetDate = targetFrame.date;
    } else if (params.date != null && !(demo && params.date === state.date)) {
      reject('date', '没有可切换的已加载日期。');
    }
    if (params.depth != null && (!(targetFrame || demo) || params.depth !== (targetFrame?.depth ?? state.depth))) {
      reject('depth', '地球仪只显示所选日期已发布的表层深度；其他水层请查看深度结构。');
    }

    let targetLayers: EventCombination[] | undefined;
    if (params.layers != null) {
      if (!Array.isArray(params.layers) || params.layers.some(layer => !eventLayers.some(option => option.key === layer))) {
        reject('layers', '存在未知图层。');
      } else {
        targetLayers = eventLayers.filter(layer => params.layers!.includes(layer.key)).map(layer => layer.key);
        if (!sameValues(targetLayers, visibleLayers({ ...state, selectedLayers: targetLayers }))) {
          reject('layers', '指定图层与页面现有的分析变量或事件类型筛选冲突。');
          targetLayers = undefined;
        }
      }
    }
    if (params.variables != null) {
      if (!Array.isArray(params.variables) || params.variables.some(variable => !surfaceFactors.includes(variable))) {
        reject('variables', '存在未知事件要素。');
      } else {
        const selections = [...new Set<OceanVariable>(params.variables)];
        if (params.layers != null) {
          if (!targetLayers || !sameValues(variablesFor(targetLayers), selections)) reject('variables', '事件要素与指定图层不一致。');
        } else {
          const combination = selections.length ? [combinationFor(selections)] : [];
          if (sameValues(combination, visibleLayers({ ...state, selectedLayers: combination }))) targetLayers = combination;
          else reject('variables', '事件要素与页面现有筛选冲突。');
        }
      }
    }
    if (targetLayers && !live && !demo) {
      if (params.layers != null) reject('layers', '页面尚未加载可用的地图切片。');
      if (params.variables != null) reject('variables', '页面尚未加载可用的地图切片。');
      targetLayers = undefined;
    }

    let eventRef: EventRef | undefined;
    if (params.event_ref != null) {
      if (!isEventRef(params.event_ref)) reject('event_ref', '事件标识无效。');
      else if (!live || params.event_ref.data_revision !== revision) reject('event_ref', '事件不属于页面当前已加载的数据版本。');
      else if (unapplied.date || unapplied.time_mode || !targetFrame?.tiles.some(tile => tile.object === params.event_ref!.shard_id)) {
        reject('event_ref', '所选表层切片不包含此事件所属的分片。');
      } else eventRef = params.event_ref;
    }

    if (live) await state.applySurfaceSelection({
      ...(targetMode === state.timeMode ? {} : { timeMode: targetMode }),
      ...(targetDate === state.date ? {} : { date: targetDate }),
      ...(targetLayers ? { selectedLayers: targetLayers } : {}),
    });
    else if (demo && targetLayers) state.setSelectedLayers(targetLayers);

    const loaded = useAnalysisStore.getState();
    const targetLoaded = isLoaded(loaded) && loaded.index?.revision === revision
      && loaded.timeMode === targetMode && loaded.date === targetDate;
    if (live && !targetLoaded) {
      for (const field of ['date', 'time_mode', 'depth', 'layers', 'variables']) {
        if (requested.includes(field) && !unapplied[field]) reject(field, '未能确认目标切片已加载，可能已切换到其他条件。');
      }
    } else if (targetLayers && !sameValues(visibleLayers(loaded), targetLayers)) {
      for (const field of ['layers', 'variables']) {
        if (requested.includes(field) && !unapplied[field]) reject(field, '页面图层已更改，未能确认该操作。');
      }
    }

    let selected: OceanEvent | undefined;
    if (eventRef) {
      const targetEvent = targetLoaded ? loaded.events.find(event => matchesRef(event, eventRef)) : undefined;
      if (targetEvent) {
        await loaded.selectEvent(targetEvent);
        const current = useAnalysisStore.getState();
        if (current.index?.revision === eventRef.data_revision && current.date === targetDate
          && current.timeMode === targetMode && matchesRef(current.currentEvent, eventRef)) selected = targetEvent;
      }
      if (!selected) reject('event_ref', '当前日期、表层深度或图层下没有可见的匹配事件。');
    }

    if (params.chart_type != null && params.chart_type !== 'time' && params.chart_type !== 'depth') {
      reject('chart_type', '页面支持时间变化和深度结构两种图表。');
    }
    if (params.bbox != null && !isBounds(params.bbox)) reject('bbox', '地图范围无效。');
    if (selected || (params.chart_type != null && !unapplied.chart_type) || (params.bbox != null && !unapplied.bbox)) page.reveal();

    if (params.chart_type === 'time' || params.chart_type === 'depth') {
      if (page.isVisible()) useAnalysisStore.getState().setChartType(params.chart_type);
      else reject('chart_type', '当前分析页面不可见。');
    }
    const map = page.getMap();
    if (params.bbox != null && !unapplied.bbox && !map?.fitBounds(params.bbox)) reject('bbox', '地球仪未能应用所请求的地图范围。');
    if (selected && (params.bbox == null || unapplied.bbox)) {
      map?.focusEvent(eventFocusCenter(useAnalysisStore.getState().gridFrame, selected));
    }

    const actual_state = getAnalysisContext();
    if (!Object.keys(unapplied).length) return { status: 'applied', actual_state };
    return { status: requested.some(field => !unapplied[field]) ? 'partial' : 'rejected', actual_state, unapplied };
  }

  return { getAnalysisContext, applyAnalysisView };
}
