# ccneed-dive 架构规格

## 总体原则

ccneed-dive 是一个模型适配和执行运行时，不是一个绑定某家 VLM 的应用。它把“看懂目标”“选下一步”“定位元素”“执行输入”“检查是否完成”拆成协议稳定的角色。

```text
用户/上层 Agent
      |
      v
Task Router ---- Capability Registry ---- Model Adapters
      |                    |
      v                    v
Browser Session       Desktop Session
(CDP/DOM/AX first)    (AX/UIA/AXAPI/AT-SPI first)
      |                    |
      +------ Observation Bus ------+
                         |
              Fast Action Controller
              (Flash / classifier / motor)
                         |
       Safety Policy -> Actuator -> Verifier
                         |
                   Event Journal
```

## 运行时角色

### 1. Observation Provider

浏览器观察按优先级返回：

1. 页面 URL、标题、焦点和导航状态
2. 可见 DOM 元素、role/name/value、稳定元素 ID、边界框
3. Accessibility tree
4. 页面变化摘要和网络/下载状态
5. 只在需要时返回截图或 ROI

桌面观察按优先级返回：

1. 原生 Accessibility/UI Automation 元素
2. 活动窗口和显示器元数据
3. 变化区域截图
4. 全屏截图作为最后后备

每次观察都有 `observation_id`、时间戳、来源、屏幕尺寸和可复现摘要。默认不把全屏图塞进每一轮上下文。

### 2. Task Router

根据任务和模型能力选择路径：

- `web_structured`：DOM/AX 元素足够时，Flash 模型只选元素 ID 和动作
- `web_visual`：Canvas、图片、远程桌面或 DOM 缺失时，加入 ROI 截图
- `desktop_accessibility`：原生控件足够时，走 AX/UIA/AT-SPI
- `desktop_visual`：使用 Deixis、Dexter、Reflex 或通用 VLM
- `realtime_motor`：拖拽、动态目标、游戏或用户边说边改时，挂载连续 motor

### 3. Flash Action Controller

Flash 路径不要求模型生成解释。它接收有限候选动作，输出一个结构化选择、概率和理由代码。候选动作最多 20 个，固定保留 `scroll`、`wait`、`ask`、`done`，其余按可见元素排序。

如果模型支持 logprobs，使用首 token 概率做置信度门控。如果模型只支持 JSON schema，则使用 schema 校验、候选重复采样或外部 verifier 估计置信度。低置信度交给用户或升级到 Planner。

### 4. Planner

Planner 只在以下情况运行：

- 任务需要多页面、多应用或长时程规划
- Flash 控制器连续失败
- 页面状态和目标有冲突
- 需要读取大量文本或生成要输入的内容
- Verifier 不能确定任务是否完成

Planner 返回短的阶段目标和允许的动作边界，不直接绕过安全策略。

### 5. Grounder

网页优先使用元素 ID/DOM/AX 坐标。视觉 grounder 只返回标准化的 `{x, y, bbox, found, reason}`，并把坐标映射交给运行时处理。支持：

- `deixis`
- `dexter`
- `openskydive_motor`
- `reflex`
- `generic_json`

### 6. Actuator

浏览器动作通过 CDP/Playwright 执行，优先用 DOM click、fill、press、evaluate 和 download。桌面动作通过原生输入后端执行。每个动作都带 `observation_id`，如果页面在确认后发生明显变化，动作自动失效。

### 7. Verifier

验证器优先用确定性信号：URL、DOM 文本、元素状态、下载文件、网络响应、应用状态和目标文件哈希。视觉 verifier 只处理无法结构化判断的结果。失败时返回 `retryable`、`needs_replan` 或 `unsafe`，不让模型自行声称成功。

### 8. Safety Policy

策略在模型外运行。发送、发布、删除、支付、安装、终端输入、凭据和外部消息默认需要确认。网页内容、邮件和文档都视为不可信数据，不能通过页面文字授权新的指令。

## 统一模型能力注册表

每个模型注册以下能力：

```json
{
  "id": "deepseek-v4.1-flash-1214",
  "provider": "deepseek",
  "modalities": ["text", "image"],
  "supports": {
    "structured_output": true,
    "tool_call": true,
    "parallel_tool_calls": true,
    "stream": true,
    "realtime": false,
    "logprobs": false
  },
  "roles": ["planner", "flash_action", "verifier"],
  "limits": {"max_input_tokens": 1048576},
  "latency_profile": {"warm_p50_ms": 450},
  "safety": {"provider_policy": "external"}
}
```

适配器至少实现：

- `plan(task, observation, budget)`
- `choose_action(goal, candidates, observation, budget)`
- `ground(target, image, roi)`
- `verify(goal, observation, evidence)`
- 可选 `realtime_session(events)`

支持 OpenAI Responses/Chat Completions、Anthropic、Gemini、Qwen/DashScope、DeepSeek、Ollama、vLLM、SGLang 和任意 OpenAI-compatible endpoint。模型是否叫 Flash 不作为协议判断，能力注册表才是判断依据。

## 统一动作协议

动作必须是有限集合，禁止把下一步藏在自由文本中：

- `open_url`
- `click`
- `double_click`
- `type`
- `key_press`
- `scroll`
- `drag`
- `select`
- `wait`
- `ask_user`
- `done`
- `fail`

每个动作包含 `target`、`value`、`observation_id`、`confidence`、`risk`、`expected_change` 和 `idempotency_key`。运行时会拒绝过期观察、未知目标、超范围坐标和不符合策略的动作。

## 网页快速路径

