/**
 * Full-duplex transport primitives for ccneed-dive.
 *
 * This module intentionally contains no model or browser dependency. It is the
 * event bus that lets live capture, model streaming, action slices and user
 * interrupts run concurrently. A concrete WebSocket/WebRTC/MCP adapter can sit
 * above this transport later.
 */
import type { ActionType, BoundingBox, Observation } from "./core.js";
import { createId } from "./core.js";

export type LiveEventType =
  | "frame"
  | "audio"
  | "voice_transcript"
  | "voice_state"
  | "user_interrupt"
  | "model_delta"
  | "action_slice"
  | "safety"
  | "observation"
  | "session_closed";

export interface LiveEventBase {
  type: LiveEventType;
  sessionId: string;
  sequence: number;
  timestamp: number;
}

export interface RegionOfInterest extends BoundingBox {
  reason?: string;
}

export interface FrameDiff {
  baseFrameId?: string;
  changedRegions: RegionOfInterest[];
  encoding?: "raw" | "jpeg" | "webp" | "avif";
  data?: string;
}

export interface FramePayload {
  frameId: string;
  width: number;
  height: number;
  mimeType?: string;
  data?: string;
  diff?: FrameDiff;
  capturedAt?: number;
}

export interface AudioPayload {
  chunk: string;
  codec?: "pcm16" | "opus" | "aac" | "webm" | "mp3" | "wav" | "flac";
  direction?: "input" | "output";
  mimeType?: string;
  sampleRate?: number;
  channels?: number;
  isFinal?: boolean;
  capturedAt?: number;
}

export interface VoiceTranscriptPayload {
  text: string;
  isFinal: boolean;
  confidence?: number;
  language?: string;
  source?: string;
}

export interface VoiceStatePayload {
  state: "idle" | "listening" | "thinking" | "speaking" | "interrupted" | "closed";
  detail?: string;
}

export interface ModelDeltaPayload {
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argumentsDelta?: string;
  outputIndex?: number;
  done?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface ActionSlicePayload {
  actionId: string;
  observationId: string;
  type: ActionType;
  phase: "proposed" | "ready" | "executing" | "completed" | "cancelled" | "failed";
  chunkIndex?: number;
  totalChunks?: number;
  target?: { elementId?: string; x?: number; y?: number; bbox?: BoundingBox };
  value?: unknown;
  confidence?: number;
  risk?: "none" | "low" | "medium" | "high" | "critical";
  expectedChange?: string;
}

export interface SafetyPayload {
  actionId?: string;
  status: "allow" | "confirm" | "reject" | "cancelled";
  reason: string;
  confirmationToken?: string;
}

export interface UserInterruptPayload {
  reason: string;
  source: "keyboard" | "voice" | "ui" | "api" | "system";
  cancelAction?: boolean;
}

export interface LiveEventMap {
  frame: FramePayload;
  audio: AudioPayload;
  voice_transcript: VoiceTranscriptPayload;
  voice_state: VoiceStatePayload;
  user_interrupt: UserInterruptPayload;
  model_delta: ModelDeltaPayload;
  action_slice: ActionSlicePayload;
  safety: SafetyPayload;
  observation: Observation;
  session_closed: { reason?: string };
}

export type LiveEvent<K extends LiveEventType = LiveEventType> = LiveEventBase & {
  type: K;
  payload: LiveEventMap[K];
};

interface Subscription extends AsyncIterableIterator<LiveEvent> {
  close(): void;
}

type EventFilter = (event: LiveEvent) => boolean;

/** A small fan-out async queue with bounded buffering for live frame traffic. */
export class AsyncEventBus {
  private readonly subscribers = new Set<QueueSubscription>();
  private closed = false;

  constructor(private readonly maxQueue = 128) {}

  publish(event: LiveEvent): boolean {
    if (this.closed) return false;
    for (const subscriber of this.subscribers) subscriber.push(event, this.maxQueue);
    return true;
  }

  subscribe(filter?: EventFilter): Subscription {
    const subscription = new QueueSubscription(filter, () => this.subscribers.delete(subscription));
    if (this.closed) subscription.close();
    else this.subscribers.add(subscription);
    return subscription;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const subscriber of [...this.subscribers]) subscriber.close();
    this.subscribers.clear();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

class QueueSubscription implements Subscription {
  private readonly queue: LiveEvent[] = [];
  private readonly pending: Array<(result: IteratorResult<LiveEvent>) => void> = [];
  private done = false;

