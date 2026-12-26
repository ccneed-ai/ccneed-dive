/**
 * Voice input/output for ccneed-dive.
 *
 * The voice layer is deliberately independent from the action model. Any
 * speech-to-text and text-to-speech service that can be represented by the
 * small streaming contracts below can drive DeepSeek Flash, Qwen Flash,
 * Gemini Flash, or an OpenAI-compatible action model.
 */
import type { ModelAdapter } from "./adapters.js";
import type { BrowserSession } from "./browser.js";
import { DuplexController, type DuplexControllerOptions, type DuplexEvent, type DuplexRunResult } from "./duplex.js";
import { LiveSessionTransport, type AudioPayload, type VoiceStatePayload, type VoiceTranscriptPayload } from "./live.js";

export interface VoiceTranscript {
  text: string;
  isFinal: boolean;
  confidence?: number;
  language?: string;
  source?: string;
}

export interface VoiceRecognizer {
  readonly id: string;
  transcribe(input: AsyncIterable<AudioPayload>, options?: { signal?: AbortSignal }): AsyncGenerator<VoiceTranscript>;
}

export interface VoiceSynthesizer {
  readonly id: string;
  synthesize(text: string, options?: { signal?: AbortSignal }): AsyncGenerator<AudioPayload>;
}

export interface VoiceAudioSink {
  write(audio: AudioPayload): Promise<void> | void;
  close?(): Promise<void> | void;
}

export interface VoiceDuplexEvent {
  type: DuplexEvent["type"] | "voice_input" | "voice_transcript" | "voice_output" | "voice_state";
  sequence: number;
  timestamp: number;
  payload: Record<string, unknown>;
}

export interface VoiceDuplexOptions {
  transport?: LiveSessionTransport;
  duplex?: Omit<DuplexControllerOptions, "transport" | "onEvent">;
  audioSink?: VoiceAudioSink;
  onEvent?: (event: VoiceDuplexEvent) => void;
  /** Start speech recognition immediately. Defaults to true. */
  autoStart?: boolean;
}

/** A tiny async queue used to connect microphone callbacks to an async STT API. */
class AudioQueue implements AsyncIterable<AudioPayload> {
  private readonly values: AudioPayload[] = [];
  private readonly waiters: Array<(result: IteratorResult<AudioPayload>) => void> = [];
  private ended = false;

