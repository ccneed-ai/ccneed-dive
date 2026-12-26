import assert from "node:assert/strict";
import test from "node:test";
import { DiveBrowserSession } from "../src/runtime.js";
import type { BrowserPageLike } from "../src/browser.js";
import type { ModelAdapter } from "../src/adapters.js";

class FakePage implements BrowserPageLike {
  url(): string { return "https://example.test"; }
  async title(): Promise<string> { return "Fixture"; }
  async evaluate<T>(_fn: string | ((arg?: unknown) => T), _arg?: unknown): Promise<T> {
    return { text: "Ready", viewport: { width: 800, height: 600 }, elements: [] } as T;
  }
}

test("Flash runtime asks the adapter and accepts a done action", async () => {
  let calls = 0;
  const adapter: ModelAdapter = {
    id: "mock:flash",
    capabilities: {
      provider: "mock", model: "flash", protocol: "openai-chat", modalities: ["text"],
      structuredOutput: true, toolCall: true, parallelToolCalls: false, streaming: false, realtime: false, logprobs: false,
    },
    async complete() {
      calls += 1;
      return { text: JSON.stringify({ type: "done", confidence: 1 }), toolCalls: [], raw: {} };
    },
  };
  const session = new DiveBrowserSession(new FakePage(), { settleMs: 0 });
  const result = await session.runTask("report ready", { adapter });
  assert.equal(result.status, "completed");
  assert.equal(calls, 1);
  assert.equal(result.steps[0]?.action.type, "done");
});
