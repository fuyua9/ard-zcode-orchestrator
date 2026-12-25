#!/usr/bin/env node
/**
 * dispatch_selftest.mjs — 15-Item Offline Red-Team Self-Test for antigravity-remote-dispatch
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildArcRunArgs, evaluateArcOverflow, probeArcAiCapacity } from "./dispatch_arc.mjs";
import { detectWasteAnomalies } from "./dispatch_audit.mjs";
import { runMistakeBookMatrix } from "./dispatch_mistake_tests.mjs";
import { detectInteractivePromptTail, scanStuckBackgroundTasks } from "./dispatch_watchdog.mjs";
import { adaptStandaloneBackend, DEFAULT_BACKEND_CAPS, isOpenCode2xWindow, isRestartCancelErr, mapMessageToPool, resolvePoolMaxWeight, stepPoolAimd } from "./dispatch_capacity.mjs";
import { buildHmcodeRunArgs, classifyInflightLeases, formatRunOutput, isEditFailoverUnsafe, loadBackendsConfig } from "./dispatch_ctl.mjs";
import { buildDispatchPlan, isChannelOrQuotaFailure } from "./dispatch_planner.mjs";
import { decideAccountGuard, isInterruptedTail } from "../../antigravity-command-hmcode/scripts/hmcode_resume.mjs";
import { validateWorkbuddyModel } from "../../antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";
import { acquireInflightLease, readInflightLeases, releaseInflightLease, tryReserveAutoAccountSwitch, tryReserveGuardTick, withFileLock } from "./dispatch_state.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

const cfg = { ...loadBackendsConfig(), glmPlan: "auto", startPlan: "on", opencodeGoPlan: "on", glmOrchestrator: "off" }; // isolate legacy assertions from live toggles; #32 tests on/off explicitly (glmOrchestrator on is covered by M31)
process.env.ARD_CAPACITY_OFF = "1"; // legacy 1:1:N for the older ratio assertions; capacity-weighted path is covered by check #27 with an explicit profile
const cleanWb = { paused: {} };
const hmMiniMaxPaused = {
  peakCursor: 0,
  openrouterKeyCursor: 0,
  cooldowns: { "provider-placeholder-1/DeepSeek-Flash": { untilMs: 999999, reason: "2056" } },
};
const hmL1Paused = {
  peakCursor: 0,
  openrouterKeyCursor: 0,
  cooldowns: { ...hmMiniMaxPaused.cooldowns, "opencode-provider-1/deepseek-v4.1-flash": { untilMs: 999999, reason: "rolling" } },
};

// 1. Config: balanced + zeroProbe + zcode disabled; workbuddy + deveco + hmcode enabled
check(
  "config_balanced_zero_probe_zcode_disabled",
  cfg.strategy === "balanced" && cfg.zeroProbeDefault === true && cfg.backends?.zcode?.enabled === false && cfg.backends?.workbuddy?.enabled && cfg.backends?.deveco?.enabled && cfg.backends?.hmcode?.enabled,
  `strategy=${cfg.strategy} wb+dv+hm=true zcode=${cfg.backends?.zcode?.enabled}`
);

// 2. Explicit --backend zcode blocked
let zcodeBlocked = false;
try {
  buildDispatchPlan({ config: cfg, explicitBackend: "zcode" });
} catch (e) {
  zcodeBlocked = /BACKEND_DISABLED/.test(String(e));
}
check("explicit_zcode_backend_hard_blocked", zcodeBlocked, `blocked=${zcodeBlocked}`);

// 3-5. Peak weighted wheel (1:1:3), failover chain, and normalized least-in-flight shedding
const cleanDv = { paused: {} };
const peakOpts = (over = {}) => ({ config: cfg, tier: "light", dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000, ...over });
const picks = Array.from({ length: 10 }, (_, c) => buildDispatchPlan(peakOpts({ dispatchState: { peakTicketCursor: c, offPeakLightCursor: 0 } })).plan[0]?.backend);
const wbCount = picks.filter((x) => x === "workbuddy").length, dvCount = picks.filter((x) => x === "deveco").length, hmCount = picks.filter((x) => x === "hmcode").length;
check("peak_weighted_ratio_matches_real_active_pools", wbCount === 2 && dvCount === 2 && hmCount === 6, `10runs -> wb=${wbCount} dv=${dvCount} hm=${hmCount} (1:1:3 across 5 pools)`);
const pChain = buildDispatchPlan(peakOpts());
check("clean_three_backend_failover_chain", pChain.plan.length === 3 && pChain.plan[0].backend === "workbuddy" && pChain.plan[1].backend === "deveco" && pChain.plan[2].backend === "hmcode", pChain.plan.map((x) => x.backend).join(" -> "));
const pShedToHm = buildDispatchPlan(peakOpts({ inflightLeases: [{ pid: process.pid, backend: "workbuddy" }, { pid: process.pid, backend: "deveco" }] }));
const pShedToWb = buildDispatchPlan(peakOpts({ dispatchState: { peakTicketCursor: 2, offPeakLightCursor: 0 }, inflightLeases: [{ pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "deveco" }] }));
check("normalized_least_inflight_bidirectional_load_shedding", pShedToHm.plan[0]?.backend === "hmcode" && pShedToWb.plan[0]?.backend === "workbuddy", `wb+dvBusy->${pShedToHm.plan[0]?.backend} hm+dvBusy->${pShedToWb.plan[0]?.backend}`);

// 6. Off-Peak L2a: free daily DevEco STRICTLY before paid BigModel Individual; saturated DevEco overflows to multi-plan SWRR
const emptySp = { found: true, active: false, models: [] };
const offCoreOpts = (over = {}) => ({ config: cfg, tier: "core", mode: "edit", dateInput: "2026-12-14T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmL1Paused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, nowMs: 1000, ...over });
const offCoreIdle = buildDispatchPlan(offCoreOpts({ inflightLeases: [] }));
const offCoreSat = buildDispatchPlan(offCoreOpts({ inflightLeases: [{ pid: process.pid, backend: "deveco" }] }));
check(
  "offpeak_free_deveco_before_paid_bigmodel_then_multplan_overflow",
  offCoreIdle.plan[0]?.backend === "deveco" &&
    offCoreIdle.reason === "priority_l2_free_deveco_before_glm" &&
    offCoreSat.reason.startsWith("balanced_offpeak_multiplan_") &&
    offCoreSat.plan.some((x) => x.backend === "workbuddy") &&
    offCoreSat.plan.some((x) => x.backend === "hmcode"),
  `idle=${offCoreIdle.plan[0]?.backend}/${offCoreIdle.reason} sat=${offCoreSat.reason}`
);

// 7. WorkBuddy paused -> auto skipped to deveco/hmcode
const pausedWb = { paused: { "hy4.1-flash": { untilMs: 999999 }, "hy4flash-free": { untilMs: 999999 }, "deepseek-v4.1-flash": { untilMs: 999999 }, hy4flash: { untilMs: 999999 } } };
const pWbPaused = buildDispatchPlan({ config: cfg, tier: "light", dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: pausedWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
check("workbuddy_paused_auto_skipped", pWbPaused.plan[0]?.backend !== "workbuddy" && pWbPaused.skipped.some((x) => x.backend === "workbuddy"), pWbPaused.plan[0]?.backend);

// 8. Existing sess_* & --require-dwf route directly to hmcode
const pSess = buildDispatchPlan({ config: cfg, sessionId: "sess_abc", workbuddyState: cleanWb, hmcodeSchedulerState: hmMiniMaxPaused });
const pDwf = buildDispatchPlan({ config: cfg, requireDwf: true, workbuddyState: cleanWb, hmcodeSchedulerState: hmMiniMaxPaused });
check("existing_sess_and_dwf_direct_to_hmcode", pSess.plan.length === 1 && pSess.plan[0].backend === "hmcode" && pDwf.plan.length === 1 && pDwf.plan[0].backend === "hmcode", "direct_hmcode");

// 9. Precise failover classifier (prevents double-burning tokens on task/prompt errors!)
const f429 = isChannelOrQuotaFailure({ exitCode: 1, error: "HTTP 429 rate limit" });
const fExit6 = isChannelOrQuotaFailure({ exitCode: 6, reason: "POOL_PAUSED_NO_QUOTA" });
const fMaxTurns = isChannelOrQuotaFailure({ exitCode: 1, error: "MaxTurnsExceededError: Max turns (40) exceeded" });
const fPolicy = isChannelOrQuotaFailure({ exitCode: 2, error: "HARNESS_CREDIT_BLOCKED" });
check("precise_failover_classifier_no_double_burn", f429 && fExit6 && !fMaxTurns && !fPolicy, `429=${f429} exit6=${fExit6} maxTurns=${fMaxTurns} policy=${fPolicy}`);

// 10. hmcode mode mapping: omitted/edit -> yolo; readonly/inspect fallback -> yolo + --readonly-fence (never hangs in interactive plan!); explicit --mode plan -> plan!
const hmDefArgs = buildHmcodeRunArgs({ sid: null, promptText: "fix", tier: "core" });
const hmLightRoArgs = buildHmcodeRunArgs({ sid: null, promptText: "check", tier: "light", mode: "readonly" });
const hmExplicitPlanArgs = buildHmcodeRunArgs({ sid: null, promptText: "plan", tier: "core", mode: "plan" });
const hmCoreEditArgs = buildHmcodeRunArgs({ sid: null, promptText: "refactor", tier: "core", mode: "edit" });
check(
  "hmcode_default_yolo_readonly_fence_and_explicit_plan_only",
  hmDefArgs.includes("yolo") &&
    hmLightRoArgs.includes("--no-workflow") &&
    hmLightRoArgs.includes("yolo") &&
    hmLightRoArgs.includes("--readonly-fence") &&
    hmExplicitPlanArgs.includes("plan") &&
    !hmCoreEditArgs.includes("--no-workflow") &&
    hmCoreEditArgs.includes("yolo"),
  `def=${hmDefArgs[hmDefArgs.indexOf("--mode") + 1]} ro=${hmLightRoArgs[hmLightRoArgs.indexOf("--mode") + 1]}+fence=${hmLightRoArgs.includes("--readonly-fence")} plan=${hmExplicitPlanArgs[hmExplicitPlanArgs.indexOf("--mode") + 1]}`
);

// 11. Token saver: compact output omits bloated raw payload unless --verbose
const compact = formatRunOutput({ ok: true, backend: "workbuddy", model: "hy4flash-free", sessionId: "s1", preview: "OK", verbose: false, rawPayload: { huge: "x".repeat(500) } });
const verbose = formatRunOutput({ ok: true, backend: "workbuddy", model: "hy4flash-free", sessionId: "s1", preview: "OK", verbose: true, rawPayload: { huge: "x" } });
check("compact_json_output_saves_context_tokens", !("payload" in compact) && "payload" in verbose, `compactKeys=${Object.keys(compact).length}`);

// 12. Atomic mkdir file lock + lease acquire/release cycle
const tmpLease = path.join(os.tmpdir(), `disp-lease-test-${process.pid}.json`);
try {
  const lockedVal = withFileLock(tmpLease, () => 42);
  const id = acquireInflightLease({ backend: "workbuddy", inflightPath: tmpLease });
  const afterAcq = readInflightLeases(tmpLease).length;
  releaseInflightLease(id, tmpLease);
  const afterRel = readInflightLeases(tmpLease).length;
  check("atomic_lock_and_inflight_lease_lifecycle", lockedVal === 42 && afterAcq === 1 && afterRel === 0, `locked=${lockedVal} acq=${afterAcq} rel=${afterRel}`);
} finally {
  try { fs.unlinkSync(tmpLease); } catch {}
}

// 13. Single-layer pause architecture + every dispatcher script <= 500 lines (AGENTS.md rule!)
	const scripts = ["dispatch_ctl.mjs", "dispatch_arc.mjs", "dispatch_audit.mjs", "dispatch_audit_sessions.mjs", "dispatch_capacity.mjs", "dispatch_doctor.mjs", "dispatch_mistake_tests.mjs", "dispatch_m28_qa.mjs", "dispatch_planner.mjs", "dispatch_state.mjs", "dispatch_watchdog.mjs", "dispatch_selftest.mjs", "dispatch_ssot.mjs", "dispatch_m27_ssot.mjs", "dispatch_m33_gt.mjs", "dispatch_mistake_tests_ext.mjs"];
const lineCounts = Object.fromEntries(scripts.map((f) => [f, fs.readFileSync(path.join(SCRIPT_DIR, f), "utf8").split("\n").length]));
const allUnder500 = Object.values(lineCounts).every((n) => n <= 500);
const noDupCircuits = !fs.readFileSync(path.join(SCRIPT_DIR, "dispatch_state.mjs"), "utf8").includes("CIRCUIT_BACKOFF_MS");
check("modular_under_500_lines_and_no_duplicate_circuits", allUnder500 && noDupCircuits, JSON.stringify(lineCounts));

// 14. Underlying WorkBuddy self-test passes
const wbTest = spawnSync(process.execPath, [cfg.backends.workbuddy.script, "self-test"], { encoding: "utf8", timeout: 15_000 });
const wbJson = JSON.parse(wbTest.stdout || "{}");
check("underlying_workbuddy_selftest_pass", wbTest.status === 0 && wbJson.ok === true, `${wbJson.passed}/${wbJson.total}`);

// 15. Underlying hmcode self-test passes
const hmTest = spawnSync(process.execPath, [cfg.backends.hmcode.script, "self-test"], { encoding: "utf8", timeout: 15_000 });
const hmJson = JSON.parse(hmTest.stdout || "{}");
check("underlying_hmcode_selftest_pass", hmTest.status === 0 && hmJson.ok === true, `${hmJson.passed}/${hmJson.total}`);

// 16. Underlying DevEco self-test passes（deveco 自检是进程级的：桩 CLI、跨进程锁、杀子进程树，三十多条要 20 秒上下；15 秒会把它杀在半路、得到 undefined/undefined）
const dvTest = spawnSync(process.execPath, [cfg.backends.deveco.script, "self-test"], { encoding: "utf8", timeout: 90_000 });
const dvJson = JSON.parse(dvTest.stdout || "{}");
check("underlying_deveco_selftest_pass", dvTest.status === 0 && dvJson.ok === true, `${dvJson.passed}/${dvJson.total}`);

// 17. Doctor inflight classification: healthy 19m run is informational; >30m is stuck
const nowT = 1000 * 60 * 60;
const cls = classifyInflightLeases([{ id: "run19", startedAtMs: nowT - 19 * 60_000 }, { id: "run35", startedAtMs: nowT - 35 * 60_000 }], nowT);
check(
  "doctor_inflight_19m_healthy_35m_stuck",
  cls.running10mTo30m.length === 1 && cls.running10mTo30m[0].id === "run19" && cls.stuckOver30m.length === 1 && cls.stuckOver30m[0].id === "run35",
  `running10mTo30m=${cls.running10mTo30m.map((x) => x.id)} stuckOver30m=${cls.stuckOver30m.map((x) => x.id)}`
);

// 18. P0 fail-closed lock: holding lock dir MUST throw LOCK_TIMEOUT instead of executing unlocked!
const tmpLockTarget = path.join(os.tmpdir(), `disp-lock-timeout-${process.pid}.json`);
const tmpLockDir = `${tmpLockTarget}.lock`;
let lockTimedOut = false, ranUnlocked = false;
try {
  fs.mkdirSync(tmpLockDir, { recursive: true });
  try {
    withFileLock(tmpLockTarget, () => { ranUnlocked = true; }, { timeoutMs: 80, staleMs: 60_000 });
  } catch (e) {
    lockTimedOut = /LOCK_TIMEOUT/.test(String(e));
  }
} finally {
  try { fs.rmSync(tmpLockDir, { recursive: true, force: true }); } catch {}
}
check("lock_timeout_fails_closed_never_unlocked", lockTimedOut && !ranUnlocked, `timedOut=${lockTimedOut} ranUnlocked=${ranUnlocked}`);

// 19. P0 TOCTOU-safe prune: readInflightLeases drops dead PIDs while preserving live leases
const tmpPrune = path.join(os.tmpdir(), `disp-prune-${process.pid}.json`);
try {
  fs.writeFileSync(tmpPrune, JSON.stringify({ leases: [{ leaseId: "dead1", pid: 999999, backend: "deveco", startedAtMs: Date.now() }, { leaseId: "live1", pid: process.pid, backend: "workbuddy", startedAtMs: Date.now() }] }));
  const pruned = readInflightLeases(tmpPrune);
  check("read_inflight_prune_preserves_live_drops_dead", pruned.length === 1 && pruned[0].leaseId === "live1", `remaining=${pruned.map((x) => x.leaseId)}`);
} finally {
  try { fs.unlinkSync(tmpPrune); } catch {}
}

// 20. WorkBuddy credits allowed for deepseek-v4.1-flash by default (never paid hy4flash!); --no-paid-fallback locks both balanced & strategy=priority to the 0-credit ladder.
//     "Is free" is judged by credit METADATA, never by a /free/ name proxy: hy4.1-flash is 0-credit but its name lacks "free" (the old proxy went stale in 57bb5a9).
const wbZeroCredit = (step) => Array.isArray(step?.activeModels) && step.activeModels.length > 0 && step.activeModels.every((m) => { try { return validateWorkbuddyModel(m).usesCredits === false; } catch { return false; } });
const wbDefCore = buildDispatchPlan(peakOpts({ tier: "core" })).plan.find((x) => x.backend === "workbuddy");
const wbNoPaidCore = buildDispatchPlan(peakOpts({ tier: "core", noPaidFallback: true })).plan.find((x) => x.backend === "workbuddy");
const wbPrioNoPaid = buildDispatchPlan(peakOpts({ config: { ...cfg, strategy: "priority" }, tier: "core", noPaidFallback: true })).plan.find((x) => x.backend === "workbuddy");
check("workbuddy_credits_use_deepseek_v41_flash_and_honor_no_paid_fallback", wbDefCore?.freeOnly === false && wbDefCore?.activeModels?.[0] === "deepseek-v4.1-flash" && !wbDefCore?.activeModels?.includes("hy4flash") && wbNoPaidCore?.freeOnly === true && wbZeroCredit(wbNoPaidCore) && wbPrioNoPaid?.freeOnly === true && wbZeroCredit(wbPrioNoPaid), `defCore=${wbDefCore?.activeModels} noPaid=${wbNoPaidCore?.activeModels} prioNoPaid=${wbPrioNoPaid?.activeModels}`);

// 21. P0 hmcode active DWF backpressure sheds load even when inflightLeases is empty (async submit protection)
const pHmDwfBusy = buildDispatchPlan({ config: cfg, tier: "light", dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, dispatchState: { peakTicketCursor: 2, offPeakLightCursor: 0 }, inflightLeases: [], hmcodeActiveDwfCount: 4, nowMs: 1000 });
const hmStepBusy = pHmDwfBusy.plan.find((x) => x.backend === "hmcode");
check("hmcode_async_dwf_backpressure_sheds_load", pHmDwfBusy.plan[0]?.backend !== "hmcode" && hmStepBusy?.inflight === 4 && hmStepBusy?.activeDwfs === 4, `picked=${pHmDwfBusy.plan[0]?.backend} hmInflight=${hmStepBusy?.inflight}`);

// 22. P1 edit-mode dirty-worktree guard blocks blind cross-backend failover after partial edits
const editDirtyBlocked = isEditFailoverUnsafe("edit", "", " M app/foo.py") === true;
const editCleanAllowed = isEditFailoverUnsafe("edit", " M old.py", " M old.py") === false;
const roAllowed = isEditFailoverUnsafe("readonly", "", " M app/foo.py") === false;
check("edit_mode_dirty_worktree_blocks_blind_failover", editDirtyBlocked && editCleanAllowed && roAllowed, `editDirty=${editDirtyBlocked} editClean=${editCleanAllowed} ro=${roAllowed}`);

// 23. Off-peak Start Plan priority + Peak-style balanced degradation when ALL BigModel exhausted + compact interaction passthrough
const liveSpMock = { found: true, active: true, models: [{ modelId: "GLM-5.4", remainingUnits: 3000000 }, { modelId: "GLM-5.3-Flash", remainingUnits: 5000000 }] };
const pOffSpLight = buildDispatchPlan({ config: cfg, tier: "light", dateInput: "2026-12-14T19:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: liveSpMock, inflightLeases: [], nowMs: 1000 });
const hmAllBmPaused = {
  peakCursor: 0,
  openrouterKeyCursor: 0,
  cooldowns: {
    ...hmL1Paused.cooldowns,
    "account:bigmodel-individual-coding-plan/GLM-5.4": { untilMs: 999999, reason: "1310" },
    "account:bigmodel-individual-coding-plan/GLM-5.3-Flash": { untilMs: 999999, reason: "1310" },
  },
};
const pOffDegraded = buildDispatchPlan({ config: cfg, tier: "core", dateInput: "2026-12-14T19:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmAllBmPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
const compactQuestion = formatRunOutput({ ok: false, backend: "hmcode", reason: "question_pending", sessionId: "sess_q", verbose: false, watchResult: { ok: false, reason: "question_pending", interaction: { interactionId: "perm_1", toolName: "AskUserQuestion" } } });
check(
  "offpeak_start_plan_first_bigmodel_exhausted_peak_style_and_interaction_passthrough",
  pOffSpLight.plan[0]?.backend === "hmcode" &&
    pOffSpLight.reason === "balanced_offpeak_start_plan_first" &&
    pOffDegraded.reason.startsWith("balanced_offpeak_bigmodel_exhausted_peak_style_") &&
    Boolean(pOffDegraded.accountSwitchHint) &&
    compactQuestion.interaction?.interactionId === "perm_1",
  `spFirst=${pOffSpLight.plan[0]?.backend} degraded=${pOffDegraded.reason} inter=${compactQuestion.interaction?.interactionId}`
);

// 24. Auto account-switch 30m cooldown + guardian tick dedup (P0-1 regression: lastAccountGuardMs persists!)
const tmpSwState = path.join(os.tmpdir(), `disp-autosw-${process.pid}.json`);
try {
  const sw1 = tryReserveAutoAccountSwitch({ statePath: tmpSwState, nowMs: 100_000_000 });
  const sw2 = tryReserveAutoAccountSwitch({ statePath: tmpSwState, nowMs: 100_060_000 });
  const sw3 = tryReserveAutoAccountSwitch({ statePath: tmpSwState, nowMs: 102_000_000 });
  const gt1 = tryReserveGuardTick({ statePath: tmpSwState, intervalMs: 300_000, nowMs: 102_000_000 });
  const gt2 = tryReserveGuardTick({ statePath: tmpSwState, intervalMs: 300_000, nowMs: 102_010_000 });
  const gt3 = tryReserveGuardTick({ statePath: tmpSwState, intervalMs: 300_000, nowMs: 102_400_000 });
  check("auto_account_switch_and_guardian_tick_atomic_cooldown", sw1 && !sw2 && sw3 && gt1 && !gt2 && gt3, `sw=${sw1},${sw2},${sw3} guard=${gt1},${gt2},${gt3}`);
} finally {
  try { fs.unlinkSync(tmpSwState); } catch {}
}

// 25. P0 Native headless read-only routing: --mode readonly / inspect (even --tier core off-peak!) prefers deveco <-> workbuddy (no full perms needed, zero popups!), hmcode failover tail only
const roOff0 = buildDispatchPlan({ config: cfg, tier: "core", mode: "readonly", dateInput: "2026-12-14T22:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
const roOff1 = buildDispatchPlan({ config: cfg, tier: "core", mode: "inspect", dateInput: "2026-12-14T22:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 1 }, inflightLeases: [], nowMs: 1000 });
check(
  "readonly_inspect_routes_native_headless_deveco_workbuddy_first",
  roOff0.plan[0]?.backend === "deveco" &&
    roOff0.plan[1]?.backend === "workbuddy" &&
    roOff0.plan[2]?.backend === "hmcode" &&
    roOff1.plan[0]?.backend === "workbuddy" &&
    roOff1.plan[1]?.backend === "deveco" &&
    roOff0.reason.startsWith("readonly_native_headless_"),
  `ro0=[${roOff0.plan.map((x) => x.backend).join(",")}] ro1=[${roOff1.plan.map((x) => x.backend).join(",")}]`
);

// 26. Account guard + interrupted-session resume decision logic (pure, 0 network)
const gNow = 10_000_000_000;
const g1 = decideAccountGuard({ startPlanCount: 2, currentExhausted: true, standbyExhausted: false, standbyName: "account1", nowMs: gNow });
const g2 = decideAccountGuard({ startPlanCount: 0, currentExhausted: true, standbyExhausted: false, standbyName: "account1", nowMs: gNow });
const g3 = decideAccountGuard({ startPlanCount: 0, currentExhausted: true, standbyExhausted: true, standbyName: "account1", nowMs: gNow });
const g4 = decideAccountGuard({ startPlanCount: 0, currentExhausted: true, standbyExhausted: false, standbyName: "account1", lastSwitchMs: gNow - 60_000, nowMs: gNow });
const tCancel = isInterruptedTail([{ role: "user", finish: null, err: "" }, { role: "assistant", finish: null, err: "Model request was cancelled." }]);
const tUserAfterStop = isInterruptedTail([{ role: "user", finish: null, err: "" }, { role: "assistant", finish: "stop", err: "" }]);
const tDone = isInterruptedTail([{ role: "assistant", finish: "stop", err: "" }]);
check(
  "account_guard_switches_only_when_exhausted_no_start_plan_standby_ok_and_resume_detects_cancelled",
  g1.switch === false && g2.switch === true && g2.to === "account1" && g3.switch === false && g4.switch === false && tCancel === true && tUserAfterStop === true && tDone === false,
  `spActive=${g1.reason} exhausted=${g2.reason} standbyDead=${g3.reason} cooldown=${g4.reason} cancelled=${tCancel} userAfterStop=${tUserAfterStop} done=${tDone}`
);

// 27. History-calibrated capacity weights with smooth monotonic hmcode scaling round(sum/2), SWRR-interleaved (L1 + BigModel paused -> pure L2 SWRR, not L2a)
const capProfile = { backends: { workbuddy: { weight: 2 }, deveco: { weight: 4 } }, pools: { "bigmodel-individual": { weight: 4 }, "opencode-subq-savant-1.4-free": { weight: 4 }, "openrouter-muse-free": { weight: 4 }, "minimax-m3.1-flash": { weight: 4 } } };
const capPicks = Array.from({ length: 12 }, (_, c) => buildDispatchPlan({ config: cfg, tier: "core", mode: "edit", dateInput: "2026-12-14T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmAllBmPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: c, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000, capacityProfile: capProfile }).plan[0]?.backend);
const capCnt = (b) => capPicks.filter((x) => x === b).length;
let maxRun = 0, run = 0;
capPicks.forEach((x, i) => { run = i > 0 && x === capPicks[i - 1] ? run + 1 : 1; maxRun = Math.max(maxRun, run); });
const highProf = { backends: { workbuddy: { weight: 2 }, deveco: { weight: 4 } }, pools: { "bigmodel-individual": { weight: 6 }, "opencode-subq-savant-1.4-free": { weight: 10 }, "openrouter-muse-free": { weight: 4 } } };
const midProf = { backends: { workbuddy: { weight: 2 }, deveco: { weight: 4 } }, pools: { "bigmodel-individual": { weight: 4 }, "opencode-subq-savant-1.4-free": { weight: 6 }, "openrouter-muse-free": { weight: 4 } } };
const pHigh = buildDispatchPlan({ config: cfg, tier: "core", mode: "edit", dateInput: "2026-12-14T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmAllBmPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000, capacityProfile: highProf });
const pMid = buildDispatchPlan({ config: cfg, tier: "core", mode: "edit", dateInput: "2026-12-14T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmAllBmPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000, capacityProfile: midProf });
check("capacity_weighted_swrr_monotonic_scaling_no_bunching", capCnt("workbuddy") > 0 && capCnt("deveco") > capCnt("workbuddy") && capCnt("hmcode") > 0 && maxRun <= 3 && pHigh.totalPeakTickets > pMid.totalPeakTickets, `wb=${capCnt("workbuddy")} dv=${capCnt("deveco")} hm=${capCnt("hmcode")} maxRun=${maxRun} high=${pHigh.totalPeakTickets} mid=${pMid.totalPeakTickets}`);

// 28. AIMD v2 red-team hardened: +1/hold/-1/ceiling/storm/cancel + P0 low-weight 3-turn recovery + P0 2x window cap + P1 Muse split + P1 standalone mild -1
{
  const t0 = 10_000_000_000;
  const up = stepPoolAimd({ poolId: "openrouter-muse-free", prevWeight: 3, windowStats: { turns: 20, okTurns: 20, rateErrs: 0, quotaErrs: 0 }, nowMs: t0 });
  const holdBlip = stepPoolAimd({ poolId: "openrouter-muse-free", prevWeight: 4, prevState: { lastStepAtMs: t0 - 20 * 60_000 }, windowStats: { turns: 20, okTurns: 19, rateErrs: 1, quotaErrs: 0 }, nowMs: t0 });
  const down1 = stepPoolAimd({ poolId: "openrouter-muse-free", prevWeight: 4, prevState: { lastStepAtMs: t0 - 20 * 60_000 }, windowStats: { turns: 20, okTurns: 18, rateErrs: 2, quotaErrs: 0 }, nowMs: t0 });
  const holdCeil = stepPoolAimd({ poolId: "openrouter-muse-free", prevWeight: down1.weight, prevState: down1, windowStats: { turns: 20, okTurns: 20, rateErrs: 0, quotaErrs: 0 }, nowMs: t0 + 20 * 60_000 });
  const storm = stepPoolAimd({ poolId: "bigmodel-individual", prevWeight: 6, prevState: { lastStepAtMs: t0 - 60_000 }, windowStats: { turns: 10, okTurns: 6, rateErrs: 4, quotaErrs: 0 }, nowMs: t0 });
  const idle = stepPoolAimd({ poolId: "minimax-m3.1-flash", prevWeight: 2, windowStats: { turns: 0, okTurns: 0, rateErrs: 0, quotaErrs: 0 }, nowMs: t0 });
  const lowRec = stepPoolAimd({ poolId: "openrouter-muse-free", prevWeight: 1, prevState: { lastStepAtMs: t0 - 20 * 60_000 }, windowStats: { turns: 3, okTurns: 3, rateErrs: 0, quotaErrs: 0 }, nowMs: t0 });
  const t2x = Date.parse("2026-12-15T15:00:00+08:00");
  const tOff2x = Date.parse("2026-12-15T20:00:00+08:00");
  const tWknd = Date.parse("2026-12-19T15:00:00+08:00");
  const cap2xOk = isOpenCode2xWindow(t2x) && !isOpenCode2xWindow(tOff2x) && !isOpenCode2xWindow(tWknd) && resolvePoolMaxWeight("opencode-deepseek-v4.1-flash", t2x) === 3 && resolvePoolMaxWeight("opencode-deepseek-v4.1-flash", tOff2x) === 8 && resolvePoolMaxWeight("opencode-subq-savant-1.4-free", t2x) === 4;
  const museSplitOk = mapMessageToPool("opencode-responses", "subq-savant-1.4-free") === "opencode-subq-savant-1.4-free" && mapMessageToPool("openrouter-provider-1", "z-ai/glm-5.3:free") === "openrouter-muse-free" && mapMessageToPool("openrouter-provider-2", "nvidia/nemotron-3-ultra-550b-a55b:free") === "openrouter-muse-free";
  const dvMild = adaptStandaloneBackend({ name: "deveco", prevB: { weight: 8, lastStepAtMs: t0 - 20 * 60_000, lastCalls: 10 }, stateObj: { totalCalls: 12, paused: { m: { untilMs: t0 + 60_000, reason: "429_rate_limit" } } }, base: DEFAULT_BACKEND_CAPS.deveco, nowMs: t0 });
  const dvTimeoutNoDrop = adaptStandaloneBackend({ name: "deveco", prevB: { weight: 6, lastStepAtMs: t0 - 20 * 60_000, lastCalls: 10 }, stateObj: { totalCalls: 11, paused: { m: { untilMs: t0 + 60_000, reason: "timeout_300s" } } }, base: DEFAULT_BACKEND_CAPS.deveco, nowMs: t0 });
  const dvAccum = adaptStandaloneBackend({ name: "deveco", prevB: dvTimeoutNoDrop, stateObj: { totalCalls: 14, paused: {} }, base: DEFAULT_BACKEND_CAPS.deveco, nowMs: t0 + 20 * 60_000 });
  const cancelIgnored = isRestartCancelErr("Model request was cancelled.") && !isRestartCancelErr("HTTP 429 rate limit");
  check(
    "aimd_v2_hardened_anti_starvation_2x_cap_muse_split_mild_standalone",
    up.weight === 4 &&
      holdBlip.weight === 4 &&
      down1.weight === 3 &&
      down1.ceilingW === 4 &&
      holdCeil.weight === 3 &&
      holdCeil.action === "aimd_hold_below_ceiling" &&
      storm.weight === 3 &&
      idle.weight === 2 &&
      lowRec.weight === 2 &&
      lowRec.action === "aimd_step_up_1" &&
      cap2xOk &&
      museSplitOk &&
      dvMild.weight === 7 &&
      dvMild.action === "aimd_step_down_1" &&
      dvTimeoutNoDrop.weight === 6 &&
      dvTimeoutNoDrop.lastCalls === 10 &&
      dvAccum.weight === 7 &&
      cancelIgnored,
    `up=${up.weight} down=${down1.weight} lowRec=${lowRec.weight} 2xCap=${cap2xOk} dvMild=${dvMild.weight} dvToHold=${dvTimeoutNoDrop.weight}->${dvAccum.weight}`
  );
}

// 29. ARD <-> ARC overflow: explicit --backend arc, sess_*/dwf block, Mac load overflow vs failover tail, full-capacity skip, edit auto-patch guard
{
  const pArcExp = buildDispatchPlan({ config: cfg, explicitBackend: "arc", arcHost: "auto", workbuddyState: cleanWb, devecoState: cleanDv, hmcodeSchedulerState: hmMiniMaxPaused });
  let sessBlocked = false;
  try {
    buildDispatchPlan({ config: cfg, explicitBackend: "arc", sessionId: "sess_123", workbuddyState: cleanWb, hmcodeSchedulerState: hmMiniMaxPaused });
  } catch (e) { sessBlocked = /ARC_INCOMPATIBLE_WITH_SESSION_OR_DWF/.test(String(e)); }
  const arcFree = probeArcAiCapacity({ liveLeases: [] });
  const arcFull = probeArcAiCapacity({ liveLeases: [{ host: "remote-win-1" }, { host: "remote-win-1" }, { host: "worker-node-2" }, { host: "remote-win-0" }, { host: "remote-win-0" }] });
  const pLowLoad = buildDispatchPlan({ config: cfg, tier: "light", mode: "readonly", allowArc: true, arcCapacity: arcFree, dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [{ pid: process.pid, backend: "workbuddy" }], hmcodeActiveDwfCount: 0, nowMs: 1000 });
  const pHighLoad = buildDispatchPlan({ config: cfg, tier: "light", mode: "readonly", allowArc: true, arcCapacity: arcFree, dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [{ pid: process.pid, backend: "workbuddy" }, { pid: process.pid, backend: "deveco" }], hmcodeActiveDwfCount: 5, nowMs: 1000 });
  const pFullSkip = buildDispatchPlan({ config: cfg, tier: "light", mode: "readonly", allowArc: true, arcCapacity: arcFull, dateInput: "2026-12-14T15:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [], hmcodeActiveDwfCount: 7, nowMs: 1000 });
  const editAutoPatch = buildArcRunArgs({ promptText: "fix", cwd: "/tmp/repo", mode: "edit" });
  const roNoPatch = buildArcRunArgs({ promptText: "check", cwd: "/tmp/repo", mode: "readonly" });
  const evOk = evaluateArcOverflow({ allowArc: true, macInflightTotal: 7, arcCapacity: arcFree }).mode === "primary";
  check(
    "arc_overflow_explicit_and_safety_guards",
    pArcExp.plan[0]?.backend === "arc" &&
      sessBlocked &&
      arcFree.bestHost === "worker-node-2" &&
      !arcFull.available &&
      pLowLoad.plan[0]?.backend !== "arc" &&
      pLowLoad.plan[pLowLoad.plan.length - 1]?.backend === "arc" &&
      pHighLoad.plan[0]?.backend === "arc" &&
      pHighLoad.plan.length > 1 &&
      pFullSkip.plan.every((x) => x.backend !== "arc") &&
      pFullSkip.skipped.some((x) => x.backend === "arc") &&
      Boolean(editAutoPatch.patchFile) &&
      editAutoPatch.args.includes("--pull-patch") &&
      roNoPatch.patchFile === null &&
      !roNoPatch.args.includes("--pull-patch") &&
      evOk,
    `exp=${pArcExp.plan[0]?.backend} sessBlock=${sessBlocked} lowTail=${pLowLoad.plan[pLowLoad.plan.length - 1]?.backend} highFirst=${pHighLoad.plan[0]?.backend} fullSkip=${pFullSkip.skipped.some((x) => x.backend === "arc")} autoPatch=${Boolean(editAutoPatch.patchFile)}`
  );
}

// 30. Zero-token interactive prompt & stuck background task watchdog (catches wrangler/CLI prompt hangs, zero false alarms on finished tasks)
{
  const hitWrangler = Boolean(detectInteractivePromptTail("? What would you like your workers.dev subdomain to be? › "));
  const hitYn = Boolean(detectInteractivePromptTail("Proceed with deploy? (Y/n) "));
  const missDone = detectInteractivePromptTail("Deployed https://example.workers.dev successfully\n") === null;
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), "ard-wd-test-"));
  try {
    const cStuck = "11111111-1111-1111-1111-111111111111";
    const cDone = "22222222-2222-2222-2222-222222222222";
    for (const cid of [cStuck, cDone]) {
      fs.mkdirSync(path.join(tmpBrain, cid, ".system_generated", "tasks"), { recursive: true });
      fs.mkdirSync(path.join(tmpBrain, cid, ".system_generated", "logs"), { recursive: true });
    }
    const fStuck = path.join(tmpBrain, cStuck, ".system_generated", "tasks", "task-10.log");
    const fDone = path.join(tmpBrain, cDone, ".system_generated", "tasks", "task-20.log");
    fs.writeFileSync(fStuck, "Uploading...\n? Would you like to register a subdomain? › ", "utf8");
    fs.writeFileSync(fDone, "Uploading...\n? Would you like to register a subdomain? › ", "utf8");
    const oldTime = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(fStuck, oldTime, oldTime);
    fs.utimesSync(fDone, oldTime, oldTime);
    fs.writeFileSync(path.join(tmpBrain, cStuck, ".system_generated", "logs", "transcript.jsonl"), `{"task":"${cStuck}/task-10","status":"RUNNING"}\n`, "utf8");
    fs.writeFileSync(path.join(tmpBrain, cDone, ".system_generated", "logs", "transcript.jsonl"), `{"msg":"Task id \\"${cDone}/task-20\\" finished with result:"}\n`, "utf8");
    const found = scanStuckBackgroundTasks({ brainDir: tmpBrain, nowMs: Date.now(), promptStaleSec: 90 });
    check(
      "zero_token_interactive_prompt_watchdog_catches_stuck_ignores_finished",
      hitWrangler && hitYn && missDone && found.length === 1 && found[0].key === `${cStuck}/task-10`,
      `wrangler=${hitWrangler} yn=${hitYn} normalClean=${missDone} found=${found.map((x) => x.key).join(",")}`
    );
  } finally {
    try { fs.rmSync(tmpBrain, { recursive: true, force: true }); } catch {}
  }
}

