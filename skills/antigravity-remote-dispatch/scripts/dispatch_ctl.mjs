#!/usr/bin/env node
/**
 * dispatch_ctl.mjs — Lean Unified Master Remote Dispatcher (<= 450 lines)
 *
 * Single fixed entrypoint for all Antigravity sessions:
 * - Zero active LLM probes (0 extra tokens on status / plan / run / default sync-health / doctor).
 * - Strategy A (`balanced`): weighted active-pool rotation (WorkBuddy <-> DevEco <-> hmcode) + normalized
 *   least-in-flight backpressure (including active hmcode DWFs) + fail-closed atomic mkdir locking; zcode DISABLED.
 * - Token & safety guards:
 *     * Compact 8-line JSON stdout by default (`--verbose` for full payload)
 *     * `--tier light` on hmcode auto-passes `--no-workflow` (skips DWF prompt overhead)
 *     * Peak WorkBuddy defaults to 0-credit freeOnly unless `--allow-credits` is explicit
 *     * Edit-mode dirty-worktree guard blocks blind cross-backend failover after partial edits
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkPaused as checkDevecoPaused,
  DEFAULT_MODEL as DEVECO_DEFAULT_MODEL,
  DEVECO_DATA_DIR,
  readState as readDevecoState,
  resolveDevecoBinary,
} from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import {
  buildTimeAwareLadder,
  getBeijingTimeInfo,
  readConfiguredHmcodeProviders,
  readLiveStartPlanBalances,
  readPoolSchedulerState,
} from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import {
  readState as readWorkbuddyState,
  resolveCodebuddyBinary,
  resolveModelLadderForTier as resolveWorkbuddyLadder,
} from "../../antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";
import {
  classifyInflightLeases,
  isEditFailoverUnsafe,
  runDoctor,
  runSyncHealth,
  snapshotWorktreeDirty,
} from "./dispatch_doctor.mjs";
import { applyReportContract, buildDispatchPlan, buildDwfLitePrompt, buildGlmOrchestratorPrompt, isChannelOrQuotaFailure } from "./dispatch_planner.mjs";
import { executeArcStep } from "./dispatch_arc.mjs";
import { runUtilizationAudit } from "./dispatch_audit.mjs";
import { detectInteractivePromptTail } from "./dispatch_watchdog.mjs";
import {
  acquireInflightLease,
  advanceDispatchStateLocked,
  readActiveHmcodeDwfCount,
  readInflightLeases,
  releaseInflightLease,
  tryReserveAutoAccountSwitch,
  tryReserveGuardTick,
} from "./dispatch_state.mjs";
import {
  BACKENDS_CONFIG_PATH,
  SKILL_ROOT,
  buildHmcodeRunArgs,
  die,
  formatBriefStatus,
  formatRunOutput,
  handleConfigCommand,
  handleSsotCommand,
  loadBackendsConfig,
  parseArgs,
  printHelp,
  saveBackendsConfig,
  tryParseJson,
} from "./dispatch_ssot.mjs";
export { BACKENDS_CONFIG_PATH, SKILL_ROOT, buildHmcodeRunArgs, formatRunOutput, loadBackendsConfig };

export { classifyInflightLeases, isEditFailoverUnsafe };
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

let activeChild = null;
function runNodeAsync(scriptPath, args, { timeoutSec = 900, promptHangSec = 20, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    activeChild = child;
    let stdout = "", stderr = "", timedOut = false, promptHung = false, promptTimer = null;
    const armPromptCheck = (chunk) => {
      if (promptTimer) { clearTimeout(promptTimer); promptTimer = null; }
      if (promptHangSec > 0 && detectInteractivePromptTail(chunk)) {
        promptTimer = setTimeout(() => { promptHung = true; timedOut = true; try { child.kill("SIGTERM"); } catch {} }, promptHangSec * 1000);
      }
    };
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch {} }, Math.max(15, Number(timeoutSec || 900)) * 1000);
    child.stdout.on("data", (d) => { const s = d.toString("utf8"); stdout += s; armPromptCheck(stdout.slice(-1024)); });
    child.stderr.on("data", (d) => { const s = d.toString("utf8"); stderr += s; armPromptCheck(stderr.slice(-1024)); });
    child.on("close", (code) => { if (activeChild === child) activeChild = null; clearTimeout(timer); if (promptTimer) clearTimeout(promptTimer); resolve({ exitCode: code ?? 1, timedOut, promptHung, stdout, stderr: promptHung ? `${stderr}\nINTERACTIVE_PROMPT_HANG` : stderr }); });
    child.on("error", (err) => { if (activeChild === child) activeChild = null; clearTimeout(timer); if (promptTimer) clearTimeout(promptTimer); resolve({ exitCode: 1, timedOut: false, promptHung: false, stdout, stderr: String(err?.message || err) }); });
  });
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || cmd === "help" || flags.help) return printHelp();

  if (cmd === "self-test" || cmd === "harness-check") {
    const r = spawnSync(process.execPath, [path.join(SCRIPT_DIR, "dispatch_selftest.mjs")], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }

  const cfg = loadBackendsConfig();

  if (handleConfigCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die })) return;

  // Supported set-plan usage: Usage: set-plan <glm <on|off|auto> | start-plan <on|off> | bailian-token-plan <on|off> | bailian-api <on|off> | opencode-go <on|off> | glm-orchestrator <on|off>>
  if (cmd === "set-plan" || cmd === "set-glm" || cmd === "set-start-plan" || cmd === "set-model" || cmd === "sync-ssot" || cmd === "ssot-summary") {
    if (handleSsotCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die })) return;
  }

  if (cmd === "hmcode" || cmd === "workbuddy" || cmd === "deveco") {
    if (!cfg.backends?.[cmd]?.enabled) die(`BACKEND_DISABLED: "${cmd}" is disabled`, 2);
    const r = spawnSync(process.execPath, [cfg.backends[cmd].script, ...process.argv.slice(process.argv.indexOf(cmd) + 1)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }

  if (cmd === "doctor") return runDoctor(cfg, flags);
  if (cmd === "audit") return console.log(JSON.stringify(runUtilizationAudit({ hours: Number(flags.hours || 24) }), null, 2));

  if (cmd === "status") {
    const timeInfo = getBeijingTimeInfo(), wbSt = readWorkbuddyState(), wbPlan = resolveWorkbuddyLadder({ tier: "light", state: wbSt });
    const dvSt = readDevecoState(), dvAuth = fs.existsSync(path.join(DEVECO_DATA_DIR, "auth.json")), dvPause = checkDevecoPaused(DEVECO_DEFAULT_MODEL, dvSt);
    const hmPlan = buildTimeAwareLadder({ tier: "core", configuredProviders: readConfiguredHmcodeProviders(), schedulerState: readPoolSchedulerState(), glmPlan: cfg.glmPlan, startPlan: cfg.startPlan, bailianTokenPlan: cfg.bailianTokenPlan, bailianApi: cfg.bailianApi, opencodeGoPlan: cfg.opencodeGoPlan });
    const spLive = (cfg.startPlan || "on") === "on" ? readLiveStartPlanBalances() : { models: [] };
    const pLight = buildDispatchPlan({ config: cfg, tier: "light" }), pCore = buildDispatchPlan({ config: cfg, tier: "core" });
    const statusObj = {
      ok: true, zeroProbe: true, strategy: cfg.strategy || "balanced", plans: { glmPlan: cfg.glmPlan || "auto", startPlan: cfg.startPlan || "on", bailianTokenPlan: cfg.bailianTokenPlan || "off", bailianApi: cfg.bailianApi || "off", opencodeGoPlan: cfg.opencodeGoPlan || "on", glmOrchestrator: cfg.glmOrchestrator || "off" }, window: timeInfo.window, bjt: timeInfo.bjtFormatted, inflight: readInflightLeases().length,
      workbuddy: { enabled: cfg.backends.workbuddy.enabled, cliSource: resolveCodebuddyBinary().source, active: wbPlan.active.map((x) => x.modelId), paused: wbPlan.skippedPaused.length, creditsSpent: wbSt.totalCreditsSpent, creditsSaved: wbSt.totalCreditsSaved },
      deveco: { enabled: cfg.backends.deveco.enabled, cliSource: resolveDevecoBinary().source, authPresent: dvAuth, model: DEVECO_DEFAULT_MODEL, paused: Boolean(dvPause), totalCalls: dvSt.totalCalls, totalCost: dvSt.totalCost },
      hmcode: { enabled: cfg.backends.hmcode.enabled, activeDwfs: readActiveHmcodeDwfCount(), startPlan: spLive.models.map((m) => ({ modelId: m.modelId, remaining: m.remainingUnits })), activeFreePools: hmPlan.ladder.filter((x) => x.tier === "free").map((x) => x.modelId), pausedFreePools: (hmPlan.pausedPools || []).map((x) => x.modelId) },
      zcode: { enabled: cfg.backends.zcode.enabled },
      next: { light: pLight.plan.map((x) => x.backend), core: pCore.plan.map((x) => x.backend) },
    };
    return console.log(flags.brief ? formatBriefStatus(statusObj) : JSON.stringify(statusObj, null, 2));
  }

  const makePlanOpts = (extra = {}) => ({
    config: cfg, tier: String(flags.tier || "light"), mode: String(flags.mode || "yolo"),
    sessionId: flags.session ? String(flags.session) : null, requireDwf: Boolean(flags["require-dwf"]),
    requireHmcodeUi: Boolean(flags["require-hmcode-ui"]),
    explicitBackend: flags.backend ? String(flags.backend) : null, allowCredits: Boolean(flags["allow-credits"]),
    noPaidFallback: Boolean(flags["no-paid-fallback"]), allowArc: Boolean(flags["allow-arc"]), glmOrchestrator: Boolean(flags["glm-orchestrator"]), noGlmOrchestrator: Boolean(flags["no-glm-orchestrator"]),
    arcHost: flags["arc-host"] ? String(flags["arc-host"]) : "auto", ...extra,
  });

  if (cmd === "plan") {
    try {
      return console.log(JSON.stringify({ ok: true, ...buildDispatchPlan(makePlanOpts({ dateInput: flags.at ? String(flags.at) : undefined })) }, null, 2));
    } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }
  }

  if (cmd === "sync-health") return runSyncHealth(cfg, flags);

  if (cmd === "run") {
    let promptText = flags["prompt-file"] ? fs.readFileSync(String(flags["prompt-file"]), "utf8") : String(flags.prompt || "");
    if (flags["report-contract"]) promptText = applyReportContract(promptText, flags.out); // M32 Plan B token-saver
    const promptFileArg = flags["report-contract"] ? null : flags["prompt-file"]; // an augmented prompt must go via --prompt, never the raw --prompt-file
    if (!promptText.trim()) die("Usage: dispatch_ctl.mjs run (--prompt TEXT | --prompt-file FILE) [options]");

    let planRes;
    try { planRes = buildDispatchPlan(makePlanOpts()); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }

    if (!planRes.timeInfo.isBigModelPeak && planRes.accountSwitchHint && cfg.backends?.hmcode?.enabled && !flags["no-auto-switch"] && readActiveHmcodeDwfCount(undefined, Date.now(), 15 * 60 * 1000) === 0 && tryReserveAutoAccountSwitch()) {
      const sw = spawnSync(process.execPath, [cfg.backends.hmcode.script, "switch-account", "--to", "auto", "--delay", "2", "--resume-active"], { encoding: "utf8", timeout: 120_000 });
      if (sw.status === 0) planRes = buildDispatchPlan(makePlanOpts());
    }

    // Zero-LLM-token background guardian (approves stalled permission cards + account-guard + quota re-pin); single instance, auto-started here.
    if (cfg.backends?.hmcode?.enabled && !flags["no-auto-switch"] && tryReserveGuardTick()) {
      spawn(process.execPath, [cfg.backends.hmcode.script, "guardian"], { detached: true, stdio: "ignore" }).unref();
    }

    if (planRes.plan.length === 0) {
      console.log(JSON.stringify({ ok: false, reason: "NO_BACKEND_AVAILABLE", recommendation: planRes.timeInfo.isBigModelPeak ? "ANTIGRAVITY_GEMINI_TAKEOVER" : "CHECK_QUOTAS", ...(planRes.geminiFallback ? { geminiFallback: planRes.geminiFallback } : {}) }, null, 2));
      process.exit(6);
    }

    const allowFallback = !flags["no-fallback"];
    const shouldWaitHmcode = Boolean((flags.wait || flags.out) && !flags.async);
    const verbose = Boolean(flags.verbose);
    const attempts = [];
    let leaseId = null;
    const release = () => {
      if (leaseId) {
        releaseInflightLease(leaseId);
        leaseId = null;
      }
    };
    const killChild = () => { try { activeChild?.kill("SIGTERM"); } catch {} activeChild = null; };
    process.once("SIGINT", () => (killChild(), release(), process.exit(130)));
    process.once("SIGTERM", () => (killChild(), release(), process.exit(143)));
    process.once("exit", release);

    const reqMode = String(flags.mode || "yolo");
    const isRoReq = ["readonly", "inspect", "none", "text"].includes(reqMode.trim().toLowerCase());
    const preDirty = flags.cwd && (reqMode === "edit" || reqMode === "yolo" || isRoReq) ? snapshotWorktreeDirty(flags.cwd) : null;

    for (let i = 0; i < planRes.plan.length; i++) {
      const step = planRes.plan[i];
      const hasNext = allowFallback && i + 1 < planRes.plan.length;
      process.stderr.write(`[ard] step ${i + 1}/${planRes.plan.length}: ${step.backend} (${i > 0 ? `failover from ${attempts[attempts.length - 1]?.backend}:${attempts[attempts.length - 1]?.reason || "err"}` : planRes.reason})\n`);
      const checkDirtyFailoverBlock = (backendName) => {
        if (!hasNext) return false;
        const postDirty = flags.cwd && (reqMode === "edit" || reqMode === "yolo") ? snapshotWorktreeDirty(flags.cwd) : null;
        if (isEditFailoverUnsafe(reqMode, preDirty, postDirty)) {
          console.log(JSON.stringify(formatRunOutput({ ok: false, backend: backendName, reason: "failover_blocked_dirty_worktree_after_partial_edit", verbose, attempts }), null, 2));
          process.exit(1);
        }
        return false;
      };

      if (step.backend === "arc") {
        const arcRes = await executeArcStep({ runNodeAsync, flags: { ...flags, "prompt-file": promptFileArg }, promptText, step, verbose, attempts, formatRunOutput, i, planReason: planRes.reason });
        if (arcRes.ok) return console.log(JSON.stringify(arcRes.output, null, 2));
        if (hasNext && arcRes.canFailover) continue;
        console.log(JSON.stringify(arcRes.output, null, 2));
        process.exit(arcRes.exitCode);
      }

      if (step.backend === "workbuddy") {
        leaseId = acquireInflightLease({ backend: "workbuddy", cwd: String(flags.cwd || "") });
        const legPrompt = step.dwfLite === true ? buildDwfLitePrompt(promptText, step.backend, flags.cwd) : promptText;
        const wbArgs = ["run", "--tier", planRes.tier, "--mode", String(flags.mode || "yolo")];
        if (promptFileArg && step.dwfLite !== true) wbArgs.push("--prompt-file", String(promptFileArg));
        else wbArgs.push("--prompt", legPrompt);
        for (const k of ["cwd", "out", "max-turns", "json-schema", "effort", "timeout"]) {
          if (flags[k]) wbArgs.push(`--${k}`, String(flags[k]));
        }
        if (flags["allow-credits"]) wbArgs.push("--allow-credits");
        if (flags["no-paid-fallback"] || step.freeOnly) wbArgs.push("--no-paid-fallback");
        if (flags["full-prompt"]) wbArgs.push("--full-prompt");

        const r = await runNodeAsync(cfg.backends.workbuddy.script, wbArgs, { timeoutSec: Number(flags.timeout || 600) + 30 });
        release();
        const parsed = tryParseJson(r.stdout);
        attempts.push({ backend: "workbuddy", exitCode: r.exitCode, ok: r.exitCode === 0, reason: parsed?.reason || parsed?.error || null });

        if (r.exitCode === 0 && parsed?.ok) {
          if (!flags.backend) advanceDispatchStateLocked({ isPeak: planRes.timeInfo.isBigModelPeak, tier: planRes.tier, backend: "workbuddy", totalPeakTickets: planRes.totalPeakTickets, totalOffPeakLight: planRes.totalOffPeakLight });
          return console.log(
            JSON.stringify(
              formatRunOutput({
                ok: true,
                backend: "workbuddy",
                reason: i > 0 ? "failover_to_workbuddy" : planRes.reason,
                model: parsed.model,
                sessionId: parsed.sessionId,
                durationMs: parsed.durationMs,
                outFile: parsed.outFile,
                preview: parsed.replyPreview || parsed.result,
                verbose,
                attempts,
                rawPayload: parsed,
              }),
              null,
              2
            )
          );
        }

        const canFailover = hasNext && isChannelOrQuotaFailure({ exitCode: r.exitCode, timedOut: r.timedOut, reason: parsed?.reason, error: parsed?.error, stderr: r.stderr });
        if (canFailover) { checkDirtyFailoverBlock("workbuddy"); continue; }

        console.log(JSON.stringify(formatRunOutput({ ok: false, backend: "workbuddy", reason: parsed?.reason || parsed?.error || `exit_${r.exitCode}`, verbose, attempts, rawPayload: parsed }), null, 2));
        process.exit(r.exitCode || 1);
      }

      if (step.backend === "deveco") {
        leaseId = acquireInflightLease({ backend: "deveco", cwd: String(flags.cwd || "") });
        const legPrompt = step.dwfLite === true ? buildDwfLitePrompt(promptText, step.backend, flags.cwd) : promptText;
        const dvArgs = ["run", "--mode", String(flags.mode || "yolo")];
        if (promptFileArg && step.dwfLite !== true) dvArgs.push("--prompt-file", String(promptFileArg));
        else dvArgs.push("--prompt", legPrompt);
        for (const k of ["cwd", "out", "timeout"]) { if (flags[k]) dvArgs.push(`--${k}`, String(flags[k])); }
        const r = await runNodeAsync(cfg.backends.deveco.script, dvArgs, { timeoutSec: Number(flags.timeout || 900) + 30 });
        release();
        const parsed = tryParseJson(r.stdout);
        attempts.push({ backend: "deveco", exitCode: r.exitCode, ok: r.exitCode === 0, reason: parsed?.reason || parsed?.error || null });
        if (r.exitCode === 0 && parsed?.ok) {
          if (!flags.backend) advanceDispatchStateLocked({ isPeak: planRes.timeInfo.isBigModelPeak, tier: planRes.tier, backend: "deveco", totalPeakTickets: planRes.totalPeakTickets, totalOffPeakLight: planRes.totalOffPeakLight });
          return console.log(JSON.stringify(formatRunOutput({ ok: true, backend: "deveco", reason: i > 0 ? "failover_to_deveco" : planRes.reason, model: parsed.model, sessionId: parsed.sessionId, durationMs: parsed.durationMs, outFile: parsed.outFile, preview: parsed.replyPreview || parsed.result, verbose, attempts, rawPayload: parsed }), null, 2));
        }
        if (hasNext && isChannelOrQuotaFailure({ exitCode: r.exitCode, timedOut: r.timedOut, reason: parsed?.reason, error: parsed?.error, stderr: r.stderr })) {
          checkDirtyFailoverBlock("deveco");
          continue;
        }
        console.log(JSON.stringify(formatRunOutput({ ok: false, backend: "deveco", reason: parsed?.reason || parsed?.error || `exit_${r.exitCode}`, verbose, attempts, rawPayload: parsed }), null, 2));
        process.exit(r.exitCode || 1);
      }

      if (step.backend === "hmcode") {
        leaseId = acquireInflightLease({ backend: "hmcode", cwd: String(flags.cwd || "") });
        const sid = flags.session ? String(flags.session) : null;
        let prevSeq = 0;
        if (sid && shouldWaitHmcode) {
          const sr = spawnSync(process.execPath, [cfg.backends.hmcode.script, "status", sid], { encoding: "utf8", timeout: 10_000 });
          prevSeq = Number(tryParseJson(sr.stdout)?.meta?.latestSeq || 0);
        }

        const hmArgs = buildHmcodeRunArgs({
          sid,
          promptFile: step.glmOrchestrator === true ? null : promptFileArg,
          promptText: step.glmOrchestrator === true ? buildGlmOrchestratorPrompt(promptText, flags.cwd, flags.out) : promptText,
          tier: planRes.tier,
          mode: String(flags.mode || "yolo"),
          cwd: flags.cwd,
          workflowFlag: flags.workflow,
          noWorkflowFlag: flags["no-workflow"],
          requireDwf: flags["require-dwf"],
          allowPeakGemini: flags["allow-peak-gemini-fallback"],
          explicitModel: step.glmOrchestrator === true ? step.explicitModel : undefined,
        });

        // M33 recursion fuse: a GLM-orchestrated child inherits ARD_ORCH_DEPTH >= 1 so all nested dispatch/dwf_lite calls avoid GLM.
        const r = await runNodeAsync(cfg.backends.hmcode.script, hmArgs, { timeoutSec: 120, env: step.glmOrchestrator === true ? { ...process.env, ARD_ORCH_DEPTH: String(Number(process.env.ARD_ORCH_DEPTH || 0) + 1) } : process.env });
        const parsed = tryParseJson(r.stdout);
        attempts.push({ backend: "hmcode", exitCode: r.exitCode, ok: r.exitCode === 0, reason: parsed?.reason || parsed?.error || null });

        if (r.exitCode === 0 && parsed?.ok) {
          let watchRes = null;
          if (shouldWaitHmcode && parsed.sessionId) {
            process.stderr.write(`[ard] hmcode ${parsed.sessionId.slice(0, 14)} model=${parsed.selected?.modelId || "?"} watching...\n`);
            // M35: a GLM-5.4 orchestrator turn thinks for minutes (48h ledger: P90 turn 216s), so its watch gets a >=600s floor; other steps keep --timeout verbatim.
            const watchTimeoutSec = step.glmOrchestrator === true ? Math.max(600, Number(flags.timeout || 1800)) : Number(flags.timeout || 1800);
            const wArgs = ["watch", parsed.sessionId, "--tier", planRes.tier, "--after-seq", String(sid ? prevSeq : 0), "--stall-sec", String(flags["stall-sec"] || 360), "--timeout", String(watchTimeoutSec)];
            if (reqMode.trim().toLowerCase() === "plan") wArgs.push("--no-auto-approve");
            if (flags.out) wArgs.push("--out", String(flags.out));
            const wr = await runNodeAsync(cfg.backends.hmcode.script, wArgs, { timeoutSec: Math.max(1800, watchTimeoutSec * 3) + 60 }); // >= hmcode watch multi-grace ceiling maxWatchSec=max(1800,timeout*3) + tail
            watchRes = tryParseJson(wr.stdout) || { ok: false, reason: "watch_error", error: wr.stderr.slice(0, 200) };

            if (!watchRes.ok && ["all_activity_stalled", "timeout", "session_error", "quota_exhausted"].includes(watchRes.reason)) {
              spawnSync(process.execPath, [cfg.backends.hmcode.script, "stop", parsed.sessionId], { encoding: "utf8", timeout: 8000 });
              release();
              attempts[attempts.length - 1].ok = false;
              attempts[attempts.length - 1].reason = `watch_${watchRes.reason}_auto_stopped`;
              if (hasNext) { checkDirtyFailoverBlock("hmcode"); continue; }
            }
          }

          release();
          const roViolation = flags.cwd && isRoReq && preDirty !== null && snapshotWorktreeDirty(flags.cwd) !== preDirty;
          const finalOk = (watchRes ? Boolean(watchRes.ok) : true) && !roViolation;
          if (finalOk && !flags.backend && !sid && !flags["require-dwf"]) {
            advanceDispatchStateLocked({ isPeak: planRes.timeInfo.isBigModelPeak, tier: planRes.tier, backend: "hmcode", totalPeakTickets: planRes.totalPeakTickets, totalOffPeakLight: planRes.totalOffPeakLight });
          }
          console.log(
            JSON.stringify(
              formatRunOutput({
                ok: finalOk,
                backend: "hmcode",
                reason: roViolation ? "readonly_write_violation" : !finalOk && watchRes?.reason ? watchRes.reason : i > 0 ? "failover_to_hmcode" : planRes.reason,
                model: parsed.selected ? `${parsed.selected.providerId}/${parsed.selected.modelId}` : null,
                sessionId: parsed.sessionId,
                durationMs: watchRes?.durationSec ? watchRes.durationSec * 1000 : undefined,
                outFile: watchRes?.fullOutputFile || (flags.out && finalOk ? String(flags.out) : undefined),
                preview: watchRes?.replyPreview || (watchRes?.reason === "still_running_timeout" ? `still_running (NOT stopped); continue: dispatch_ctl.mjs hmcode watch ${parsed.sessionId}` : shouldWaitHmcode ? "" : `async_submitted; watch: dispatch_ctl.mjs hmcode watch ${parsed.sessionId}`),
                verbose,
                attempts,
                rawPayload: parsed,
                watchResult: watchRes,
              }),
              null,
              2
            )
          );
          if (!finalOk) process.exit(1);
          return;
        }

        release();
        const canFailover = hasNext && isChannelOrQuotaFailure({ exitCode: r.exitCode, timedOut: r.timedOut, reason: parsed?.reason, error: parsed?.error, stderr: r.stderr });
        if (canFailover) { checkDirtyFailoverBlock("hmcode"); continue; }

        console.log(JSON.stringify(formatRunOutput({ ok: false, backend: "hmcode", reason: parsed?.reason || parsed?.error || `exit_${r.exitCode}`, verbose, attempts, rawPayload: parsed }), null, 2));
        process.exit(r.exitCode || 6);
      }
    }

    console.log(JSON.stringify({ ok: false, reason: "ALL_ENABLED_BACKENDS_FAILED", recommendation: planRes.timeInfo.isBigModelPeak ? "ANTIGRAVITY_GEMINI_TAKEOVER" : "INSPECT_ERRORS", attempts }, null, 2));
    process.exit(6);
  }
  die(`Unknown command: ${cmd}. Run with --help.`);
}
const isCli = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })();
if (isCli) main().catch((e) => (process.stderr.write(`Fatal: ${e?.message || e}\n`), process.exit(1)));
