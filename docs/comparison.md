# Landscape Comparison & Honest Trade-offs

> Why build `ard-zcode-orchestrator` instead of using an existing coding GUI, workflow platform, or agent CLI?  
> This page compares the stack objectively against mainstream open-source alternatives across four practical criteria — and calls out where this project is **not** the right fit.

## The Four Criteria

Many teams and solo developers want all four of the following in one open-source coding stack:

1. **Automated Cross-Model Verification (Anti-Hallucination)** — automatically orchestrate distinct models/CLIs to generate, critique, and verify each other's work rather than relying on one model checking its own output.
2. **Visual Node-Level Execution Trace (Fast Root-Cause Debugging)** — inspect every workflow step, actor, tool call, and failure in a visual UI (`hmcode` desktop) instead of digging through opaque terminal logs.
3. **Permissively Open-Source & Hackable** — Apache-2.0 / MIT codebase you can fork, add local control sockets to, and tailor without SaaS lock-in.
4. **Pluggable Local & Free CLI Backends** — natively drive regional/free headless CLIs (such as Huawei DevEco Code, Tencent WorkBuddy, OpenRouter `:free`, SubQ) as workflow nodes rather than requiring paid HTTP API keys for every lane.

---

## Comparison Matrix

| Category | Representative Open-Source Projects | Cross-Model Anti-Hallucination | Visual Node Trace (Root Cause) | Permissive & Hackable | Pluggable Local/Free CLIs | Primary Focus & Gap |
|---|---|:-:|:-:|:-:|:-:|---|
| **This Stack** | **`ard-zcode-orchestrator` (ARD + DWF + ZCode fork)** | ✅ (`.dwf.ts` template + heterogeneous routing) | ⚠️ (requires separate ZCode/`hmcode` fork; UI not bundled here) | ✅ (Apache-2.0) | ✅ (DevEco / WorkBuddy / hmcode; bring your own CLI logins) | Bridges visual coding workflows + multi-CLI free-pool routing; higher initial setup & high tail latency on free lanes. |
| **Multi-Agent Coding GUIs / Kanbans** | `vibe-kanban`, `claude-squad`, `crystal` | ❌ (out of box; possible via custom scripts) | ⚠️ (kanban / terminal panes, not a node execution graph) | ✅ | ⚠️ (major CLIs; custom free CLIs need manual adapters) | Built for running many terminal sessions in parallel, not structured cross-model verification graphs. |
| **General Visual Workflow Platforms** | `n8n`, `Dify`, `LangGraph`, `Mastra` | ✅ (can wire critique graphs) | ✅ (visual graph / studio) | ⚠️ (heavier platforms or mixed licenses) | ❌ (HTTP API-first; shell nodes are awkward for long interactive coding CLIs) | Built for general API/RAG pipelines, not local Git repos, diffs, or interactive coding CLIs. |
| **Open-Source Coding Agents** | `opencode`, `OpenHands`, `Cline`, `Goose`, `Roo-Code` | ⚠️ (mostly single-agent/role modes; extensible via MCP) | ❌ (linear chat / terminal stream) | ✅ | ❌ (calls LLM APIs directly; doesn't orchestrate external CLIs as sub-nodes) | Strong single-agent executors, not multi-CLI workflow orchestrators with visual execution graphs. |
| **LLM Observability Platforms** | `Langfuse`, `Arize Phoenix` | ❌ | ✅ (OTel trace trees & evals) | ⚠️ | ❌ (monitoring only) | Excellent tracing & telemetry, but does not execute or orchestrate coding workflows. |

---

## Why Does This Gap Exist?

Three structural splits keep these four capabilities apart in the open-source ecosystem:

1. **API-First vs. Local-CLI-First**: Most Western open-source maintainers pay for Anthropic / OpenAI / OpenRouter HTTP APIs directly — switching models is a single string change, so there is little incentive to build headless wrappers, seed pools, and credit guardrails for regional free CLIs like DevEco Code or WorkBuddy.
2. **Workflow Builders vs. Coding GUIs**: Visual workflow tools (`Dify`, `n8n`, `LangGraph`) assume stateless HTTP nodes; coding GUIs (`vibe-kanban`, `claude-squad`) assume long-lived terminal panes. Almost nobody combines a **code-defined workflow DAG (`.dwf.ts`)** with a **desktop coding agent UI (`hmcode`)**.
3. **Commercialization Gravity**: Teams that polish visual multi-model coding orchestration with good debugging UX usually keep it closed-source or tie it to a paid cloud subscription.

---

## Honest Pros & Cons of `ard-zcode-orchestrator`

### Where This Stack Wins
- **Near-`$0` daily throughput**: Zero-probe L0→L3 routing squeezes daily-free pools (`DevEco`, `WorkBuddy`, OpenRouter `:free`, SubQ) before touching paid or flagship quotas.
- **Lower hallucination via heterogeneous workflows**: `.dwf.ts` lets one model implement while an independent model/CLI reviews or verifies, with deterministic code controlling retries, fan-out, and aggregation.
- **Visual debugging + headless durability**: Inspect workflows visually in `hmcode` when debugging root causes, or run them app-free via `dwf_lite.mjs` with JSONL crash-resume (`--resume --retry-failed`).
- **24/7 lock-screen safe**: No browser automation or accessibility scraping; survives sleep and locked screens.

### Where This Stack Is *Not* Ideal (Honest Trade-offs)
- **Not a turnkey binary**: This repository ships the **control plane, router, CLI adapters, `.dwf.ts` examples, and fork guide** — it does *not* bundle the `hmcode` Electron desktop app or prebuilt `@zcode/dynamic-workflow` packages (you build those from upstream ZCode following `docs/zcode-fork-guide.md`).
- **High tail latency & occasional double-lane failures**: `$0` free pools trade speed and reliability for cost. Heavy multi-file audits/edits routinely take **5–15 minutes**, hit rate limits/timeouts that trigger failover, and can still fail on transient `session_error`s. Great for async batch work; bad for 5-second interactive tasks.
- **Higher setup cost**: Requires Node ≥ 22, replacing placeholder `$HOME` paths in `backends.json`, and local login/setup of at least one CLI backend (`hmcode`, `deveco`, or `workbuddy`). If you just pay for one flagship API key and run a single CLI, this is overkill.
- **Orchestration tax on tiny tasks**: Dispatching a 5-second `grep` or trivial one-line edit through a remote CLI adds latency. Keep fast deterministic scripts local; reserve ARD/DWF for heavy multi-file reads, audits, or long edits.
- **Platform bias**: `local-ctl` and several helper paths are battle-tested on macOS first (Linux works for CLI lanes; Windows desktop UI is untested).
- **External CLI fragility**: Free vendor CLIs occasionally change flags, rate limits, or session locking behavior — which is why ARD maintains circuit breakers, retry guards, and a 20-case deterministic replay suite.

---

## When to Use Something Else (or Combine)

- **Just want one great open-source coding CLI?** Use `opencode`, `cline`, or `goose` directly.
- **Want multi-worktree parallel terminals with zero workflow code?** Use `vibe-kanban` or `claude-squad`.
- **Want to make each *individual* coding turn sharper inside ARD/DWF?** Pair with surgical code-intelligence tools like `ast-grep` (AST structural search/rewrite) or `serena` (LSP symbol-level navigation) rather than stacking another orchestration wrapper on top.
