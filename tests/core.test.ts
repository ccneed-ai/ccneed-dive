import test from "node:test";
import assert from "node:assert/strict";
import {
  ModelRegistry,
  EventJournal,
  SafetyPolicy,
  TaskRouter,
  makeAction,
  type ModelAdapter,
  type Observation,
} from "../src/core.js";

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    observationId: "obs-1",
    timestamp: Date.now(),
    kind: "web_structured",
    source: "playwright",
    elements: [{ id: "button-1", role: "button", name: "Continue", enabled: true }],
    ...overrides,
  };
}

test("ModelRegistry resolves a preferred flash adapter by role", () => {
  const adapter = {
    capabilities: {
      id: "test-flash",
      provider: "test",
      modalities: ["text"],
      roles: ["flash_action"],
      supports: { structuredOutput: true, toolCall: true },
    },
  } as ModelAdapter;
  const registry = new ModelRegistry().register(adapter);
  assert.equal(registry.resolve("flash_action", { structuredOutput: true }, ["test-flash"]), adapter);
  assert.equal(registry.require("test-flash"), adapter);
});

test("TaskRouter prefers structured browser observations and visual fallback when needed", () => {
  const router = new TaskRouter();
  assert.deepEqual(router.route("click Continue", observation()), {
    kind: "web_structured",
    role: "flash_action",
    needsScreenshot: false,
    reason: "DOM/AX elements are available",
  });
  const visual = router.route("inspect the canvas", observation({ elements: [] }));
  assert.equal(visual.kind, "web_visual");
  assert.equal(visual.needsScreenshot, true);
});

test("SafetyPolicy asks for confirmation before externally visible actions", () => {
  const policy = new SafetyPolicy();
  const action = makeAction({
    type: "click",
    observationId: "obs-1",
    confidence: 0.95,
    risk: "high",
    value: "Submit order",
  });
  assert.equal(policy.evaluate(action, { currentObservationId: "obs-1" }).status, "confirm");
  assert.equal(policy.evaluate(action, { currentObservationId: "obs-1", confirmedObservationId: "obs-1" }).status, "allow");
  assert.equal(policy.evaluate(action, { currentObservationId: "obs-2" }).status, "reject");
});

test("EventJournal keeps an ordered replayable history", () => {
  const journal = new EventJournal();
  const seen: string[] = [];
  const unsubscribe = journal.subscribe((event) => seen.push(event.type));
  journal.append("task.started", { task: "demo" });
  journal.append("task.finished");
  unsubscribe();
  journal.append("task.ignored");
  assert.deepEqual(seen, ["task.started", "task.finished"]);
  assert.equal(journal.list("task.started")[0]?.payload.task, "demo");
  assert.equal(journal.list().length, 3);
});
