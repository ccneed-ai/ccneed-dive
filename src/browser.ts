import type { ModelAdapter as ProviderModelAdapter } from "./adapters.js";

/**
 * Browser-first executor for ccneed-dive.
 *
 * The module intentionally depends on a small duck-typed page interface. This
 * keeps the core usable with Playwright, a raw CDP client, Browser Use, or a
 * test double without forcing a vendor SDK into the package.
 */

export type BrowserActionType =
  | "open_url"
  | "click"
  | "double_click"
  | "type"
  | "key_press"
  | "scroll"
  | "drag"
  | "select"
  | "wait"
  | "done"
  | "fail";

export interface BrowserTarget {
  element_id?: string;
  x?: number;
  y?: number;
  bbox?: [number, number, number, number];
  found?: boolean;
}

export interface BrowserAction {
  type: BrowserActionType;
  observation_id: string;
  confidence?: number;
  risk?: string;
  idempotency_key?: string;
  target?: BrowserTarget;
  value?: unknown;
  expected_change?: string;
}

export interface BrowserElement {
  id: string;
  role: string;
  name: string;
  value?: string;
  tag: string;
  type?: string;
  href?: string;
  bbox?: [number, number, number, number];
  disabled?: boolean;
  checked?: boolean;
  selector: string;
}

export interface BrowserObservation {
  observation_id: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  elements: BrowserElement[];
  text: string;
  /** Optional accessibility tree supplied by a CDP/Playwright adapter. */
  accessibility?: unknown;
  changed?: string[];
  captured_at: number;
}

export interface BrowserVerification {
  ok: boolean;
  reason: string;
  url?: string;
  text?: string;
  details?: Record<string, unknown>;
}

/** Options accepted by the model-backed browser task loop. */
export interface BrowserRunOptions {
  model?: string;
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxSteps?: number;
  allowRisky?: boolean;
  dryRun?: boolean;
  adapter?: ProviderModelAdapter;
}

export interface BrowserRunStep {
  action: BrowserAction;
  result?: BrowserVerification;
  decision?: string;
}

export interface BrowserRunResult {
  status: "completed" | "failed" | "needs_confirmation" | "dry_run";
  task: string;
  steps: BrowserRunStep[];
  observation?: BrowserObservation;
  detail?: string;
}

