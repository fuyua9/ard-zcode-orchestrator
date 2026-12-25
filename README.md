# ard-zcode-orchestrator

**Antigravity + ARD** turn a pile of free and low-cost LLM CLIs into one self-regulating agent fleet.

ARD (Antigravity Remote Dispatch) is a zero-probe, quota-aware router sitting between an
Antigravity coordinator and four heterogeneous inference engines. It dispatches every unit of
work to whichever lane still has budget, circuit-breaks the ones that don't, and if all external
lanes are saturated it hands the loop back to Antigravity's own sub-agents — never stalling.

You get a **`$0` / low-cost multi-provider fleet** that keeps running 24/7 headless, survives a
locked screen, and degrades gracefully to a built-in fallback instead of burning your weekly quota.

[中文说明 → `README.zh-CN.md`](./README.zh-CN.md) · [Comparison → `docs/comparison.md`](./docs/comparison.md) · [Fork guide → `docs/zcode-fork-guide.md`](./docs/zcode-fork-guide.md) · [Routing → `docs/ard-load-balancing.md`](./docs/ard-load-balancing.md) · [DWF → `docs/why-dynamic-workflow.md`](./docs/why-dynamic-workflow.md) · [Headless CLIs → `docs/headless-deveco-workbuddy.md`](./docs/headless-deveco-workbuddy.md)

