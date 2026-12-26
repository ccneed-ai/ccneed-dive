/**
 * Model-agnostic core for ccneed-dive.
 * Browser and desktop backends should depend on these contracts only.
 */

export const ACTION_TYPES = [
  'open_url', 'click', 'double_click', 'type', 'key_press', 'scroll',
  'drag', 'select', 'wait', 'ask_user', 'done', 'fail',
] as const;

export type ActionType = (typeof ACTION_TYPES)[number];
export type Role = 'planner' | 'flash_action' | 'grounder' | 'verifier' | 'realtime_frontend';
export type ObservationKind = 'web_structured' | 'web_visual' | 'desktop_accessibility' | 'desktop_visual' | 'realtime_motor';
export type RiskLevel = 'none' | 'low' | 'medium' | 'high' | 'critical';

export interface BoundingBox { x: number; y: number; width: number; height: number; }

export interface ObservedElement {
  id: string;
  role?: string;
  name?: string;
  value?: string;
  text?: string;
  bbox?: BoundingBox;
  enabled?: boolean;
  focused?: boolean;
  checked?: boolean;
  attributes?: Record<string, string | number | boolean | null>;
}

export interface Observation {
  observationId: string;
  timestamp: number;
  kind: ObservationKind;
  source: 'cdp' | 'playwright' | 'accessibility' | 'screenshot' | 'realtime';
  url?: string;
  title?: string;
  activeWindow?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  elements: ObservedElement[];
  text?: string;
  screenshot?: string;
  screenshotMimeType?: string;
  screenshotRoi?: BoundingBox;
  changed?: string[];
  network?: { pending: number; lastStatus?: number };
  focusedElementId?: string;
  metadata?: Record<string, unknown>;
}

export interface ActionTarget {
  elementId?: string;
  x?: number;
  y?: number;
  bbox?: BoundingBox;
  found?: boolean;
}

export interface Action {
  type: ActionType;
  observationId: string;
  confidence: number;
  risk: RiskLevel;
  idempotencyKey: string;
  target?: ActionTarget;
  value?: unknown;
  expectedChange?: string;
  reasonCode?: string;
  metadata?: Record<string, unknown>;
}

export interface ActionCandidate {
  id: string;
  action: Action;
  label: string;
  enabled?: boolean;
}

export interface ModelCapabilities {
  id: string;
  provider: string;
  modalities: Array<'text' | 'image' | 'audio' | 'video'>;
  roles: Role[];
  supports: {
    structuredOutput?: boolean;
    toolCall?: boolean;
    parallelToolCalls?: boolean;
    stream?: boolean;
    realtime?: boolean;
    logprobs?: boolean;
  };
  limits?: { maxInputTokens?: number; maxOutputTokens?: number };
  latencyProfile?: { warmP50Ms?: number; warmP95Ms?: number };
  metadata?: Record<string, unknown>;
}

export interface TaskBudget {
  maxLatencyMs?: number;
  maxSteps?: number;
  maxOutputTokens?: number;
  allowImages?: boolean;
  allowNetwork?: boolean;
}

export interface PlanResult {
  goal: string;
  steps: Array<{ description: string; allowedActions?: ActionType[]; doneWhen?: string }>;
  confidence?: number;
  raw?: unknown;
}

export interface GroundingResult {
  found: boolean;
  x?: number;
  y?: number;
  bbox?: BoundingBox;
  reason?: string;
  raw?: unknown;
}

export interface VerificationResult {
  status: 'passed' | 'failed' | 'retryable' | 'needs_replan' | 'unsafe' | 'unknown';
  detail?: string;
  evidence?: Record<string, unknown>;
}

export interface ModelAdapter {
  readonly capabilities: ModelCapabilities;
  plan?(task: string, observation: Observation, budget?: TaskBudget): Promise<PlanResult>;
  chooseAction?(goal: string, candidates: ActionCandidate[], observation: Observation, budget?: TaskBudget): Promise<Action>;
  ground?(target: string, observation: Observation, budget?: TaskBudget): Promise<GroundingResult>;
  verify?(goal: string, observation: Observation, evidence?: Record<string, unknown>, budget?: TaskBudget): Promise<VerificationResult>;
  realtimeSession?(events: AsyncIterable<unknown>, budget?: TaskBudget): AsyncIterable<unknown>;
}

export class ModelRegistry {
  private readonly adapters = new Map<string, ModelAdapter>();

  register(adapter: ModelAdapter): this {
    const id = adapter.capabilities.id.trim();
    if (!id) throw new Error('Model adapter id is required');
    this.adapters.set(id, adapter);
    return this;
  }

  get(id: string): ModelAdapter | undefined { return this.adapters.get(id); }
  require(id: string): ModelAdapter {
    const adapter = this.get(id);
    if (!adapter) throw new Error(`Unknown model adapter: ${id}`);
    return adapter;
  }

  list(): ModelCapabilities[] {
    return [...this.adapters.values()].map((adapter) => adapter.capabilities);
  }

