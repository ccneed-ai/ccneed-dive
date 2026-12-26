# DeepSeek Harness CUA integration notes

Sources checked on 2026-12-26

- Official Computer Use guide: https://api-docs.deepseek.com/guides/computer_use/
- Official Harness CUA MCP bundle README: https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/computer-use/cua-mcp/README.md
- CLI reference: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md
- Official V4.1 Flash update: https://api-docs.deepseek.com/news/news261214/

## Current model support

DeepSeek-V4.1-Flash-1214 and later support Computer Use. The platform model id remains `deepseek-flash`. Older V4.1-Flash-1017 and V4-Pro are not recommended for Computer Use. Third-party providers should confirm they serve V4.1-Flash-1214 or newer.

## Harness topology

DeepSeek Harness (DSH) owns the model-side Agent and native desktop provider. For external clients, DSH exposes a built-in MCP server over stdio with:

- `cua_get_api_reference` returns the provider's current `cua` API reference and operating rules. It takes no arguments and performs no desktop action.
- `cua_run_code` executes TypeScript/JavaScript REPL statements against a retained global `cua` object. Application/window objects remain in memory between calls on one MCP connection. The tool schema and description are projected from DSH's tool registry.
- `cua_reset` cancels the active program and discards the retained program environment. The Agent connection and consent decisions remain.

Start command:

```sh
dsh --profile cua-mcp
```

The transport is MCP stdio. A connection owns one Agent. Programs run one at a time in arrival order. `DSH_CUA_WORKSPACE` controls the workspace and `DSH_HOME` controls the Harness home.

## Consent and safety

`DSH_CUA_CONSENT` defaults to `elicit`, forwarding app-access and system-input approval requests to the MCP client. `allow` auto-approves both and should be limited to explicitly unattended runs. The profile can block system input with `blockSystemInput: true`. Native providers require macOS Accessibility + Screen Recording permissions or Windows 11 x64 support. WSL and locked desktops are unsupported.

## ccneed-dive adapter implications

1. Treat DSH CUA as a persistent MCP executor, separate from the model adapter. The model may be DeepSeek, another OpenAI-compatible endpoint, or a local model.
2. Keep a long-lived stdio process per desktop session. Cache the API reference and refresh it after context compaction or an unknown `cua` method error.
3. Route model tool calls into `cua_run_code`, while keeping our own browser-first action schema for Playwright/CDP. DSH CUA is the desktop fallback for apps that do not expose browser DOM/AX data.
4. Preserve screenshot dimensions and textual coordinates from each `inspect(...)` result. The DSH projection returns inspected screenshots inline with the exact version observed by the program.
5. Expose reset and consent policy as explicit runtime controls. Never default unattended production runs to `DSH_CUA_CONSENT=allow`.
6. Configure long timeouts for code runs. The official Codex example uses 120s startup and 600s tool timeouts and enables all three tools.

Example MCP client entry:

```json
{
  "mcpServers": {
    "dsh_cua": {
      "type": "stdio",
      "command": "/absolute/path/to/dsh",
      "args": ["--profile", "cua-mcp"],
      "env": {
        "DSH_CUA_CONSENT": "elicit",
        "DSH_CUA_WORKSPACE": "/absolute/path/to/workspace"
      }
    }
  }
}
```

The DSH CUA MCP bundle does not contain a model adapter. This is useful for ccneed-dive because we can keep one model-capability registry and swap DeepSeek, Qwen, Gemini, or other Flash providers while using a common executor contract.

## Native `cua` object surface

The shared CUA package documents a small object API that maps cleanly to a generic desktop executor.

- Global discovery `getCapabilities()`, `listApps()`, `findApps(query)`, `getState()`, `getApp(selector)`
- App scope `show()`, `getAccessibilityTree(options)`, `activate()`, `launch()`, `getWindows()`, `getWindow(id)`
- Window scope `getScreenshot()`, `mouseMove()`, `click()`, `scroll()`, `drag()`, `toggleMouse()`, `sendKeyEvent()`, `typeText()`, `paste()`, `selectText()`

The recommended loop is to observe the latest accessibility tree or screenshot, use element IDs from that observation, dispatch one action, then observe again. The CUA API rejects stale or ambiguous element IDs and does not implicitly retry failed actions. Coordinates are screenshot-local pixels by default, with an optional normalized thousandths mode.

## DeepSeek provider endpoints

The DeepSeek platform exposes both OpenAI Responses and Anthropic-compatible transports. Responses uses `https://api.deepseek.com` with model `deepseek-flash`; Anthropic uses `https://api.deepseek.com/anthropic` with the same model id. Both accept client-executed function/tool calls, so ccneed can normalize them into one internal `ActionRequest` and keep CUA or browser execution outside the provider request.
