# Skydive 之后的项目地图

检索时间：2026-12-26。项目状态和星标变化很快，下面把同一生态中的不同层次分开，避免把一个应用外壳误认为一个新模型。

## 1. 直接相关的运行时和外壳

| 项目 | 类型 | 主要做法 | 对 ccneed 的启发 |
|---|---|---|---|
| localdive | 本地跨平台外壳 | Deixis 负责定位，决策模型一轮前向从候选动作中选一个，语言模型只在需要文字时运行，支持 MCP/Hermes | 视觉定位、决策、语言和安全拆成可替换角色 |
| MiniSkydive | 全双工外壳/MCP | 连续音视频、快速 System 1 与慢 System 2、滚动上下文和按需召回 | 说话期间预处理，打断时取消动作，长任务不把全部历史塞给模型 |
| DeskDive | 原生 Rust 运行时/MCP | 常驻 daemon、原生截图与输入、5 角色路由、物理输入立即接管、外部确认 | 把屏幕、执行、确认和模型路由解耦，低延迟由运行时保证 |
| iCode Dive | 语音优先外壳 | MiniMax/DeepSeek 等规划器，可选 Qwen-Omni-Realtime/Gemini Live，带确认卡和 coding agent handoff | realtime 适合前端，复杂执行仍要结构化规划和确认 |
| Freefall | BYO 模型应用 | 语音和截图循环，可接 OpenAI、Anthropic、Gemini、OpenRouter 或本地模型 | 模型无关很重要，但截图循环本身不能达到 Skydive 的实时性 |
| Opensky | BYO 模型跨平台应用 | ChatGPT 登录、API key 或 Ollama | 适合快速可用，速度主要受后端模型决定 |
| SGLive | 服务端级联 | Qwen ASR + Qwen 路由器 + DeepSeek Flash/Claude 执行器 | 把语音、路由和视觉执行器分开，在服务端换模型 |
| Doppio | 双系统 Mac 外壳 | 高帧率捕获，快决策模型与慢推理模型分工 | 快路径和慢路径可以并行，不要让每步都等强模型 |
| Qwen-Live-Harness | 官方实时外壳 | Qwen Omni Flash Realtime，后台触发、记忆和 coding agent 委派 | Flash realtime 可以做前端控制面，但仍需要外部策略层 |
| Linger-Skydive | Mac 外壳 | Accessibility 单次读取、4K ROI 两阶段裁剪、Guide/Background/Dry-run | ROI 裁剪和 AX 优先适合网页之外的高分辨率界面 |
| Oxidive | Rust Mac 外壳 | Gemini Live、Claude Code、Codex、Accessibility、Background、MCP | 原生执行和后台窗口可作为 ccneed 的桌面后端 |
| Dive Makeup | Go 跨平台外壳 | BYO 模型、视觉桌面 tutor 和标注 | 外壳与模型分离，适合做统一协议兼容层 |
| Osmodive | BYO 模型外壳 | Claude、ChatGPT、Ollama、LM Studio 和自定义 API | 兼容多模型比绑定单一厂商更有生命力 |
| OpenPeeP | 语音外壳 | Claude/Qwen 规划器 + Dexter-1 定位 | 强规划器与小动作模型组合是实用路线 |
| Parachute | 浏览器 CLI | 直接面向 Chrome 的快速 CLI | ccneed 应把浏览器作为一等公民，而不是桌面截图的一个应用 |
| NanoSkydive | 参考循环 | 约 900 行 Python，驱动桌面、浏览器或 MuJoCo | 可作为最小协议参考，不适合作为生产安全边界 |

## 2. 实时或快速动作模型

| 模型 | 角色 | 公开信号 |
|---|---|---|
| OpenSkydive-9B v0.2 | 连续视觉动作 motor | 约 7.7–9 Hz 读取视频，输出 30 Hz 鼠标/键盘片段，配异步规划器 |
| Dexter-1 0.8B | 鼠标 servo | 约 39.6 ms 一次前向，不生成文字，适合点击和拖动，需外部规划器 |
| Open-Skydive-Reflex-4B v5 | 视觉 reflex/grounder | 双分辨率和两阶段 zoom，适合高分辨率定位，仍需外部规划器 |
| Deixis 0.8B/4B | 截图 grounding | 输出单个点击、框、拖动和目标不存在拒绝，适合决策循环后备 |
| OpenDive Kinglet-2B + Earlybird-29M | Accessibility 动作分类 + 预测语音 | 用无障碍树文本选动作，不依赖视觉，不能看 Canvas 或游戏 |
| Swooplet-Omni-2B | 小型音视频动作模型 | 本地离线，UI 列表比原始截图快，适合短命令 |
| Valen-Decision-1.5 | 候选动作分类与框定位 | Qwen 3.5 系列，多尺寸，单次前向决策 |
| LFM3-VL-2B-ComputerUse | 小型 VLM | 原生工具调用和 GGUF，适合本地单步动作 |
| SkyDuplex | 全双工 4B | 连续视觉流、控制 token、KV 压缩，仍属于早期模型 |
| MOSS-VL-Realtime | 全双工视频语言模型 | 适合作为连续感知层，不等于已经训练好的 GUI motor |
| AmphionLive | 全双工语音/工具调用 | 适合作为语音前端，不是屏幕像素动作模型 |
| OpenCUA 7B/32B/72B | 通用 GUI 模型 | 更偏长任务和高能力，延迟成本高于 Flash 路径 |
| NorthCUA | Qwen 3.5 GUI 家族 | 0–1000 归一化坐标，适合统一 grounding 接口 |
| Holo-3.1 | 小型 grounding 基座 | 被 Dexter-1 等动作模型使用 |
| OmniParser v2 | 屏幕解析器 | 识别可交互图标和区域，作为截图预处理，不负责完整规划 |
| Game2Player 4B/9B | 实时网页游戏动作模型 | 适合连续动态网页，不能直接当通用办公规划器 |

