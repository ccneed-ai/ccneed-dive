import type { ModelAdapter, ModelDelta, ModelRequest, ModelResult } from "./adapters.js";
import { SafetyPolicy, type Action as CoreAction } from "./core.js";
import type { BrowserAction, BrowserObservation, BrowserSession, BrowserVerification } from "./browser.js";
import { LiveSessionTransport } from "./live.js";

export type DuplexEventType = "session_started" | "observation" | "model_delta" | "action_slice" | "safety" | "action_result" | "user_interrupt" | "completed" | "failed";
export interface DuplexEvent {
  type: DuplexEventType;
  sequence: number;
  timestamp: number;
  payload: Record<string, unknown>;
}
export interface DuplexControllerOptions {
  maxSteps?: number;
  observationIntervalMs?: number;
  allowRisky?: boolean;
  onEvent?: (event: DuplexEvent) => void;
  transport?: LiveSessionTransport;
}
export interface DuplexRunResult {
  status: "completed" | "failed" | "interrupted" | "needs_confirmation";
  task: string;
  steps: Array<{ action: BrowserAction; result?: BrowserVerification; decision?: string }>;
  observation?: BrowserObservation;
  detail?: string;
}

const ACTION_TYPES = new Set<BrowserAction["type"]>(["open_url", "click", "double_click", "type", "key_press", "scroll", "drag", "select", "wait", "done", "fail"]);
const ACTION_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  properties: {
    type: { type: "string", enum: [...ACTION_TYPES] }, target: { type: "object" }, value: {}, confidence: { type: "number" }, risk: { type: "string" }, expected_change: { type: "string" },
  }, required: ["type"],
};

/** Full-duplex browser controller. It consumes model deltas while publishing observations and accepts interruption at any point. */
export class DuplexController {
  private sequence = 0;
  private activeAbort?: AbortController;
  private readonly listeners = new Set<(event: DuplexEvent) => void>();

  constructor(private readonly session: BrowserSession, private readonly adapter: ModelAdapter, private readonly options: DuplexControllerOptions = {}) {}

