# ccneed-dive

[![CI](https://github.com/ccneed-ai/ccneed-dive/actions/workflows/ci.yml/badge.svg)](https://github.com/ccneed-ai/ccneed-dive/actions/workflows/ci.yml)

ccneed 的模型无关网页与桌面操作层。目标是让框架内的 Flash 模型能够以低延迟、可验证、可中断的方式完成浏览器任务，并在 DOM / Accessibility 不足时退回到视觉和桌面输入。

当前状态：MVP 已可构建和测试。运行时只通过 HTTP API 调用配置好的模型，不在本地加载模型权重。模型下载、推理和评测应在指定 Paseo 主机上执行。

## 设计目标

- 浏览器优先，桌面视觉作为后备
- 所有模型通过统一能力注册表和适配器接入
- Flash 模型走短上下文、结构化动作、低思考和流式路径
- 复杂任务可以升级到强规划模型，动作执行仍复用同一运行时
- 安全策略、确认、停止和验证都在模型外部执行
- 每一步可回放、可评测、可定位延迟来源

## 目录

- `docs/project-map.md`：Skydive 之后的项目地图和共性
- `docs/architecture.md`：ccneed-dive 分层架构和请求协议
- `docs/implementation-plan.md`：分阶段落地计划
- `schemas/action.schema.json`：模型输出的统一动作协议
- `src/runtime.ts`：Flash 决策、外部安全门和浏览器执行闭环
- `src/adapters.ts`：DeepSeek、Qwen、Gemini 和 OpenAI-compatible HTTP 适配器
- `src/live.ts` / `src/duplex.ts`：文字全双工事件流、可中断 action slice 和持续观察执行器
- `src/voice.ts`：语音输入、语音输出和语音打断接入层

## 重要边界

ccneed-dive 不把“更快”定义为更快地盲点鼠标。网页任务优先使用 CDP/DOM/Accessibility 元素引用，只有在页面是 Canvas、图片、远程桌面或结构化信息失效时才使用截图和视觉定位。

## Quickstart

```bash
npm install
npm run build
npm run cli -- observe https://example.com --json
npm run cli -- dry-run "Find the pricing page and extract the first plan"
```

The browser dependency is optional at install time. Install Playwright before opening a real browser session.

```bash
npm install playwright
npx playwright install chromium
```

Configure a Flash endpoint through environment variables or CLI flags.

```bash
export CCNEED_DIVE_MODEL=deepseek-flash
export CCNEED_DIVE_ENDPOINT=https://api.deepseek.com
npm run cli -- run "Open the docs and extract the installation command"

# 全双工路径，持续观察并消费模型增量输出
npm run cli -- live "Open the docs and follow the first link" --interval 100 --stop-signal
```

### 语音全双工

`VoiceDuplexController` 把麦克风、语音识别、Flash 动作模型和语音合成放到同一条可中断会话中。输入音频、临时转写、最终转写、模型增量、动作、输出音频和用户打断都能通过 `LiveSessionTransport` 同时传输。

浏览器可以直接使用浏览器原生语音识别和音频播放。下面的例子把 DeepSeek Flash 作为动作模型，把任意 OpenAI 兼容的 `/audio/speech` 服务作为语音输出。

```ts
import {
  BrowserAudioOutputSink,
  BrowserSpeechRecognizer,
  DeepSeekAdapter,
  HttpSpeechSynthesizer,
  VoiceDuplexController,
} from "@ccneed/dive";

const voice = new VoiceDuplexController(
  browserSession,
  new DeepSeekAdapter({ apiKey: process.env.DEEPSEEK_API_KEY, model: "deepseek-flash" }),
  new BrowserSpeechRecognizer({ language: "zh-CN", interimResults: true }),
  new HttpSpeechSynthesizer({
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY,
    model: "tts-1",
    voice: "alloy",
    responseFormat: "mp3",
  }),
  { audioSink: new BrowserAudioOutputSink() },
);

// `start()` is automatic. A final user utterance interrupts the current
// browser action and starts the next task. `voice.close()` ends the session.
```

如果浏览器不提供 `SpeechRecognition`，可以换成 `HttpSpeechRecognizer`，把 WebM/Opus 音频片段送到 Whisper 兼容的 `/audio/transcriptions` 端点。`BrowserMediaRecorderSource` 和 `connectInput()` 可用于把自定义麦克风采集器接入同一条会话。

语音服务是独立适配层，动作模型仍然可以是 DeepSeek Flash、Qwen Flash、Gemini Flash 或任意 OpenAI-compatible Flash 模型。这样模型本身只需要负责网页动作，STT/TTS 可以按部署环境替换成云端 API 或自托管服务。

### 本地中文语音模型

仓库提供了 `models/local-voice.json` 和 `scripts/download-local-voice-models.sh`。默认组合是 SenseVoiceSmall ONNX 做中文优先的语音识别，以及 sherpa-onnx 的 `vits-melo-tts-zh_en` 做中英文语音合成。权重不放进 Git，脚本会把它们下载到 `models/cache/`，再通过本地 OpenAI-compatible HTTP 服务接入上面的语音适配器。

```bash
# 仅在指定模型主机执行
./scripts/download-local-voice-models.sh

# 本地 ASR 服务示例
funasr-server --model sensevoice --device cpu --port 8000
```

SenseVoiceSmall 的发布 checkpoint 支持普通话、粤语、英语、日语和韩语。`vits-melo-tts-zh_en` 支持中文和英语，单说话人。真实延迟、识别准确率和音质需要在目标主机下载权重后用我们的中文测试集实测。

For a clean checkout, `npm ci && npm test` is the complete CI gate. Real browser runs also need `npm install playwright` and `npx playwright install chromium`. Unit tests use a fake browser and local HTTP model fixtures, so they never need API keys.

`dry-run` never sends browser input. The runtime still validates the task and prints the planned route when the model adapter is connected.

`run` executes the Flash loop through the configured adapter. Each iteration sends the DOM/accessibility observation and candidate actions, validates the returned action outside the model, applies the safety gate, executes one browser action, then observes again. Critical or low-confidence actions return `needs_confirmation` before input is sent.

Built-in adapters are DeepSeek Flash, Qwen Flash, Gemini Flash, OpenAI-compatible chat/responses endpoints, and self-hosted vLLM/SGLang/Ollama-style endpoints. The adapter layer uses `fetch`, so vendor SDKs are not required.

The duplex path keeps one session open for observation deltas, model stream deltas, action slices and user interrupts. It is designed for live control without claiming that a token stream alone is equivalent to a high-frequency visual motor.
