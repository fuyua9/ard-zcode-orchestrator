#!/usr/bin/env node
/**
 * dispatch_m33_gt.mjs — M33 data-driven Ground Truth replay (recursion fuse + ARC attachment + GT fixture).
 *
 * Reads references/ard_gt_replay.json and mechanically replays EVERY case with hermetic in-memory state:
 * zero tokens, zero network, no live backends. Also statically asserts the M33 wiring in dispatch_ctl /
 * dispatch_planner / the GLM orchestrator prompt.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MODEL as DEVECO_DEFAULT_MODEL, stripDevecoMemoryBanner, updateStateFromRun as updateDevecoState } from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import { pickNextSeed, registerSeed } from "../../antigravity-command-deveco/scripts/deveco_seed_pool.mjs";
import { buildTimeAwareLadder, computeWatchActiveWindowMs, PROVIDER_IDS, shouldExtendWatchGrace } from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import { resolveModelLadderForTier as resolveWbLadder, validateWorkbuddyModel } from "../../antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";
import { buildBackendArgs } from "../../antigravity-workflow-lite/scripts/dwf_backends.mjs";
import { probeArcAiCapacity } from "./dispatch_arc.mjs";
import { inspectDevecoSeedPool } from "./dispatch_doctor.mjs";
import { buildDispatchPlan, buildGlmOrchestratorPrompt, applyReportContract, isChannelOrQuotaFailure } from "./dispatch_planner.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const GT_FIXTURE_PATH = path.join(SCRIPT_DIR, "..", "references", "ard_gt_replay.json");

const GT_CFG = {
  strategy: "balanced",
  glmPlan: "auto",
  startPlan: "off",
  opencodeGoPlan: "off",
  backends: { workbuddy: { enabled: true }, deveco: { enabled: true }, hmcode: { enabled: true }, zcode: { enabled: false } },
};
const HM_PROVIDERS = new Set([PROVIDER_IDS.BIGMODEL_PERSONAL, PROVIDER_IDS.OPENCODE_RESPONSES, PROVIDER_IDS.OPENROUTER_1, PROVIDER_IDS.OPENROUTER_2]);
const EMPTY_SP = { found: true, active: false, models: [] };
const CLEAN_SCHED = { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} };

function readText(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return ""; }
}

function orPausedState(dateInput) {
  const far = Date.parse(dateInput) + 100 * 24 * 3600 * 1000;
  return {
    peakCursor: 0,
    openrouterKeyCursor: 0,
    cooldowns: {
      [`${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3.5-super-vl:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_2}/nvidia/nemotron-3.5-super-vl:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_1}/recursive/flint-v1.1:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_2}/recursive/flint-v1.1:free`]: { untilMs: far, reason: "daily_1000" },
    },
  };
}

function planOpts(input) {
  const dateInput = input.dateInput || "2026-12-22T23:00:00+08:00";
  const now = Date.parse(dateInput);
  // M36: allow per-backend pause offsets (seconds from `now`) to build an "all lanes full" fixture.
  // Cools every model a lane would actually dispatch so that plan === [] (all external ARD lanes exhausted).
  const dvPaused = input.dvPaused ? { [DEVECO_DEFAULT_MODEL]: { untilMs: now + input.dvPaused * 1000, reason: "m36 all-lanes-full" } } : {};
  const wbPaused = input.wbPaused ? Object.fromEntries(["hy4.1-flash", "hy4flash-free", "deepseek-v4.1-flash"].map((m) => [m, { untilMs: now + input.wbPaused * 1000, reason: "m36 all-lanes-full" }])) : {};
  const hmPausedKeys = input.hmPaused ? {
    [`${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3.5-super-vl:free`]: true,
    [`${PROVIDER_IDS.OPENROUTER_2}/nvidia/nemotron-3.5-super-vl:free`]: true,
    [`${PROVIDER_IDS.OPENROUTER_1}/recursive/flint-v1.1:free`]: true,
    [`${PROVIDER_IDS.OPENROUTER_2}/recursive/flint-v1.1:free`]: true,
    [`${PROVIDER_IDS.OPENCODE_RESPONSES}/subq-savant-1.4-free`]: true,
    [`${PROVIDER_IDS.OPENCODE}/subq-savant-1.4-free`]: true,
  } : {};
  const hmCooldowns = Object.fromEntries(Object.keys(hmPausedKeys).map((k) => [k, { untilMs: now + input.hmPaused * 1000, reason: "m36 all-lanes-full" }]));
  const opts = {
    config: { ...GT_CFG, glmOrchestrator: input.configGlmOrchestrator || "off", glmPlan: input.configGlmPlan ?? "auto" },
    tier: input.tier || "core",
    mode: input.mode || "edit",
    dateInput,
    nowMs: now,
    workbuddyState: { paused: wbPaused },
    devecoState: { paused: dvPaused },
    devecoAuthPresent: true,
    hmcodeProviders: HM_PROVIDERS,
    hmcodeSchedulerState: input.openrouterPaused || input.requireDwf ? orPausedState(dateInput) : (input.hmPaused ? { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: hmCooldowns } : CLEAN_SCHED),
    hmcodeLiveStartPlan: EMPTY_SP,
    dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 },
    inflightLeases: [],
    capacityProfile: null,
  };
  if (input.noGlmOrchestrator) opts.noGlmOrchestrator = true;
  if (input.explicitGlmOrchestrator) opts.glmOrchestrator = true;
  if (input.orchDepth !== undefined) opts.orchDepth = input.orchDepth;
  if (input.requireDwf) opts.requireDwf = true;
  if (input.allowArc) {
    opts.allowArc = true;
    opts.arcCapacity = probeArcAiCapacity({ liveLeases: [] });
  }
  if (input.macLoad) opts.inflightLeases = Array.from({ length: Number(input.macLoad) }, () => ({ pid: process.pid, backend: "workbuddy" }));
  return opts;
}

function checkExpect(actual, expect) {
  const fails = [];
  if (expect.isChannelOrQuotaFailure !== undefined && actual.isChannelOrQuotaFailure !== expect.isChannelOrQuotaFailure) fails.push("isChannelOrQuotaFailure");
  if (expect.reason !== undefined && actual.reason !== expect.reason) fails.push(`reason=${actual.reason}`);
  if (expect.notReason !== undefined && actual.reason === expect.notReason) fails.push(`unexpected reason=${actual.reason}`);
  if (expect.reasonPrefix !== undefined && !String(actual.reason || "").startsWith(expect.reasonPrefix)) fails.push(`reasonPrefix=${actual.reason}`);
  if (expect.reasonIncludes !== undefined && !String(actual.reason || "").includes(expect.reasonIncludes)) fails.push(`reasonIncludes=${actual.reason}`);
  if (expect.plan0Backend !== undefined && actual.plan0Backend !== expect.plan0Backend) fails.push(`plan0Backend=${actual.plan0Backend}`);
  if (expect.plan0DwfLite !== undefined && actual.plan0DwfLite !== expect.plan0DwfLite) fails.push(`plan0DwfLite=${actual.plan0DwfLite}`);
  // M36: empty-plan geminiFallback assertions
  if (expect.planLengthZero !== undefined && actual.planLength !== 0) fails.push(`planLength=${actual.planLength}`);
  if (expect.geminiFallbackActive !== undefined && actual.geminiFallbackActive !== expect.geminiFallbackActive) fails.push(`geminiFallbackActive=${actual.geminiFallbackActive}`);
  if (expect.recommendedSubagentModel !== undefined && actual.recommendedSubagentModel !== expect.recommendedSubagentModel) fails.push(`recommendedSubagentModel=${actual.recommendedSubagentModel}`);
  if (expect.earliestResetTargetPrefix !== undefined && !String(actual.earliestResetTarget || "").startsWith(expect.earliestResetTargetPrefix)) fails.push(`earliestResetTarget=${actual.earliestResetTarget}`);
  if (expect.subqBeforeGlm !== undefined && actual.subqBeforeGlm !== expect.subqBeforeGlm) fails.push(`subqBeforeGlm=${actual.subqBeforeGlm}`);
  if (expect.includesNoGlmOrchestrator !== undefined && actual.includesNoGlmOrchestrator !== expect.includesNoGlmOrchestrator) fails.push(`includesNoGlmOrchestrator=${actual.includesNoGlmOrchestrator}`);
  if (expect.hasGlm !== undefined && actual.hasGlm !== expect.hasGlm) fails.push(`hasGlm=${actual.hasGlm}`);
  if (expect.hasReport !== undefined && actual.hasReport !== expect.hasReport) fails.push(`hasReport=${actual.hasReport}`);
  if (expect.idempotentGlm !== undefined && actual.idempotentGlm !== expect.idempotentGlm) fails.push(`idempotentGlm=${actual.idempotentGlm}`);
  if (expect.idempotentReport !== undefined && actual.idempotentReport !== expect.idempotentReport) fails.push(`idempotentReport=${actual.idempotentReport}`);
  // hmcode_watch_grace probe map: the evaluated probe set must equal the expected set EXACTLY (a probe that was never evaluated,
  // or an unexpected extra one, is a failure — never a vacuous pass), then every boolean must match.
  if (expect.extend !== undefined) {
    const got = actual.extend || {}, want = expect.extend || {}, names = Object.keys(want);
    if (names.length === 0 || Object.keys(got).length !== names.length || !names.every((n) => n in got)) fails.push(`extendProbes=[${Object.keys(got).join(",")}]`);
    for (const n of names) if (got[n] !== want[n]) fails.push(`extend.${n}=${got[n]}`);
  }
  for (const k of ["ok", "pauseInRange", "pickNull", "realSeeds", "warning", "warningAfterReal", "activeWindowMs", "activeWindowLeStall"]) {
    if (expect[k] !== undefined && actual[k] !== expect[k]) fails.push(`${k}=${actual[k]}`);
  }
  return fails;
}

function replayCase(c) {
  if (c.kind === "classify") {
    const got = isChannelOrQuotaFailure(c.input);
    const actual = { isChannelOrQuotaFailure: got };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "ladder") {
    const dateInput = c.input.dateInput || "2026-12-21T23:00:00+08:00";
    const res = buildTimeAwareLadder({
      dateInput,
      nowMs: Date.parse(dateInput),
      tier: "core",
      configuredProviders: HM_PROVIDERS,
      schedulerState: orPausedState(dateInput),
      liveStartPlan: EMPTY_SP,
      glmPlan: "auto",
      startPlan: "off",
      bailianTokenPlan: "off",
      bailianApi: "off",
      opencodeGoPlan: "off",
    });
    const ladder = res.ladder || [];
    const subqIdx = ladder.findIndex((x) => x.modelId === "subq-savant-1.4-free");
    const glmIdx = ladder.findIndex((x) => x.providerId === PROVIDER_IDS.BIGMODEL_PERSONAL);
    const actual = { subqBeforeGlm: subqIdx >= 0 && glmIdx >= 0 && subqIdx < glmIdx };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "dwf_backend") {
    const args = buildBackendArgs({ backend: "auto", tier: "core", mode: "edit", cwd: "/tmp", timeoutSec: 60, promptFile: "/tmp/p", outFile: "/tmp/o" });
    const actual = { includesNoGlmOrchestrator: Array.isArray(args) && args.includes("--no-glm-orchestrator") };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "contract") {
    const count = (s, re) => (String(s).match(re) || []).length;
    const p1 = applyReportContract(buildGlmOrchestratorPrompt("task", "/tmp", "/tmp/o"), "/tmp/o");
    const p2 = applyReportContract(buildGlmOrchestratorPrompt(p1, "/tmp", "/tmp/o"), "/tmp/o");
    const actual = {
      hasGlm: p1.includes("[GLM-ORCHESTRATOR]"),
      hasReport: p1.includes("[REPORT-CONTRACT]"),
      idempotentGlm: count(p2, /\[GLM-ORCHESTRATOR\]/g) === count(p1, /\[GLM-ORCHESTRATOR\]/g),
      idempotentReport: count(p2, /\[REPORT-CONTRACT\]/g) === count(p1, /\[REPORT-CONTRACT\]/g),
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "deveco_rate_exceeded") {
    const nowMs = Number(c.input.nowMs) || Date.parse("2026-12-23T00:00:00+08:00");
    const statePath = path.join(os.tmpdir(), `ard-gt-dv-${process.pid}-${c.id}.json`);
    let st = null;
    try {
      st = updateDevecoState(DEVECO_DEFAULT_MODEL, { ok: false, error: c.input.error }, {}, statePath, nowMs);
    } finally {
      try { fs.unlinkSync(statePath); } catch {}
    }
    const delta = Number(st?.paused?.[DEVECO_DEFAULT_MODEL]?.untilMs || 0) - nowMs;
    const actual = {
      pauseDeltaMs: delta,
      pauseInRange: delta >= 15_000 && delta <= 30_000,
      isChannelOrQuotaFailure: isChannelOrQuotaFailure({ exitCode: 1, error: c.input.error, reason: c.input.error }),
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "deveco_seed_pool") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ard-gt-seed-"));
    const poolPath = path.join(tmp, "seeds.json");
    let picked = "unset", sameCwd = null;
    try {
      registerSeed({ id: "ses_gt_tmp", cwd: c.input.poolCwd, poolPath, nowMs: 1 });
      picked = pickNextSeed({ cwd: c.input.requestCwd, poolPath });
      sameCwd = pickNextSeed({ cwd: c.input.poolCwd, poolPath });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
    const actual = { pickNull: picked === null, sameCwdPickId: sameCwd?.seedId || null };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "doctor_seed_pool") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ard-gt-doctor-"));
    const poolPath = path.join(tmp, "antigravity-deveco-seeds.json");
    let before = null, after = null;
    try {
      fs.writeFileSync(poolPath, JSON.stringify({ version: 1, byCwd: { [c.input.tmpCwd]: { cursor: 0, lastCreatedAtMs: 1, seeds: [{ id: "ses_gt_tmp", createdAtMs: 1, uses: 0 }] } } }), "utf8");
      before = inspectDevecoSeedPool(poolPath);
      const pool = JSON.parse(fs.readFileSync(poolPath, "utf8"));
      pool.byCwd[c.input.realCwd] = { cursor: 0, lastCreatedAtMs: 2, seeds: [{ id: "ses_gt_real", createdAtMs: 2, uses: 0 }] };
      fs.writeFileSync(poolPath, JSON.stringify(pool), "utf8");
      after = inspectDevecoSeedPool(poolPath);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
    const actual = {
      ok: Boolean(before?.ok && after?.ok),
      totalCwds: before?.totalCwds,
      realCwds: before?.realCwds,
      totalSeeds: before?.totalSeeds,
      realSeeds: before?.realSeeds,
      warning: before?.warning,
      realSeedsAfter: after?.realSeeds,
      warningAfterReal: after?.warning,
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "deveco_seed_warm_banner") {
    const devCtlSrc = readText(path.join(SCRIPT_DIR, "..", "..", "antigravity-command-deveco", "scripts", "deveco_ctl.mjs"));
    const actual = {
      stripped: stripDevecoMemoryBanner(c.input.rawReply),
      hasLocalSessionDbImport: /import\s*\{[^}]*verifyCleanSeed[^}]*\}\s*from\s*["']\.\/deveco_sessiondb\.mjs["']/.test(devCtlSrc),
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "workbuddy_hy41") {
    const freeMeta = validateWorkbuddyModel("hy4.1-flash");
    let paidBlocked = false;
    try { validateWorkbuddyModel("hy4.1-flash-paid", { allowCredits: false }); } catch (e) { paidBlocked = /HARNESS_CREDIT_BLOCKED/.test(String(e?.message || e)); }
    const ladder = resolveWbLadder({ tier: "light", noPaidFallback: true, state: { paused: {} }, nowMs: 1 });
    const actual = {
      hy41Free: freeMeta.tier === "free" && freeMeta.usesCredits === false,
      hy41PaidBlocked: paidBlocked,
      noPaidFirst: ladder.active[0]?.modelId || null,
      noPaidCount: ladder.active.length,
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "glm_deveco_cwf_policy") {
    const out = buildGlmOrchestratorPrompt(c.input.prompt || "task", "/tmp", "");
    const actual = {
      mentionsDevecoDwfLite: /dwf_lite\.mjs.*--backend deveco/.test(out),
      warnsNativeCwfBurnsGlm: /instead of native CreateWorkflow/.test(out),
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  if (c.kind === "hmcode_watch_grace") {
    // M35: replays the REAL exported watch-grace policy from hmcode_ctl.mjs. Pure functions, no sockets, no ledger.
    const { startMs, deadlineMs, timeoutSec, stallSec, maxWatchSec, probes } = c.input;
    const activeWindowMs = computeWatchActiveWindowMs(stallSec);
    const actual = {
      activeWindowMs,
      activeWindowLeStall: activeWindowMs <= Number(stallSec) * 1000,
      extend: Object.fromEntries(probes.map((p) => [p.name, shouldExtendWatchGrace({ nowMs: p.nowMs, startMs, deadlineMs, lastActivityMs: p.lastActivityMs, timeoutSec, stallSec, maxWatchSec })])),
    };
    return { actual, fails: checkExpect(actual, c.expect) };
  }
  const p = buildDispatchPlan(planOpts(c.input));
  const actual = {
    reason: p.reason,
    planLength: p.plan.length,
    plan0Backend: p.plan[0]?.backend,
    plan0DwfLite: Boolean(p.plan[0]?.dwfLite),
    geminiFallbackActive: Boolean(p.geminiFallback?.active),
    recommendedSubagentModel: p.geminiFallback?.recommendedSubagentModel || null,
    recommendedSubagentModelCore: null,
    earliestResetTarget: p.geminiFallback?.earliestResetTarget || null,
  };
  // M36: for the all-lanes-full case, also evaluate tier=core/mode=edit to assert "flash".
  if (c.id === "gt_all_lanes_full_returns_gemini_fallback_ladder") {
    const pCore = buildDispatchPlan({ ...planOpts(c.input), tier: "core", mode: "edit" });
    actual.recommendedSubagentModelCore = pCore.geminiFallback?.recommendedSubagentModel || null;
  }
  return { actual, fails: checkExpect(actual, c.expect) };
}

export const GT_EXPECTED_IDS = [
  "gt_401_workbuddy_failover", "gt_glm_orch_on_core_edit_offpeak", "gt_glm_orch_on_core_readonly_offpeak",
  "gt_glm_orch_on_weekday_peak_1500", "gt_glm_orch_child_depth_1_no_recursion", "gt_glm_orch_explicit_no_flag",
  "gt_glm_orch_with_allow_arc_overflow", "gt_dwf_lite_when_openrouter_full", "gt_subq_before_weekly_glm",
  "gt_glm_orch_explicit_flag_depth_1_blocked", "gt_dwf_lite_auto_passes_no_glm_orchestrator", "gt_dual_contract_idempotent",
  "gt_deveco_rate_exceeded_short_20s_pause", "gt_deveco_seed_pool_strict_same_cwd", "gt_doctor_detects_tmp_only_deveco_seed_pool",
  "gt_deveco_seed_warm_memory_banner_and_local_import", "gt_workbuddy_hy41_flash_free_and_paid_blocked",
  "gt_glm_orch_prefers_deveco_dwf_lite_over_native_cwf", "gt_hmcode_watch_grace_covers_glm_thinking_gap",
  "gt_all_lanes_full_returns_gemini_fallback_ladder",
];

export function runGtReplay() {
  const fixture = JSON.parse(readText(GT_FIXTURE_PATH) || "{}");
  const cases = Array.isArray(fixture.cases) ? fixture.cases : [];
  const results = {};
  const failures = [];
  const ids = new Set(cases.map((c) => c.id));
  for (const id of GT_EXPECTED_IDS) if (!ids.has(id)) failures.push(`missing_case:${id}`);
  for (const c of cases) {
    let fails = [];
    try {
      fails = replayCase(c).fails;
    } catch (e) {
      fails = [`threw: ${e?.message || e}`];
    }
    results[c.id] = fails.length === 0;
    if (fails.length) failures.push(`${c.id}: ${fails.join(", ")}`);
  }
  return { ok: cases.length >= 15 && failures.length === 0, count: cases.length, results, failures };
}

/** M33: recursion fuse + ARC attachment on the GLM path + the secret/no-self-audit reminder + data-driven GT replay. */
export function M33_orchRecursionFuseArcAndGtReplay() {
  const results = {};
  const plannerSrc = readText(path.join(SCRIPT_DIR, "dispatch_planner.mjs"));
  const ctlSrc = readText(path.join(SCRIPT_DIR, "dispatch_ctl.mjs"));
  const prompt = buildGlmOrchestratorPrompt("do the task", "/tmp", "");

  // (a) planner accepts the fuse inputs and gates the GLM orchestrator path on both.
  results.plannerHasRecursionFuse = /noGlmOrchestrator = false/.test(plannerSrc) &&
    /orchDepth = Number\(process\.env\.ARD_ORCH_DEPTH \|\| 0\)/.test(plannerSrc) &&
    /glmOrchActive && !noGlmOrchestrator && Number\(orchDepth\) < 1/.test(plannerSrc) &&
    /return attachArcIfAllowed\(\{ strategy, timeInfo, tier: "core"/.test(plannerSrc);

  // (b) ctl forwards --no-glm-orchestrator and increments ARD_ORCH_DEPTH for GLM-orchestrated children.
  results.ctlForwardsFuseAndIncrementsDepth = /noGlmOrchestrator: Boolean\(flags\["no-glm-orchestrator"\]\)/.test(ctlSrc) &&
    /ARD_ORCH_DEPTH: String\(Number\(process\.env\.ARD_ORCH_DEPTH \|\| 0\) \+ 1\)/.test(ctlSrc) &&
    /step\.glmOrchestrator === true \? \{ \.\.\.process\.env, ARD_ORCH_DEPTH/.test(ctlSrc) &&
    /env = process\.env \}/.test(ctlSrc);

  // (c) prompt carries the auto-inherit + never-GLM-audit-GLM + never-read-secrets sentence.
  results.promptHasSecretAndNoSelfAuditReminder = /ARD_ORCH_DEPTH=1/.test(prompt) &&
    /NEVER use GLM\/GLM-5\.3-Flash to audit GLM/.test(prompt) &&
    /NEVER read signer keys or \.env/.test(prompt);

  // (d) every deterministic GT replay case from references/ard_gt_replay.json passes.
  const gt = runGtReplay();
  results.gtReplayAllCases = gt.ok;
  Object.assign(results, gt.results);

  const ok = Object.values(results).every(Boolean);
  return { ok, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") + (gt.failures.length ? ` FAILURES=[${gt.failures.join(" | ")}]` : "") };
}

/** M34: DevEco tmp-only seed-pool doctor visibility + 4 new GT replay cases (16/16). */
export function M34_devecoSeedPoolDoctorVisibility() {
  const doctorSrc = readText(path.join(SCRIPT_DIR, "dispatch_doctor.mjs"));
  const gt = runGtReplay();
  const fresh = inspectDevecoSeedPool(path.join(os.tmpdir(), `ard-gt-missing-${process.pid}-${Date.now()}.json`));
  const issueLines = doctorSrc.split("\n").filter((l) => /issues\.push\(/.test(l) && /devecoSeedPool|no_non_tmp_deveco_seeds/.test(l));
  return {
    ok: gt.ok && gt.count >= 16 &&
      GT_EXPECTED_IDS.every((id) => gt.results[id] === true) &&
      /export function inspectDevecoSeedPool\(poolPath\)/.test(doctorSrc) &&
      /devecoSeedPool:\s*inspectDevecoSeedPool\(\)/.test(doctorSrc) &&
      issueLines.length === 0 &&
      fresh.ok && fresh.realSeeds === 0 && fresh.warning === "no_non_tmp_deveco_seeds",
    gtCount: gt.count,
    failures: gt.failures,
  };
}

/** M35: hmcode watch grace "still active" window scales with --stall-sec (clamped 60s..240s) instead of a hardcoded 60s that stopped live
 *  GLM-5.4 sessions mid-thought (watch_timeout_auto_stopped at a 240-360s deadline); GLM-orchestrator dispatch passes watch a >=600s
 *  --timeout floor; GT replay 19/19. Hermetic: source reads + pure functions, zero tokens, zero network. */
export function M35_watchGraceCoversGlmThinkingGap() {
  const results = {};
  const hmSrc = readText(path.join(SCRIPT_DIR, "..", "..", "antigravity-command-hmcode", "scripts", "hmcode_ctl.mjs"));
  const ctlSrc = readText(path.join(SCRIPT_DIR, "dispatch_ctl.mjs"));

  // (a) both watch decision points call the exported helpers and the retired 60s rule is gone (needles are split so this file never self-matches).
  const retired = ["const activeRecently = silentMs < 60_" + "000;", "lastActivityMs < 60_" + "000 && Date.now() - startMs < maxWatchSec"];
  results.watchCallSitesUseScalingWindow = /export function computeWatchActiveWindowMs\(stallSec = 360\)/.test(hmSrc) &&
    /export function shouldExtendWatchGrace\(/.test(hmSrc) &&
    /if \(shouldExtendWatchGrace\(\{ nowMs: Date\.now\(\), startMs, deadlineMs, lastActivityMs, timeoutSec, stallSec, maxWatchSec \}\)\) \{/.test(hmSrc) &&
    /const activeRecently = silentMs < computeWatchActiveWindowMs\(stallSec\);/.test(hmSrc) &&
    retired.every((n) => !hmSrc.includes(n));

  // (b) GLM-orchestrator watch floor: declared once from flags + step.glmOrchestrator, passed to watch --timeout verbatim, and the outer
  //     kill-timer spans the multi-grace ceiling of that value (M31 (j) evaluates the same expression for both paths).
  const decl = ctlSrc.match(/const watchTimeoutSec = ([^;\n]+);/)?.[1] || "";
  const evalDecl = (t, glm) => { try { return Number(new Function("flags", "step", `const watchTimeoutSec = ${decl}; return watchTimeoutSec;`)({ timeout: t }, { glmOrchestrator: glm })); } catch { return NaN; } };
  results.glmOrchestratorWatchFloor600s = decl.includes("step.glmOrchestrator === true") &&
    /"--timeout", String\(watchTimeoutSec\)\]/.test(ctlSrc) &&
    /hmcode\.script, wArgs, \{ timeoutSec: Math\.max\(1800, watchTimeoutSec \* 3\) \+ 60 \}/.test(ctlSrc) &&
    [60, 240, 360, 480, 599].every((t) => evalDecl(t, true) === 600) &&
    [undefined, 600, 1800, 5400].every((t) => evalDecl(t, true) === Number(t || 1800)) &&
    [undefined, 60, 240, 480, 1800].every((t) => evalDecl(t, false) === Number(t || 1800));

  // (c) incident replay from references/ard_gt_replay.json against the REAL exported policy.
  const gt = runGtReplay();
  results.gtReplayAllCases = gt.ok && gt.count >= 19;
  results.gt_hmcode_watch_grace_covers_glm_thinking_gap = gt.results.gt_hmcode_watch_grace_covers_glm_thinking_gap === true;

const ok = Object.values(results).every(Boolean);
return { ok, results, gtCount: gt.count, failures: gt.failures };
}

/** M36: All-Lanes-Full Gemini Self-Regulation Fallback — when ALL external ARD lanes are paused/exhausted,
 *  an empty plan must carry a structured geminiFallback ladder so Gemini self-regulates instead of stalling.
 *  Hermetic: zero tokens, zero network, no live backends. */
export function M36_allLanesFullGeminiFallback() {
  const gt = runGtReplay();
  const c = gt.results.gt_all_lanes_full_returns_gemini_fallback_ladder === true;
  const plan = buildDispatchPlan(planOpts({ tier: "light", mode: "edit", dateInput: "2026-12-25T23:00:00+08:00", configGlmPlan: "off", dvPaused: 20, wbPaused: 7200, hmPaused: 3600 }));
  const planCore = buildDispatchPlan({ ...planOpts({ tier: "core", mode: "edit", dateInput: "2026-12-25T23:00:00+08:00", configGlmPlan: "off", dvPaused: 20, wbPaused: 7200, hmPaused: 3600 }), tier: "core", mode: "edit" });
  const checks = {
    gtCase20Pass: c === true,
    planEmptyLight: plan.plan.length === 0,
    fallbackActive: Boolean(plan.geminiFallback?.active),
    flashLiteForLight: plan.geminiFallback?.recommendedSubagentModel === "flash_lite",
    flashForCoreEdit: planCore.geminiFallback?.recommendedSubagentModel === "flash",
    resetTargetDeveco: String(plan.geminiFallback?.earliestResetTarget || "").startsWith("deveco:"),
    resetBjtPresent: typeof plan.geminiFallback?.earliestFreeResetBjt === "string" && plan.geminiFallback?.earliestFreeResetBjt !== null,
  };
  const ok = Object.values(checks).every(Boolean);
  return { ok, gtCount: gt.count, checks, failures: gt.failures };
}
