/**
 * dispatch_planner.mjs — Single-Source Weighted Backend Planner (WorkBuddy <-> DevEco <-> hmcode)
 *
 * - ZERO active LLM probes (reads local backend passive pause files only -> 0 tokens).
 * - Single-layer pause source: each backend owns its own pause state.
 * - Peak (14:00–18:00): weighted across ALL real active pools (`WB:1` + `DevEco:1` + `hmcode:K`) + normalized least-in-flight.
 * - Priority: L0 Start Plan -> L1 expiring 5h (MiniMax) -> L2a free daily DevEco -> paid BigModel Individual overflow -> WorkBuddy -> L3 SubQ.
 * - Free daily DevEco ALWAYS burns before paid BigModel Individual; once DevEco is saturated it overflows to multi-plan SWRR.
 * - Precise failover classifier: NEVER double-burns tokens on task/prompt/max-turns logic failures!
 */

import fs from "node:fs";
import path from "node:path";

import {
  checkPaused as checkDevecoPaused,
  DEFAULT_MODEL as DEVECO_DEFAULT_MODEL,
  DEVECO_DATA_DIR,
  readState as readDevecoState,
} from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import {
  buildTimeAwareLadder,
  getBeijingTimeInfo,
  readConfiguredHmcodeProviders,
  readPoolSchedulerState,
} from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import {
  readState as readWorkbuddyState,
  resolveModelLadderForTier as resolveWorkbuddyLadder,
} from "../../antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";
import {
  countInflightByBackend,
  DISPATCH_INFLIGHT_PATH,
  readActiveHmcodeDwfCount,
  readDispatchState,
  readInflightLeases,
} from "./dispatch_state.mjs";
import { buildSmoothWeightedSequence, DEFAULT_POOL_CAPS, readCapacityProfile } from "./dispatch_capacity.mjs";
import { DEFAULT_MAC_OVERFLOW_THRESHOLD, evaluateArcOverflow, probeArcAiCapacity } from "./dispatch_arc.mjs";

export function isChannelOrQuotaFailure({ exitCode, timedOut = false, reason = "", error = "", stderr = "" } = {}) {
  if (exitCode === 2) return false;
  if (timedOut || [3, 6, 124].includes(exitCode)) return true;
  const blob = `${reason} ${error} ${stderr}`;
  if (/max.?turns|MaxTurnsExceeded|invalid.*usage|invalid --|syntax error|permission denied/i.test(blob)) return false;
  return /429|401|authentication.?required|unauthorized|2056|2062|1310|1302|502|503|504|empty.?stdout|quota|rate.?limit|rate.?exceeded|rpm|exhausted|insufficient|overloaded|unavailable|auth_required|pool_paused|all_candidates_failed|all_ladder_candidates_failed|all_activity_stalled|timeout|econnrefused|econnreset|epipe|broken pipe|enoent|local-ctl\.sock|socket/i.test(
    blob
  );
}

/** Pure M29 helper: inject a concise 2-line DWF-lite hint (idempotent; triggers DevEco 300s stall fuse). */
export function buildDwfLitePrompt(prompt, backend = "auto", cwd = "") {
  const text = String(prompt || "");
  if (/dwf_lite/i.test(text)) return text;
  const be = ["deveco", "workbuddy"].includes(backend) ? backend : "auto";
  const dir = cwd ? String(cwd) : "<cwd>";
  return `${text}\n[DWF-LITE] Run DWF headlessly: node $HOME/.agents/skills/antigravity-workflow-lite/scripts/dwf_lite.mjs run <script.dwf.ts> --backend ${be} --cwd ${dir} --out <out.json>\n[DWF-LITE] Honor DWF_DEPTH recursion fuse; NEVER use CreateWorkflow/DWF.`;
}

// M33: pure prompt builders live in dispatch_ssot.mjs (keeps every script <= 500 lines); re-exported for existing imports.
import { applyReportContract, buildGlmOrchestratorPrompt } from "./dispatch_ssot.mjs";
// M36: buildGeminiSelfFallback (all-lanes-full Gemini self-regulation fallback).
import { buildGeminiSelfFallback } from "./dispatch_ssot.mjs";
export { applyReportContract, buildGlmOrchestratorPrompt, buildGeminiSelfFallback } from "./dispatch_ssot.mjs";

