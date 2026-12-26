import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { OpenAICompatibleAdapter, createAdapter } from "../src/adapters.js";

async function withServer(handler: (body: Record<string, unknown>) => Record<string, unknown>, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(handler(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("OpenAI-compatible adapter normalizes text and tool calls", async () => {
  await withServer((body) => {
    assert.equal(body.model, "flash-test");
    return {
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: "I found the button.",
          tool_calls: [{ id: "call-1", function: { name: "browser_action", arguments: '{"type":"click"}' } }],
        },
      }],
      usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
    };
  }, async (baseUrl) => {
    const adapter = new OpenAICompatibleAdapter({ provider: "test", model: "flash-test", baseUrl });
    const result = await adapter.complete({ messages: [{ role: "user", content: "Click Continue" }] });
    assert.equal(result.text, "I found the button.");
    assert.equal(result.toolCalls[0]?.name, "browser_action");
    assert.equal(result.usage?.totalTokens, 9);
  });
});

test("createAdapter selects provider-specific defaults without contacting a model", () => {
  const deepseek = createAdapter({ provider: "deepseek", model: "deepseek-flash" });
  const qwen = createAdapter({ provider: "qwen", model: "qwen-flash" });
  const gemini = createAdapter({ provider: "gemini", model: "gemini-flash-latest" });
  assert.equal(deepseek.capabilities.provider, "deepseek");
  assert.equal(qwen.capabilities.provider, "qwen");
  assert.equal(gemini.capabilities.protocol, "gemini");
});

test("Responses transport maps function tools and parses output items", async () => {
  await withServer((body) => {
    const tools = body.tools as Array<Record<string, unknown>>;
    assert.equal(tools[0]?.type, "function");
    assert.equal(tools[0]?.name, "browser_action");
    return {
      output: [
        { type: "message", content: [{ type: "output_text", text: "Selecting Continue" }] },
        { type: "function_call", call_id: "call-9", name: "browser_action", arguments: '{"type":"click"}' },
      ],
      usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
    };
  }, async (baseUrl) => {
    const adapter = new OpenAICompatibleAdapter({ provider: "deepseek", model: "deepseek-flash", baseUrl, protocol: "openai-responses" });
    const result = await adapter.complete({
      messages: [{ role: "user", content: "Click Continue" }],
      tools: [{ type: "function", function: { name: "browser_action", parameters: { type: "object" } } }],
    });
    assert.equal(result.text, "Selecting Continue");
    assert.equal(result.toolCalls[0]?.id, "call-9");
    assert.equal(result.toolCalls[0]?.arguments, '{"type":"click"}');
    assert.equal(result.usage?.inputTokens, 6);
  });
});

test("DeepSeek chat uses the provider root endpoint", async () => {
  let requestUrl = "";
  const server = createServer((request, response) => {
    requestUrl = request.url ?? "";
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  try {
    const adapter = createAdapter({ provider: "deepseek", model: "deepseek-flash", baseUrl: `http://127.0.0.1:${address.port}` });
    const result = await adapter.complete({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.text, "ok");
    assert.equal(requestUrl, "/chat/completions");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Responses normalizes top-level function calls and tool schemas", async () => {
  let requestBody: Record<string, unknown> = {};
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        output: [{ type: "function_call", call_id: "fc-1", name: "browser_action", arguments: '{"type":"click"}' }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  try {
    const adapter = createAdapter({ provider: "deepseek", model: "deepseek-flash", protocol: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}` });
    const result = await adapter.complete({
      messages: [{ role: "user", content: "click" }],
      tools: [{ type: "function", function: { name: "browser_action", parameters: { type: "object" } } }],
    });
    assert.equal(result.toolCalls[0]?.id, "fc-1");
    assert.equal(result.toolCalls[0]?.name, "browser_action");
    const tools = requestBody.tools as Array<Record<string, unknown>>;
    assert.equal(tools[0]?.name, "browser_action");
    assert.equal((tools[0] as Record<string, unknown>)?.function, undefined);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