## 3. 闭源 Skydive 客户端和桥接器

colonelpanic8/freefall、opendyv、Joyride、Pocketdive、SkyBridge、MARYCOMPLEX OpenDive 等主要是把官方 Skydive 后端带到其他平台，或把官方客户端接到自定义服务器。它们对协议、WebRTC、标注和跨平台输入有参考价值，但不提供可替换的开放动作模型。

## 4. 浏览器专用路线

- Browser Use 1.0：让模型在持久 REPL 中直接写 Python/CDP，官方称相同模型上可比旧版高 33 个百分点、便宜 2.7–5.2 倍、快 2–3 倍。默认 BU 4.0，简单任务可用 `bu-4.0-mini`，难任务可用 `bu-4.0-pro`，另有 `bu-ultrafast`。
- Stagehand：把自然语言能力和可测试的浏览器动作混合，适合开发者把 `act/extract/observe` 与确定性代码组合。
- Skyvern：浏览器工作流和视觉自动化，适合需要登录、表单、验证码处理和可观察运行的服务端场景。
- BrowserGym/WebArena/WebVoyager：更偏训练和评测环境，用于验证真实网站、多步任务和长时程行为。
- Cua/Computer Use Driver：提供隔离桌面、驱动和评测基础设施，适合让 coding agent 在后台操作而不抢前台鼠标。

## 5. 共同规律

1. 速度瓶颈通常不是鼠标 API，而是“截屏、上传、等待模型、生成自由文本、再执行”的闭环。
2. 最快的路线都把动作输出从自然语言改成结构化 token、候选分类或短动作片段。
3. 网页能提供 DOM、Accessibility tree、元素矩形和 URL 时，视觉应该退居后备。
4. 强模型负责目标分解和难例，Flash 或小模型负责候选选择、定位、滚动、等待和验证。
5. 持久浏览器会话、连接复用、增量观察、ROI 裁剪、动作批处理和并行工具调用比单纯换模型更容易降低端到端延迟。
6. 中断、人工接管、危险动作确认和屏幕文本不可信检查都放在模型外部。
7. 只报一个“毫秒数”会误导。必须拆成 Hear、Plan、See、Aim、Act、Verify，并报告端到端 p50/p95。
8. 多数“Skydive alternative”没有自己的动作权重，实际效果取决于接入的模型。真正连续视觉动作模型目前是少数。

## 6. 2026-12-26 生态快照

已把公开生态 JSON 保存到 `data/openskydive-ecosystem-2026-12-21.json`。抓取结果的 `updated` 字段为 2026-12-26，共 152 个条目：13 个 live models、11 个 research models、16 个 GUI models、34 个 runtimes、49 个 shells、12 个 closed clients、10 个 body tools、6 个 benchmarks 和 1 个 framework。

目录中还包括这些值得跟进的条目：

- 实时模型：Skysurf 4B、SkyDuplex、Dexter-CN-M2、Dexterity WebGPU、Gemma-4-E2B-Skyfall、Flow-Matching CUA v7、Skydive-Neo
- 研究模型：VegaML/Vegaflow、SkyWiggle、Liquid LFM3-DFlash2、DSpark Drafters、Skydive Duo/DuoCodec、Valen-CUA-Preview、CueReflex-E4B
- GUI 模型：Echo Vision 1、DeskForge-Qwen3.5-4B、DeskForge-Gemma4-E4B、Lumi-VL-8B-CUA、Cua-S1-4B、ComputerUse-Qwen3.5-9B、Fara1.5-27B
- 运行时：Memory for Skydive、FlashCUA & RIL、TipTour、Jiwa、dsh-cua-turbo、Droid、OpenClicky、Mikuda、Kalino、Agent-S、UFO3、AnyDive、Open Voice Cursor、TerpPilot、AirCue、Dardo、SkydiveLight
- 外壳：Skydrift、BlueSki、DeepFall、OpenSkyDiver、FluidCursor、Mindsurf、Nanodive、Skytaps、DSDiveX、Deepdive、Actilo、Basejump、CloudGlide、AutoBot、SpaceJump、Jarvis OS Agent、Fast urPal、ArsiDesk、BlinkDive、Skyglide
- 评测与基础设施：Realtime-Bench 1.5、Skydive Game Bench、Cua、Game2Player & PlayerBench

目录不是质量认证。很多条目是 BYO 模型的薄外壳，速度和准确率来自所接模型。ccneed 选型时应优先看是否有可复现的端到端结果、动作协议、失败日志和安全边界。
