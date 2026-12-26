# ccneed-dive 落地计划

## P0：协议和适配器骨架（已完成）

目标：不接真实模型也能跑通记录、回放和策略测试。

- 固化 `Observation`、`Action`、`ActionResult`、`Verification`、`ModelCapabilities`
- 已加入 OpenAI Chat/Responses、Gemini、DeepSeek、Qwen/DashScope 和通用 OpenAI-compatible 适配器。Anthropic 原生消息格式保留为后续适配项，DeepSeek 的 Anthropic 兼容入口可先通过通用 HTTP 扩展接入
- 统一 JSON schema、超时、重试、流式事件和错误码
- 录制脱敏后的轨迹，支持 replay
- 先实现 dry-run 和 confirmation gate

验收：同一任务可以换模型而不改执行器和安全策略。

## P1：浏览器 Flash MVP（已完成基础闭环）

目标：以网页 DOM/AX 为主，实现快速、可验证的多步操作。

- 持久 Chromium/CDP session
- `observe` 返回 URL、DOM/AX、元素 ID、变化摘要和可选截图
- Flash action controller 一轮结构化选择
- CDP executor 和 DOM verifier
- Flash action controller 和安全门已接通。Planner 升级通道、桌面 grounder 仍在后续阶段
- 失败分类：元素不存在、页面变化、权限/登录、验证码、模型不确定、执行失败

推荐先接：DeepSeek V4.1 Flash、Qwen Flash 系列、Gemini Flash/Live、已有 ccneed 模型端点。先不要求所有模型支持原生 computer-use，只要能输出 schema 或 tool call 即可。

## P2：桌面后备和 MCP

- Accessibility/UIA/AX/AT-SPI 观察
- Deixis/Dexter/Reflex 的 grounder 适配
- `ccneed-dive mcp` 暴露 browser 和 desktop 工具
- 前台接管、后台窗口、Guide 模式、屏幕标注
- 复用现有 coding agent 的 MCP 配置

## P3：实时和 Flash 级联（事件流基础已完成）

- `src/live.ts` 已提供帧、音频、模型增量、action slice 和中断事件
- `src/duplex.ts` 已提供持续观察、模型 stream、可取消执行和安全事件映射
- 语音前端和 partial transcript 仍待接入具体 WebSocket/WebRTC provider
- 说话期间预处理观察和预取候选
- Gemini Live/Qwen Omni Realtime/其他 realtime endpoint 适配
- 快动作与慢规划共享事件上下文
- 打断、撤销、重定向和短期记忆

## P4：评测和优化

浏览器：BrowserGym、WebArena、Mind2Web/Online-Mind2Web、WebVoyager、自建真实网页流程。

桌面：OSWorld/OSWorld-Verified、ScreenSpot-Pro、ComponentBench、DeixisBench、Skydive-Arena 风格动态任务。

每个结果必须报告：任务成功率、误操作率、端到端 p50/p95、每步延迟分解、模型 token、截图字节、重试次数、验证器捕获的假成功、人工接管次数、危险动作拦截率和 prompt injection 逃逸率。

## 默认路由建议

- 简单网页点击、填写、滚动：Flash action controller
- 需要读取页面并总结：Flash planner + DOM extractor
- 多网站、多页面、多约束：强 planner + Flash executor
- Canvas、图片、远程桌面：小型 grounder 或视觉 Flash
- 拖拽和动态目标：motor/servo + 异步 planner
- 发送、支付、删除、发布：任意模型都必须经过外部确认和 verifier

## 暂不做

- 不把持续全屏视频作为所有网页任务的默认输入
- 不依赖模型自由文本解析动作
- 不让模型自己实现危险动作确认
- 不把单次截图命中率当成端到端成功率
- 不在碰碰容器下载权重、加载模型或运行推理

## Flash 适配的第一版配置

```toml
[models.deepseek_flash]
provider = "deepseek"
model = "deepseek-flash"
roles = ["planner", "flash_action", "verifier"]
structured_output = true
parallel_tool_calls = true

[models.qwen_omni_flash]
provider = "qwen"
model = "qwen3.8-omni-flash-realtime"
roles = ["realtime_frontend"]
realtime = true

[models.generic_flash]
provider = "openai_compatible"
roles = ["planner", "flash_action", "verifier"]
capability_probe = true

[routing]
fast_action = "flash_action"
long_horizon = "planner"
realtime = "realtime_frontend"
verification = "verifier"
```

上面的模型名只是默认别名，生产配置必须由服务端实际支持的 model ID 覆盖。适配器会先做能力探测，再决定使用 JSON schema、tool call、logprobs、图片输入或 realtime WebSocket。
