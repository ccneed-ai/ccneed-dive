import assert from "node:assert/strict";
import test from "node:test";
import { DuplexController } from "../src/duplex.js";
import { BrowserSession, type BrowserPageLike } from "../src/browser.js";
import type { ModelAdapter } from "../src/adapters.js";
import { LiveSessionTransport } from "../src/live.js";

class FakePage implements BrowserPageLike {
  url(): string { return "https://example.test"; }
  async title(): Promise<string> { return "Fixture"; }
  async evaluate<T>(): Promise<T> { return { text: "Ready", viewport: { width: 800, height: 600 }, elements: [] } as T; }
}

const adapter = (chunks: string[]): ModelAdapter => ({
  id: "mock:stream",
  capabilities: { provider: "mock", model: "stream", protocol: "openai-chat", modalities: ["text"], structuredOutput: true, toolCall: true, parallelToolCalls: false, streaming: true, realtime: false, logprobs: false },
  async complete() { return { text: '{"type":"done"}', toolCalls: [], raw: {} }; },
  async *stream() { for (const text of chunks) yield { text, raw: {} }; },
});

test("full-duplex controller executes a completed streamed action", async () => {
  const events: string[] = [];
  const controller = new DuplexController(new BrowserSession(new FakePage(), { settleMs: 0 }), adapter(['{"type":"', 'done"}']), { onEvent: (event) => events.push(event.type) });
  const result = await controller.run("finish");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.steps[0]?.action.type, "done");
  assert.ok(events.includes("model_delta"));
  assert.ok(events.includes("completed"));
});

test("full-duplex controller can be interrupted while receiving model deltas", async () => {
  let release: (() => void) | undefined;
  const slow: ModelAdapter = {
    ...adapter([]),
    async *stream() {
      yield { text: '{"type":"', raw: {} };
      await new Promise<void>((resolve) => { release = resolve; });
      yield { text: 'done"}', raw: {} };
    },
  };
  const controller = new DuplexController(new BrowserSession(new FakePage(), { settleMs: 0 }), slow);
  const running = controller.run("stop me");
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.interrupt("user pressed stop");
  release?.();
  const result = await running;
  assert.equal(result.status, "interrupted");
});

test("observation loop publishes updates while model stream is active", async () => {
  const events: string[] = [];
  const slow: ModelAdapter = {
    ...adapter([]),
    async *stream() {
      await new Promise((resolve) => setTimeout(resolve, 70));
      yield { text: '{"type":"done"}', raw: {} };
    },
  };
  const controller = new DuplexController(new BrowserSession(new FakePage(), { settleMs: 0 }), slow, { observationIntervalMs: 25, onEvent: (event) => events.push(event.type) });
  const result = await controller.run("observe then finish");
  assert.equal(result.status, "completed");
  assert.ok(events.filter((event) => event === "observation").length >= 2);
});

test("duplex controller mirrors control events to the live transport", async () => {
  const transport = new LiveSessionTransport("duplex-test");
  const stream = transport.stream({ types: ["observation", "model_delta", "action_slice"] });
  const controller = new DuplexController(new BrowserSession(new FakePage(), { settleMs: 0 }), adapter(['{"type":"done"}']), { transport });
  const result = await controller.run("finish");
  assert.equal(result.status, "completed");
  const received = [await stream.next(), await stream.next(), await stream.next()];
  assert.deepEqual(received.map((item) => item.value?.type), ["observation", "model_delta", "action_slice"]);
  transport.close();
});