  subscribe(listener: (event: DuplexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  interrupt(reason = "user_interrupt"): void {
    this.activeAbort?.abort(new Error(reason));
    this.options.transport?.interrupt({ reason, source: "api", cancelAction: true });
    this.emit("user_interrupt", { reason });
  }

  async run(task: string): Promise<DuplexRunResult> {
    const abort = new AbortController();
    this.activeAbort = abort;
    const steps: DuplexRunResult["steps"] = [];
    const safety = new SafetyPolicy();
    const maxSteps = Math.max(1, this.options.maxSteps ?? 24);
    let observation = await this.session.observe();
    this.emit("session_started", { task });
    this.emitObservation(observation);
    const observationLoop = this.startObservationLoop(observation, abort.signal);
    try {
      for (let step = 0; step < maxSteps; step += 1) {
        if (abort.signal.aborted) return { status: "interrupted", task, steps, observation, detail: abort.signal.reason instanceof Error ? abort.signal.reason.message : "interrupted" };
        observation = observationLoop.latest();
        const request = this.makeRequest(task, observation, abort.signal);
        const result = await this.consumeModel(request, observation, abort.signal);
        if (abort.signal.aborted) return { status: "interrupted", task, steps, observation, detail: "interrupted while receiving model output" };
        const action = result.action;
        if (!action) return { status: "failed", task, steps, observation, detail: "model did not produce a complete action" };
        const polled = observationLoop.latest();
        if (polled.observation_id !== observation.observation_id) {
          const materiallyChanged = polled.url !== observation.url || polled.title !== observation.title || Boolean(polled.changed?.length);
          if (materiallyChanged) {
            observation = polled;
            continue;
          }
          observation = polled;
          action.observation_id = observation.observation_id;
          action.idempotency_key = observation.observation_id + ":" + action.type + ":" + (action.target?.element_id ?? "point");
        }
        this.emit("action_slice", { action, step });
        if (action.type === "done") {
          steps.push({ action });
          this.emit("completed", { step });
          return { status: "completed", task, steps, observation, detail: "model marked task complete" };
        }
        if (action.target?.element_id && !observation.elements.some((element) => element.id === action.target?.element_id)) {
          return { status: "failed", task, steps, observation, detail: "action target is outside current observation" };
        }
        const decision = safety.evaluate(toCoreAction(action), { currentObservationId: observation.observation_id, allowRisky: this.options.allowRisky });
        this.emit("safety", { status: decision.status, reason: decision.reason, action });
        if (decision.status === "confirm") {
          steps.push({ action, decision: decision.reason });
          return { status: "needs_confirmation", task, steps, observation, detail: decision.reason };
        }
        if (decision.status === "reject") {
          steps.push({ action, decision: decision.reason });
          return { status: "failed", task, steps, observation, detail: decision.reason };
        }
        await observationLoop.pause();
        const execution = await this.session.execute(action);
        observationLoop.resume();
        steps.push({ action, result: execution });
        this.emit("action_result", { action, result: execution, step });
        if (!execution.ok) return { status: "failed", task, steps, observation: this.session.currentObservation, detail: execution.reason };
        observation = this.session.currentObservation ?? await this.session.observe();
        this.emitObservation(observation);
      }
      return { status: "failed", task, steps, observation, detail: `step budget exceeded (${maxSteps})` };
    } catch (error) {
      if (abort.signal.aborted) return { status: "interrupted", task, steps, observation, detail: error instanceof Error ? error.message : "interrupted" };
      this.emit("failed", { error: error instanceof Error ? error.message : String(error) });
      return { status: "failed", task, steps, observation, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      observationLoop.stop();
      if (this.activeAbort === abort) this.activeAbort = undefined;
    }
  }

  private makeRequest(task: string, observation: BrowserObservation, signal: AbortSignal): ModelRequest {
    return {
      messages: [
        { role: "system", content: "You are ccneed-dive's full-duplex Flash action controller. Emit one complete JSON action as soon as it is safe. Use only candidate element_id values. Use done when complete." },
        { role: "user", content: JSON.stringify({ task, observation, candidates: this.session.candidates(observation) }) },
      ],
      temperature: 0,
      maxTokens: 256,
      responseSchema: ACTION_SCHEMA,
      signal,
    };
  }

  private async consumeModel(request: ModelRequest, observation: BrowserObservation, signal: AbortSignal): Promise<{ action?: BrowserAction; result?: ModelResult }> {
    if (!this.adapter.stream) {
      const result = await this.adapter.complete(request);
      return { action: parseActionResult(result, observation), result };
    }
    let text = "";
    let toolName = "";
    let toolArgs = "";
    for await (const delta of this.adapter.stream(request)) {
      if (signal.aborted) break;
      this.emit("model_delta", { delta });
      if (delta.text) text += delta.text;
      if (delta.toolCall) {
        if (delta.toolCall.name) toolName = delta.toolCall.name;
        if (typeof delta.toolCall.arguments === "string") toolArgs += delta.toolCall.arguments;
        else if (delta.toolCall.arguments) toolArgs = JSON.stringify(delta.toolCall.arguments);
      }
      const candidate = parseActionText(toolArgs || text, observation);
      if (candidate && (!toolName || ["browser_action", "computer_action", "ccneed_action"].includes(toolName))) return { action: candidate };
    }
    return { action: parseActionText(toolArgs || text, observation) };
  }

  private startObservationLoop(initial: BrowserObservation, signal: AbortSignal): { latest: () => BrowserObservation; pause: () => Promise<void>; resume: () => void; stop: () => void } {
    let latest = initial;
    let inFlight = false;
    let paused = false;
    let idleResolve: (() => void) | undefined;
    const interval = Math.max(25, this.options.observationIntervalMs ?? 150);
    const timer = setInterval(() => {
      if (signal.aborted || inFlight || paused) return;
      inFlight = true;
      void this.session.observe().then((next) => {
        latest = next;
        this.emitObservation(next);
      }).catch((error) => this.emit("failed", { error: error instanceof Error ? error.message : String(error) })).finally(() => {
        inFlight = false;
        idleResolve?.();
        idleResolve = undefined;
      });
    }, interval);
    return {
      latest: () => latest,
      pause: async () => {
        paused = true;
        if (inFlight) await new Promise<void>((resolve) => { idleResolve = resolve; });
      },
      resume: () => { paused = false; },
      stop: () => { paused = true; clearInterval(timer); },
    };
  }

  private emitObservation(observation: BrowserObservation): void { this.emit("observation", { observation }); }
  private emit(type: DuplexEventType, payload: Record<string, unknown>): void {
    const event: DuplexEvent = { type, sequence: ++this.sequence, timestamp: Date.now(), payload };
    this.emitLive(event);
    this.options.onEvent?.(event);
    for (const listener of this.listeners) listener(event);
  }

  private emitLive(event: DuplexEvent): void {
    const transport = this.options.transport;
    if (!transport || transport.isClosed) return;
    if (event.type === "model_delta") {
      const delta = event.payload.delta as ModelDelta | undefined;
      transport.emit("model_delta", { text: delta?.text, toolCallId: delta?.toolCall?.id, toolName: delta?.toolCall?.name, argumentsDelta: typeof delta?.toolCall?.arguments === "string" ? delta.toolCall.arguments : undefined });
    } else if (event.type === "action_slice") {
      const action = event.payload.action as BrowserAction;
      transport.emit("action_slice", { actionId: action.idempotency_key ?? `action-${event.sequence}`, observationId: action.observation_id, type: action.type, phase: "ready", target: action.target ? { elementId: action.target.element_id, x: action.target.x, y: action.target.y, bbox: action.target.bbox ? { x: action.target.bbox[0], y: action.target.bbox[1], width: action.target.bbox[2], height: action.target.bbox[3] } : undefined } : undefined, value: action.value, confidence: action.confidence, risk: (action.risk as "none" | "low" | "medium" | "high" | "critical"), expectedChange: action.expected_change });
    } else if (event.type === "safety") {
      const status = event.payload.status;
      if (status === "allow" || status === "confirm" || status === "reject" || status === "cancelled") transport.emit("safety", { status, reason: String(event.payload.reason ?? "") });
    } else if (event.type === "observation") {
      const observation = event.payload.observation as BrowserObservation;
      transport.emit("observation", { observationId: observation.observation_id, timestamp: observation.captured_at, kind: "web_structured", source: "playwright", url: observation.url, title: observation.title, elements: observation.elements.map((element) => ({ id: element.id, role: element.role, name: element.name, value: element.value, text: element.name, bbox: element.bbox ? { x: element.bbox[0], y: element.bbox[1], width: element.bbox[2], height: element.bbox[3] } : undefined, enabled: !element.disabled, checked: element.checked })), changed: observation.changed });
    }
  }
}

function parseActionResult(result: ModelResult, observation: BrowserObservation): BrowserAction | undefined {
  const call = result.toolCalls.find((item) => ["browser_action", "computer_action", "ccneed_action"].includes(item.name));
  return parseActionText(call?.arguments ?? result.text, observation);
}

function parseActionText(source: unknown, observation: BrowserObservation): BrowserAction | undefined {
  let value: unknown = source;
  if (typeof source === "string") {
    const match = source.match(/\{[\s\S]*\}/);
    if (!match) return undefined;
    try { value = JSON.parse(match[0]); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.type !== "string" || !ACTION_TYPES.has(row.type as BrowserAction["type"])) return undefined;
  const target = row.target && typeof row.target === "object" ? row.target as Record<string, unknown> : {};
  const elementId = target.element_id ?? target.elementId;
  return {
    type: row.type as BrowserAction["type"], observation_id: observation.observation_id,
    confidence: typeof row.confidence === "number" ? row.confidence : 0.9,
    risk: typeof row.risk === "string" ? row.risk : "low",
    idempotency_key: `${observation.observation_id}:${row.type}:${String(elementId ?? "point")}`,
    target: { element_id: typeof elementId === "string" && elementId ? elementId : undefined, x: numberOrUndefined(target.x), y: numberOrUndefined(target.y), found: true },
    value: row.value, expected_change: typeof row.expected_change === "string" ? row.expected_change : undefined,
  };
}

function toCoreAction(action: BrowserAction): CoreAction {
  return { ...action, observationId: action.observation_id, idempotencyKey: action.idempotency_key, expectedChange: action.expected_change } as unknown as CoreAction;
}
function numberOrUndefined(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