  constructor(private readonly filter: EventFilter | undefined, private readonly onClose: () => void) {}

  push(event: LiveEvent, maxQueue: number): void {
    if (this.done || (this.filter && !this.filter(event))) return;
    const waiter = this.pending.shift();
    if (waiter) {
      waiter({ done: false, value: event });
      return;
    }
    this.queue.push(event);
    // Frames are replaceable. Preserve model/action/safety events when the
    // consumer is slower than the capture loop.
    while (this.queue.length > maxQueue) {
      const frameIndex = this.queue.findIndex((item) => item.type === "frame");
      this.queue.splice(frameIndex >= 0 ? frameIndex : 0, 1);
    }
  }

  next(): Promise<IteratorResult<LiveEvent>> {
    if (this.queue.length) return Promise.resolve({ done: false, value: this.queue.shift()! });
    if (this.done) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.pending.push(resolve));
  }

  return(): Promise<IteratorResult<LiveEvent>> {
    this.close();
    return Promise.resolve({ done: true, value: undefined });
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.queue.length = 0;
    for (const waiter of this.pending.splice(0)) waiter({ done: true, value: undefined });
    this.onClose();
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<LiveEvent> {
    return this;
  }
}

export interface LiveStreamOptions {
  types?: LiveEventType[];
  signal?: AbortSignal;
}

/** Session-scoped event transport with independent session and action cancel. */
export class LiveSessionTransport {
  readonly sessionId: string;
  readonly bus: AsyncEventBus;
  private sequence = 0;
  private closed = false;
  private readonly sessionController = new AbortController();
  private actionController = new AbortController();

  constructor(sessionId = createId("live"), options: { maxQueue?: number } = {}) {
    this.sessionId = sessionId;
    this.bus = new AsyncEventBus(options.maxQueue ?? 128);
  }

  get signal(): AbortSignal { return this.sessionController.signal; }
  get actionSignal(): AbortSignal { return this.actionController.signal; }
  get isClosed(): boolean { return this.closed; }
  get lastSequence(): number { return this.sequence; }

  emit<K extends LiveEventType>(type: K, payload: LiveEventMap[K]): LiveEvent<K> {
    if (this.closed) throw new Error("live_session_closed");
    const event: LiveEvent<K> = {
      type,
      sessionId: this.sessionId,
      sequence: ++this.sequence,
      timestamp: Date.now(),
      payload,
    };
    this.bus.publish(event);
    return event;
  }

  stream(options: LiveStreamOptions = {}): AsyncIterableIterator<LiveEvent> {
    const allowed = options.types ? new Set(options.types) : undefined;
    const subscription = this.bus.subscribe((event) => !allowed || allowed.has(event.type));
    if (options.signal) {
      if (options.signal.aborted) subscription.close();
      else options.signal.addEventListener("abort", () => subscription.close(), { once: true });
    }
    return subscription;
  }

  beginAction(): AbortSignal {
    if (this.closed) throw new Error("live_session_closed");
    this.actionController = new AbortController();
    return this.actionController.signal;
  }

  interrupt(payload: UserInterruptPayload): LiveEvent<"user_interrupt"> {
    const event = this.emit("user_interrupt", payload);
    if (payload.cancelAction !== false) this.cancelCurrentAction(payload.reason);
    return event;
  }

  cancelCurrentAction(reason = "cancelled"): void {
    if (!this.actionController.signal.aborted) this.actionController.abort(new Error(reason));
    if (!this.closed) this.emit("safety", { status: "cancelled", reason });
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.actionController.signal.aborted) this.actionController.abort(new Error(reason));
    this.sessionController.abort(new Error(reason));
    const event: LiveEvent<"session_closed"> = {
      type: "session_closed", sessionId: this.sessionId, sequence: ++this.sequence, timestamp: Date.now(), payload: { reason },
    };
    this.bus.publish(event);
    this.bus.close();
  }
}

export function createFramePayload(input: Omit<FramePayload, "frameId"> & { frameId?: string }): FramePayload {
  return { ...input, frameId: input.frameId ?? createId("frame") };
}
