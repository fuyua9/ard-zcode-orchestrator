# ard-zcode-orchestrator

**Antigravity + ARD** 把一堆免费 / 低成本的 LLM CLI 编排成一支会自我调节的智能体舰队。

ARD（Antigravity Remote Dispatch）是夹在 Antigravity 协调器和四路异构推理引擎之间的一台
**零主动探针、按额度感知** 的路由器。它把每一份工作派给还有预算的那条轮道，把撞墙的轮道
熔断下线；一旦所有外部轮道都满载，它会把控制权交回 Antigravity 自己的子代理 —— 永不空转 stall。

最终得到的是：一条 **`$0` / 低成本的多提供商舰队**，7×24 无头运行、锁屏不掉线，
外部全满时平滑降级到内置兜底，而不是一把火烧掉你的周包额度。

[English → `README.md`](./README.md) · [方案对比 → `docs/comparison.md`](./docs/comparison.md) · [Fork 指南 → `docs/zcode-fork-guide.md`](./docs/zcode-fork-guide.md) · [路由策略 → `docs/ard-load-balancing.md`](./docs/ard-load-balancing.md) · [DWF → `docs/why-dynamic-workflow.md`](./docs/why-dynamic-workflow.md) · [无头 CLI → `docs/headless-deveco-workbuddy.md`](./docs/headless-deveco-workbuddy.md)