  push(value: AudioPayload): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  async next(): Promise<IteratorResult<AudioPayload>> {
    if (this.values.length) return { done: false, value: this.values.shift()! };
    if (this.ended) return { done: true, value: undefined };
    return await new Promise((resolve) => this.waiters.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<AudioPayload> { return this; }
}

/**
 * Connects microphone frames, speech recognition, the browser action loop and
 * speech synthesis concurrently. A final transcript interrupts the current
 * action and starts the next task, while output audio keeps flowing through the
 * same live transport.
 */
export class VoiceDuplexController {
  private readonly input = new AudioQueue();
  private readonly abortController = new AbortController();
  private ttsAbortController = new AbortController();
  private readonly listeners = new Set<(event: VoiceDuplexEvent) => void>();
  private readonly transport?: LiveSessionTransport;
  private readonly audioSink?: VoiceAudioSink;
  private readonly onEvent?: (event: VoiceDuplexEvent) => void;
  private readonly duplex: DuplexController;
  private sequence = 0;
  private started = false;
  private closed = false;
  private recognitionTask?: Promise<void>;
  private activeRun?: Promise<DuplexRunResult>;
  private speechQueue: string[] = [];
  private speechRunning = false;
  private speechBuffer = "";

  constructor(
    session: BrowserSession,
    adapter: ModelAdapter,
    private readonly recognizer: VoiceRecognizer,
    private readonly synthesizer: VoiceSynthesizer,
    options: VoiceDuplexOptions = {},
  ) {
    this.transport = options.transport;
    this.audioSink = options.audioSink;
    this.onEvent = options.onEvent;
    this.duplex = new DuplexController(session, adapter, {
      ...options.duplex,
      transport: options.transport,
      onEvent: (event) => this.handleDuplexEvent(event),
    });
    if (options.autoStart !== false) this.start();
  }

  subscribe(listener: (event: VoiceDuplexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.emitState("listening");
    this.recognitionTask = this.recognize();
  }

  pushAudio(audio: AudioPayload): void {
    if (this.closed) throw new Error("voice_session_closed");
    if (!this.started) this.start();
    const payload: AudioPayload = { ...audio, direction: "input" };
    this.input.push(payload);
    this.emit("voice_input", payload as unknown as Record<string, unknown>);
    if (this.transport && !this.transport.isClosed) this.transport.emit("audio", payload);
  }

  endInput(): void {
    this.input.close();
  }

  /** Pump any microphone source into the controller until it ends. */
  async connectInput(source: AsyncIterable<AudioPayload>): Promise<void> {
    if (this.closed) throw new Error("voice_session_closed");
    if (!this.started) this.start();
    try {
      for await (const audio of source) this.pushAudio(audio);
    } finally {
      this.endInput();
    }
  }

  interrupt(reason = "voice_user_interrupt"): void {
    if (this.closed) return;
    this.duplex.interrupt(reason);
    this.ttsAbortController.abort(new Error(reason));
    this.ttsAbortController = new AbortController();
    this.speechQueue = [];
    this.speechBuffer = "";
    this.emitState("interrupted", reason);
  }

  async close(reason = "closed"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortController.abort(new Error(reason));
    this.input.close();
    this.duplex.interrupt(reason);
    this.ttsAbortController.abort(new Error(reason));
    this.speechQueue = [];
    this.speechBuffer = "";
    await this.recognitionTask?.catch(() => undefined);
    this.emitState("closed", reason);
    await this.audioSink?.close?.();
    if (this.transport && !this.transport.isClosed) this.transport.close(reason);
  }

  private async recognize(): Promise<void> {
    try {
      for await (const transcript of this.recognizer.transcribe(this.input, { signal: this.abortController.signal })) {
        if (this.abortController.signal.aborted) return;
        this.emit("voice_transcript", transcript as unknown as Record<string, unknown>);
        if (this.transport && !this.transport.isClosed) this.transport.emit("voice_transcript", transcriptPayload(transcript));
        if (!transcript.isFinal || !transcript.text.trim()) continue;
        if (this.activeRun) this.interrupt("new_voice_utterance");
        this.emitState("thinking");
        const run = this.duplex.run(transcript.text.trim());
        this.activeRun = run;
        void run.finally(() => {
          if (this.activeRun === run) {
            this.activeRun = undefined;
            this.emitState("listening");
          }
        });
      }
    } catch (error) {
      if (!this.abortController.signal.aborted) this.emit("failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private handleDuplexEvent(event: DuplexEvent): void {
    this.emit(event.type, event.payload);
    if (event.type === "completed" || event.type === "failed") {
      this.flushSpeechBuffer();
      return;
    }
    if (event.type !== "model_delta") return;
    const delta = event.payload.delta as { text?: unknown } | undefined;
    if (typeof delta?.text !== "string" || !delta.text) return;
    this.speechBuffer += delta.text;
    const shouldFlush = /[.!?。！？\n]$/.test(this.speechBuffer) || this.speechBuffer.length >= 96;
    if (shouldFlush) this.flushSpeechBuffer();
  }

  private flushSpeechBuffer(): void {
    const text = this.speechBuffer.trim();
    this.speechBuffer = "";
    if (!text) return;
    this.speechQueue.push(text);
    void this.drainSpeechQueue();
  }

  private async drainSpeechQueue(): Promise<void> {
    if (this.speechRunning) return;
    this.speechRunning = true;
    try {
      while (this.speechQueue.length && !this.closed) {
        const text = this.speechQueue.shift()!;
        this.emitState("speaking");
        for await (const audio of this.synthesizer.synthesize(text, { signal: this.ttsAbortController.signal })) {
          if (this.ttsAbortController.signal.aborted || this.closed) return;
          const payload: AudioPayload = { ...audio, direction: "output" };
          await this.audioSink?.write(payload);
          this.emit("voice_output", payload as unknown as Record<string, unknown>);
          if (this.transport && !this.transport.isClosed) this.transport.emit("audio", payload);
        }
        this.emitState("listening");
      }
    } catch (error) {
      if (!this.ttsAbortController.signal.aborted) this.emit("failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.speechRunning = false;
    }
  }

  private emitState(state: VoiceStatePayload["state"], detail?: string): void {
    const payload: VoiceStatePayload = { state, detail };
    this.emit("voice_state", payload as unknown as Record<string, unknown>);
    if (this.transport && !this.transport.isClosed) this.transport.emit("voice_state", payload);
  }

  private emit(type: VoiceDuplexEvent["type"], payload: Record<string, unknown>): void {
    const event: VoiceDuplexEvent = { type, sequence: ++this.sequence, timestamp: Date.now(), payload };
    this.onEvent?.(event);
    for (const listener of this.listeners) listener(event);
  }
}

function transcriptPayload(transcript: VoiceTranscript): VoiceTranscriptPayload {
  return { text: transcript.text, isFinal: transcript.isFinal, confidence: transcript.confidence, language: transcript.language, source: transcript.source };
}

export interface HttpVoiceAdapterConfig {
  apiKey?: string;
  baseUrl: string;
  model?: string;
  voice?: string;
  responseFormat?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface VoiceAdapterPair {
  recognizer?: HttpSpeechRecognizer;
  synthesizer?: HttpSpeechSynthesizer;
}

/** Build optional HTTP voice adapters from the documented environment names. */
export function createVoiceAdaptersFromEnv(env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env): VoiceAdapterPair {
  const sttEndpoint = env.CCNEED_DIVE_STT_ENDPOINT;
  const ttsEndpoint = env.CCNEED_DIVE_TTS_ENDPOINT;
  return {
    recognizer: sttEndpoint ? new HttpSpeechRecognizer({ baseUrl: sttEndpoint, apiKey: env.CCNEED_DIVE_STT_API_KEY, model: env.CCNEED_DIVE_STT_MODEL }) : undefined,
    synthesizer: ttsEndpoint ? new HttpSpeechSynthesizer({ baseUrl: ttsEndpoint, apiKey: env.CCNEED_DIVE_TTS_API_KEY, model: env.CCNEED_DIVE_TTS_MODEL, voice: env.CCNEED_DIVE_TTS_VOICE, responseFormat: (env.CCNEED_DIVE_TTS_FORMAT as HttpVoiceAdapterConfig["responseFormat"]) ?? "mp3" }) : undefined,
  };
}

/** OpenAI-compatible Whisper-style transcription over HTTP. */
export class HttpSpeechRecognizer implements VoiceRecognizer {
  readonly id = "http-speech-to-text";
  private readonly endpoint: string;
  constructor(private readonly config: HttpVoiceAdapterConfig) {
    this.endpoint = resolveVoiceEndpoint(config.baseUrl, "/audio/transcriptions");
  }

  async *transcribe(input: AsyncIterable<AudioPayload>, options: { signal?: AbortSignal } = {}): AsyncGenerator<VoiceTranscript> {
    let chunks: Uint8Array[] = [];
    let mimeType = "audio/webm";
    for await (const audio of input) {
      if (options.signal?.aborted) return;
      chunks.push(decodeAudio(audio.chunk));
      mimeType = audio.mimeType ?? codecMime(audio.codec) ?? mimeType;
      if (!audio.isFinal) continue;
      const bytes = concatBytes(chunks);
      chunks = [];
      const text = await this.transcribeFile(bytes, mimeType, options.signal);
      if (text) yield { text, isFinal: true, source: this.id };
    }
    if (chunks.length && !options.signal?.aborted) {
      const text = await this.transcribeFile(concatBytes(chunks), mimeType, options.signal);
      if (text) yield { text, isFinal: true, source: this.id };
    }
  }

  private async transcribeFile(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], { type: mimeType }), `ccneed-input.${extensionForMime(mimeType)}`);
    form.append("model", this.config.model ?? "whisper-1");
    const response = await fetch(this.endpoint, { method: "POST", headers: this.authHeaders(), body: form, signal: signal ?? timeoutSignal(this.config.timeoutMs ?? 60_000) });
    const text = await response.text();
    if (!response.ok) throw new Error(`speech recognition failed (${response.status}): ${text.slice(0, 600)}`);
    const payload = safeJson(text);
    return typeof payload.text === "string" ? payload.text : text.trim();
  }

  private authHeaders(): Record<string, string> {
    return { ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}), ...this.config.headers };
  }
}

/** OpenAI-compatible text-to-speech over HTTP. Each yielded item is a complete decodable audio response. */
export class HttpSpeechSynthesizer implements VoiceSynthesizer {
  readonly id = "http-text-to-speech";
  private readonly endpoint: string;
  constructor(private readonly config: HttpVoiceAdapterConfig) {
    this.endpoint = resolveVoiceEndpoint(config.baseUrl, "/audio/speech");
  }

  async *synthesize(text: string, options: { signal?: AbortSignal } = {}): AsyncGenerator<AudioPayload> {
    const format = this.config.responseFormat ?? "mp3";
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.authHeaders() },
      body: JSON.stringify({ model: this.config.model ?? "tts-1", voice: this.config.voice ?? "alloy", input: text, response_format: format }),
      signal: options.signal ?? timeoutSignal(this.config.timeoutMs ?? 60_000),
    });
    if (!response.ok) throw new Error(`speech synthesis failed (${response.status}): ${(await response.text()).slice(0, 600)}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    yield { chunk: encodeAudio(bytes), codec: audioCodec(format), mimeType: mimeForFormat(format), isFinal: true, capturedAt: Date.now() };
  }

  private authHeaders(): Record<string, string> {
    return { ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}), ...this.config.headers };
  }
}

/** Browser microphone source using MediaRecorder timeslices. */
export class BrowserMediaRecorderSource implements AsyncIterable<AudioPayload> {
  private readonly queue = new AudioQueue();
  private recorder?: MediaRecorder;
  private stream?: MediaStream;

  async start(options: { timesliceMs?: number; mimeType?: string } = {}): Promise<void> {
    const media = globalThis.navigator?.mediaDevices;
    if (!media?.getUserMedia || typeof globalThis.MediaRecorder === "undefined") throw new Error("browser_media_recorder_unavailable");
    this.stream = await media.getUserMedia({ audio: true });
    const requested = options.mimeType ?? "audio/webm;codecs=opus";
    this.recorder = MediaRecorder.isTypeSupported(requested) ? new MediaRecorder(this.stream, { mimeType: requested }) : new MediaRecorder(this.stream);
    this.recorder.ondataavailable = (event) => {
      void event.data.arrayBuffer().then((buffer) => this.queue.push({ chunk: encodeAudio(new Uint8Array(buffer)), codec: "webm", mimeType: event.data.type || requested, isFinal: false, capturedAt: Date.now() }));
    };
    this.recorder.onstop = () => this.queue.close();
    this.recorder.start(options.timesliceMs ?? 250);
  }

  stop(): void {
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<AudioPayload> { return this.queue; }
}

/**
 * Browser-native low-latency speech recognition. It uses the browser's
 * SpeechRecognition implementation and therefore emits interim and final
 * transcripts without uploading microphone bytes to a separate STT service.
 */
export class BrowserSpeechRecognizer implements VoiceRecognizer {
  readonly id = "browser-speech-recognition";
  constructor(private readonly options: { language?: string; continuous?: boolean; interimResults?: boolean } = {}) {}

  async *transcribe(_input: AsyncIterable<AudioPayload>, options: { signal?: AbortSignal } = {}): AsyncGenerator<VoiceTranscript> {
    const root = globalThis as unknown as Record<string, unknown>;
    const Constructor = root.SpeechRecognition ?? root.webkitSpeechRecognition;
    if (typeof Constructor !== "function") throw new Error("browser_speech_recognition_unavailable");
    const recognition = new (Constructor as new () => Record<string, unknown>)();
    const queue = new TranscriptQueue();
    recognition.lang = this.options.language ?? "zh-CN";
    recognition.continuous = this.options.continuous ?? true;
    recognition.interimResults = this.options.interimResults ?? true;
    recognition.onresult = (event: unknown) => {
      const value = event as { results?: ArrayLike<ArrayLike<{ transcript?: string } & { confidence?: number }>>; resultIndex?: number };
      const results = value.results;
      if (!results) return;
      const start = value.resultIndex ?? 0;
      for (let index = start; index < results.length; index += 1) {
        const result = results[index];
        const first = result?.[0];
        if (first?.transcript) queue.push({ text: first.transcript, isFinal: Boolean((result as unknown as { isFinal?: boolean }).isFinal), confidence: first.confidence, source: this.id });
      }
    };
    recognition.onerror = (event: unknown) => queue.fail(new Error(`browser speech recognition error: ${String((event as { error?: unknown }).error ?? "unknown")}`));
    recognition.onend = () => {
      if ((this.options.continuous ?? true) && !options.signal?.aborted) {
        try { (recognition.start as (() => void) | undefined)?.(); } catch { /* a browser may already be restarting */ }
      } else queue.close();
    };
    if (options.signal?.aborted) return;
    const stop = () => { try { (recognition.abort as (() => void) | undefined)?.(); } catch { /* browser already stopped */ } };
    options.signal?.addEventListener("abort", stop, { once: true });
    (recognition.start as (() => void) | undefined)?.();
    try {
      for await (const transcript of queue) yield transcript;
    } finally {
      options.signal?.removeEventListener("abort", stop);
      stop();
    }
  }
}

/** Browser output sink for complete audio responses emitted by a synthesizer. */
export class BrowserAudioOutputSink implements VoiceAudioSink {
  private readonly audio: HTMLAudioElement;
  private objectUrl?: string;

  constructor(audio?: HTMLAudioElement) {
    if (audio) this.audio = audio;
    else if (typeof globalThis.Audio !== "undefined") this.audio = new globalThis.Audio();
    else throw new Error("browser_audio_output_unavailable");
  }

  async write(payload: AudioPayload): Promise<void> {
    const bytes = decodeAudio(payload.chunk);
    const blob = new Blob([bytes as BlobPart], { type: payload.mimeType ?? codecMime(payload.codec) ?? "audio/mpeg" });
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = URL.createObjectURL(blob);
    this.audio.src = this.objectUrl;
    const ended = new Promise<void>((resolve) => {
      const done = () => { this.audio.removeEventListener("ended", done); resolve(); };
      this.audio.addEventListener("ended", done, { once: true });
    });
    await this.audio.play();
    await ended;
  }

  close(): void {
    this.audio.pause();
    this.audio.removeAttribute("src");
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }
}

function resolveVoiceEndpoint(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/$/, "");
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

function decodeAudio(value: string): Uint8Array {
  const data = value.startsWith("data:") ? value.slice(value.indexOf(",") + 1) : value;
  return Uint8Array.from(Buffer.from(data, "base64"));
}

class TranscriptQueue implements AsyncIterable<VoiceTranscript> {
  private readonly values: VoiceTranscript[] = [];
  private readonly waiters: Array<(result: IteratorResult<VoiceTranscript>) => void> = [];
  private ended = false;
  private error?: Error;

  push(value: VoiceTranscript): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  fail(error: Error): void {
    this.error = error;
    this.close();
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  async next(): Promise<IteratorResult<VoiceTranscript>> {
    if (this.values.length) return { done: false, value: this.values.shift()! };
    if (this.error) throw this.error;
    if (this.ended) return { done: true, value: undefined };
    return await new Promise((resolve) => this.waiters.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterator<VoiceTranscript> { return this; }
}

function encodeAudio(value: Uint8Array): string { return Buffer.from(value).toString("base64"); }

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function codecMime(codec?: AudioPayload["codec"]): string | undefined {
  if (codec === "webm" || codec === "opus") return "audio/webm";
  if (codec === "aac") return "audio/aac";
  if (codec === "mp3") return "audio/mpeg";
  if (codec === "wav") return "audio/wav";
  if (codec === "flac") return "audio/flac";
  if (codec === "pcm16") return "audio/wav";
  return undefined;
}

function extensionForMime(mime: string): string {
  if (mime.includes("webm")) return "webm";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("mp4") || mime.includes("aac")) return "m4a";
  return "bin";
}

function mimeForFormat(format: NonNullable<HttpVoiceAdapterConfig["responseFormat"]>): string {
  return format === "wav" ? "audio/wav" : format === "pcm" ? "audio/pcm" : `audio/${format}`;
}

function audioCodec(format: NonNullable<HttpVoiceAdapterConfig["responseFormat"]>): AudioPayload["codec"] {
  if (format === "opus") return "opus";
  if (format === "aac") return "aac";
  if (format === "wav") return "wav";
  if (format === "flac") return "flac";
  if (format === "pcm") return "pcm16";
  return "mp3";
}

function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function timeoutSignal(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`voice request timed out after ${timeoutMs}ms`)), timeoutMs);
  // A pending optional voice request must not keep a CLI process alive.
  (timer as unknown as { unref?: () => void }).unref?.();
  return controller.signal;
}
