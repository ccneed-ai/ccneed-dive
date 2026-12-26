#!/usr/bin/env node
import process from "node:process";
import { pathToFileURL } from "node:url";

type JsonRecord = Record<string, unknown>;
type SessionLike = {
  goto?: (url: string) => Promise<unknown>;
  observe?: (options?: JsonRecord) => Promise<unknown>;
  runTask?: (task: string, options?: JsonRecord) => Promise<unknown>;
  close?: () => Promise<void>;
};

type Parsed = {
  command: "observe" | "run" | "live" | "duplex" | "dry-run" | "help";
  value?: string;
  flags: JsonRecord;
};

function usage(): string {
  return [
    "ccneed-dive <command> [value] [options]",
    "",
    "Commands:",
    "  observe <url>       Open a URL and print the structured observation",
    "  run <task>          Run a task through the configured runtime",
    "  live <task>         Run the full-duplex streaming controller",
    "  duplex <task>       Alias for live",
    "  dry-run <task>      Produce an action plan without sending input",
    "",
    "Options:",
    "  --model <id>        Model alias or provider model id",
    "  --endpoint <url>    Model endpoint override",
    "  --timeout <ms>      Request timeout",
    "  --interval <ms>     Observation interval for live mode",
    "  --max-steps <n>     Action budget for run/live",
    "  --stop-signal       Interrupt on SIGINT and return interrupted",
    "  --headed            Show the browser window",
    "  --json              Emit machine-readable JSON",
    "  --help              Show this message",
    "",
    "Environment:",
    "  CCNEED_DIVE_MODEL, CCNEED_DIVE_ENDPOINT, CCNEED_DIVE_API_KEY, CCNEED_DIVE_HEADLESS",
    "  DEEPSEEK_API_KEY, DASHSCOPE_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY are alternatives",
  ].join("\n");
}

function parseArgs(argv: string[]): Parsed {
  const [rawCommand, ...rest] = argv;
  const command = rawCommand === "observe" || rawCommand === "run" || rawCommand === "live" || rawCommand === "duplex" || rawCommand === "dry-run"
    ? rawCommand
    : "help";
  const flags: JsonRecord = {};
  let value: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (!item) continue;
    if (item === "--help" || item === "-h") {
      return { command: "help", flags };
    }
    if (item === "--json") {
      flags.json = true;
      continue;
    }
    if (item === "--headed") {
      flags.headless = false;
      continue;
    }
    if (item.startsWith("--")) {
      const key = item.slice(2).replaceAll("-", "_");
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (value === undefined) value = item;
  }
  if (flags.headless === undefined) {
    flags.headless = process.env.CCNEED_DIVE_HEADLESS !== "0";
  }
  if (flags.model === undefined && process.env.CCNEED_DIVE_MODEL) flags.model = process.env.CCNEED_DIVE_MODEL;
  if (flags.endpoint === undefined && process.env.CCNEED_DIVE_ENDPOINT) flags.endpoint = process.env.CCNEED_DIVE_ENDPOINT;
  return { command, value, flags };
}