![license](https://img.shields.io/badge/license-Apache--2.0-blue)
![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)
![cost](https://img.shields.io/badge/inference-%240%20first-success)
![headless](https://img.shields.io/badge/headless-24%2F7%20lock--screen%20safe-informational)

---

## Architecture

```mermaid
flowchart LR
    C["Antigravity Coordinator<br/>(Gemini main session)"]
    C --> R["ARD Zero-Probe SWRR Router<br/>L0→L3 quota expiry · capacity-weighted · least-inflight"]

    R --> Z["ZCode/hmcode local-ctl<br/>Unix socket · OpenRouter :free / SubQ"]
    R --> D["Huawei DevEco Code<br/>--fork seed pool · DeepSeek-V4.1-Flash"]
    R --> W["Tencent WorkBuddy<br/>hy4.1-flash / hy4flash-free"]
    R --> L["dwf_lite standalone runner<br/>.dwf.ts code-as-orchestration"]

    R -. all lanes full .-> F["Built-in Self-Regulation Fallback<br/>invoke_subagent (flash_lite/flash)<br/>+ run_workflow · auto-return at earliestFreeReset"]
```

Four independent engines, one router. Each backend is a **pure headless controller** — no AX, no
browser, no desktop UI, no cloud relay. Sessions survive sleep and lock.

| Lane | Engine | Free tier | Control plane |
|------|--------|-----------|---------------|
| `hmcode` | ZCode fork, local variant | OpenRouter `:free` models, SubQ `subq-savant-1.4-free` | Unix socket `local-ctl.sock` |
| `deveco` | Huawei DevEco Code | `deveco/DeepSeek-V4.1-Flash-1017` (0 cost, 50 RPM) | CLI `--fork` seed pool |
| `workbuddy` | Tencent WorkBuddy / CodeBuddy | `hy4.1-flash`, `hy4flash-free` (0 credits) | CLI `-p --output-format json` |
| `dwf` | standalone DWF runtime | reuses the free lanes above | `dwf_lite.mjs` + CLI backends |

## Highlights

| Feature | What it buys you |
|---|---|
| **Zero-Probe SWRR** | Router never spends an LLM call to check quota. Priority tiers (`L0` expiring → `L1` 5h rolling → `L2` daily-free → `L3` high-capacity) + capacity-weighted smooth weighted round-robin + least-inflight backpressure. |
| **Headless 24/7 lock-screen safe** | Every lane drives a local socket or a CLI child process. No screen scrape, no browser automation; Mac locked for a day still dispatches. |
| **Code-as-orchestration DWF** | `.dwf.ts` workflows run `Promise.all` fan-out, staged pipelines and structured aggregation in real code — no parent-turn token amplification. `dwf_lite` runs them app-free with a JSONL journal and crash resume. |
| **20-case ground-truth replay** | Every routing decision is pinned by a deterministic fixture (`references/ard_gt_replay.json`), replayed with zero tokens / zero network inside `self-test`. |
| **Strict credit & secret guardrails** | Flagship paid models are hard-blocked (`exit 2`) unless `--allow-credits`; secrets are never read or logged; `scripts/sanitize_check.py` gates every push for leaks. |

## How It Compares (Pros & Trade-offs)

Most open-source AI coding tools excel at one piece of the puzzle — parallel terminal sessions, general API workflows, or single-agent execution — but leave a gap when you want **all four** together: automated cross-model verification (anti-hallucination), visual node-level trace debugging (`hmcode`), permissive open-source hackability, and pluggable free local CLIs (`DevEco`, `WorkBuddy`, etc.).

| Category | Examples | Cross-Model Anti-Hallucination | Visual Node Trace | Open & Hackable | Pluggable Local/Free CLIs |
|---|---|:-:|:-:|:-:|:-:|
| **This Stack** | **`ard-zcode-orchestrator` (`hmcode` + DWF + ARD)** | ✅ | ✅ | ✅ (Apache-2.0) | ✅ |
| **Coding Kanbans / GUIs** | `vibe-kanban`, `claude-squad`, `crystal` | ❌ | ⚠️ (panes/board) | ✅ | ⚠️ (manual adapters) |
| **Visual Workflow Platforms** | `n8n`, `Dify`, `LangGraph`, `Mastra` | ✅ | ✅ | ⚠️ | ❌ (API-first) |
| **Open Coding Agents** | `opencode`, `OpenHands`, `Cline`, `Goose`, `Roo-Code` | ⚠️ | ❌ (chat/CLI) | ✅ | ❌ (direct LLM API) |
| **LLM Observability** | `Langfuse`, `Arize Phoenix` | ❌ | ✅ | ⚠️ | ❌ (monitoring only) |

**Honest trade-offs**:
- **Use this stack** when you want `$0`/low-cost multi-CLI throughput, heterogeneous cross-checking to cut hallucinations, and visual root-cause inspection in `hmcode` (or crash-resumable headless `.dwf.ts` runs).
- **Skip this stack** if you only use one paid API key with a single CLI (just use `opencode`/`cline`/`goose` directly), or for tiny 5-second local lookups where orchestration latency outweighs the benefit.

Full breakdown → [`docs/comparison.md`](./docs/comparison.md).

## Quick Start

```bash
git clone https://github.com/fuyua9/ard-zcode-orchestrator.git
cd ard-zcode-orchestrator

cp config/backends.example.json skills/antigravity-remote-dispatch/backends.json   # tune your lanes
node --version                                                                     # require Node >= 22

DISP=$PWD/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
node "$DISP" status --brief          # 0-token: current lane pools, in-flight, next order
node "$DISP" plan --tier light       # 0-token: dry-run which backend would serve this request
node "$DISP" self-test               # 20-case GT replay + red-team self-check
```

Each backend controller is callable directly, e.g.:

```bash
DV=$PWD/skills/antigravity-command-deveco/scripts/deveco_ctl.mjs
node "$DV" run --mode readonly --cwd /path/to/example-app --prompt-file task.txt --out out.md
```

See each `docs/*` guide for the full command surface.

## Repository Structure

```text
ard-zcode-orchestrator/
├── README.md / README.zh-CN.md
├── docs/
│   ├── comparison.md                # landscape matrix vs vibe-kanban/opencode/LangGraph/Dify + honest trade-offs
│   ├── zcode-fork-guide.md          # fork ZCode → headless hmcode (local-ctl, SQLite, SSOT)
│   ├── ard-load-balancing.md        # zero-probe tiers, SWRR, circuit breakers, fallback, GT replay
│   ├── why-dynamic-workflow.md      # why .dwf.ts beats static prompt chaining
│   └── headless-deveco-workbuddy.md # DevEco + WorkBuddy controllers & credit guardrails
├── config/
│   └── backends.example.json        # SSOT template: lanes, modelPolicy, plan bindings
└── skills/
    ├── antigravity-remote-dispatch/     # the router (dispatch_ctl.mjs + planner/capacity/ssot)
    ├── antigravity-command-hmcode/      # ZCode fork controller (local-ctl)
    ├── antigravity-command-deveco/      # Huawei DevEco controller (seed pool)
    ├── antigravity-command-workbuddy/   # Tencent WorkBuddy controller (credit guardrail)
    └── antigravity-workflow-lite/       # app-free DWF runner (dwf_lite.mjs)
```

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
