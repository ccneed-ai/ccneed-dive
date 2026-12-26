import assert from "node:assert/strict";
import test from "node:test";
import { LiveSessionTransport, createFramePayload } from "../src/live.js";

test("live transport sequences events and filters subscriptions", async () => {
  const transport = new LiveSessionTransport("test-live");
  const stream = transport.stream({ types: ["frame", "action_slice"] });
  const frame = transport.emit("frame", createFramePayload({ width: 640, height: 480, diff: { baseFrameId: "f0", changedRegions: [{ x: 0, y: 0, width: 50, height: 40 }] } }));
  transport.emit("audio", { chunk: "abc", codec: "opus" });
  const action = transport.emit("action_slice", { actionId: "a1", observationId: "o1", type: "click", phase: "executing", chunkIndex: 0 });
  assert.equal(frame.sequence, 1);
  assert.equal(action.sequence, 3);
  assert.deepEqual((await stream.next()).value?.type, "frame");
  assert.deepEqual((await stream.next()).value?.type, "action_slice");
  await stream.return?.();
  transport.close();
});

test("interrupt cancels current action without closing the live session", async () => {
  const transport = new LiveSessionTransport("interrupt-live");
  const actionSignal = transport.beginAction();
  const interrupt = transport.interrupt({ reason: "user said stop", source: "voice" });
  assert.equal(interrupt.type, "user_interrupt");
  assert.equal(actionSignal.aborted, true);
  assert.equal(transport.isClosed, false);
  assert.equal(transport.signal.aborted, false);
  transport.close("test done");
  assert.equal(transport.signal.aborted, true);
});

test("bounded queues drop old frames before control events", async () => {
  const transport = new LiveSessionTransport("backpressure-live", { maxQueue: 2 });
  const stream = transport.stream();
  transport.emit("frame", createFramePayload({ width: 1, height: 1, data: "1" }));
  transport.emit("frame", createFramePayload({ width: 1, height: 1, data: "2" }));
  transport.emit("frame", createFramePayload({ width: 1, height: 1, data: "3" }));
  transport.emit("safety", { status: "reject", reason: "unsafe" });
  const first = await stream.next();
  const second = await stream.next();
  assert.equal(first.value?.type, "frame");
  assert.equal((first.value?.payload as { data?: string }).data, "3");
  assert.equal(second.value?.type, "safety");
  transport.close();
});
