import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserLocatorLike, BrowserPageLike } from "../src/browser.js";
import { BrowserSession } from "../src/browser.js";

class FakeLocator implements BrowserLocatorLike {
  clicks = 0;
  fills: string[] = [];

  async click(): Promise<void> {
    this.clicks += 1;
  }

  async fill(value: string): Promise<void> {
    this.fills.push(value);
  }
}

class FakePage implements BrowserPageLike {
  urlValue = "https://example.test/start";
  readonly locatorValue = new FakeLocator();
  readonly mouseCalls: string[] = [];
  screenshotOptions: unknown;
  readonly snapshot = {
    text: "Welcome Continue",
    viewport: { width: 1024, height: 768 },
    elements: [
      {
        id: "ccneed-0",
        role: "button",
        name: "Continue",
        tag: "button",
        bbox: [10, 20, 120, 40],
      },
      {
        id: "ccneed-1",
        role: "textbox",
        name: "Email",
        tag: "input",
        type: "email",
        value: "",
        bbox: [10, 80, 220, 36],
      },
    ],
  };

  url(): string {
    return this.urlValue;
  }

  async title(): Promise<string> {
    return "Fixture";
  }

  async evaluate<T>(_pageFunction: string | ((arg?: unknown) => T), arg?: unknown): Promise<T> {
    if (typeof arg === "number") {
      this.mouseCalls.push(`scroll:${arg}`);
      return undefined as T;
    }
    return this.snapshot as T;
  }

  locator(): BrowserLocatorLike {
    return this.locatorValue;
  }

  async screenshot(options?: unknown): Promise<Uint8Array> {
    this.screenshotOptions = options;
    return new Uint8Array([1, 2, 3]);
  }
}

test("observes interactive elements and emits candidates", async () => {
  const session = new BrowserSession(new FakePage(), { settleMs: 0 });
  const observation = await session.observe();
  assert.equal(observation.url, "https://example.test/start");
  assert.equal(observation.elements.length, 2);
  assert.equal(observation.elements[0]?.selector, '[data-ccneed-id="ccneed-0"]');
  assert.ok(session.candidates(observation).some((action) => action.type === "click"));
  assert.ok(session.candidates(observation).some((action) => action.type === "type"));
});

test("rejects stale actions and executes a current locator action", async () => {
  const page = new FakePage();
  const session = new BrowserSession(page, { settleMs: 0 });
  const first = await session.observe();
  const stale = await session.execute({ type: "click", observation_id: "old-observation", target: { element_id: "ccneed-0" } });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "stale_observation");

  const result = await session.execute({
    type: "click",
    observation_id: first.observation_id,
    target: { element_id: "ccneed-0" },
  });
  assert.equal(result.ok, true);
  assert.equal(page.locatorValue.clicks, 1);
});

test("types, verifies text, and captures a clipped screenshot", async () => {
  const page = new FakePage();
  const session = new BrowserSession(page, { settleMs: 0 });
  const observation = await session.observe();
  const typed = await session.execute({
    type: "type",
    observation_id: observation.observation_id,
    target: { element_id: "ccneed-1" },
    value: "user@example.test",
  });
  assert.equal(typed.ok, true);
  assert.deepEqual(page.locatorValue.fills, ["user@example.test"]);

  const verification = await session.verify({ textIncludes: "Continue", elementId: "ccneed-0" });
  assert.equal(verification.ok, true);
  const image = await session.screenshot({ x: 10, y: 20, width: 120, height: 40 });
  assert.deepEqual([...image], [1, 2, 3]);
  assert.deepEqual(page.screenshotOptions, { clip: { x: 10, y: 20, width: 120, height: 40 } });
});