/** Minimal subset implemented by Playwright Page and easy to fake in tests. */
export interface BrowserPageLike {
  url(): string;
  title(): Promise<string>;
  evaluate<T>(pageFunction: string | ((arg?: unknown) => T), arg?: unknown): Promise<T>;
  accessibilitySnapshot?(options?: unknown): Promise<unknown>;
  goto?(url: string, options?: unknown): Promise<unknown>;
  waitForTimeout?(ms: number): Promise<void>;
  screenshot?(options?: unknown): Promise<Uint8Array | Buffer | string>;
  locator?(selector: string): BrowserLocatorLike;
  mouse?: {
    click(x: number, y: number, options?: unknown): Promise<void>;
    dblclick?(x: number, y: number, options?: unknown): Promise<void>;
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
    wheel?(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard?: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  close?(): Promise<void>;
}

export interface BrowserLocatorLike {
  click?(options?: unknown): Promise<void>;
  dblclick?(options?: unknown): Promise<void>;
  fill?(value: string, options?: unknown): Promise<void>;
  press?(key: string, options?: unknown): Promise<void>;
  scrollIntoViewIfNeeded?(): Promise<void>;
  selectOption?(value: string | string[], options?: unknown): Promise<unknown>;
  boundingBox?(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}

export interface BrowserSessionOptions {
  maxElements?: number;
  observationPrefix?: string;
  settleMs?: number;
}

export interface BrowserPageFactory {
  page: BrowserPageLike;
  close?: () => Promise<void>;
}

export interface ConnectChromiumOptions {
  userDataDir?: string;
  headless?: boolean;
  executablePath?: string;
  args?: string[];
  url?: string;
}

function makeObservationId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "textarea",
  "select",
  "option",
  "[role=button]",
  "[role=link]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=combobox]",
  "[role=menuitem]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Browser session that keeps one page and one observation lineage alive. */
export class BrowserSession {
  private readonly options: Required<BrowserSessionOptions>;
  private lastObservation?: BrowserObservation;

  constructor(
    private readonly page: BrowserPageLike,
    options: BrowserSessionOptions = {},
    private readonly ownerClose?: () => Promise<void>,
  ) {
    this.options = {
      maxElements: options.maxElements ?? 80,
      observationPrefix: options.observationPrefix ?? "obs",
      settleMs: options.settleMs ?? 80,
    };
  }

  get currentObservation(): BrowserObservation | undefined {
    return this.lastObservation;
  }

  /** Navigate the persistent page and return a fresh structured observation. */
  async goto(url: string): Promise<BrowserObservation> {
    if (!this.page.goto) throw new Error("goto_unavailable");
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
    if (this.options.settleMs > 0) {
      if (this.page.waitForTimeout) await this.page.waitForTimeout(this.options.settleMs);
      else await new Promise((resolve) => setTimeout(resolve, this.options.settleMs));
    }
    return this.observe();
  }

  async observe(): Promise<BrowserObservation> {
    const raw = await this.page.evaluate(
      (input?: unknown) => {
        const { selector, maxElements } = (input ?? {}) as { selector: string; maxElements: number };
        const visible = (el: Element): boolean => {
          const node = el as HTMLElement;
          const rect = node.getBoundingClientRect();
          const style = window.getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };
        const textOf = (el: Element): string => {
          const aria = el.getAttribute("aria-label");
          const title = el.getAttribute("title");
          const value = (el as HTMLInputElement).value;
          return (aria || title || value || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240);
        };
        const elements: Array<Record<string, unknown>> = [];
        const nodes = Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, maxElements);
        for (let index = 0; index < nodes.length; index += 1) {
          const el = nodes[index];
          if (!el) continue;
          const id = `ccneed-${index}`;
          el.setAttribute("data-ccneed-id", id);
          const rect = (el as HTMLElement).getBoundingClientRect();
          const role = el.getAttribute("role") || el.tagName.toLowerCase();
          const disabled = (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true";
          elements.push({
            id,
            role,
            name: textOf(el),
            value: (el as HTMLInputElement).value || undefined,
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute("type") || undefined,
            href: (el as HTMLAnchorElement).href || undefined,
            bbox: [rect.x, rect.y, rect.width, rect.height],
            disabled,
            checked: (el as HTMLInputElement).checked || undefined,
          });
        }
        const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 12000);
        return {
          text: bodyText,
          elements,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      },
      { selector: INTERACTIVE_SELECTOR, maxElements: this.options.maxElements },
    );

    const data = (raw || {}) as Record<string, unknown>;
    let accessibility: unknown;
    if (this.page.accessibilitySnapshot) {
      try {
        accessibility = await this.page.accessibilitySnapshot({ interestingOnly: true });
      } catch {
        // DOM observation remains usable when the browser lacks AX support.
        accessibility = undefined;
      }
    }
    const elements = Array.isArray(data.elements)
      ? data.elements.map((item) => {
          const row = (item || {}) as Record<string, unknown>;
          const bbox = Array.isArray(row.bbox) && row.bbox.length === 4
            ? [asNumber(row.bbox[0]), asNumber(row.bbox[1]), asNumber(row.bbox[2]), asNumber(row.bbox[3])] as [number, number, number, number]
            : undefined;
          const id = asString(row.id);
          return {
            id,
            role: asString(row.role),
            name: asString(row.name),
            value: row.value == null ? undefined : asString(row.value),
            tag: asString(row.tag),
            type: row.type == null ? undefined : asString(row.type),
            href: row.href == null ? undefined : asString(row.href),
            bbox,
            disabled: Boolean(row.disabled),
            checked: row.checked == null ? undefined : Boolean(row.checked),
            selector: `[data-ccneed-id="${id}"]`,
          } satisfies BrowserElement;
        })
      : [];

    const observation: BrowserObservation = {
      observation_id: makeObservationId(this.options.observationPrefix),
      url: this.page.url(),
      title: await this.page.title(),
      viewport: {
        width: asNumber((data.viewport as Record<string, unknown> | undefined)?.width),
        height: asNumber((data.viewport as Record<string, unknown> | undefined)?.height),
      },
      elements,
      text: asString(data.text),
      accessibility,
      changed: this.diffElements(this.lastObservation?.elements, elements),
      captured_at: Date.now(),
    };
    this.lastObservation = observation;
    return observation;
  }

  candidates(observation = this.lastObservation): BrowserAction[] {
    if (!observation) return [];
    const actions: BrowserAction[] = [];
    for (const element of observation.elements) {
      if (element.disabled) continue;
      const type: BrowserActionType = element.tag === "input" || element.tag === "textarea" ? "type" : "click";
      actions.push({
        type,
        observation_id: observation.observation_id,
        confidence: 0,
        risk: "low",
        idempotency_key: `${observation.observation_id}:${element.id}:${type}`,
        target: { element_id: element.id, bbox: element.bbox, found: true },
        value: type === "type" ? element.value || "" : undefined,
      });
    }
    actions.push({ type: "scroll", observation_id: observation.observation_id, confidence: 0, risk: "low", idempotency_key: `${observation.observation_id}:scroll`, value: 640 });
    actions.push({ type: "wait", observation_id: observation.observation_id, confidence: 0, risk: "none", idempotency_key: `${observation.observation_id}:wait`, value: this.options.settleMs });
    actions.push({ type: "done", observation_id: observation.observation_id, confidence: 0, risk: "none", idempotency_key: `${observation.observation_id}:done` });
    return actions;
  }

  async execute(action: BrowserAction): Promise<BrowserVerification> {
    if (this.lastObservation && action.observation_id !== this.lastObservation.observation_id) {
      return { ok: false, reason: "stale_observation", details: { expected: this.lastObservation.observation_id, got: action.observation_id } };
    }
    try {
      switch (action.type) {
        case "open_url":
          if (!this.page.goto) return { ok: false, reason: "goto_unavailable" };
          await this.page.goto(asString(action.value), { waitUntil: "domcontentloaded" });
          break;
        case "click":
          await this.locatorOrPoint(action.target).click();
          break;
        case "double_click":
          await this.locatorOrPoint(action.target).dblclick();
          break;
        case "type": {
          const text = asString(action.value);
          const locator = this.locatorFor(action.target);
          if (locator?.fill) await locator.fill(text);
          else if (this.page.keyboard?.type) await this.page.keyboard.type(text);
          else return { ok: false, reason: "typing_unavailable" };
          break;
        }
        case "key_press": {
          const key = asString(action.value);
          const locator = this.locatorFor(action.target);
          if (locator?.press) await locator.press(key);
          else if (this.page.keyboard?.press) await this.page.keyboard.press(key);
          else return { ok: false, reason: "keyboard_unavailable" };
          break;
        }
        case "scroll": {
          const amount = asNumber(action.value, 640);
          if (this.page.mouse?.wheel) await this.page.mouse.wheel(0, amount);
          else await this.page.evaluate((y) => window.scrollBy(0, Number(y)), amount);
          break;
        }
        case "drag": {
          const target = action.target;
          const bbox = target?.bbox;
          const end = (action.value || {}) as Record<string, unknown>;
          const toX = asNumber(end.x, asNumber(end.toX));
          const toY = asNumber(end.y, asNumber(end.toY));
          if (!bbox || !this.page.mouse) return { ok: false, reason: "drag_coordinates_unavailable" };
          const fromX = bbox[0] + bbox[2] / 2;
          const fromY = bbox[1] + bbox[3] / 2;
          await this.page.mouse.move(fromX, fromY);
          await this.page.mouse.down();
          await this.page.mouse.move(toX, toY);
          await this.page.mouse.up();
          break;
        }
        case "select": {
          const locator = this.locatorFor(action.target);
          if (!locator?.selectOption) return { ok: false, reason: "select_unavailable" };
          await locator.selectOption(asString(action.value));
          break;
        }
        case "wait":
          if (this.page.waitForTimeout) await this.page.waitForTimeout(asNumber(action.value, this.options.settleMs));
          else await new Promise((resolve) => setTimeout(resolve, asNumber(action.value, this.options.settleMs)));
          break;
        case "done":
          return { ok: true, reason: "done", url: this.page.url() };
        case "fail":
          return { ok: false, reason: asString(action.value) || "agent_failed", url: this.page.url() };
      }
      if (this.options.settleMs > 0) {
        if (this.page.waitForTimeout) await this.page.waitForTimeout(this.options.settleMs);
      }
      const after = await this.observe();
      return { ok: true, reason: "executed", url: after.url, text: after.text };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), url: this.page.url() };
    }
  }

  async verify(predicate: { urlIncludes?: string; textIncludes?: string; elementId?: string; elementVisible?: boolean }): Promise<BrowserVerification> {
    const observation = await this.observe();
    if (predicate.urlIncludes && !observation.url.includes(predicate.urlIncludes)) return { ok: false, reason: "url_mismatch", url: observation.url };
    if (predicate.textIncludes && !observation.text.includes(predicate.textIncludes)) return { ok: false, reason: "text_missing", text: observation.text };
    if (predicate.elementId) {
      const element = observation.elements.find((item) => item.id === predicate.elementId);
      if (predicate.elementVisible !== false && !element) return { ok: false, reason: "element_missing" };
    }
    return { ok: true, reason: "verified", url: observation.url, text: observation.text };
  }

  async screenshot(options: { x?: number; y?: number; width?: number; height?: number; path?: string } = {}): Promise<Uint8Array | Buffer | string> {
    if (!this.page.screenshot) throw new Error("screenshot_unavailable");
    const clip = options.width != null && options.height != null
      ? { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height }
      : undefined;
    return this.page.screenshot({ ...(clip ? { clip } : {}), ...(options.path ? { path: options.path } : {}) });
  }

  async close(): Promise<void> {
    if (this.ownerClose) {
      await this.ownerClose();
      return;
    }
    if (this.page.close) await this.page.close();
  }

  private locatorFor(target?: BrowserTarget): BrowserLocatorLike | undefined {
    if (!target || !this.page.locator) return undefined;
    if (target.element_id) return this.page.locator(`[data-ccneed-id="${target.element_id}"]`);
    return undefined;
  }

  private locatorOrPoint(target?: BrowserTarget): { click: () => Promise<void>; dblclick: () => Promise<void> } {
    const locator = this.locatorFor(target);
    if (locator?.click) return { click: () => locator.click!(), dblclick: () => locator.dblclick ? locator.dblclick() : locator.click!() };
    if (target?.x == null || target?.y == null || !this.page.mouse) throw new Error("click_target_unavailable");
    return {
      click: () => this.page.mouse!.click(target.x!, target.y!),
      dblclick: () => this.page.mouse!.dblclick ? this.page.mouse!.dblclick!(target.x!, target.y!) : this.page.mouse!.click(target.x!, target.y!),
    };
  }

  private diffElements(previous: BrowserElement[] | undefined, current: BrowserElement[]): string[] {
    if (!previous) return current.map((item) => item.id);
    const before = new Map(previous.map((item) => [item.id, `${item.name}|${item.value || ""}|${item.disabled}`]));
    return current.filter((item) => before.get(item.id) !== `${item.name}|${item.value || ""}|${item.disabled}`).map((item) => item.id);
  }
}

/** Connect a persistent Playwright Chromium context without a static SDK import. */
export async function connectChromium(options: ConnectChromiumOptions): Promise<BrowserPageFactory> {
  let playwright: any;
  try {
    // Keep Playwright optional at runtime and avoid a static module edge in
    // builds that intentionally omit the browser dependency.
    const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
    playwright = await dynamicImport("playwright");
  } catch {
    throw new Error("playwright_not_installed");
  }
  const profileDir = options.userDataDir ?? process.env.CCNEED_DIVE_PROFILE ?? ".ccneed-dive-profile";
  const context = await playwright.chromium.launchPersistentContext(profileDir, {
    headless: options.headless ?? true,
    executablePath: options.executablePath,
    args: options.args,
  });
  const page = context.pages()[0] || await context.newPage();
  if (options.url) await page.goto(options.url, { waitUntil: "domcontentloaded" });
  const browserPage = page as BrowserPageLike;
  const accessibility = (page as { accessibility?: { snapshot?: (options?: unknown) => Promise<unknown> } }).accessibility;
  if (accessibility?.snapshot) browserPage.accessibilitySnapshot = (snapshotOptions) => accessibility.snapshot!(snapshotOptions);
  return {
    page: browserPage,
    close: () => context.close(),
  };
}

/** Create a persistent browser session with one call. */
export async function createBrowserSession(
  options: ConnectChromiumOptions & BrowserRunOptions & { session?: BrowserSessionOptions },
): Promise<BrowserSession> {
  const factory = await connectChromium(options);
  // Load the model-backed subclass lazily to avoid a static cycle. Browser
  // consumers can still use this module without importing runtime.ts.
  let SessionCtor: new (
    page: BrowserPageLike,
    session?: BrowserSessionOptions,
    ownerClose?: () => Promise<void>,
    defaults?: BrowserRunOptions,
  ) => BrowserSession = BrowserSession;
  try {
    const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
    const runtime = await dynamicImport("./runtime.js") as { DiveBrowserSession?: typeof SessionCtor };
    if (runtime.DiveBrowserSession) SessionCtor = runtime.DiveBrowserSession;
  } catch {
    // Browser-only builds can still use the base session without runtime.ts.
  }
  const defaults: BrowserRunOptions = {
    adapter: options.adapter,
    model: options.model,
    endpoint: options.endpoint,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    maxSteps: options.maxSteps,
    allowRisky: options.allowRisky,
  };
  return new SessionCtor(factory.page, options.session, factory.close, defaults);
}