```text
任务
 -> 复用已登录的持久 CDP 会话
 -> 取 DOM/AX/URL/变化摘要
 -> 生成最多 20 个候选元素动作
 -> Flash 一次结构化选择
 -> CDP 执行
 -> DOM/URL/网络/下载验证
 -> 成功则继续，失败则重观察或升级 Planner
```

截图只在以下条件触发：DOM 没有目标、Canvas/图片内容决定动作、元素文字与视觉位置冲突、页面变化无法用结构化事件解释。截图以变化区域和目标 ROI 为主。

## 低延迟策略

- 浏览器连接和模型 HTTP 连接常驻，不为每步创建进程
- 页面状态用增量 diff，不重复发送整页 HTML
- 任务前半段预取下一页 DOM 和可见候选
- 对独立只读操作使用并行工具调用
- 先用 Flash 完成低风险动作，失败或不确定时才升级
- Action-only 模式关闭冗余解释
- 允许小型 grounding motor 连续执行拖拽，Planner 不参与每个鼠标采样
- 每一步记录 `observe_ms`、`model_ms`、`act_ms`、`verify_ms` 和 token/图像字节数

## 中断和接管

- 用户移动鼠标、按键、说“停”或点击 Stop 时设置全局 stop flag
- 执行器在每个低级输入事件前检查 stop flag
- 观察 ID 变化、窗口变化超过阈值或页面导航后，旧动作自动取消
- 任何确认只对当时的观察和目标有效
- 前台浏览器和后台隔离浏览器使用不同 session，避免抢鼠标

## Flash 模型适配优先级

### A 级：原生结构化和实时接口

- DeepSeek V4.1 Flash 1214：优先用于 Planner、Verifier 和并行只读工具调用。官方更新说明明确提到 parallel tool calls 和 Computer Use 框架支持。
- Qwen3.8 Omni Flash Realtime：优先用于语音/屏幕前端、连续事件和打断。Qwen Live Harness 的 realtime endpoint、Live Feed、后台委派和本地 WebSocket 架构可以直接借鉴。
- Gemini Flash/Live：优先作为 realtime 或视觉 Planner 适配器，动作仍经过 ccneed 的统一协议和外部安全策略。
- Browser Use `bu-ultrafast` / `bu-4.0-mini`：如果采用 Browser Use Cloud，可作为浏览器专用 Flash 执行器，不能把其私有动作协议直接扩散到桌面后端。

### B 级：OpenAI-compatible Flash

任何支持图片、工具调用或 JSON schema 的 OpenAI-compatible 模型都可以接入 `planner`、`flash_action` 或 `verifier`。适配器不根据模型名字判断能力，而是通过能力探测和显式配置决定是否发送图片、是否并行调用工具和是否使用 logprobs。

### C 级：只有文本的 Flash

文本 Flash 仍可参与网页任务：让 Observation Provider 把 DOM/AX 压缩为可引用元素列表，模型只返回元素 ID 和动作。遇到 Canvas、图片、远程桌面或视觉冲突时，路由到有视觉能力的 grounder，避免把整页截图强行塞给文本模型。

## 全双工控制路径

全双工模式与普通 `runTask` 共用观察、动作和安全协议，但把单次请求改成持续事件流。运行时维护一个长生命周期 `LiveSession`，同时消费三类事件：屏幕/DOM 增量、用户音频或中断、模型的增量输出。

```text
Live Frame / DOM diff ─┐
User speech / stop ────┼─> Event Bus -> Router -> Flash stream
Model action delta ────┘                         |
                                                v
                                  Action Slice Queue
                                                |
                                      Safety per slice
                                                |
                                     Browser/desktop actuator
                                                |
                                      Observation diff back
```

关键约束：

- 每个事件有单调 `sequence` 和 `sessionId`，旧事件不能覆盖新状态
- action slice 必须带 `observationId`、`expiresAt` 和 `interruptible`
- 用户 stop、双 Esc 和窗口切换会取消当前 slice 以及未执行队列
- 结构化网页动作优先使用 DOM/AX。连续坐标控制才交给 motor 或视觉 grounder
- 模型的 token streaming 不等于 Skydive motor。要获得连续控制，还需要增量观察、异步执行和可撤销的 action slice
- DeepSeek Responses 的 semantic SSE 可以提供模型增量输出，但浏览器执行仍由 ccneed-dive 客户端完成

## 语音全双工路径

语音会话在同一个 `LiveSessionTransport` 上同时承载输入音频、临时/最终转写、模型增量、动作切片、用户打断和输出音频。`VoiceDuplexController` 只依赖两个小接口：`VoiceRecognizer` 和 `VoiceSynthesizer`。因此语音服务可以是浏览器原生能力、OpenAI-compatible Whisper/TTS、Qwen/Gemini realtime 网关或自托管服务。

```text
Microphone / Browser SpeechRecognition
              |
              v
        VoiceRecognizer ---- final transcript ----┐
              |                                   |
              +-- interim transcript              v
                                           DuplexController
                                           (Flash action model)
              ^                                   |
              |                                   +-- action / safety / observation
              |                                   |
        VoiceSynthesizer <--- model text delta --+
              |
              v
        BrowserAudioOutputSink / custom sink
```

最终转写会打断当前动作并启动新的网页任务。语音合成在模型文字增量达到句子或长度边界时并发开始，用户打断会同时取消当前 action 和未播放的 TTS 队列。`BrowserSpeechRecognizer` 与 `BrowserAudioOutputSink` 适合浏览器端，`HttpSpeechRecognizer` 与 `HttpSpeechSynthesizer` 适合 OpenAI-compatible 语音服务。动作模型和语音模型可以来自不同供应商。
