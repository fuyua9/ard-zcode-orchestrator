#!/usr/bin/env node
/**
 * dispatch_m28_qa.mjs — M28 QA regression helper for dispatch_mistake_tests_ext.mjs.
 *
 * M28_devecoPermissionsAndAuditPauseGuard verifies all four M28 fixes + the DevEco directory
 * whitelist:
 *   (a) ~/.config/deveco/deveco.jsonc parses cleanly, denies `grep`, allows $HOME/code +
 *       $HOME/.agents in external_directory, and denies private-key / `.env` reads;
 *   (b) ~/.zcode/AGENTS.md contains the DWF zero-evidence false-completed gate;
 *   (c) dispatch_audit.mjs suppresses free_quota_underutilized when hy4flash-free has an active
 *       pause, AND outputs hiddenServerErrorsOnCompleted & cancelledBreakdown.
 *
 * Pure file reads + static assertions — zero tokens, zero network, no DevEco invocation.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEffectiveStallSec } from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import { buildTimeAwareLadder, getPoolPriorityTier, PROVIDER_IDS } from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import { applyReportContract, buildDispatchPlan, buildDwfLitePrompt, buildGlmOrchestratorPrompt, isChannelOrQuotaFailure } from "./dispatch_planner.mjs";
import { buildSsotSummary, formatBriefStatus, handleSsotCommand } from "./dispatch_ssot.mjs";
import { buildHmcodeRunArgs } from "./dispatch_ctl.mjs";

const DEVECO_CFG = path.join(os.homedir(), ".config", "deveco", "deveco.jsonc");
const AGENTS_MD = path.join(os.homedir(), ".zcode", "AGENTS.md");
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH_DIR = path.resolve(SCRIPT_DIR);
const AUDIT_SRC_PATH = path.join(DISPATCH_DIR, "dispatch_audit.mjs");
const BACKENDS_PATH = path.join(DISPATCH_DIR, "..", "backends.json");
const ARD_FIRST_PATH = path.join(os.homedir(), ".gemini", "config", "rules", "ard-first.md");

function readText(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return null; }
}

export function M28_devecoPermissionsAndAuditPauseGuard() {
  const results = {};
  const cfgText = readText(DEVECO_CFG);
  const agentsText = readText(AGENTS_MD);
  const auditSrc = readText(AUDIT_SRC_PATH);

  // (a) deveco.jsonc parses cleanly
  let cfg = null;
  results.devecoCfgParses = cfgText !== null && (() => { try { cfg = JSON.parse(cfgText); return true; } catch { return false; } })();

  // denies grep + dream-trigger
  const perm = cfg && cfg.permission ? cfg.permission : {};
  results.deniesGrep = perm.grep === "deny";
  results.deniesDreamTrigger = perm["dream-trigger"] === "deny";

  // external_directory whitelist allows $HOME/code + $HOME/.agents
  const extDir = perm.external_directory && typeof perm.external_directory === "object" ? perm.external_directory : {};
  results.allowsCodeDir = extDir["$HOME/code/**"] === "allow";
  results.allowsAgentsDir = extDir["$HOME/.agents/**"] === "allow";

  // read deny rules for private-key / .env paths
  const readDeny = perm.read && typeof perm.read === "object" ? perm.read : {};
  results.deniesPolymarketRead = readDeny["$HOME/.config/example-app/*"] === "deny";
  results.deniesTradingSignerRead = readDeny["$HOME/.local-signer/*"] === "deny";
  results.deniesEnvRead = readDeny["**/.env"] === "deny" || readDeny["**/.env.*"] === "deny";

  // (b) AGENTS.md contains DWF zero-evidence false-completed gate
  results.agentsHasDwfGate = Boolean(agentsText) &&
    /零证据伪完成/.test(agentsText) &&
    /0 vs 0/.test(agentsText) &&
    /partial/.test(agentsText);

  // (c) dispatch_audit.mjs pause-guard + audit observability
  const hasHyPauseGuard = Boolean(auditSrc) &&
    /hyPaused/.test(auditSrc) &&
    /pauseOf\(hyModel/.test(auditSrc) &&
    /!hyPaused && resetAt > nowMs/.test(auditSrc);
  results.suppressesUnderutilizedWhenPaused = hasHyPauseGuard;

  results.outputsHiddenServerErrorsOnCompleted = Boolean(auditSrc) && /hiddenServerErrorsOnCompleted/.test(auditSrc);
  results.outputsCancelledBreakdown = Boolean(auditSrc) && /cancelledBreakdown/.test(auditSrc);

  const ok = Object.values(results).every(Boolean);
  return { ok, results,
    detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}

export function M29_requireDwfDwfLiteAndSubqBeforeWeeklyGlm(cfg) {
  const nowMs = 1797865200000; // 2026-12-21 23:00:00 BJT (off-peak)
  const dateInput = "2026-12-21T23:00:00+08:00";
  const far = nowMs + 6 * 3600 * 1000;
  const orExhaustedSt = {
    cooldowns: {
      [`${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3.5-super-vl:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_2}/nvidia/nemotron-3.5-super-vl:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_1}/recursive/flint-v1.1:free`]: { untilMs: far, reason: "daily_1000" },
      [`${PROVIDER_IDS.OPENROUTER_2}/recursive/flint-v1.1:free`]: { untilMs: far, reason: "daily_1000" },
    },
  };
  const hmProvs = new Set([PROVIDER_IDS.BIGMODEL_PERSONAL, PROVIDER_IDS.OPENCODE_RESPONSES, PROVIDER_IDS.OPENROUTER_1, PROVIDER_IDS.OPENROUTER_2]);
  const cleanWb = { paused: {} };
  const cleanDv = { paused: {} };

  // (a) OpenRouter exhausted + DevEco/WorkBuddy free -> --require-dwf routes dwf-lite first!
  const pFree = buildDispatchPlan({
    config: cfg, tier: "core", requireDwf: true, dateInput, nowMs,
    workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true,
    hmcodeSchedulerState: orExhaustedSt, hmcodeProviders: hmProvs,
    dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], capacityProfile: null,
  });
  const routesDwfLiteFirst = pFree.reason === "dwf_lite_free_before_glm" &&
    pFree.plan[0]?.backend === "deveco" && pFree.plan[0]?.dwfLite === true &&
    pFree.plan[1]?.backend === "workbuddy" && pFree.plan[1]?.dwfLite === true &&
    pFree.plan[2]?.backend === "hmcode";

  // (b) --require-hmcode-ui and existing sess_* still go direct to hmcode
  const pUi = buildDispatchPlan({
    config: cfg, tier: "core", requireDwf: true, requireHmcodeUi: true, dateInput, nowMs,
    workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true,
    hmcodeSchedulerState: orExhaustedSt, hmcodeProviders: hmProvs, inflightLeases: [],
  });
  const pSess = buildDispatchPlan({
    config: cfg, tier: "core", sessionId: "sess_m29_test", dateInput, nowMs,
    workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true,
    hmcodeSchedulerState: orExhaustedSt, hmcodeProviders: hmProvs, inflightLeases: [],
  });
  const uiAndSessDirectHmcode = pUi.plan.length === 1 && pUi.plan[0].backend === "hmcode" &&
    pSess.plan.length === 1 && pSess.plan[0].backend === "hmcode";

  // (c) buildDwfLitePrompt injects dwf_lite.mjs and widens DevEco stall timer to 300s
  const wrapped = buildDwfLitePrompt("audit repo", "deveco", "/tmp");
  const promptAndStallOk = /dwf_lite\.mjs/.test(wrapped) &&
    buildDwfLitePrompt(wrapped, "deveco", "/tmp") === wrapped &&
    resolveEffectiveStallSec({ prompt: wrapped }) === 300;

  // (d) Inside hmcode: SubQ free (2.5) strictly precedes weekly BigModel GLM-5.4 (3)
  const subqTierBeforeGlm = getPoolPriorityTier("opencode-subq-savant-1.4-free", nowMs) < getPoolPriorityTier("bigmodel-individual", nowMs);
  const hmLadderRes = buildTimeAwareLadder({
    dateInput, tier: "core", configuredProviders: hmProvs, schedulerState: orExhaustedSt,
    glmPlan: "auto", startPlan: "off", bailianTokenPlan: "off", bailianApi: "off", opencodeGoPlan: "off", nowMs,
  });
  const subqIdx = (hmLadderRes.ladder || []).findIndex((x) => x.modelId === "subq-savant-1.4-free");
  const glmIdx = (hmLadderRes.ladder || []).findIndex((x) => x.providerId === PROVIDER_IDS.BIGMODEL_PERSONAL);
  const subqBeforeGlmInLadder = subqIdx >= 0 && glmIdx >= 0 && subqIdx < glmIdx;

  const results = { routesDwfLiteFirst, uiAndSessDirectHmcode, promptAndStallOk, subqTierBeforeGlm, subqBeforeGlmInLadder };
  const ok = Object.values(results).every(Boolean);
  return { ok, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}

/** M30: P2 卫生闭环 —— DWF 孤儿 run vs 已终止 run 节点卫生、DevEco plan/build agent 级 grep: deny、.venv/bin/python example-kit 护栏。 */
export function M30_p2HygieneOrphanDwfGrepAndVenvGuard() {
  const results = {};
  const doctorSrc = readText(path.join(DISPATCH_DIR, "dispatch_doctor.mjs"));
  const cfgText = readText(DEVECO_CFG);
  const agentsText = readText(AGENTS_MD);

  // (a) doctor 区分活僵尸 run（dwf_run.status='running' >3h）与已终止 run 的孤儿节点（finishedRunOrphanNodes，仅信息，不计入 staleOrphanOver3hCount）；--fix 走 cancel-dwf + --workspace
  results.doctorSeparatesOrphanNodesFromActiveRuns = Boolean(doctorSrc) &&
    /finishedRunOrphanNodes/.test(doctorSrc) &&
    /staleOrphanOver3hCount/.test(doctorSrc) &&
    /status='running'/.test(doctorSrc) &&
    /cancel-dwf/.test(doctorSrc) &&
    /--workspace/.test(doctorSrc);

  // (b) deveco.jsonc 顶层 permission.grep 严格 deny
  let cfg = null;
  results.devecoCfgParses = cfgText !== null && (() => { try { cfg = JSON.parse(cfgText); return true; } catch { return false; } })();
  results.devecoDeniesGrep = Boolean(cfg) && Boolean(cfg.permission) && cfg.permission.grep === "deny";

  // (c) AGENTS.md 显式、突出地强制 example-*/example-kit 仓库用 .venv/bin/python，严禁裸 python3（缺 example-kit / example_data）
  results.agentsHasVenvGuardrail = Boolean(agentsText) &&
    /\.venv\/bin\/python/.test(agentsText) &&
    /example-app\*/.test(agentsText) &&
    /严禁/.test(agentsText) && /python3/.test(agentsText) && /裸/.test(agentsText) &&
    /example-kit/.test(agentsText);

  const ok = Object.values(results).every(Boolean);
  return { ok, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}

/** M31: --glm-orchestrator off-peak mini-coordinator + SSOT glmOrchestrator toggle + peak guard + 401 auto-failover + watch bounded multi-grace loop + E1 evidence contract + ard-first heterogeneous critic SOP. */
export function M31_glmOrchestrator401FailoverAndWatchGrace(cfg) {
  const results = {};
  const cleanWb = { paused: {} };
  const cleanDv = { paused: {} };
  const hmProvs = new Set([PROVIDER_IDS.BIGMODEL_PERSONAL, PROVIDER_IDS.OPENCODE_RESPONSES, PROVIDER_IDS.OPENROUTER_1, PROVIDER_IDS.OPENROUTER_2]);
  const m31Cfg = { ...cfg, glmPlan: "auto" }; // hermetic: live glmPlan="off" (retired GLM) must not break synthetic M31 toggle tests
  const base = {
    config: m31Cfg, tier: "core", workbuddyState: cleanWb, devecoState: cleanDv, devecoAuthPresent: true,
    hmcodeProviders: hmProvs, dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 }, inflightLeases: [], capacityProfile: null,
  };

  // (a) 401 Authentication required now fails over instead of aborting
  results.http401IsChannelFailure = isChannelOrQuotaFailure({ exitCode: 1, error: "401 Authentication required" }) === true;

  // (b) off-peak GLM orchestrator routes hmcode with explicit GLM-5.4
  const offPeakDate = "2026-12-22T23:00:00+08:00";
  const pOff = buildDispatchPlan({ ...base, glmOrchestrator: true, dateInput: offPeakDate, nowMs: Date.parse(offPeakDate) });
  results.offPeakRoutesGlmOrchestrator = pOff.reason === "glm_orchestrator_offpeak" &&
    pOff.plan[0]?.backend === "hmcode" && pOff.plan[0]?.glmOrchestrator === true &&
    pOff.plan[0]?.explicitModel === "account:bigmodel-individual-coding-plan/GLM-5.4";

  // (c) weekday 14:00-18:00 2x peak must NEVER burn GLM
  const peakDate = "2026-12-22T15:00:00+08:00";
  const pPeak = buildDispatchPlan({ ...base, glmOrchestrator: true, dateInput: peakDate, nowMs: Date.parse(peakDate) });
  results.peakDoesNotBurnGlm = pPeak.reason !== "glm_orchestrator_offpeak";

  // (d) buildGlmOrchestratorPrompt idempotent + injects the contract
  const once = buildGlmOrchestratorPrompt("do the task", "/tmp", "/tmp/out.md");
  results.glmPromptIdempotentAndTagged = /\[GLM-ORCHESTRATOR\]/.test(once) &&
    buildGlmOrchestratorPrompt(once, "/tmp", "/tmp/out.md") === once && /\/tmp\/out\.md/.test(once);

  // (e) hmcode watch uses a bounded multi-grace loop (graceCount/maxWatchSec), not a single-shot graceUsed cap
  const hmSrc = readText(path.join(os.homedir(), ".agents", "skills", "antigravity-command-hmcode", "scripts", "hmcode_ctl.mjs"));
  results.watchUsesBoundedMultiGrace = Boolean(hmSrc) && /graceCount/.test(hmSrc) && /maxWatchSec/.test(hmSrc) && !/graceUsed/.test(hmSrc);

  // (f) SSOT global toggle backends.json glmOrchestrator (default "off"): "on" routes core off-peak; NEVER weekday peak / light tier / glmPlan=off / explicit --backend.
  //     Hermetic by design: the live value may legitimately be flipped to "on", so assert key validity + the unset=>off default instead of demanding a live "off".
  const burnsGlm = (p) => p.reason === "glm_orchestrator_offpeak" || p.plan.some((s) => s.glmOrchestrator === true || /GLM-5\.4/.test(String(s.explicitModel || "")));
  const at = (dateInput) => ({ dateInput, nowMs: Date.parse(dateInput) });
  results.ssotToggleKeyValid = ["on", "off"].includes(JSON.parse(readText(BACKENDS_PATH) || "null")?.glmOrchestrator);
  results.ssotUnsetDefaultIsOff = buildSsotSummary({ modelPolicy: {} }).plans.glmOrchestrator === "off" &&
    !burnsGlm(buildDispatchPlan({ ...base, config: { ...cfg, glmOrchestrator: undefined }, ...at(offPeakDate) }));
  const onCfg = { ...m31Cfg, glmOrchestrator: "on" };
  const pSsotOn = buildDispatchPlan({ ...base, config: onCfg, ...at(offPeakDate) });
  results.ssotOnRoutesOffPeakCore = pSsotOn.reason === "glm_orchestrator_offpeak" && pSsotOn.plan[0]?.glmOrchestrator === true &&
    pSsotOn.plan[0]?.explicitModel === "account:bigmodel-individual-coding-plan/GLM-5.4";
  results.ssotOnNeverBurnsGlmOnPeakLightOrGlmOff = !burnsGlm(buildDispatchPlan({ ...base, config: onCfg, ...at(peakDate) })) &&
    !burnsGlm(buildDispatchPlan({ ...base, config: onCfg, tier: "light", ...at(offPeakDate) })) &&
    !burnsGlm(buildDispatchPlan({ ...base, config: { ...onCfg, glmPlan: "off" }, ...at(offPeakDate) })) &&
    !burnsGlm(buildDispatchPlan({ ...base, config: onCfg, explicitBackend: "deveco", ...at(offPeakDate) }));
  results.ssotOffIsInert = !burnsGlm(buildDispatchPlan({ ...base, config: { ...cfg, glmOrchestrator: "off" }, ...at(offPeakDate) }));

  // (g) GLM final summary must carry E1 hard evidence anchors + expect an independent heterogeneous (never GLM) red-team critic
  const e1 = buildGlmOrchestratorPrompt("ship it", "/tmp", "/tmp/out.md");
  results.glmPromptRequiresE1EvidenceAnchors = /E1/.test(e1) && /file:line/.test(e1) && /exit code/i.test(e1) && /red-team/.test(e1) && /NEVER GLM/.test(e1);

  // (h) ard-first.md SOP documents either the GLM-retired free-only rule OR the off-peak toggle + heterogeneous free red-team critic
  const ardFirst = readText(ARD_FIRST_PATH) || "";
  const retiredRule = /BigModel \/ GLM plans RETIRED/.test(ardFirst) && /glmPlan: "off"/.test(ardFirst) && /glmOrchestrator: "off"/.test(ardFirst);
  const toggleRule = /set-plan glm-orchestrator on\|off/.test(ardFirst) && /off-peak only/.test(ardFirst) && ardFirst.includes("default `off`") && /NEVER GLM auditing GLM/.test(ardFirst);
  results.ardFirstDocsToggleAndHeterogeneousCritic = (retiredRule || toggleRule) &&
    /heterogeneous free red-team critic/.test(ardFirst) &&
    ["DevEco", "WorkBuddy", "OpenRouter"].every((n) => ardFirst.includes(n));

  // (i) M31 nit: the SSOT toggle must NOT hijack off-peak `--tier core --mode readonly|inspect|none|text` — those stay on the free native readonly
  //     backends (readonly_native_headless_*); only an explicit --glm-orchestrator flag opts a readonly request into GLM-5.4.
  const roModes = ["readonly", "inspect", "none", "text"];
  const pSsotOnReadonly = buildDispatchPlan({ ...base, config: onCfg, mode: "readonly", ...at(offPeakDate) });
  results.ssotOnNeverHijacksReadonlyCore = roModes.every((m) => !burnsGlm(buildDispatchPlan({ ...base, config: onCfg, mode: m, ...at(offPeakDate) }))) &&
    /^readonly_native_headless_(deveco|workbuddy)$/.test(pSsotOnReadonly.reason) && pSsotOnReadonly.plan[0]?.backend !== "hmcode" &&
    burnsGlm(buildDispatchPlan({ ...base, config: onCfg, glmOrchestrator: true, mode: "readonly", ...at(offPeakDate) }));

  // (j) M31 nit: dispatch_ctl's outer kill-timer for `hmcode watch` must span watch's bounded multi-grace ceiling (maxWatchSec = max(1800, timeout*3)),
  //     otherwise it SIGTERMs a still-active multi-grace watch long before watch's own deadline (old: timeout + 150s).
  //     M35: the expression reads `watchTimeoutSec`, declared in ctl from flags + step.glmOrchestrator (GLM-orchestrator floor 600s). Both the
  //     declaration and the expression are evaluated from the REAL source on each path, against the ceiling of the --timeout ctl actually passes.
  const ctlSrc = readText(path.join(DISPATCH_DIR, "dispatch_ctl.mjs")) || "";
  const outerTimeoutExpr = ctlSrc.match(/hmcode\.script, wArgs, \{ timeoutSec: ([^}]+)\}/)?.[1] || "";
  const watchTimeoutDecl = ctlSrc.match(/const watchTimeoutSec = ([^;\n]+);/)?.[1] || "";
  const watchTimeoutArg = ctlSrc.match(/"--timeout", String\(([^)]+)\)\]/)?.[1] || "";
  const evalCtl = (expr, t, glm) => { try { return Number(new Function("flags", "step", `const watchTimeoutSec = ${watchTimeoutDecl}; return (${expr});`)({ timeout: t }, { glmOrchestrator: glm })); } catch { return NaN; } };
  const evalOuterTimeout = (t, glm = false) => evalCtl(outerTimeoutExpr, t, glm);
  results.ctlOuterWatchTimeoutCoversMultiGraceCeiling = outerTimeoutExpr.startsWith("Math.max(1800,") && watchTimeoutArg === "watchTimeoutSec" &&
    /const maxWatchSec = Math\.max\(1800, timeoutSec \* 3\)/.test(hmSrc) &&
    [undefined, 60, 600, 1800, 5400].every((t) => evalOuterTimeout(t) >= Math.max(1800, Number(t || 1800) * 3)) &&
    [undefined, 60, 240, 360, 480, 600, 1800, 5400].every((t) => { const wt = evalCtl(watchTimeoutDecl, t, true); return wt >= 600 && evalOuterTimeout(t, true) >= Math.max(1800, wt * 3); });

  const ok = Object.values(results).every(Boolean);
  return { ok, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}

