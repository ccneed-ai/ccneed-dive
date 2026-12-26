import { createAdapter, type AdapterConfig, type ModelAdapter, type ModelResult } from "./adapters.js";
import { SafetyPolicy, type Action as CoreAction } from "./core.js";
import { BrowserSession, connectChromium, type BrowserAction, type BrowserObservation, type BrowserRunResult, type BrowserRunOptions, type BrowserPageLike, type BrowserSessionOptions } from "./browser.js";

export type DiveRuntimeOptions = BrowserSessionOptions & BrowserRunOptions & {
  userDataDir?: string;
  headless?: boolean;
  executablePath?: string;
  args?: string[];
  url?: string;
};

export class DiveBrowserSession extends BrowserSession {
  private readonly defaults: BrowserRunOptions;
  constructor(page: BrowserPageLike, session?: BrowserSessionOptions, ownerClose?: () => Promise<void>, defaults: BrowserRunOptions = {}) {
    super(page, session, ownerClose);
    this.defaults = defaults;
  }

  async runTask(task: string, options: BrowserRunOptions = {}): Promise<BrowserRunResult> {
    const merged = { ...this.defaults, ...options };
    const observation = this.currentObservation ?? await this.observe();
    const steps: BrowserRunResult["steps"] = [];
    if (merged.dryRun) return { status: "dry_run", task, steps: this.candidates(observation).map((action) => ({ action })), observation };
    const adapter = merged.adapter ?? makeAdapter(merged);
    const safety = new SafetyPolicy();
    let current = observation;
    const maxSteps = Math.max(1, merged.maxSteps ?? 12);
    for (let i = 0; i < maxSteps; i += 1) {
      const result = await adapter.complete({
        messages: [
          { role: "system", content: "You are ccneed-dive's Flash action controller. Return exactly one JSON action object. Use only the candidate element_id values. Use done when the task is complete." },
          { role: "user", content: JSON.stringify({ task, observation: current, candidates: this.candidates(current) }) },
        ],
        temperature: 0, maxTokens: 256, responseSchema: ACTION_SCHEMA,
      });
      const action = parseAction(result, current);
      if (!action) return { status: "failed", task, steps, observation: current, detail: "model did not return a valid browser action" };
      if (!ACTION_TYPES.has(action.type)) return { status: "failed", task, steps, observation: current, detail: `unsupported action type: ${action.type}` };
      if (action.target?.element_id && !current.elements.some((element) => element.id === action.target?.element_id)) {
        return { status: "failed", task, steps, observation: current, detail: "model selected an element outside the current observation" };
      }
      if (action.type === "done") {
        steps.push({ action });
        return { status: "completed", task, steps, observation: current, detail: "model marked task complete" };
      }
      const decision = safety.evaluate({
        ...action,
        observationId: action.observation_id,
        idempotencyKey: action.idempotency_key,
        expectedChange: action.expected_change,
      } as unknown as CoreAction, { currentObservationId: current.observation_id, allowRisky: merged.allowRisky });
      if (decision.status === "confirm") {
        steps.push({ action, decision: decision.reason });
        return { status: "needs_confirmation", task, steps, observation: current, detail: decision.reason };
      }
      if (decision.status === "reject") {
        steps.push({ action, decision: decision.reason });
        return { status: "failed", task, steps, observation: current, detail: decision.reason };
      }
      const executed = await this.execute(action);
      steps.push({ action, result: executed });
      if (!executed.ok) return { status: "failed", task, steps, observation: this.currentObservation, detail: executed.reason };
      current = this.currentObservation ?? current;
    }
    return { status: "failed", task, steps, observation: current, detail: `step budget exceeded (${maxSteps})` };
  }
}

/** Open Chromium and attach the model-backed task loop to one browser page. */
export async function createDiveBrowserSession(options: DiveRuntimeOptions = {}): Promise<DiveBrowserSession> {
  const factory = await connectChromium(options);
  return new DiveBrowserSession(factory.page, options, factory.close, options);
}

const ACTION_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  properties: {
    type: { type: "string", enum: ["open_url", "click", "double_click", "type", "key_press", "scroll", "drag", "select", "wait", "done", "fail"] },
    target: { type: "object" }, value: {}, confidence: { type: "number" }, risk: { type: "string" }, expected_change: { type: "string" },
  }, required: ["type"],
};
const ACTION_TYPES = new Set<BrowserAction["type"]>(["open_url", "click", "double_click", "type", "key_press", "scroll", "drag", "select", "wait", "done", "fail"]);

function makeAdapter(options: BrowserRunOptions): ModelAdapter {
  const model = options.model ?? process.env.CCNEED_DIVE_MODEL;
  if (!model) throw new Error("CCNEED_DIVE_MODEL or --model is required for run");
  const provider = model.startsWith("deepseek") ? "deepseek" : model.startsWith("qwen") ? "qwen" : model.startsWith("gemini") ? "gemini" : "openai-compatible";
  const providerKey = provider === "deepseek" ? process.env.DEEPSEEK_API_KEY : provider === "qwen" ? process.env.DASHSCOPE_API_KEY : provider === "gemini" ? process.env.GEMINI_API_KEY : (process.env.OPENAI_API_KEY ?? process.env.OPENROUTER_API_KEY);
  const config: AdapterConfig = { provider, model, baseUrl: options.endpoint ?? process.env.CCNEED_DIVE_ENDPOINT, apiKey: options.apiKey ?? process.env.CCNEED_DIVE_API_KEY ?? providerKey, timeoutMs: options.timeoutMs };
  return createAdapter(config);
}

function parseAction(result: ModelResult, observation: BrowserObservation): BrowserAction | undefined {
  const call = result.toolCalls.find((item) => item.name === "browser_action" || item.name === "computer_action" || item.name === "ccneed_action");
  const source = call?.arguments ?? result.text;
  let value: unknown = source;
  if (typeof source === "string") {
    const match = source.match(/\{[\s\S]*\}/);
    if (!match) return undefined;
    try { value = JSON.parse(match[0]); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.type !== "string") return undefined;
  const target = (row.target && typeof row.target === "object" ? row.target : {}) as Record<string, unknown>;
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
function numberOrUndefined(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
