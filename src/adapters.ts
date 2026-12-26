/**
 * Model adapters for ccneed-dive.
 *
 * Adapters deliberately use fetch instead of vendor SDKs so the same runtime can
 * talk to hosted Flash APIs, self-hosted OpenAI-compatible endpoints, Ollama,
 * vLLM and SGLang. No model weights are loaded here.
 */

export type AdapterProtocol = "openai-chat" | "openai-responses" | "gemini";

export interface ModelCapabilities {
  /** Stable registry key. It defaults to `${provider}:${model}`. */
  id?: string;
  provider: string;
  model: string;
  protocol: AdapterProtocol;
  modalities: Array<"text" | "image" | "audio" | "video">;
  structuredOutput: boolean;
  toolCall: boolean;
  parallelToolCalls: boolean;
  streaming: boolean;
  realtime: boolean;
  logprobs: boolean;
}

export interface ChatTextPart {
  type: "text";
  text: string;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string; detail?: "low" | "high" | "auto" };
}

export type MessageContent = string | Array<ChatTextPart | ChatImagePart | Record<string, unknown>>;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: MessageContent;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface ModelRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  parallelToolCalls?: boolean;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown> | string;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ModelResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  usage?: ModelUsage;
  raw: unknown;
}

export interface ModelDelta {
  text?: string;
  toolCall?: Partial<ToolCall> & { index?: number };
  raw?: unknown;
}

export interface ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  complete(request: ModelRequest): Promise<ModelResult>;
  stream?(request: ModelRequest): AsyncGenerator<ModelDelta>;
}

export interface AdapterConfig {
  id?: string;
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  protocol?: AdapterProtocol;
  timeoutMs?: number;
  maxRetries?: number;
  headers?: Record<string, string>;
  capabilities?: Partial<ModelCapabilities>;
}

/** Configuration accepted by provider-specific constructors. The provider and
 * model are optional because each constructor supplies sensible Flash defaults. */
type ProviderAdapterConfig = Omit<AdapterConfig, "provider" | "model"> & {
  provider?: string;
  model?: string;
};

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/$/, "");
  if (/\/(chat\/completions|responses)$/.test(base) || base.endsWith(":generateContent") || base.endsWith(":streamGenerateContent")) return base;
  // Accept either an OpenAI root (https://host) or a versioned root
  // (https://host/v1) without producing a duplicated /v1 segment.
  if (base.endsWith("/v1") && path.startsWith("/v1/")) return `${base}${path.slice(3)}`;
  return `${base}${path}`;
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      return typeof p.text === "string" ? p.text : typeof p.output_text === "string" ? p.output_text : "";
    }
    return "";
  }).join("");
}

function normalizeToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const call = item as Record<string, unknown>;
    const fn = call.function && typeof call.function === "object" ? call.function as Record<string, unknown> : call;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) return [];
    const args = fn.arguments ?? call.arguments ?? {};
    return [{ id: typeof call.id === "string" ? call.id : `call_${index}`, name, arguments: typeof args === "string" ? args : parseJson(args) }];
  });
}

function usageOf(value: unknown): ModelUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const u = value as Record<string, unknown>;
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens);
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? u.outputTokens);
  const totalTokens = Number(u.total_tokens ?? u.totalTokens);
  const result: ModelUsage = {};
  if (Number.isFinite(inputTokens)) result.inputTokens = inputTokens;
  if (Number.isFinite(outputTokens)) result.outputTokens = outputTokens;
  if (Number.isFinite(totalTokens)) result.totalTokens = totalTokens;
  return Object.keys(result).length ? result : undefined;
}

function abortSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`model request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

function redactErrorText(text: string): string {
  return text.replace(/(sk-[A-Za-z0-9_-]{8,})/g, "[redacted]").slice(0, 1200);
}

abstract class FetchAdapter implements ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  protected readonly apiKey?: string;
  protected readonly baseUrl: string;
  protected readonly timeoutMs: number;
  protected readonly maxRetries: number;
  protected readonly headers: Record<string, string>;

  constructor(config: AdapterConfig, capabilities: ModelCapabilities) {
    this.id = config.id ?? `${config.provider}:${config.model}`;
    this.capabilities = { ...capabilities, ...config.capabilities, id: this.id, provider: config.provider, model: config.model };
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? "";
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.maxRetries = Math.max(0, config.maxRetries ?? 2);
    this.headers = { ...config.headers };
  }

  protected async fetchJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const timed = abortSignal(this.timeoutMs, init.signal ?? undefined);
      try {
        const response = await fetch(url, { ...init, signal: timed.signal });
        const text = await response.text();
        if (!response.ok) {
          const error = new Error(`model request failed (${response.status}): ${redactErrorText(text)}`);
          (error as Error & { status?: number }).status = response.status;
          if (attempt < this.maxRetries && RETRYABLE_STATUS.has(response.status)) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, 250 * 2 ** attempt)));
            continue;
          }
          throw error;
        }
        return parseJson(text);
      } catch (error) {
        lastError = error;
        const status = typeof error === "object" && error !== null ? (error as { status?: number }).status : undefined;
        const retryable = status === undefined || RETRYABLE_STATUS.has(status);
        if (attempt >= this.maxRetries || !retryable) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, 250 * 2 ** attempt)));
      } finally {
        timed.cleanup();
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  protected authHeaders(): Record<string, string> {
    return { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), ...this.headers };
  }

  abstract complete(request: ModelRequest): Promise<ModelResult>;
}

export class OpenAICompatibleAdapter extends FetchAdapter {
  private readonly endpoint: string;
  private readonly protocol: "openai-chat" | "openai-responses";

  constructor(config: AdapterConfig) {
    const protocol = config.protocol === "openai-responses" ? "openai-responses" : "openai-chat";
    const capabilities: ModelCapabilities = {
      provider: config.provider,
      model: config.model,
      protocol,
      modalities: ["text", "image"],
      structuredOutput: true,
      toolCall: true,
      parallelToolCalls: true,
      streaming: true,
      realtime: false,
      logprobs: false,
    };
    super(config, capabilities);
    this.protocol = protocol;
    const endpointPath = protocol === "openai-responses" ? "/responses" : "/chat/completions";
    // DeepSeek exposes the OpenAI-compatible endpoints at the API root. Most
    // other OpenAI-compatible servers (including OpenAI and Qwen) use /v1.
    const deepSeekRoot = config.provider === "deepseek" || this.baseUrl.includes("api.deepseek.com");
    const path = deepSeekRoot ? endpointPath : `/v1${endpointPath}`;
    this.endpoint = joinUrl(this.baseUrl || "https://api.openai.com/v1", path);
  }

  private body(request: ModelRequest): Record<string, unknown> {
    if (this.protocol === "openai-responses") {
      const body: Record<string, unknown> = {
        model: this.capabilities.model,
        input: request.messages,
        temperature: request.temperature,
        max_output_tokens: request.maxTokens,
        top_p: request.topP,
        tools: request.tools?.map((tool) => ({
          type: "function",
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        })),
        parallel_tool_calls: request.parallelToolCalls ?? this.capabilities.parallelToolCalls,
      };
      if (request.responseSchema) body.text = { format: { type: "json_schema", name: "ccneed_action", strict: true, schema: request.responseSchema } };
      return stripUndefined(body);
    }
    const body: Record<string, unknown> = {
      model: this.capabilities.model,
      messages: request.messages,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      top_p: request.topP,
      tools: request.tools,
      parallel_tool_calls: request.parallelToolCalls ?? this.capabilities.parallelToolCalls,
      stream: false,
    };
    if (request.responseSchema) body.response_format = { type: "json_schema", json_schema: { name: "ccneed_action", strict: true, schema: request.responseSchema } };
    return stripUndefined(body);
  }

  async complete(request: ModelRequest): Promise<ModelResult> {
    const raw = await this.fetchJson(this.endpoint, { method: "POST", headers: this.authHeaders(), body: JSON.stringify(this.body(request)), signal: request.signal });
    if (this.protocol === "openai-responses") return parseResponses(raw);
    const choice = Array.isArray(raw.choices) ? raw.choices[0] as Record<string, unknown> | undefined : undefined;
    const message = choice?.message && typeof choice.message === "object" ? choice.message as Record<string, unknown> : {};
    return {
      text: textFromContent(message.content),
      toolCalls: normalizeToolCalls(message.tool_calls),
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
      usage: usageOf(raw.usage),
      raw,
    };
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelDelta> {
    if (this.protocol === "openai-responses") {
      yield* this.streamResponses(request);
      return;
    }
    const body = { ...this.body(request), stream: true };
    const timed = abortSignal(this.timeoutMs, request.signal);
    try {
      const response = await fetch(this.endpoint, { method: "POST", headers: this.authHeaders(), body: JSON.stringify(body), signal: timed.signal });
      if (!response.ok || !response.body) throw new Error(`model stream failed (${response.status})`);
      yield* parseSse(response.body);
    } finally {
      timed.cleanup();
    }
  }

  private async *streamResponses(request: ModelRequest): AsyncGenerator<ModelDelta> {
    const body = { ...this.body(request), stream: true };
    const timed = abortSignal(this.timeoutMs, request.signal);
    try {
      const response = await fetch(this.endpoint, { method: "POST", headers: this.authHeaders(), body: JSON.stringify(body), signal: timed.signal });
      if (!response.ok || !response.body) throw new Error(`model stream failed (${response.status})`);
      yield* parseSse(response.body);
    } finally {
      timed.cleanup();
    }
  }
}

export class DeepSeekAdapter extends OpenAICompatibleAdapter {
  constructor(config: ProviderAdapterConfig) {
    super({ ...config, provider: "deepseek", model: config.model ?? "deepseek-flash", baseUrl: config.baseUrl ?? "https://api.deepseek.com" });
  }
}

export class QwenAdapter extends OpenAICompatibleAdapter {
  constructor(config: ProviderAdapterConfig) {
    super({ ...config, provider: "qwen", model: config.model ?? "qwen3.8-flash", baseUrl: config.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1" });
  }
}

export class GeminiAdapter extends FetchAdapter {
  private readonly endpoint: string;

  constructor(config: ProviderAdapterConfig) {
    const model = config.model ?? "gemini-flash-latest";
    const base = config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
    const modelPath = model.startsWith("models/") ? model : `models/${model}`;
    const endpoint = base.endsWith(":generateContent") ? base : `${base.replace(/\/$/, "")}/${modelPath}:generateContent`;
    super({ ...config, provider: "gemini", model }, {
      provider: "gemini", model, protocol: "gemini", modalities: ["text", "image"], structuredOutput: true,
      toolCall: true, parallelToolCalls: true, streaming: true, realtime: true, logprobs: false,
    });
    this.endpoint = endpoint;
  }

  private body(request: ModelRequest): Record<string, unknown> {
    const contents = request.messages.filter((m) => m.role !== "system").map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: contentParts(message.content),
    }));
    const system = request.messages.find((m) => m.role === "system");
    return stripUndefined({
      contents,
      systemInstruction: system ? { parts: contentParts(system.content) } : undefined,
      generationConfig: stripUndefined({ temperature: request.temperature, topP: request.topP, maxOutputTokens: request.maxTokens, responseMimeType: request.responseSchema ? "application/json" : undefined, responseSchema: request.responseSchema }),
      tools: request.tools?.length ? [{ functionDeclarations: request.tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })) }] : undefined,
    });
  }

  private requestUrl(stream: boolean): string {
    const endpoint = stream ? this.endpoint.replace(/:generateContent$/, ":streamGenerateContent") : this.endpoint;
    const params = new URLSearchParams(stream ? { alt: "sse" } : {});
    if (this.apiKey) params.set("key", this.apiKey);
    const query = params.toString();
    return query ? `${endpoint}${endpoint.includes("?") ? "&" : "?"}${query}` : endpoint;
  }

  async complete(request: ModelRequest): Promise<ModelResult> {
    const body = this.body(request);
    const raw = await this.fetchJson(this.requestUrl(false), { method: "POST", headers: { "content-type": "application/json", ...this.headers }, body: JSON.stringify(body), signal: request.signal });
    const candidate = Array.isArray(raw.candidates) ? raw.candidates[0] as Record<string, unknown> | undefined : undefined;
    const content = candidate?.content && typeof candidate.content === "object" ? candidate.content as Record<string, unknown> : {};
    const parts = Array.isArray(content.parts) ? content.parts as Array<Record<string, unknown>> : [];
    const toolCalls = parts.flatMap((part, i) => {
      const fc = part.functionCall;
      if (!fc || typeof fc !== "object") return [];
      const f = fc as Record<string, unknown>;
      return [{ id: `call_${i}`, name: String(f.name ?? ""), arguments: parseJson(f.args ?? {}) }];
    }).filter((call) => call.name);
    return { text: parts.map((p) => typeof p.text === "string" ? p.text : "").join(""), toolCalls, finishReason: typeof candidate?.finishReason === "string" ? candidate.finishReason : undefined, usage: usageOf(raw.usageMetadata), raw };
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelDelta> {
    const timed = abortSignal(this.timeoutMs, request.signal);
    try {
      const response = await fetch(this.requestUrl(true), {
        method: "POST",
        headers: { "content-type": "application/json", ...this.headers },
        body: JSON.stringify(this.body(request)),
        signal: timed.signal,
      });
      if (!response.ok || !response.body) throw new Error(`model stream failed (${response.status})`);
      yield* parseSse(response.body);
    } finally {
      timed.cleanup();
    }
  }
}

function contentParts(content: MessageContent): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ text: content }];
  return content.flatMap((part): Array<Record<string, unknown>> => {
    if (!part || typeof part !== "object") return [];
    const value = part as Record<string, unknown>;
    if (value.type === "text" && typeof value.text === "string") return [{ text: value.text }];
    if (value.type === "image_url" && value.image_url && typeof value.image_url === "object") {
      const image = value.image_url as Record<string, unknown>;
      const url = typeof image.url === "string" ? image.url : "";
      return [{ inlineData: { mimeType: mimeFromDataUrl(url), data: dataFromDataUrl(url) } }];
    }
    return [value];
  });
}

function mimeFromDataUrl(url: string): string {
  const match = url.match(/^data:([^;,]+)/);
  return match?.[1] ?? "image/png";
}

function dataFromDataUrl(url: string): string {
  const comma = url.indexOf(",");
  return comma >= 0 ? url.slice(comma + 1) : url;
}

function parseResponses(raw: Record<string, unknown>): ModelResult {
  const output = Array.isArray(raw.output) ? raw.output as Array<Record<string, unknown>> : [];
  const textParts: string[] = [];
  const calls: ToolCall[] = [];
  for (const item of output) {
    if (item.type === "function_call") {
      calls.push({
        id: String(item.call_id ?? item.id ?? `call_${calls.length}`),
        name: String(item.name ?? ""),
        arguments: typeof item.arguments === "string" ? item.arguments : parseJson(item.arguments),
      });
    }
    const content = Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [];
    for (const part of content) {
      if (typeof part.text === "string") textParts.push(part.text);
      if (part.type === "function_call") calls.push({ id: String(part.call_id ?? part.id ?? `call_${calls.length}`), name: String(part.name ?? ""), arguments: typeof part.arguments === "string" ? part.arguments : parseJson(part.arguments) });
    }
  }
  return { text: textParts.join(""), toolCalls: calls.filter((call) => call.name), usage: usageOf(raw.usage), raw };
}

async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<ModelDelta> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        const raw = parseJson(data);
        // OpenAI Responses emits semantic event objects instead of choices.
        if (typeof raw.type === "string") {
          if (raw.type === "response.output_text.delta" && typeof raw.delta === "string") {
            yield { text: raw.delta, raw };
            continue;
          }
          if (raw.type === "response.function_call_arguments.delta" && typeof raw.delta === "string") {
            yield { toolCall: { id: typeof raw.call_id === "string" ? raw.call_id : undefined, name: typeof raw.name === "string" ? raw.name : undefined, arguments: raw.delta }, raw };
            continue;
          }
          if (raw.type === "response.output_item.added" && raw.item && typeof raw.item === "object") {
            const item = raw.item as Record<string, unknown>;
            if (item.type === "function_call") {
              yield { toolCall: { id: String(item.call_id ?? item.id ?? ""), name: String(item.name ?? "") }, raw };
              continue;
            }
          }
        }
        const choices = Array.isArray(raw.choices) ? raw.choices : [];
        const choice = choices[0] && typeof choices[0] === "object" ? choices[0] as Record<string, unknown> : undefined;
        const delta = choice?.delta && typeof choice.delta === "object" ? choice.delta as Record<string, unknown> : raw;
        let text = typeof delta?.content === "string" ? delta.content : typeof delta?.text === "string" ? delta.text : undefined;
        const calls = normalizeToolCalls(delta?.tool_calls);
        if (!text && !calls.length && Array.isArray(raw.candidates)) {
          const candidate = raw.candidates[0] && typeof raw.candidates[0] === "object" ? raw.candidates[0] as Record<string, unknown> : undefined;
          const content = candidate?.content && typeof candidate.content === "object" ? candidate.content as Record<string, unknown> : undefined;
          const parts = Array.isArray(content?.parts) ? content.parts as Array<Record<string, unknown>> : [];
          text = parts.map((part) => typeof part.text === "string" ? part.text : "").join("") || undefined;
          const functionPart = parts.find((part) => part.functionCall && typeof part.functionCall === "object");
          if (functionPart?.functionCall && typeof functionPart.functionCall === "object") {
            const fn = functionPart.functionCall as Record<string, unknown>;
            yield { text, toolCall: { id: `call_${Date.now()}`, name: String(fn.name ?? ""), arguments: parseJson(fn.args ?? {}) }, raw };
            continue;
          }
        }
        if (text || calls.length) yield { text, toolCall: calls[0], raw };
        else yield { raw };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export class ModelRegistry {
  private readonly adapters = new Map<string, ModelAdapter>();

  register(adapter: ModelAdapter): this {
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  get(id: string): ModelAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`unknown model adapter: ${id}`);
    return adapter;
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  list(): ModelCapabilities[] {
    return [...this.adapters.values()].map((adapter) => adapter.capabilities);
  }

  resolve(role: string, preferred?: string): ModelAdapter | undefined {
    if (preferred && this.adapters.has(preferred)) return this.adapters.get(preferred);
    for (const adapter of this.adapters.values()) {
      const roles = (adapter.capabilities as ModelCapabilities & { roles?: string[] }).roles;
      if (roles?.includes(role)) return adapter;
    }
    return undefined;
  }
}

export function createAdapter(config: AdapterConfig): ModelAdapter {
  if (config.provider === "deepseek") return new DeepSeekAdapter(config);
  if (config.provider === "qwen" || config.provider === "dashscope") return new QwenAdapter(config);
  if (config.provider === "gemini" || config.protocol === "gemini") return new GeminiAdapter(config);
  return new OpenAICompatibleAdapter(config);
}