export function buildDispatchPlan({
  config,
  tier = "light",
  mode = "yolo",
  sessionId = null,
  requireDwf = false,
  requireHmcodeUi = false,
  explicitBackend = null,
  allowCredits = false,
  noPaidFallback = false,
  glmPlan = undefined,
  glmOrchestrator = false,
  noGlmOrchestrator = false,
  orchDepth = Number(process.env.ARD_ORCH_DEPTH || 0),
  startPlan = undefined,
  allowArc = false,
  arcHost = "auto",
  arcCapacity = undefined,
  macLoadThreshold = DEFAULT_MAC_OVERFLOW_THRESHOLD,
  workbuddyState = null,
  devecoState = null,
  devecoAuthPresent = null,
  hmcodeSchedulerState = null,
  hmcodeProviders = null,
  hmcodeLiveStartPlan = null,
  dispatchState = null,
  inflightLeases = null,
  hmcodeActiveDwfCount = null,
  capacityProfile = undefined,
  dateInput = undefined,
  nowMs = Date.now(),
} = {}) {
  const cfg = config;
  const timeInfo = getBeijingTimeInfo(dateInput);
  const normTier = String(tier || "light").toLowerCase() === "core" ? "core" : "light";
  const normMode = String(mode || "yolo").trim().toLowerCase();
  const isReadonlyMode = ["readonly", "inspect", "none", "text"].includes(normMode);
  const strategy = String(cfg.strategy || "balanced").toLowerCase();
  const isEnabled = (name) => Boolean(cfg.backends?.[name]?.enabled);

  const skipped = [];
  for (const [k, v] of Object.entries(cfg.backends || {})) {
    if (!v.enabled) skipped.push({ backend: k, reason: v.disabledReason || "disabled" });
  }

  let preferredBackend = null;
  if (explicitBackend && explicitBackend !== "auto") {
    const b = String(explicitBackend).toLowerCase();
    if (b === "arc") {
      if ((sessionId && /^sess_/i.test(String(sessionId))) || requireDwf) {
        throw new Error("ARC_INCOMPATIBLE_WITH_SESSION_OR_DWF: --backend arc cannot run sess_* or --require-dwf (use local hmcode).");
      }
      return { strategy, timeInfo, tier: normTier, mode: normMode, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "explicit_backend_arc", plan: [{ backend: "arc", host: String(arcHost || "auto"), detail: `explicit (--backend arc, host=${arcHost || "auto"})` }], skipped };
    }
    if (!cfg.backends?.[b]) throw new Error(`UNKNOWN_BACKEND: "${b}". Known: ${Object.keys(cfg.backends || {}).join(", ")}, arc`);
    if (!isEnabled(b)) throw new Error(`BACKEND_DISABLED: "${b}" is disabled in backends.json (${cfg.backends[b].disabledReason || "disabled"}).`);
    preferredBackend = b;
  }

  if (sessionId && /^sess_/i.test(String(sessionId))) {
    if (!isEnabled("hmcode")) throw new Error("BACKEND_DISABLED: hmcode is required for sess_* sessions.");
    return { strategy, timeInfo, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "existing_zcode_sqlite_session", plan: [{ backend: "hmcode", detail: `Existing db.sqlite session ${sessionId}` }], skipped };
  }

  // Read single-source local backend states (0 probes, 0 tokens!)
  const wbSt = workbuddyState || readWorkbuddyState();
  const dvSt = devecoState || readDevecoState();
  const dvAuthOk = devecoAuthPresent !== null ? Boolean(devecoAuthPresent) : fs.existsSync(path.join(DEVECO_DATA_DIR, "auth.json"));
  const hmSt = hmcodeSchedulerState || readPoolSchedulerState();
  const hmProv = hmcodeProviders || readConfiguredHmcodeProviders();
  const dSt = dispatchState || readDispatchState();
  const leases = inflightLeases !== null ? inflightLeases : readInflightLeases(DISPATCH_INFLIGHT_PATH, nowMs);
  const inflight = countInflightByBackend(leases);
  const liveHmDwfs =
    hmcodeActiveDwfCount !== null
      ? Math.max(0, Number(hmcodeActiveDwfCount) || 0)
      : inflightLeases !== null
        ? 0
        : readActiveHmcodeDwfCount(undefined, nowMs);
  const effectiveInflight = {
    ...inflight,
    hmcode: (inflight.hmcode || 0) + liveHmDwfs,
  };
  const macInflightTotal = leases.length + liveHmDwfs;
  const attachGeminiFallbackIfEmpty = (planObj) =>
    Array.isArray(planObj.plan) && planObj.plan.length === 0
      ? { ...planObj, geminiFallback: buildGeminiSelfFallback({ tier: normTier, mode: normMode, wbSt, dvSt, hmSt, nowMs }) }
      : planObj;

  const attachArcIfAllowed = (planObj, { forceTail = false } = {}) => {
    if (!allowArc) return attachGeminiFallbackIfEmpty(planObj);
    const cap = arcCapacity !== undefined ? arcCapacity : probeArcAiCapacity({ nowMs });
    const ev = evaluateArcOverflow({ allowArc, sessionId, requireDwf, macInflightTotal, macLoadThreshold, arcCapacity: cap, localPlanCount: planObj.plan.length });
    let out;
    if (ev.mode === "primary" && !forceTail) {
      out = { ...planObj, reason: `${planObj.reason}+arc_overflow`, plan: [{ backend: "arc", host: String(arcHost || "auto"), bestHost: ev.bestHost, macInflightTotal, detail: `auto overflow to ARC (Mac load ${macInflightTotal}>=${macLoadThreshold})` }, ...planObj.plan] };
    } else if (ev.mode === "failover_tail" || (ev.mode === "primary" && forceTail)) {
      out = { ...planObj, plan: [...planObj.plan, { backend: "arc", host: String(arcHost || "auto"), bestHost: ev.bestHost, detail: ev.mode === "primary" ? "ARC failover tail (explicit --backend keeps its first slot)" : "ARC failover tail (--allow-arc)" }] };
    } else if (ev.mode === "full") {
      out = { ...planObj, skipped: [...planObj.skipped, { backend: "arc", reason: ev.reason }] };
    } else {
      out = planObj;
    }
    return attachGeminiFallbackIfEmpty(out);
  };

  const wbEnabled = isEnabled("workbuddy");
  const dvEnabled = isEnabled("deveco");
  const hmEnabled = isEnabled("hmcode");

  // WorkBuddy credits are user-authorized for deepseek-v4.1-flash (light starts hy4flash-free -> deepseek-v4.1-flash; core starts deepseek-v4.1-flash); only explicit --no-paid-fallback restricts to hy4flash-free!
  const wbDefaultFreeOnly = Boolean(noPaidFallback);
  const wbLadder = wbEnabled ? resolveWorkbuddyLadder({ tier: normTier, allowCredits, noPaidFallback: wbDefaultFreeOnly, state: wbSt, nowMs }) : { active: [], skippedPaused: [] };
  const wbFreeLadder = wbEnabled ? resolveWorkbuddyLadder({ tier: "light", noPaidFallback: true, state: wbSt, nowMs }) : { active: [], skippedPaused: [] };
  const wbAvailable = wbEnabled && wbLadder.active.length > 0;
  const wbFreeAvailable = wbEnabled && wbFreeLadder.active.length > 0;
  if (wbEnabled && !wbAvailable) skipped.push({ backend: "workbuddy", reason: `paused_for_tier_${normTier}` });

  const dvPause = dvEnabled ? checkDevecoPaused(DEVECO_DEFAULT_MODEL, dvSt, nowMs) : null;
  const dvAvailable = dvEnabled && dvAuthOk && !dvPause;
  if (dvEnabled && !dvAvailable) skipped.push({ backend: "deveco", reason: !dvAuthOk ? "no_huawei_oauth_auth_json" : `paused (${dvPause?.reason || "paused"})` });

  const glmMode = String(glmPlan || cfg.glmPlan || "auto").trim().toLowerCase();
  const spMode = String(startPlan || cfg.startPlan || "on").trim().toLowerCase();
  const allowPersonalGlm = glmMode === "on" ? true : glmMode === "off" ? false : !timeInfo.isBigModelPeak;
  const hmRes = hmEnabled ? buildTimeAwareLadder({ dateInput, tier: normTier, configuredProviders: hmProv, schedulerState: hmSt, liveStartPlan: hmcodeLiveStartPlan, glmPlan: glmMode, startPlan: spMode, bailianTokenPlan: cfg.bailianTokenPlan, bailianApi: cfg.bailianApi, opencodeGoPlan: cfg.opencodeGoPlan, nowMs }) : { ladder: [], pausedPools: [], startPlanCount: 0, bigmodelAvailableCount: 0, l1FreePoolIds: [], l2FreePoolIds: [], l3FreePoolIds: [] };
  const hmActiveFreeCount = new Set(hmRes.ladder.filter((x) => x.tier === "free" && x.poolId).map((x) => x.poolId)).size;
  const hmBigModelReady = hmEnabled && Number(hmRes.bigmodelAvailableCount || 0) > 0;
  const hmL1ExpiringPools = hmEnabled ? (hmRes.l1FreePoolIds || []) : [];
  const hmHasFreeL2Ready = hmEnabled && (hmRes.l2FreePoolIds || []).length > 0;
  const hmHasL2Ready = hmHasFreeL2Ready || hmBigModelReady; // paid BigModel is drained by the explicit L2a DevEco-first guard below

  // M29: --require-dwf must NOT hardcode hmcode. Route DWF-lite to daily-free headless backends (DevEco/WorkBuddy)
  // BEFORE burning weekly BigModel GLM when hmcode has no active OpenRouter daily-free pool (or its top is weekly GLM).
  if (requireDwf) {
    if (!isEnabled("hmcode")) throw new Error("BACKEND_DISABLED: hmcode is required for --require-dwf.");
    const base = { strategy, timeInfo, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1 };
    const direct = [{ backend: "hmcode", detail: "Requires ZCode Dynamic Workflow" }];
    if (preferredBackend === "hmcode" || requireHmcodeUi === true) return { ...base, reason: "requires_dynamic_workflow", plan: direct, skipped };
    const hmLadder = hmRes.ladder || [];
    const hasOrDailyFree = hmLadder.some((x) => x.tier === "free" && (/^openrouter/i.test(String(x.poolId || "")) || /^(openrouter-provider-1|openrouter-provider-2)/.test(String(x.providerId || ""))));
    const topIsWeeklyGlm = hmLadder[0]?.tier === "bigmodel-personal";
    if ((topIsWeeklyGlm || !hasOrDailyFree) && (dvAvailable || wbFreeAvailable)) {
      const plan = [];
      if (dvAvailable) plan.push({ backend: "deveco", dwfLite: true, detail: "DWF-lite via DevEco daily-free before weekly GLM" });
      if (wbFreeAvailable) plan.push({ backend: "workbuddy", dwfLite: true, detail: "DWF-lite via WorkBuddy daily-free before weekly GLM" });
      if (hmEnabled) plan.push({ backend: "hmcode", detail: "Native DWF fallback" });
      return { ...base, reason: "dwf_lite_free_before_glm", plan, skipped };
    }
    return { ...base, reason: "requires_dynamic_workflow", plan: direct, skipped };
  }

  // M31: --glm-orchestrator — off-peak GLM-5.4 mini-coordinator (burns weekly quota before expiry); NEVER on 2x peak (14:00-18:00).
  // SSOT toggle backends.json glmOrchestrator=on activates it for --tier core without an explicit --backend; peak / glmPlan=off guards still apply.
  // M31 nit: the global toggle must NOT hijack readonly/inspect/none/text requests (they stay on the free native readonly backends below);
  // only an explicit --glm-orchestrator flag opts a readonly request into GLM-5.4.
  const glmOrchActive = Boolean(glmOrchestrator || (cfg.glmOrchestrator === "on" && normTier === "core" && !preferredBackend && !isReadonlyMode));
  // M33 recursion fuse: a child spawned by GLM-5.4 (ARD_ORCH_DEPTH >= 1) or an explicit --no-glm-orchestrator ALWAYS falls
  // through to the free-first L0-L3 ladder — never recursively back to GLM-5.4. --allow-arc Mac-load overflow still applies.
  if (glmOrchActive && !noGlmOrchestrator && Number(orchDepth) < 1 && !sessionId && hmEnabled && !timeInfo.isBigModelPeak && glmMode !== "off") {
    const plan = [
      { backend: "hmcode", glmOrchestrator: true, explicitModel: "account:bigmodel-individual-coding-plan/GLM-5.4", detail: "Off-peak GLM-5.4 mini-coordinator (uses weekly quota before expiry)" },
      ...(dvAvailable ? [{ backend: "deveco", detail: "Free failover if GLM-5.4 unavailable" }] : []),
      ...(wbFreeAvailable ? [{ backend: "workbuddy", freeOnly: true, detail: "Free failover if GLM-5.4 unavailable" }] : []),
    ];
    return attachArcIfAllowed({ strategy, timeInfo, tier: "core", zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "glm_orchestrator_offpeak", plan, skipped });
  }

  // Capacity-calibrated ticket weights (history-derived safe concurrency) replace mechanical 1:1:N. Legacy 1:1:N only if ARD_CAPACITY_OFF=1 / profile===null.
  const capProf = capacityProfile === undefined ? (process.env.ARD_CAPACITY_OFF ? null : readCapacityProfile({ autoCalibrate: true })) : capacityProfile;
  const hmL1SafeConc = hmL1ExpiringPools.reduce((sum, id) => {
    const baseCap = DEFAULT_POOL_CAPS[id]?.safeConc || 3;
    const profW = capProf?.pools?.[id]?.weight;
    return sum + Math.max(1, profW !== undefined && Number(profW) > 0 ? Math.min(baseCap, Math.round(Number(profW))) : baseCap);
  }, 0);
  const hmPoolIds = new Set(hmRes.ladder.filter((x) => x.poolId && (!allowPersonalGlm ? x.tier === "free" : true)).map((x) => x.poolId));
  const capHm = capProf ? (hmPoolIds.size === 0 ? 0 : Math.max(1, Math.round([...hmPoolIds].reduce((s, id) => s + Math.max(1, Number(capProf.pools?.[id]?.weight || 1)), 0) / 2))) : null;
  const capWb = capProf ? Math.max(1, Number(capProf.backends?.workbuddy?.weight || 1)) : 1;
  const capDv = capProf ? Math.max(1, Number(capProf.backends?.deveco?.weight || 1)) : 1;

  const makeStep = (name, freeOnly = false) => {
    if (name === "workbuddy") {
      const models = freeOnly ? wbFreeLadder.active.map((x) => x.modelId) : wbLadder.active.map((x) => x.modelId);
      return { backend: "workbuddy", freeOnly, activeModels: models, inflight: effectiveInflight.workbuddy || 0 };
    }
    if (name === "deveco") return { backend: "deveco", model: DEVECO_DEFAULT_MODEL, inflight: effectiveInflight.deveco || 0 };
    return {
      backend: "hmcode",
      window: timeInfo.window,
      activeFreePools: hmActiveFreeCount,
      pausedFreePools: (hmRes.pausedPools || []).length,
      ...(hmRes.startPlanCount > 0 ? { startPlanActiveModels: hmRes.startPlanModels.map((x) => x.modelId) } : {}),
      inflight: effectiveInflight.hmcode || 0,
      ...(liveHmDwfs > 0 ? { activeDwfs: liveHmDwfs } : {}),
    };
  };

  if (preferredBackend) {
    // Honor --backend as FIRST preference while preserving peak 0-credit guard and automatic failover tail
    // (pass --no-fallback if single-backend strict locking is truly desired).
    const wbPrefFreeOnly = wbDefaultFreeOnly;
    const tailOrder = ["hmcode", "deveco", "workbuddy"].filter((x) => {
      if (x === preferredBackend) return false;
      if (x === "workbuddy") return wbPrefFreeOnly ? wbFreeAvailable : wbAvailable;
      if (x === "deveco") return dvAvailable;
      return hmEnabled;
    });
    const plan = [makeStep(preferredBackend, preferredBackend === "workbuddy" ? wbPrefFreeOnly : false), ...tailOrder.map((x) => makeStep(x, x === "workbuddy" ? wbPrefFreeOnly : false))];
    return attachArcIfAllowed({ strategy, timeInfo, tier: normTier, mode: normMode, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: `explicit_backend_${preferredBackend}`, plan, skipped }, { forceTail: true });
  }

  if (strategy === "priority") {
    const wbPrioFreeOnly = wbDefaultFreeOnly;
    const wbPrioReady = wbPrioFreeOnly ? wbFreeAvailable : wbAvailable;
    const plan = [];
    for (const name of cfg.priority || ["workbuddy", "deveco", "hmcode"]) {
      if (name === "workbuddy" && wbPrioReady) plan.push(makeStep("workbuddy", wbPrioFreeOnly));
      if (name === "deveco" && dvAvailable) plan.push(makeStep("deveco"));
      if (name === "hmcode" && hmEnabled) plan.push(makeStep("hmcode"));
    }
    return attachArcIfAllowed({ strategy, timeInfo, tier: normTier, zeroProbe: true, totalPeakTickets: Math.max(1, plan.length), totalOffPeakLight: Math.max(1, plan.length), reason: plan[0] ? `priority_${plan[0].backend}_first` : "no_enabled_backend", plan, skipped });
  }

  // Strategy A: `balanced` (Weighted by Real Active Pools + Normalized Least-In-Flight!)
  // P0-1/P0-2 Native Headless Read-Only Routing:
  // DevEco (--agent plan) & WorkBuddy (--allowedTools ... --permission-mode dontAsk) support TRUE headless zero-popup read-only
  // without granting full permissions; hmcode (ZCode V4) has NO headless readonly sandbox. Prefer native readonly backends FIRST!
  if (isReadonlyMode) {
    const roWbFreeOnly = wbDefaultFreeOnly;
    const roWbReady = roWbFreeOnly ? wbFreeAvailable : wbAvailable;
    const nativeRo = [...(dvAvailable ? ["deveco"] : []), ...(roWbReady ? ["workbuddy"] : [])];
    if (nativeRo.length > 0) {
      const rrRo = nativeRo[dSt.offPeakLightCursor % nativeRo.length];
      nativeRo.sort((a, b) => {
        const diff = (effectiveInflight[a] || 0) - (effectiveInflight[b] || 0);
        if (diff !== 0) return diff;
        return a === rrRo ? -1 : b === rrRo ? 1 : 0;
      });
      const plan = nativeRo.map((b) => makeStep(b, b === "workbuddy" ? roWbFreeOnly : false));
      if (hmEnabled) plan.push(makeStep("hmcode"));
      return attachArcIfAllowed({
        strategy,
        timeInfo,
        tier: normTier,
        mode: normMode,
        zeroProbe: true,
        totalPeakTickets: 1,
        totalOffPeakLight: nativeRo.length,
        reason: `readonly_native_headless_${nativeRo[0]}`,
        plan,
        skipped,
      });
    }
  }

  // L0 — Active daily Start Plan (off-peak, expires at midnight; governed by startPlan=on|off, NEVER blocked by glmPlan=off!) -> burn FIRST!
  if (hmRes.startPlanCount > 0 && !timeInfo.isBigModelPeak) {
    const order = ["hmcode", ...(dvAvailable ? ["deveco"] : []), ...(wbAvailable ? ["workbuddy"] : [])];
    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "balanced_offpeak_start_plan_first", plan: order.map((b) => makeStep(b, b === "workbuddy" ? wbDefaultFreeOnly : false)), skipped });
  }

  // L1 — Expiring 5h Rolling Pools (MiniMax ALWAYS; OpenCode DS4.1 OFF-2x): burn BEFORE daily/unlimited pools until hmcode inflight reaches L1 safeConc!
  if (hmL1ExpiringPools.length > 0 && (effectiveInflight.hmcode || 0) < hmL1SafeConc) {
    const wbL1FreeOnly = wbDefaultFreeOnly;
    const wbL1Ready = wbL1FreeOnly ? wbFreeAvailable : wbAvailable;
    const l1Tail = [...(dvAvailable ? ["deveco"] : []), ...(wbL1Ready ? ["workbuddy"] : [])];
    const plan = [{ ...makeStep("hmcode"), priorityTier: "L1", l1Pools: hmL1ExpiringPools, l1SafeConc: hmL1SafeConc }, ...l1Tail.map((b) => makeStep(b, b === "workbuddy" ? wbL1FreeOnly : false))];
    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: `priority_l1_expiring_5h_${hmL1ExpiringPools.join("+")}`, plan, skipped });
  }

  // L2-over-L3 Guard: when L1 is empty/full and hmcode has NO L2 pools left (only unlimited L3 SubQ/Iceman), burn daily DevEco & rolling-free WorkBuddy FIRST until busy!
  const wbGuardFreeOnly = wbDefaultFreeOnly;
  const wbGuardReady = wbGuardFreeOnly ? wbFreeAvailable : wbAvailable;
  const l2AvailableCap = (dvAvailable ? capDv : 0) + (wbGuardReady ? capWb : 0);
  const l2AvailableInflight = (dvAvailable ? effectiveInflight.deveco || 0 : 0) + (wbGuardReady ? effectiveInflight.workbuddy || 0 : 0);
  if (!hmHasL2Ready && l2AvailableCap > 0 && l2AvailableInflight < l2AvailableCap) {
    const l2Backends = [...(dvAvailable ? ["deveco"] : []), ...(wbGuardReady ? ["workbuddy"] : [])];
    const rrL2 = l2Backends[dSt.peakTicketCursor % l2Backends.length];
    l2Backends.sort((a, b) => {
      const diff = (effectiveInflight[a] || 0) - (effectiveInflight[b] || 0);
      return diff !== 0 ? diff : a === rrL2 ? -1 : b === rrL2 ? 1 : 0;
    });
    const plan = [...l2Backends.map((b) => makeStep(b, b === "workbuddy" ? wbGuardFreeOnly : false)), ...(hmEnabled && hmActiveFreeCount > 0 ? [{ ...makeStep("hmcode"), priorityTier: "L3_overflow" }] : [])];
    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: l2Backends.length, totalOffPeakLight: 1, reason: `priority_l2_daily_before_l3_unlimited_${l2Backends[0]}`, plan, skipped });
  }

  // L2a — Free daily DevEco (0-cost, daily quota) MUST burn BEFORE paid BigModel Individual (GLM-5.4); overflow naturally when DevEco is saturated or paused.
  if (hmBigModelReady && dvAvailable && (effectiveInflight.deveco || 0) < capDv) {
    const wbL2aFreeOnly = wbDefaultFreeOnly;
    const wbL2aReady = wbL2aFreeOnly ? wbFreeAvailable : wbAvailable;
    const plan = [
      { ...makeStep("deveco"), priorityTier: "L2_free_deveco" },
      ...(wbL2aReady ? [makeStep("workbuddy", wbL2aFreeOnly)] : []),
      ...(hmEnabled ? [{ ...makeStep("hmcode"), priorityTier: "paid_glm_overflow" }] : []),
    ];
    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "priority_l2_free_deveco_before_glm", plan, skipped });
  }

  if (timeInfo.isBigModelPeak && !allowPersonalGlm) {
    const wbPeakFreeOnly = wbDefaultFreeOnly;
    const wbPeakReady = wbPeakFreeOnly ? wbFreeAvailable : wbAvailable;
    if (wbEnabled && wbAvailable && !wbPeakReady) {
      skipped.push({ backend: "workbuddy", reason: "workbuddy_no_paid_fallback_free_model_paused" });
    }
    const weights = {
      workbuddy: wbPeakReady ? capWb : 0,
      deveco: dvAvailable ? capDv : 0,
      hmcode: hmEnabled && hmActiveFreeCount > 0 ? (capHm ?? hmActiveFreeCount) : 0,
    };
    const tickets = capProf ? buildSmoothWeightedSequence(Object.entries(weights).map(([id, weight]) => ({ id, weight }))) : Object.entries(weights).flatMap(([id, w]) => Array(w).fill(id));

    if (tickets.length === 0) {
      return attachArcIfAllowed({ strategy, timeInfo, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "peak_zero_active_free_slots_recommend_gemini_takeover", plan: hmEnabled ? [makeStep("hmcode")] : [], skipped });
    }

    const rrPick = tickets[dSt.peakTicketCursor % tickets.length];
    const activeNames = ["workbuddy", "deveco", "hmcode"].filter((b) => weights[b] > 0);
    // Sort by normalized load (`effectiveInflight / weight`), breaking ties so `rrPick` stays first
    activeNames.sort((a, b) => {
      const loadDiff = (effectiveInflight[a] || 0) / weights[a] - (effectiveInflight[b] || 0) / weights[b];
      if (Math.abs(loadDiff) > 1e-6) return loadDiff;
      if (a === rrPick) return -1;
      if (b === rrPick) return 1;
      return 0;
    });
    const primary = activeNames[0];
    const reason =
      primary !== rrPick
        ? `balanced_peak_least_inflight_${primary}`
        : `balanced_peak_weighted_${weights.workbuddy}wb_${weights.deveco}dv_${weights.hmcode}hm`;
    const plan = activeNames.map((b) => makeStep(b, b === "workbuddy" ? wbPeakFreeOnly : false));
    // Keep hmcode in failover tail if it had 0 free pools (peak Gemini fallback opt-in)
    if (hmEnabled && !activeNames.includes("hmcode")) plan.push(makeStep("hmcode"));

    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: tickets.length, totalOffPeakLight: 1, reason, plan, skipped });
  }

  // Off-Peak (or user explicitly set glmPlan=on):
  // 1) Active daily Start Plan (0-cost, expires at midnight; governed by startPlan=on|off, NEVER blocked by glmPlan=off!) -> burn FIRST on hmcode!
  if (hmRes.startPlanCount > 0) {
    const order = ["hmcode", ...(dvAvailable ? ["deveco"] : []), ...(wbAvailable ? ["workbuddy"] : [])];
    return attachArcIfAllowed({ strategy, timeInfo, glmPlan: glmMode, startPlan: spMode, tier: normTier, zeroProbe: true, totalPeakTickets: 1, totalOffPeakLight: 1, reason: "balanced_offpeak_start_plan_first", plan: order.map((b) => makeStep(b, false)), skipped });
  }

  // 2) Unified Multi-Plan Weighted Balancing across ALL active backends & rolling-window pools!
  //    When glmPlan=off: bigmodel-individual is excluded and accountSwitchHint is suppressed (never switches accounts!).
  const wbOffFreeOnly = wbDefaultFreeOnly;
  const wbOffReady = wbOffFreeOnly ? wbFreeAvailable : wbAvailable;
  const hmOffWeight = hmEnabled ? (capHm !== null ? capHm : hmActiveFreeCount + (hmBigModelReady ? 1 : 0)) : 0;
  const offWeights = {
    workbuddy: wbOffReady ? capWb : 0,
    deveco: dvAvailable ? capDv : 0,
    hmcode: hmOffWeight,
  };
  const offTickets = capProf ? buildSmoothWeightedSequence(Object.entries(offWeights).map(([id, weight]) => ({ id, weight }))) : Object.entries(offWeights).flatMap(([id, w]) => Array(w).fill(id));
  const accountSwitchHint = allowPersonalGlm && !hmBigModelReady ? "node dispatch_ctl.mjs hmcode switch-account --to auto" : undefined;

  if (offTickets.length === 0) {
    return attachArcIfAllowed({
      strategy,
      timeInfo,
      tier: normTier,
      zeroProbe: true,
      totalPeakTickets: 1,
      totalOffPeakLight: 1,
      reason: "offpeak_all_bigmodel_and_free_exhausted",
      ...(accountSwitchHint ? { accountSwitchHint } : {}),
      plan: wbOffReady ? [makeStep("workbuddy", wbOffFreeOnly)] : [],
      skipped,
    });
  }

  const rrOff = offTickets[dSt.peakTicketCursor % offTickets.length];
  const offNames = ["workbuddy", "deveco", "hmcode"].filter((b) => offWeights[b] > 0);
  offNames.sort((a, b) => {
    const loadDiff = (effectiveInflight[a] || 0) / offWeights[a] - (effectiveInflight[b] || 0) / offWeights[b];
    if (Math.abs(loadDiff) > 1e-6) return loadDiff;
    return a === rrOff ? -1 : b === rrOff ? 1 : 0;
  });
  const offPrimary = offNames[0];
  const offReason = !allowPersonalGlm
    ? `balanced_glm_off_${offWeights.workbuddy}wb_${offWeights.deveco}dv_${offWeights.hmcode}hm`
    : !hmBigModelReady
      ? `balanced_offpeak_bigmodel_exhausted_peak_style_${offWeights.workbuddy}wb_${offWeights.deveco}dv_${offWeights.hmcode}hm`
      : offPrimary !== rrOff
        ? `balanced_offpeak_least_inflight_${offPrimary}`
        : `balanced_offpeak_multiplan_${offWeights.workbuddy}wb_${offWeights.deveco}dv_${offWeights.hmcode}hm`;

  return attachArcIfAllowed({
    strategy,
    timeInfo,
    glmPlan: glmMode,
    startPlan: spMode,
    tier: normTier,
    zeroProbe: true,
    totalPeakTickets: offTickets.length,
    totalOffPeakLight: 1,
    reason: offReason,
    ...(accountSwitchHint ? { accountSwitchHint } : {}),
    plan: offNames.map((b) => makeStep(b, b === "workbuddy" ? wbOffFreeOnly : false)),
    skipped,
  });
}