  resolve(role: Role, required: Partial<ModelCapabilities['supports']> = {}, preferred?: string[]): ModelAdapter | undefined {
    const ordered = preferred?.map((id) => this.get(id)).filter(Boolean) as ModelAdapter[] | undefined;
    const candidates = ordered?.length ? ordered : [...this.adapters.values()];
    return candidates.find((adapter) => {
      const caps = adapter.capabilities;
      if (!caps.roles.includes(role)) return false;
      return Object.entries(required).every(([key, value]) => value === undefined || caps.supports[key as keyof typeof caps.supports] === value);
    });
  }
}

export interface RouteDecision {
  kind: ObservationKind;
  role: Role;
  needsScreenshot: boolean;
  reason: string;
}

export class TaskRouter {
  route(task: string, observation: Observation, options: { dynamic?: boolean; realtime?: boolean; needsVision?: boolean } = {}): RouteDecision {
    const text = task.toLowerCase();
    const realtime = options.realtime || /while i speak|实时|拖动|drag|moving|动态/.test(text);
    const visualOnly = options.needsVision || !observation.elements.length || /canvas|image|video|图片|画布|远程桌面/.test(text);
    if (realtime || observation.kind === 'realtime_motor') {
      return { kind: 'realtime_motor', role: 'realtime_frontend', needsScreenshot: true, reason: 'continuous or interruptible interaction' };
    }
    if (observation.source === 'cdp' || observation.source === 'playwright' || observation.kind.startsWith('web_')) {
      return visualOnly
        ? { kind: 'web_visual', role: 'flash_action', needsScreenshot: true, reason: 'web target needs visual grounding' }
        : { kind: 'web_structured', role: 'flash_action', needsScreenshot: false, reason: 'DOM/AX elements are available' };
    }
    if (observation.source === 'accessibility' && !visualOnly) {
      return { kind: 'desktop_accessibility', role: 'flash_action', needsScreenshot: false, reason: 'native accessibility tree is available' };
    }
    return { kind: 'desktop_visual', role: 'grounder', needsScreenshot: true, reason: 'visual fallback is required' };
  }
}

export interface SafetyDecision {
  status: 'allow' | 'confirm' | 'reject';
  reason: string;
}

export interface SafetyContext {
  confirmedObservationId?: string;
  currentObservationId?: string;
  allowRisky?: boolean;
}

const RISKY_ACTIONS = new Set<ActionType>(['open_url', 'type', 'key_press', 'click', 'double_click', 'select']);
const CRITICAL_WORDS = /send|submit|publish|post|delete|remove|pay|purchase|buy|install|password|passcode|credential|card|付款|支付|删除|发送|发布|安装|密码|凭据/i;

export class SafetyPolicy {
  evaluate(action: Action, context: SafetyContext = {}): SafetyDecision {
    if (action.observationId !== context.currentObservationId && context.currentObservationId) {
      return { status: 'reject', reason: 'stale observation' };
    }
    if (action.confidence < 0 || action.confidence > 1 || Number.isNaN(action.confidence)) {
      return { status: 'reject', reason: 'invalid confidence' };
    }
    if (action.type === 'fail' || action.type === 'done' || action.type === 'wait') {
      return { status: 'allow', reason: 'non-mutating control action' };
    }
    const content = `${String(action.value ?? '')} ${action.expectedChange ?? ''} ${action.reasonCode ?? ''}`;
    if (action.risk === 'critical' || CRITICAL_WORDS.test(content)) {
      return context.confirmedObservationId === action.observationId
        ? { status: 'allow', reason: 'explicit confirmation for current observation' }
        : { status: 'confirm', reason: 'critical or externally visible action requires confirmation' };
    }
    if (action.risk === 'high' || (RISKY_ACTIONS.has(action.type) && action.confidence < 0.8)) {
      return context.allowRisky
        ? { status: 'allow', reason: 'risk override enabled' }
        : { status: 'confirm', reason: 'low confidence or high risk action' };
    }
    return { status: 'allow', reason: 'low-risk action' };
  }
}

export interface Verifier {
  verify(goal: string, observation: Observation, evidence?: Record<string, unknown>): Promise<VerificationResult>;
}

export interface JournalEvent {
  id: string;
  type: string;
  timestamp: number;
  payload: Record<string, unknown>;
}

export class EventJournal {
  private readonly events: JournalEvent[] = [];
  private readonly listeners = new Set<(event: JournalEvent) => void>();

  append(type: string, payload: Record<string, unknown> = {}): JournalEvent {
    const event: JournalEvent = { id: createId('evt'), type, timestamp: Date.now(), payload };
    this.events.push(event);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  list(type?: string): JournalEvent[] {
    return type ? this.events.filter((event) => event.type === type) : [...this.events];
  }

  subscribe(listener: (event: JournalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

let idCounter = 0;
export function createId(prefix = 'id'): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function makeAction(input: Omit<Action, 'idempotencyKey'> & { idempotencyKey?: string }): Action {
  return { ...input, idempotencyKey: input.idempotencyKey ?? createId('action') };
}