![license](https://img.shields.io/badge/license-Apache--2.0-blue)
![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)
![cost](https://img.shields.io/badge/inference-%240%20first-success)
![headless](https://img.shields.io/badge/headless-24%2F7%20lock--screen%20safe-informational)

---

## 架构

```mermaid
flowchart LR
    C["Antigravity 协调器<br/>(Gemini 主会话)"]
    C --> R["ARD 零探针 SWRR 路由器<br/>L0→L3 额度过期 · 容量加权 · 最少在途"]

    R --> Z["ZCode/hmcode local-ctl<br/>Unix socket · OpenRouter :free / SubQ"]
    R --> D["华为 DevEco Code<br/>--fork 种子池 · DeepSeek-V4.1-Flash"]
    R --> W["腾讯 WorkBuddy<br/>hy4.1-flash / hy4flash-free"]
    R --> L["dwf_lite 独立运行器<br/>.dwf.ts 代码即编排"]

    R -. 所有轮道满载 .-> F["内置自我调节兜底<br/>invoke_subagent (flash_lite/flash)<br/>+ run_workflow · 到最早重置时间自动回归"]
```

四路互相独立的引擎，一台路由器。每个后端都是 **纯无头控制器** —— 不碰 AX、不开浏览器、
不依赖桌面 UI、不走云端 relay。会话扛得住休眠和锁屏。

| 轮道 | 引擎 | 免费额度 | 控制面 |
|------|------|----------|--------|
| `hmcode` | ZCode fork，本地变体 | OpenRouter `:free` 模型、SubQ `subq-savant-1.4-free` | Unix socket `local-ctl.sock` |
| `deveco` | 华为 DevEco Code | `deveco/DeepSeek-V4.1-Flash-1017`（0 费用，50 RPM） | CLI `--fork` 种子池 |
| `workbuddy` | 腾讯 WorkBuddy / CodeBuddy | `hy4.1-flash`、`hy4flash-free`（0 积分） | CLI `-p --output-format json` |
| `dwf` | 独立 DWF 运行时 | 复用上面几条免费轮道 | `dwf_lite.mjs` + CLI 后端 |

## 亮点

| 能力 | 你得到什么 |
|---|---|
| **零探针 SWRR** | 路由器绝不为「查额度」多花一次 LLM 调用。额度过期优先级分层（`L0` 日清高价值 → `L1` 5h 滚动临期 → `L2` 日清免费 → `L3` 周包/高容量免费）+ 容量加权平滑轮询（SWRR）+ 最少在途反压。 |
| **无头 24/7 锁屏可用** | 每条轮道驱动的都是本地 socket 或 CLI 子进程，不截图、不点浏览器；Mac 锁屏一整天照样派单。 |
| **代码即编排 DWF** | `.dwf.ts` 工作流用真代码跑 `Promise.all` 并发扇出、分阶段流水线、结构化聚合 —— 没有父轮 token 放大。`dwf_lite` 免安装、免 Electron 直接跑，带 JSONL 日志和崩溃续跑。 |
| **20 例 ground-truth 回放** | 每个路由决策都由一份确定性 fixture（`references/ard_gt_replay.json`）钉死，在 `self-test` 里零 token / 零网络机械回放。 |
| **严格积分与密钥护栏** | 高耗旗舰模型默认硬拦（`exit 2`），仅显式 `--allow-credits` 才放行；任何凭据从不读取或打印；`scripts/sanitize_check.py` 给每次推送做泄密门禁。 |

## 与主流开源方案对比（优势与诚实取舍）

市面上优秀的开源 AI Coding 工具往往只专精某一环（终端并行看板、通用 API 工作流、或单兵 Coding Agent），但在同时需要 **4 件事** 时存在明显空白：**自动多模型互审降幻觉** + **`hmcode` 节点级可视化定位根因** + **开源好魔改** + **无缝接入本地免费 CLI（华为 DevEco / 腾讯 WorkBuddy 等）**。

| 阵营 | 代表开源项目 | 自动多模型互审降幻觉 | 可视化节点查根因 | 开源好魔改 | 接本地任意免费 CLI |
|---|---|:-:|:-:|:-:|:-:|
| **本方案** | **`ard-zcode-orchestrator`（`hmcode` + DWF + ARD）** | ✅ | ✅ | ✅（Apache-2.0） | ✅ |
| **多 Agent 看板/桌面端** | `vibe-kanban`、`claude-squad`、`crystal` | ❌ | ⚠️（看板/终端分屏） | ✅ | ⚠️（需自写适配） |
| **通用可视化工作流平台** | `n8n`、`Dify`、`LangGraph`、`Mastra` | ✅ | ✅ | ⚠️ | ❌（API-first） |
| **开源 Coding Agent 本体** | `opencode`、`OpenHands`、`Cline`、`Goose`、`Roo-Code` | ⚠️ | ❌（对话/终端流） | ✅ | ❌（直调 LLM API） |
| **可观测平台** | `Langfuse`、`Arize Phoenix` | ❌ | ✅ | ⚠️ | ❌（仅监控不执行） |

**诚实优劣势说明**：
- **适合用本方案**：想把多路免费/低成本 CLI 池榨干、通过异构模型互审明显降低幻觉，并且需要像 `hmcode` 那样可视化定位每一步出错原因（或无头跑可断点续跑的 `.dwf.ts`）。
- **不适合用本方案**：只用一个付费主力 API + 单个 CLI（直接用 `opencode` / `cline` / `goose` 更省事）；或者 5 秒能搞定的本地小任务（直接本地跑确定性脚本更快，别付编排延迟税）。

详细横向对比与取舍分析见 → [`docs/comparison.md`](./docs/comparison.md)。

## 快速开始

```bash
git clone https://github.com/fuyua9/ard-zcode-orchestrator.git
cd ard-zcode-orchestrator

cp config/backends.example.json skills/antigravity-remote-dispatch/backends.json   # 按需调你的轮道
node --version                                                                     # 需要 Node >= 22

DISP=$PWD/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
node "$DISP" status --brief          # 0 token：当前池状态、在途数、下一单
node "$DISP" plan --tier light       # 0 token：干跑这一单会落到哪条轮道
node "$DISP" self-test               # 20 例 GT 回放 + 红队自检
```

每个后端控制器也能单独直接调，例如：

```bash
DV=$PWD/skills/antigravity-command-deveco/scripts/deveco_ctl.mjs
node "$DV" run --mode readonly --cwd /path/to/example-app --prompt-file task.txt --out out.md
```

完整命令面见各 `docs/*` 指南。

## 仓库结构

```text
ard-zcode-orchestrator/
├── README.md / README.zh-CN.md
├── docs/
│   ├── comparison.md                # 与主流开源方案（vibe-kanban/opencode/LangGraph/Dify等）4 维对比与诚实取舍
│   ├── zcode-fork-guide.md          # ZCode fork → 无头 hmcode（local-ctl、SQLite、SSOT）
│   ├── ard-load-balancing.md        # 零探针分层、SWRR、熔断、兜底、GT 回放
│   ├── why-dynamic-workflow.md      # 为什么 .dwf.ts 胜过静态 prompt 链
│   └── headless-deveco-workbuddy.md # DevEco + WorkBuddy 控制器与积分护栏
├── config/
│   └── backends.example.json        # SSOT 模板：轮道、modelPolicy、套餐绑定
└── skills/
    ├── antigravity-remote-dispatch/     # 路由器（dispatch_ctl.mjs + planner/capacity/ssot）
    ├── antigravity-command-hmcode/      # ZCode fork 控制器（local-ctl）
    ├── antigravity-command-deveco/      # 华为 DevEco 控制器（种子池）
    ├── antigravity-command-workbuddy/   # 腾讯 WorkBuddy 控制器（积分护栏）
    └── antigravity-workflow-lite/       # 免安装 DWF 运行器（dwf_lite.mjs）
```

## 许可证

Apache-2.0，见 [`LICENSE`](./LICENSE)。