function print(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (typeof value === "string") {
    process.stdout.write(`${value}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function loadBrowserModule(): Promise<JsonRecord> {
  try {
    return await import("./browser.js") as JsonRecord;
  } catch (error) {
    throw new Error(`Browser backend is unavailable. Install the optional Playwright dependency. ${String(error)}`);
  }
}

async function createSession(flags: JsonRecord, initialUrl?: string, withRuntime = false): Promise<SessionLike> {
  const mod = withRuntime
    ? await import("./runtime.js") as JsonRecord
    : await loadBrowserModule();
  const options = {
    headless: flags.headless !== false,
    model: flags.model,
    endpoint: flags.endpoint,
    timeoutMs: flags.timeout ? Number(flags.timeout) : undefined,
    url: initialUrl,
  };
  const factory = mod[withRuntime ? "createDiveBrowserSession" : "createBrowserSession"];
  if (typeof factory === "function") {
    return await (factory as (options: JsonRecord) => Promise<SessionLike>)(options);
  }
  const Ctor = mod.BrowserSession;
  if (typeof Ctor === "function") {
    return new (Ctor as new (options: JsonRecord) => SessionLike)(options);
  }
  throw new Error("Browser backend does not export createBrowserSession or BrowserSession");
}

async function execute(parsed: Parsed): Promise<unknown> {
  if (parsed.command === "help") return usage();
  if (!parsed.value) throw new Error(`${parsed.command} requires a URL or task string\n\n${usage()}`);
  if (parsed.command === "dry-run") {
    return {
      status: "dry_run",
      task: parsed.value,
      model: parsed.flags.model ?? null,
      endpoint: parsed.flags.endpoint ?? null,
      route: "flash_action",
      browserInputSent: false,
      message: "Dry run only. No browser was opened and no model request was sent.",
    };
  }
  const isLive = parsed.command === "live" || parsed.command === "duplex";
  const session = await createSession(parsed.flags, parsed.command === "observe" ? parsed.value : undefined, parsed.command === "run" || isLive);
  try {
    if (parsed.command === "observe") {
      if (!session.observe) throw new Error("Browser session lacks observe");
      if (session.goto) await session.goto(parsed.value);
      return await session.observe({ includeScreenshot: parsed.flags.json === true });
    }
    if (isLive) {
      const { DuplexController } = await import("./duplex.js");
      const { createAdapter } = await import("./adapters.js");
      const model = String(parsed.flags.model ?? process.env.CCNEED_DIVE_MODEL ?? "");
      if (!model) throw new Error("CCNEED_DIVE_MODEL or --model is required for live");
      const provider = model.startsWith("deepseek") ? "deepseek" : model.startsWith("qwen") ? "qwen" : model.startsWith("gemini") ? "gemini" : "openai-compatible";
      const providerKey = provider === "deepseek" ? process.env.DEEPSEEK_API_KEY : provider === "qwen" ? process.env.DASHSCOPE_API_KEY : provider === "gemini" ? process.env.GEMINI_API_KEY : (process.env.OPENAI_API_KEY ?? process.env.OPENROUTER_API_KEY);
      const adapter = createAdapter({ provider, model, baseUrl: String(parsed.flags.endpoint ?? process.env.CCNEED_DIVE_ENDPOINT ?? ""), apiKey: process.env.CCNEED_DIVE_API_KEY ?? providerKey, timeoutMs: parsed.flags.timeout ? Number(parsed.flags.timeout) : undefined });
      let controller: { run: (task: string) => Promise<unknown>; interrupt: (reason?: string) => void };
      controller = new DuplexController(session as never, adapter, {
        maxSteps: parsed.flags.max_steps ? Number(parsed.flags.max_steps) : undefined,
        observationIntervalMs: parsed.flags.interval ? Number(parsed.flags.interval) : undefined,
      });
      const stop = () => controller.interrupt("SIGINT");
      if (parsed.flags.stop_signal) process.once("SIGINT", stop);
      try {
        return await controller.run(parsed.value);
      } finally {
        if (parsed.flags.stop_signal) process.off("SIGINT", stop);
      }
    }
    if (session.runTask) {
      return await session.runTask(parsed.value, {
        dryRun: false,
        model: parsed.flags.model,
        endpoint: parsed.flags.endpoint,
        timeoutMs: parsed.flags.timeout ? Number(parsed.flags.timeout) : undefined,
      });
    }
    return {
      status: "queued",
      task: parsed.value,
      model: parsed.flags.model ?? null,
      endpoint: parsed.flags.endpoint ?? null,
      message: "Runtime task hook is not installed yet. No browser input was sent.",
    };
  } finally {
    await session.close?.();
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseArgs(argv);
  try {
    const result = await execute(parsed);
    print(result, parsed.flags.json === true);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.flags.json === true) print({ status: "error", error: message }, true);
    else process.stderr.write(`ccneed-dive: ${message}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
