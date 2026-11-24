/** Shared wire types for the browser and the Python agent API. */

/** Longitude/latitude bounds in degrees, ordered west, south, east, north. */
export type BoundingBox = [west: number, south: number, east: number, north: number];
export type OceanVariable = 'thetao' | 'o2' | 'ph';
export type SourceMode = 'connecting' | 'live' | 'demo' | 'unavailable';
export type TimeMode = 'recent' | 'historical';
export type ChartType = 'time' | 'depth' | 'metrics';

/** An event identifier qualified by the dataset version and shard that produced it. */
export interface EventRef {
  event_id: string;
  data_revision: string;
  shard_id: string;
}

/** A snapshot of the current view. Omit fields that the host cannot observe. */
export interface AnalysisContext {
  source_mode?: SourceMode;
  data_revision?: string | null;
  bbox?: BoundingBox | null;
  time_mode?: TimeMode | null;
  /** Calendar date as YYYY-MM-DD. */
  date?: string | null;
  /** Depth in meters. */
  depth?: number | null;
  layers?: string[];
  variables?: OceanVariable[];
  selected_event?: EventRef | null;
  chart_type?: ChartType | null;
}

/** View fields requested by the agent. Omitted and null fields remain as they are. */
export interface ViewUpdate {
  bbox?: BoundingBox | null;
  time_mode?: TimeMode | null;
  /** Calendar date as YYYY-MM-DD. */
  date?: string | null;
  /** Depth in meters. */
  depth?: number | null;
  layers?: string[] | null;
  variables?: OceanVariable[] | null;
  event_ref?: EventRef | null;
  chart_type?: ChartType | null;
}

/**
 * Confirmed browser outcome. Include the observed state on success and a
 * nonempty map of skipped fields and reasons on a partial result or rejection.
 */
export type ViewResult = {
  status: 'applied';
  actual_state: AnalysisContext;
  unapplied?: Record<string, never>;
} | {
  status: 'partial';
  actual_state: AnalysisContext;
  unapplied: Record<string, string>;
} | {
  status: 'rejected';
  actual_state?: AnalysisContext | null;
  unapplied: Record<string, string>;
};

export interface FrontendAction {
  id: string;
  name: 'update_analysis_view';
  params: ViewUpdate;
}

export interface FinalAnswer {
  kind: 'final';
  session_id: string;
  answer: string;
}

export type AgentStep = FinalAnswer | {
  kind: 'frontend_action';
  session_id: string;
  action: FrontendAction;
};

export interface ChatRequest {
  session_id?: string | null;
  message: string;
  context: AnalysisContext;
}

export interface FrontendResultRequest {
  session_id: string;
  action_id: string;
  result: ViewResult;
}