// 31. Explicit --backend workbuddy|deveco|hmcode preserves failover tail + honors --no-paid-fallback
{
  const pExpWbPeak = buildDispatchPlan({ config: cfg, explicitBackend: "workbuddy", tier: "light", mode: "readonly", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [], nowMs: 1000 });
  const pExpWbNoPaid = buildDispatchPlan({ config: cfg, explicitBackend: "workbuddy", noPaidFallback: true, tier: "light", mode: "readonly", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [], nowMs: 1000 });
  const pExpWbArc = buildDispatchPlan({ config: cfg, explicitBackend: "workbuddy", allowArc: true, arcCapacity: probeArcAiCapacity({ liveLeases: [] }), tier: "light", mode: "readonly", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, inflightLeases: [], hmcodeActiveDwfCount: 7, nowMs: 1000 });
  check(
    "explicit_backend_preserves_failover_tail_and_no_paid_fallback_guard",
    pExpWbPeak.plan[0]?.backend === "workbuddy" &&
      pExpWbPeak.plan[0]?.freeOnly === false &&
      pExpWbPeak.plan.length === 3 &&
      pExpWbPeak.plan.some((x) => x.backend === "hmcode") &&
      pExpWbPeak.plan.some((x) => x.backend === "deveco") &&
      pExpWbNoPaid.plan[0]?.freeOnly === true &&
      pExpWbArc.plan[0]?.backend === "workbuddy" &&
      pExpWbArc.plan[pExpWbArc.plan.length - 1]?.backend === "arc",
    `chain=${pExpWbPeak.plan.map((x) => x.backend).join("->")} defFreeOnly=${pExpWbPeak.plan[0]?.freeOnly} noPaidFreeOnly=${pExpWbNoPaid.plan[0]?.freeOnly} arcTail=[${pExpWbArc.plan.map((x) => x.backend).join("->")}]`
  );
}

