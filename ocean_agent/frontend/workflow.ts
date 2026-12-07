import type {
  AgentStep,
  AnalysisContext,
  ChatRequest,
  FinalAnswer,
  FrontendResultRequest,
  ViewResult,
  ViewUpdate,
} from './contracts';

/** Boundary between the assistant and the app's React/Zustand implementation. */
export interface AnalysisHost {
  /** Implements `get_analysis_context` when building the chat request. */
  getAnalysisContext(): AnalysisContext | Promise<AnalysisContext>;
  /**
   * Implements `update_analysis_view`. Validate the request against the current
   * data, available controls, and event reference before touching the view.
   * Report actual state after applying the valid fields as a single update.
   * Return a partial outcome if some requested changes could not be applied.
   */
  applyAnalysisView?(params: ViewUpdate): ViewResult | Promise<ViewResult>;
}

/** Transport boundary; a caller may substitute this in a local demo or test. */
export interface AgentTransport {
  /** Starts a turn and returns either its answer or a pending browser action. */
  chat(request: ChatRequest, signal?: AbortSignal): Promise<AgentStep>;
  /** Acknowledges that action and returns the final answer for the same turn. */
  completeFrontendAction(request: FrontendResultRequest): Promise<FinalAnswer>;
}

/** Retain the receipt so the caller can retry without applying the view twice. */
export class FrontendAcknowledgmentError extends Error {
  constructor(readonly receipt: FrontendResultRequest, readonly cause: unknown) {
    super('Could not confirm that the agent received the view result.');
    this.name = 'FrontendAcknowledgmentError';
  }
}

/** Distinguish HTTP errors from a lost connection or an invalid API response. */
export class AgentTransportError extends Error {
  constructor(
    readonly kind: 'http' | 'network' | 'invalid-response',
    readonly status?: number,
    readonly cause?: unknown,
  ) {
    super(kind === 'http' ? `Agent returned HTTP ${status}.` : `Agent transport: ${kind}.`);
    this.name = 'AgentTransportError';
  }
}

/** Creates a transport for the agent endpoints. Defaults to the browser's origin. */
export function createAgentTransport(
  options: { baseUrl?: string; fetcher?: typeof fetch } = {},
): AgentTransport {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));

  async function post(path: string, request: ChatRequest | FrontendResultRequest, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}/api/agent/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal,
      });
    } catch (cause) {
      signal?.throwIfAborted();
      throw new AgentTransportError('network', undefined, cause);
    }
    if (!response.ok) {
      throw new AgentTransportError('http', response.status);
    }
    try {
      return parseAgentStep(await response.json());
    } catch (cause) {
      signal?.throwIfAborted();
      throw new AgentTransportError('invalid-response', response.status, cause);
    }
  }

  return {
    async chat(request, signal) {
      const step = await post('chat', request, signal);
      if (request.session_id && request.session_id !== step.session_id) {
        throw new AgentTransportError('invalid-response');
      }
      return step;
    },
    async completeFrontendAction(request) {
      const step = await post('frontend-result', request);
      if (step.kind !== 'final' || step.session_id !== request.session_id) {
        throw new AgentTransportError('invalid-response');
      }
      return step;
    },
  };
}

/** Checks the response envelope before the workflow dispatches a browser tool. */
function parseAgentStep(value: unknown): AgentStep {
  if (isRecord(value) && typeof value.session_id === 'string' && value.session_id) {
    if (value.kind === 'final' && typeof value.answer === 'string') {
      return { kind: 'final', session_id: value.session_id, answer: value.answer };
    }
    const action = value.action;
    if (
      value.kind === 'frontend_action'
      && isRecord(action)
      && typeof action.id === 'string'
      && action.id
      && action.name === 'update_analysis_view'
      && isRecord(action.params)
    ) {
      // The agent API validates the wire fields. The host must still validate
      // requested values against the view's current state before applying them.
      return {
        kind: 'frontend_action',
        session_id: value.session_id,
        action: { id: action.id, name: action.name, params: action.params as ViewUpdate },
      };
    }
  }
  throw new Error('Agent returned an invalid response.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runs a turn from a fresh observation through an optional browser action.
 * Pass the returned session ID back when the user sends their next message.
 * The final answer is available only after the agent receives the tool outcome.
 * If acknowledgment fails, retry `completeFrontendAction(error.receipt)` rather
 * than replaying the turn and its browser action.
 */
export async function runAgentTurn(options: {
  host: AnalysisHost;
  transport: AgentTransport;
  message: string;
  sessionId?: string | null;
  signal?: AbortSignal;
}): Promise<FinalAnswer> {
  const { host, transport, message, sessionId, signal } = options;
  signal?.throwIfAborted();
  const context = await host.getAnalysisContext();
  signal?.throwIfAborted();
  const step = await transport.chat({ session_id: sessionId, message, context }, signal);
  if (step.kind === 'final') return step;

  const result = await executeViewUpdate(host, step.action.params, signal);
  // Once the server has issued an action, send its outcome even if the caller
  // cancels locally. Otherwise the server can stay waiting for this action ID.
  const receipt: FrontendResultRequest = {
    session_id: step.session_id,
    action_id: step.action.id,
    result,
  };
  try {
    return await transport.completeFrontendAction(receipt);
  } catch (cause) {
    throw new FrontendAcknowledgmentError(receipt, cause);
  }
}

/** Turns an unavailable or failed host operation into an explicit rejection. */
async function executeViewUpdate(
  host: AnalysisHost,
  params: ViewUpdate,
  signal?: AbortSignal,
): Promise<ViewResult> {
  if (signal?.aborted) {
    return rejectViewUpdate('The turn was cancelled before updating the view.');
  }
  if (!host.applyAnalysisView) {
    return rejectViewUpdate('This page does not support view updates.');
  }

  try {
    // Nulls are equivalent to omitted fields. Keep falsey values such as 0 m
    // and an empty list of layers, both of which can be valid updates.
    const patch = Object.fromEntries(Object.entries(params).filter(([, value]) => value != null));
    if (!Object.keys(patch).length) return rejectViewUpdate('No view changes were requested.');
    const result = await host.applyAnalysisView(patch);
    const unapplied = Object.values(result.unapplied ?? {});
    if (result.status === 'applied' && isRecord(result.actual_state) && !unapplied.length) {
      return result;
    }
    if (unapplied.length && unapplied.every(reason => typeof reason === 'string' && reason.trim())) {
      if (result.status === 'rejected' || (result.status === 'partial' && isRecord(result.actual_state))) {
        return result;
      }
    }
  } catch {
    // A host that throws has not provided a confirmed outcome to relay.
  }
  return rejectViewUpdate('The page could not confirm the view update.');
}

function rejectViewUpdate(reason: string): ViewResult {
  return { status: 'rejected', unapplied: { update_analysis_view: reason } };
}