/** M32: Plan B token-saver (`status --brief` one-liner; `--report-contract` E1 contract really delivered, even with `--prompt-file`) +
 *  WorkBuddy red-team nit #8 (set-plan usage lists `glm-orchestrator <on|off>`; that toggle never rewrites provider_config.json) +
 *  doctor hygiene (finished-run orphan nodes stay metadata-only, never an `issues[]` entry). Hermetic: file reads + pure functions;
 *  the set-plan toggle runs on a cloned cfg with injected save/die — the live backends.json is never written. */
export function M32_briefStatusReportContractAndDoctorHygiene(cfg) {
  const results = {};
  const ssotSrc = readText(path.join(DISPATCH_DIR, "dispatch_ssot.mjs")) || "";
  const ctlSrc = readText(path.join(DISPATCH_DIR, "dispatch_ctl.mjs")) || "";
  const doctorSrc = readText(path.join(DISPATCH_DIR, "dispatch_doctor.mjs")) || "";

  // (a) formatBriefStatus: ONE line of JSON holding exactly the 8 compact keys (spec order), every value taken from the full status object
  const full = {
    bjt: "2026-12-22 23:00:00 +08:00", window: "OFF_PEAK_NORMAL", inflight: 2, ok: true, zeroProbe: true, strategy: "balanced",
    plans: { glmPlan: "auto", startPlan: "on", glmOrchestrator: "on" },
    workbuddy: { enabled: true, active: ["hy4flash-free"], paused: 1, creditsSpent: 0 },
    deveco: { enabled: true, paused: true, totalCalls: 9 },
    hmcode: { enabled: true, activeFreePools: ["a:free", "b:free", "a:free"], pausedFreePools: ["c:free"] },
    next: { light: ["workbuddy", "deveco", "hmcode"], core: ["hmcode", "deveco", "workbuddy"] },
  };
  const brief = formatBriefStatus(full);
  let briefObj = null;
  try { briefObj = JSON.parse(brief); } catch { briefObj = null; }
  results.briefStatusIsOneCompactLine = typeof brief === "string" && brief.length > 0 && !brief.includes("\n") &&
    JSON.stringify(Object.keys(briefObj || {})) === JSON.stringify(["bjt", "window", "inflight", "glmOrchestrator", "deveco", "workbuddy", "hmcodeFree", "nextCore"]) &&
    briefObj.bjt === full.bjt && briefObj.window === full.window && briefObj.inflight === 2 && briefObj.glmOrchestrator === "on" &&
    briefObj.deveco === "paused" && JSON.stringify(briefObj.workbuddy) === JSON.stringify(full.workbuddy.active) &&
    briefObj.hmcodeFree === 3 && JSON.stringify(briefObj.nextCore) === JSON.stringify(full.next.core);
  results.briefDevecoOkWhenNotPaused = JSON.parse(formatBriefStatus({ ...full, deveco: { paused: false } })).deveco === "ok";

  // (b) applyReportContract: idempotent, exactly 2 appended [REPORT-CONTRACT] lines, <=15-line 5-section summary, E1 anchors, optional outFile
  const base = "Fix the bug in foo.mjs";
  const once = applyReportContract(base, "/tmp/m32-out.md");
  const added = once.startsWith(`${base}\n`) ? once.slice(base.length + 1).split("\n") : [];
  results.reportContractIdempotentTwoLinesWithE1Anchors =
    added.length === 2 && added.every((l) => l.startsWith("[REPORT-CONTRACT]")) &&
    applyReportContract(once, "/tmp/m32-out.md") === once && applyReportContract(once) === once &&
    /<=15-line/.test(once) && ["Conclusion", "Changed Files", "Verification", "Risks", "Next"].every((s) => once.includes(s)) &&
    /E1/.test(once) && /file:line/.test(once) && /command/.test(once) && /exit code/i.test(once) && /UNVERIFIED/.test(once) &&
    /\/tmp\/m32-out\.md/.test(once) && !/\/tmp\/m32-out\.md/.test(applyReportContract(base));

  // (b2) why delivery needs a guard: every backend CLI prefers --prompt-file, so the raw file would silently drop the in-memory contract
  const hmRaw = buildHmcodeRunArgs({ sid: null, promptFile: "/tmp/raw-prompt.txt", promptText: once, tier: "core", mode: "readonly" });
  const hmWrapped = buildHmcodeRunArgs({ sid: null, promptText: once, tier: "core", mode: "readonly" });
  results.backendArgBuilderDropsAugmentedTextWhenGivenPromptFile = hmRaw.includes("--prompt-file") && !hmRaw.includes("--prompt") &&
    !hmRaw.join("\n").includes("[REPORT-CONTRACT]") && hmWrapped.includes("--prompt") && hmWrapped.join("\n").includes("[REPORT-CONTRACT]");

  // (b3) ctl wiring: the contract is applied before dispatch, and an augmented prompt is handed over via --prompt on ALL four backends
  const runSrc = ctlSrc.slice(ctlSrc.indexOf('if (cmd === "run") {'));
  results.ctlAppliesContractAndDeliversItWithPromptFile = runSrc.length > 0 &&
    /if \(flags\["report-contract"\]\) promptText = applyReportContract\(promptText, flags\.out\);/.test(runSrc) &&
    /const promptFileArg = flags\["report-contract"\] \? null : flags\["prompt-file"\];/.test(runSrc) &&
    (runSrc.split("\n").filter((l) => l.includes('flags["prompt-file"]')).length === 2) && // only the file read + the guard definition; no backend branch reads the raw flag
    (runSrc.match(/if \(promptFileArg && step\.dwfLite !== true\) (?:wbArgs|dvArgs)\.push\("--prompt-file", String\(promptFileArg\)\);/g) || []).length === 2 &&
    /promptFile: step\.glmOrchestrator === true \? null : promptFileArg,/.test(runSrc) &&
    /executeArcStep\(\{ runNodeAsync, flags: \{ \.\.\.flags, "prompt-file": promptFileArg \}, promptText,/.test(runSrc);

  // (c) nit #8: usage lists `glm-orchestrator <on|off>`; toggling it saves backends.json ONLY (synced:false, no provider_config.json write)
  const usage = ssotSrc.match(/die\("(Usage: set-plan [^"]+)"\)/)?.[1] || "";
  const usageRe = /<glm <on\|off\|auto> \| start-plan <on\|off> \| bailian-token-plan <on\|off> \| bailian-api <on\|off> \| opencode-go <on\|off> \| glm-orchestrator <on\|off>>/;
  results.ssotUsageListsGlmOrchestratorOnOff = usageRe.test(usage) && usageRe.test(ctlSrc);
  const saved = [], logs = [];
  let died = null;
  const toggleCfg = JSON.parse(JSON.stringify(cfg));
  const origLog = console.log;
  try {
    console.log = (...a) => logs.push(a.map(String).join(" "));
    const deps = { saveBackendsConfig: (c) => saved.push(JSON.parse(JSON.stringify(c))), die: (m) => { died = m; throw new Error("DIE"); } };
    handleSsotCommand("set-plan", ["set-plan", "glm-orchestrator", "off"], {}, toggleCfg, deps);
    try { handleSsotCommand("set-plan", ["set-plan", "glm-orchestrator", "auto"], {}, toggleCfg, deps); } catch (e) { if (!/DIE/.test(String(e?.message))) throw e; }
  } finally {
    console.log = origLog;
  }
  const toggleOut = logs.length === 1 ? JSON.parse(logs[0]) : {};
  results.ssotGlmOrchestratorToggleIsSsotOnly = died !== null && /glm-orchestrator <on\|off>/.test(died) &&
    saved.length === 1 && saved[0].glmOrchestrator === "off" && logs.length === 1 &&
    toggleOut.ok === true && toggleOut.synced === false && toggleOut.reason === "ssot_only_no_provider_config_change" && toggleOut.plans?.glmOrchestrator === "off";
  results.ssotOtherPlansStillAutoSync = /syncProviderConfigsFromSsot\(cfg\);\s*console\.log\(JSON\.stringify\(\{ ok: true, plans, synced: true \}/.test(ssotSrc);

  // (d) doctor hygiene: finished-run orphan nodes stay metadata-only (hmcodeDwf.finishedRunOrphanNodes) — never pushed into issues[]
  const doctorCode = doctorSrc.replace(/^\s*\/\/.*$/gm, ""); // code-only view: a "do not re-add" comment must not trip the check
  const pushBlobs = doctorCode.split("issues.push(").slice(1).map((s) => s.slice(0, 400));
  results.doctorKeepsFinishedRunOrphansOutOfIssues = pushBlobs.length >= 4 &&
    pushBlobs.every((b) => !/finished[_ ]?run[_ ]?orphan/i.test(b)) && !/finished_run_orphan_nodes/.test(doctorSrc) &&
    /"finishedRunOrphanNodes": finishedOrphans/.test(doctorSrc) && /hmcodeDwf: dwfSummary/.test(doctorSrc) &&
    /staleOrphanOver3hCount\) > 0\) \{\s*issues\.push\(/.test(doctorCode);

  // (d2) found while verifying (d): the read-only dwf probe crossed doctor's 5s kill timer (cold scan 5.5-8.8s with 827 finished runs
  //      carrying leftover nodes) and died silently -> hmcodeDwf:null + issues:[] while 9 real stale DWF runs existed (2026-12-23).
  //      Its internal sessionDir lookup (7098 sessions) was also printed: 899KB of stdout, 99.3% of doctor's output.
  const probeTimeoutMs = Number(doctorSrc.match(/spawnSync\("python3", \["-c", py, dbPath\], \{ encoding: "utf8", timeout: (\d+) \}\)/)?.[1] || 0);
  results.doctorDwfProbeFailsLoudAndDropsInternalMap = probeTimeoutMs >= 15000 && /dwf_probe_failed/.test(doctorSrc) &&
    /if \(dwfProbeError && !\/no such table\/i\.test\(dwfProbeError\)\) issues\.push\(/.test(doctorSrc) &&
    /delete dwfSummary\.sessionDir;/.test(doctorSrc) && /const sessionDir = dwfSummary\?\.sessionDir \|\| \{\};/.test(doctorSrc);

  const ok = Object.values(results).every(Boolean);
  return { ok, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}
if (process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })()) {
  console.log(JSON.stringify(M28_devecoPermissionsAndAuditPauseGuard(), null, 2));
  process.exit(M28_devecoPermissionsAndAuditPauseGuard().ok ? 0 : 1);
}