// 32. Independent glmPlan/startPlan toggles + L0->L1(5h)->L2a(free DevEco)->L2(daily)->L3(unlimited) priority overflow
{
  const cfgOff = { ...cfg, glmPlan: "off", startPlan: "on" }, cfgOn = { ...cfg, glmPlan: "on", startPlan: "on" }, cfgSpOff = { ...cfg, glmPlan: "on", startPlan: "off" };
  const pOffNoSp = buildDispatchPlan({ config: cfgOff, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmL1Paused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pOffWithSp = buildDispatchPlan({ config: cfgOff, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmL1Paused, hmcodeLiveStartPlan: liveSpMock, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pSpOff = buildDispatchPlan({ config: cfgSpOff, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmL1Paused, hmcodeLiveStartPlan: liveSpMock, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pOnPeak = buildDispatchPlan({ config: cfgOn, tier: "core", mode: "edit", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pOnPeakOverflow = buildDispatchPlan({ config: cfgOn, tier: "core", mode: "edit", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [{ pid: process.pid, backend: "deveco" }], nowMs: 1000 });
  const cfgL1 = { ...cfgOff, opencodeGoPlan: "on" }; // off-2x timestamp below makes OpenCode DS4.1 the expiring-5h L1 pool (MiniMax removed 2026-12-19)
  const pL1First = buildDispatchPlan({ config: cfgL1, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} }, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pL1Full = buildDispatchPlan({ config: cfgL1, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} }, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [{ pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "hmcode" }, { pid: process.pid, backend: "hmcode" }], nowMs: 1000 });
  const hmOnlyL3 = { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: { ...hmL1Paused.cooldowns, "openrouter-muse-free": { untilMs: 999999, reason: "0" } } };
  const pL2OverL3 = buildDispatchPlan({ config: cfgOff, tier: "core", mode: "edit", dateInput: "2026-12-16T15:30:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmOnlyL3, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const pOcGoOff = buildDispatchPlan({ config: { ...cfgOff, opencodeGoPlan: "off" }, tier: "core", mode: "edit", dateInput: "2026-12-16T20:00:00+08:00", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true, hmcodeSchedulerState: hmMiniMaxPaused, hmcodeLiveStartPlan: emptySp, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], nowMs: 1000 });
  const wbOnPeak = pOnPeakOverflow.plan.find((x) => x.backend === "workbuddy");
  check(
    "glm_start_plan_toggles_and_l0_l1_l2a_l2_l3_quota_expiry_priority",
    pOffNoSp.glmPlan === "off" && pOffNoSp.reason.startsWith("balanced_glm_off_") && pOffNoSp.accountSwitchHint === undefined &&
      pOffWithSp.reason === "balanced_offpeak_start_plan_first" && pSpOff.reason !== "balanced_offpeak_start_plan_first" &&
      pOnPeak.plan[0]?.backend === "deveco" && pOnPeak.reason === "priority_l2_free_deveco_before_glm" &&
      pOnPeakOverflow.reason.startsWith("balanced_offpeak_multiplan_") && wbOnPeak?.activeModels?.[0] === "deepseek-v4.1-flash" &&
      pL1First.plan[0]?.backend === "hmcode" && pL1First.reason.startsWith("priority_l1_expiring_5h_opencode-deepseek") &&
      pL1Full.plan[0]?.backend !== "hmcode" && pL2OverL3.plan[0]?.backend !== "hmcode" && pL2OverL3.reason.startsWith("priority_l2_daily_before_l3_unlimited_") &&
      !pOcGoOff.reason.includes("opencode-deepseek") && pOcGoOff.plan.some((x) => x.backend === "hmcode"),
    `l2a=${pOnPeak.reason} overflow=${pOnPeakOverflow.reason} l1=${pL1First.reason} l1Full->${pL1Full.plan[0]?.backend} l2OverL3=${pL2OverL3.reason} ocGoOff=${pOcGoOff.reason}`
  );
}

// 33. 0-Token utilization & waste anomaly detector catches all 4 waste classes and stays silent when healthy
{
  const now = 1_800_000_000_000;
  const bad = detectWasteAnomalies({
    nowMs: now,
    minimax: { turns5h: 40, turns24h: 200, quotaErr5h: 0, quotaErr24h: 0 },
    deveco: { turns5h: 100, turns24h: 100, quotaErr24h: 0, paused: true, pausedUntilMs: now + 180_000, pausedReason: "timeout_240s" },
    workbuddy: { turns5h: 120, turns24h: 300, models: { "deepseek-v4.1-flash": { turns24h: 40, quotaErr3h: 11, quotaErr24h: 37, paused: false, pausedUntilMs: 0 }, "hy4flash-free": { turns24h: 260, quotaErr3h: 0, quotaErr24h: 0 } }, quotas: { "hy4flash-free": { percent: 16, resetAtMs: now + 3 * 3600_000 } } },
    openrouter: { turns5h: 100, turns24h: 400, quotaErr24h: 0 },
    subq: { turns5h: 100, turns24h: 400, quotaErr24h: 0 },
  });
  const codes = new Set(bad.anomalies.map((a) => a.code));
  const clean = detectWasteAnomalies({
    nowMs: now,
    minimax: { turns5h: 300, turns24h: 800, quotaErr5h: 2, quotaErr24h: 2, paused: true, pausedUntilMs: now + 3600_000, pausedReason: "2056" },
    deveco: { turns5h: 120, turns24h: 400, quotaErr24h: 0, paused: false },
    workbuddy: { turns5h: 80, turns24h: 300, models: { "deepseek-v4.1-flash": { turns24h: 10, quotaErr3h: 6, quotaErr24h: 10, paused: true, pausedUntilMs: now + 12 * 3600_000, pausedReason: "credits_exhausted_12h" }, "hy4flash-free": { turns24h: 290, quotaErr3h: 0, quotaErr24h: 0 } }, quotas: { "hy4flash-free": { percent: 75, resetAtMs: now + 3 * 3600_000 } } },
    openrouter: { turns5h: 40, turns24h: 100, quotaErr24h: 0 },
    subq: { turns5h: 40, turns24h: 100, quotaErr24h: 0 },
  });
  // Wiring guard: the live audit must hand the detector every zcode pool as its own property line. A trailing // comment on a
  // shared line once swallowed `subq: zcode.subq || {}` (syntax stays valid, detector silently saw zeros for subq, 2026-12-19).
  const auditSrc = fs.readFileSync(path.join(SCRIPT_DIR, "dispatch_audit.mjs"), "utf8");
  const wired = ["minimax: zcode.minimax", "subq: zcode.subq", "openrouter: zcode.openrouter", "opencodeGo: zcode.opencodeGo"]
    .every((p) => new RegExp(`^\\s*${p}\\b`, "m").test(auditSrc));
  check(
    "zero_token_waste_audit_catches_429_wall_bang_timeout_pause_underutilized_free_and_5h_window",
    codes.has("repeated_429_wall_bang") && codes.has("self_inflicted_timeout_pause") && codes.has("free_quota_underutilized") && codes.has("expiring_5h_window_underutilized") && clean.anomalies.length === 0 && wired,
    `bad=[${[...codes].join(",")}] clean=${clean.anomalies.length} wired=${wired}`
  );
}

// 34. ARD mistake-book cross-backend behavioral contract matrix (M01-M07 across all enabled backends)
{
  const mb = runMistakeBookMatrix();
  check("mistake_book_cross_backend_invariants", mb.ok, `${mb.detail} backends=[${mb.enabledBackends.join(",")}]`);
}

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
console.log(JSON.stringify({ selfTest: ok ? "PASS" : "FAIL", ok, passed, total: checks.length, checks }, null, 2));
if (!ok) process.exit(2);
