# ARD load balancing: zero-probe tiers, SWRR, circuit breakers, fallback

ARD's router answers one question on every dispatch: **which lane still has budget, ranked by
urgency and remaining capacity, without spending a probe to find out?** Everything below is
implemented across `skills/antigravity-remote-dispatch/scripts/` (`dispatch_planner.mjs`,
`dispatch_capacity.mjs`, `dispatch_ssot.mjs`, `dispatch_ctl.mjs`).

---

## 1. Zero-probe quota-expiry priority tiers

The router never calls an LLM to "check" a quota. Instead it derives lane availability from
**static tiering + observed outcomes**:

| Tier | Meaning | Example lanes |
|------|---------|---------------|
| **L0** | Daily-reset high-value, expires fastest — burn first | a same-day `Start Plan` window |
| **L1** | 5-hour rolling, approaching expiry | a token plan with a 5h window |
| **L2** | Daily-free pool (resets daily) | Huawei DevEco free tier, OpenRouter `:free`, WorkBuddy `hy4flash-free` |
| **L3** | Weekly / high-capacity free backstop | weekly GLM package, unlimited `subq-savant-1.4-free` |

Ordering rule: **expiring/high-value quota before durable/free quota**, and **free-before-paid**
within the same urgency. A `--tier light` request that only needs a cheap read lands on an L2
free lane; a `--tier core` edit may climb toward L3 only when L0–L2 are busy or cooled down.

---

## 2. Capacity-weighted SWRR + least-inflight backpressure

Within a tier, selection is **smooth weighted round-robin (SWRR)** weighted by *measured* capacity,
then filtered by **least-inflight** to avoid piling onto a busy lane:

- Weights come from the last ~30 minutes of real success/concurrency in the local DB, recomputed
  every **15 minutes** under a cross-process file lock, and refreshed immediately across a peak
  boundary (`dispatch_capacity.mjs`, cache `ard-capacity-profile.json` v4).
- **Least-inflight**: among candidate lanes with capacity, pick the one with the fewest in-flight
  requests (backpressure), so a fast lane isn't starved by a slow one.
- SWRR is *smooth* — a weight-8 lane doesn't dump 8 requests back-to-back; it interleaves so the
  load stays even across the pool.

This is why concurrency never spikes one lane while another idles: weights shape the *long-run*
ratio, least-inflight shapes the *next single* pick.

---

## 3. Passive circuit breakers (zero active probes)

A lane is paused/cooldowned by **observed failures only** — no synthetic health checks:

| Signal | Reaction |
|---|---|
| HTTP `401` auth required | fail over immediately; classify as channel/quota failure |
| HTTP `429` / RPM / overload | short cooldown, auto-resume on first success |
| HTTP `400` degraded model | model-level cascade cooldown, route to next model |
| quota exhausted (period code) | pause for a fixed window, re-check at reset |

- Cooldowns are **per-model** where it matters: one degraded model in a family doesn't sink the
  whole provider.
- A single **successful** call clears that model's cooldown.
- A single request **timeout does not pause the lane** — it fails only that call (otherwise one slow
  job would black-hole a healthy pool).
- All pause decisions are recorded top-of-memory (e.g. a 45-minute note on mild throttling) so the
  planner sees the same state the breaker just set.
- Regression-pinned by GT cases `gt_401_workbuddy_failover`, `gt_deveco_rate_exceeded_short_20s_pause`.

> **No active LLM probes, ever.** The router only reacts to outcomes of real work.

---

## 4. All-Lanes-Full Built-in Self-Regulation Fallback

The failure mode that stalls most orchestrators: every external lane is paused/cooled → the plan is
empty → nothing runs. ARD closes this with a **built-in Gemini self-regulation fallback**
(`buildGeminiSelfFallback` in `dispatch_ssot.mjs`):

When `buildDispatchPlan` returns `plan: []`, instead of throwing `NO_BACKEND_AVAILABLE` the planner
attaches a structured `geminiFallback`:

- `active: true`, `reason: "all_external_ard_lanes_paused_or_exhausted"`
- `recommendedSubagentModel`: `"flash_lite"` for `light` tier / readonly-inspect-none-text modes,
  otherwise `"flash"`.
- `escalationModel: "inherit"`.
- `earliestFreeResetMs` / `earliestFreeResetBjt` (`YYYY-MM-DD HH:MM:SS +08:00`) and
  `earliestResetTarget` (`deveco:<model>` / `workbuddy:<model>` / `hmcode:<pool>`).
- `strategy`: delegate leaf/scan/parallel work via `invoke_subagent(Model=flash_lite|flash)`, keep
  the main Gemini session for core synthesis, and **auto-return to ARD** once
  `earliestFreeResetBjt` arrives.

So the loop never stalls: it borrows Antigravity's cheap sub-agents for the leaf work, keeps the
core reasoning on the main model, and re-enters the ARD pool at the earliest free reset. This is
GT case `gt_all_lanes_full_returns_gemini_fallback_ladder`.

---

## 5. Mistake-book & ground-truth replay harness

Routing bugs are the most expensive kind — they're silent and only show up as burned quota. ARD
pins every real incident as a **deterministic replay fixture**:

- Fixture: `references/ard_gt_replay.json` — **20 cases** (`gt_*`), each a deterministic replay of a
  real production incident.
- Replayed by `scripts/dispatch_m33_gt.mjs` inside `node "$DISP" self-test` with **zero tokens,
  zero network, no live state**.
- The human-readable companion is `references/ard_mistake_book.md` (M01–M36), mapping each mistake
  to its invariant and the corresponding `gt_*` case.

The 20 cases cover, among others:

- `gt_401_workbuddy_failover` — auth failure must fail over, not abort.
- `gt_glm_orch_on_core_readonly_offpeak` — the GLM orchestrator toggle must never hijack readonly.
- `gt_glm_orch_on_weekday_peak_1500` — 2× peak must never burn GLM even with the toggle on.
- `gt_glm_orch_child_depth_1_no_recursion` — a child of the GLM orchestrator must not recurse into GLM.
- `gt_subq_before_weekly_glm` — free SubQ strictly before weekly GLM.
- `gt_hmcode_watch_grace_covers_glm_thinking_gap` — watch grace covers long thinking gaps.
- `gt_deveco_seed_pool_strict_same_cwd` — seed pool never mixes cwds.
- `gt_all_lanes_full_returns_gemini_fallback_ladder` — the all-full fallback ladder above.
- `gt_workbuddy_hy41_flash_free_and_paid_blocked` — free tier runs; flagship paid is `exit 2`.

```bash
DISP=$HOME/.agents/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
node "$DISP" self-test        # runs the 20-case GT replay + red-team checks, 0 token / 0 network
```

**Design principle:** every routing behavior must be expressible as a deterministic fixture. If a
decision can't be replayed from input → expected output with no live state, it isn't safe to ship.
