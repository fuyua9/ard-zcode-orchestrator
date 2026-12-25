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

## How It Compares (Honest Matrix & Trade-offs)

Most open-source AI coding tools excel at one piece of the puzzle — parallel terminal panes, general API workflows, or single-agent execution. This repo targets the intersection of **four** needs: automated cross-model verification, visual node-level trace debugging (when paired with a ZCode/`hmcode` fork), permissive open-source hackability, and pluggable free local CLIs (`DevEco`, `WorkBuddy`).

| Category | Examples | Cross-Model Anti-Hallucination | Visual Node Trace | Open & Hackable | Pluggable Local/Free CLIs |
|---|---|:-:|:-:|:-:|:-:|
| **This Stack** | **`ard-zcode-orchestrator` (ARD + DWF + ZCode fork)** | ✅ (`.dwf.ts` template + heterogeneous routing) | ⚠️ (requires separate ZCode/`hmcode` fork; UI not bundled here) | ✅ (Apache-2.0) | ✅ (DevEco / WorkBuddy / hmcode; bring your own CLI logins) |
| **Coding Kanbans / GUIs** | `vibe-kanban`, `claude-squad`, `crystal` | ❌ (out of box; possible via custom scripts) | ⚠️ (panes/kanban, not a DAG trace) | ✅ | ⚠️ (major CLIs; custom free CLIs need adapters) |
| **Visual Workflow Platforms** | `n8n`, `Dify`, `LangGraph`, `Mastra` | ✅ | ✅ | ⚠️ (heavier or mixed licenses) | ❌ (API-first; shell/CLI wrapping is awkward for long coding sessions) |
| **Open Coding Agents** | `opencode`, `OpenHands`, `Cline`, `Goose`, `Roo-Code` | ⚠️ (single-session / role modes; extensible via MCP) | ❌ (chat/CLI stream) | ✅ | ❌ (calls LLM APIs directly) |
| **LLM Observability** | `Langfuse`, `Arize Phoenix` | ❌ | ✅ | ⚠️ | ❌ (telemetry only) |

### What's Included vs. Prerequisites (No Surprises)
- **Included in this repo**: ARD zero-probe router (`dispatch_ctl.mjs`), headless CLI controllers (`deveco`, `workbuddy`, `hmcode`), `dwf_lite` runner scripts + examples (including [`adversarial_review.dwf.ts`](./skills/antigravity-workflow-lite/examples/adversarial_review.dwf.ts)), 20-case GT replay fixtures, `sanitize_check.py`, and architecture/fork guides.
- **Not included (bring your own)**:
  - The **`hmcode` Electron desktop UI / ZCode source** — this repo ships the fork guide (`docs/zcode-fork-guide.md`) and control scripts, not the desktop app binary.
  - The prebuilt **`@zcode/dynamic-workflow` & `@zcode/dynamic-workflow-runtime`** packages — `dwf_lite` imports them from `ZCODE_DWF_ROOT` (defaults to `$HOME/code/hmcode/apps/zcode-cli/packages`).
  - Vendor CLI binaries & OAuth logins (`deveco`, `workbuddy`) and any private multi-machine SSH fleet.

### Real-World Caveats (The True Cost of `$0`)
- **High tail latency**: Free pools are cheap, not fast. Complex multi-file audits or edits routinely take **5–15 minutes** and may trigger timeouts or failovers between lanes.
- **Occasional double-lane failures**: Upstream rate limits, transient `session_error`s, or CLI flag changes can still fail a run even with failover.
- **Right fit vs. wrong fit**: Use this for **async/background batch work, repo audits, and overnight runs**; skip it for 5-second local lookups or if you already pay for one flagship API key and prefer a single clean CLI (`opencode`, `cline`, `goose`).

Full breakdown → [`docs/comparison.md`](./docs/comparison.md).

## Quick Start

```bash
git clone https://github.com/fuyua9/ard-zcode-orchestrator.git
cd ard-zcode-orchestrator

# Copy template and replace placeholder $HOME paths with your actual local paths
cp config/backends.example.json skills/antigravity-remote-dispatch/backends.json
node --version                                                                     # require Node >= 22

DISP=$PWD/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
node "$DISP" status --brief          # 0-token: current lane pools, in-flight, next order
node "$DISP" plan --tier light       # 0-token: dry-run which backend would serve this request
```

> **Note on `self-test`**: `node "$DISP" self-test` includes 34 checks — the pure routing logic and 19/20 GT fixtures run offline, while environment-specific checks (local `hmcode` desktop config, vendor CLI self-tests, optional remote SSH overflow) require those local backends to be installed and configured first.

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
