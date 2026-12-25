#!/usr/bin/env node
/**
 * dispatch_ssot.mjs — Single Source of Truth (SSOT) sync for provider_config.json
 *
 * backends.json `modelPolicy` is the SSOT. provider_config.json files are auto-compiled
 * projections (never hand-edited). No CreateWorkflow / DWF usage. No secrets printed.
 *
 * Exports:
 *   DEFAULT_PROVIDER_CONFIG_PATHS
 *   syncProviderConfigsFromSsot(cfg, { paths, checkOnly, backupTag })
 *   buildSsotSummary(cfg)
 *   formatBriefStatus(fullStatusObj)
 *   handleSsotCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die })
 *   handleConfigCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die })
 *   parseArgs(argv)
 *   printHelp()
 *   tryParseJson(str)
 *   buildHmcodeRunArgs({ ... })
 *   formatRunOutput({ ... })
 *   buildGeminiSelfFallback({ tier, mode, wbSt, dvSt, hmSt, nowMs })
 *   die, SKILL_ROOT, BACKENDS_CONFIG_PATH, loadBackendsConfig, saveBackendsConfig
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROVIDER_CONFIG_PATHS = [
  path.join(os.homedir(), ".hmcode", ".zcode", "v2", "provider_config.json"),
  path.join(os.homedir(), ".zcode", "v2", "provider_config.json"),
];

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_ROOT = path.resolve(SCRIPT_DIR, "..");
export const BACKENDS_CONFIG_PATH = process.env.DISPATCH_BACKENDS_CONFIG || path.join(SKILL_ROOT, "backends.json");
const SSOT_PATH = path.join(os.homedir(), ".agents", "skills", "antigravity-remote-dispatch", "backends.json");

export function die(msg, code = 1) {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(code);
}

export function loadBackendsConfig(configPath = BACKENDS_CONFIG_PATH) {
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!raw?.backends) throw new Error(`Invalid backends config: ${configPath}`);
  return raw;
}

export function saveBackendsConfig(cfg, configPath = BACKENDS_CONFIG_PATH) {
  const tmp = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}
function deepClone(x) { return JSON.parse(JSON.stringify(x)); }
function atomicWrite(p, data) {
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function ruleKey(r) { return `${String(r.providerId)}\0${String(r.modelId)}`; }

// Project the desired provider_config from backends.json modelPolicy, returning
// { desired, drifts } where drifts describes how `current` deviates from the SSOT.
function computeDriftAndDesired(cfg, current) {
  const policy = cfg.modelPolicy || {};
  const openRouterProviders = Array.isArray(policy.openRouterProviders) ? policy.openRouterProviders : [];
  const openRouterModels = Array.isArray(policy.openRouterModels) ? policy.openRouterModels : [];
  const planBindings = policy.planModelBindings || {};
  const alwaysEnabled = Array.isArray(policy.alwaysEnabledModels) ? policy.alwaysEnabledModels : [];
  const alwaysDisabled = new Set(Array.isArray(policy.alwaysDisabledModels) ? policy.alwaysDisabledModels : []);

  const currentConfig = (current && current.config) ? current.config : {};
  const cfgRules = currentConfig.providerConfigRules || {};
  const providerRules = Array.isArray(cfgRules.providerRules) ? cfgRules.providerRules : [];

  const drifts = [];
  const desired = deepClone(current);
  desired.config = currentConfig ? deepClone(currentConfig) : {};
  desired.config.providerConfigRules = { providerRules: deepClone(providerRules) };

  // managed desired state keyed by providerId\0modelId
  const managed = new Map();
  for (const pr of desired.config.providerConfigRules.providerRules) {
    if (openRouterProviders.includes(pr.providerId)) {
      const order = openRouterModels.map((m) => m.modelId);
      const curOrder = (pr.config && pr.config.modelOrder) || [];
      if (JSON.stringify(curOrder) !== JSON.stringify(order)) drifts.push(`provider ${pr.providerId} modelOrder`);
      if (!pr.config) pr.config = {};
      pr.config.modelOrder = order;
      for (const m of openRouterModels) managed.set(`${pr.providerId}\0${m.modelId}`, { providerId: pr.providerId, modelId: m.modelId, enabled: m.enabled, contextWindow: m.contextWindow });
    }
  }
  for (const [planKey, bindings] of Object.entries(planBindings)) {
    const enabled = String(cfg[planKey]) === "on";
    for (const b of (Array.isArray(bindings) ? bindings : [])) {
      for (const m of (Array.isArray(b.models) ? b.models : [])) {
        managed.set(`${b.providerId}\0${m}`, { providerId: b.providerId, modelId: m, enabled, contextWindow: b.contextWindow });
      }
    }
  }
  for (const m of alwaysEnabled) managed.set(`${m.providerId}\0${m.modelId}`, { providerId: m.providerId, modelId: m.modelId, enabled: true, contextWindow: m.contextWindow });

  const pmr = Array.isArray(desired.config.modelConfigRules && desired.config.modelConfigRules.providerModelRules)
    ? deepClone(desired.config.modelConfigRules.providerModelRules) : [];
  if (!desired.config.modelConfigRules) desired.config.modelConfigRules = {};
  desired.config.modelConfigRules.providerModelRules = pmr;
  desired.config.modelConfigRules.manualProviderModelRules = desired.config.modelConfigRules.manualProviderModelRules || [];

  for (const r of pmr) {
    const mng = managed.get(ruleKey(r));
    const disabled = alwaysDisabled.has(r.modelId);
    if (!mng && !disabled) continue;
    const newEnabled = disabled ? false : mng.enabled;
    const curEnabled = r.config && r.config.enabled;
    if (curEnabled !== newEnabled) drifts.push(`rule ${ruleKey(r)} enabled: ${curEnabled} -> ${newEnabled}`);
    if (!r.config) r.config = {};
    r.config.enabled = newEnabled;
    if (mng && mng.contextWindow !== undefined) {
      const curCw = r.config.properties && r.config.properties.contextWindow;
      if (curCw !== mng.contextWindow) drifts.push(`rule ${ruleKey(r)} contextWindow: ${curCw} -> ${mng.contextWindow}`);
      if (!r.config.properties) r.config.properties = {};
      r.config.properties.contextWindow = mng.contextWindow;
    }
  }
  for (const [key, mng] of managed) {
    if (pmr.some((r) => r && ruleKey(r) === key)) continue;
    drifts.push(`missing rule ${key}`);
    const r = { modelId: mng.modelId, providerId: mng.providerId, config: { enabled: alwaysDisabled.has(mng.modelId) ? false : mng.enabled } };
    if (mng.contextWindow !== undefined) r.config.properties = { contextWindow: mng.contextWindow };
    pmr.push(r);
  }

  return { desired, drifts };
}

export function syncProviderConfigsFromSsot(cfg, { paths = DEFAULT_PROVIDER_CONFIG_PATHS, checkOnly = false, backupTag } = {}) {
  const result = { updated: [], unchanged: [], drifted: [] };
  for (const p of paths) {
    if (!fs.existsSync(p)) { result.unchanged.push(p); continue; }
    const current = readJson(p);
    if (!current) { result.unchanged.push(p); continue; }
    const { desired, drifts } = computeDriftAndDesired(cfg, current);
    if (drifts.length) {
      result.drifted.push({ path: p, drifts });
      if (checkOnly) continue;
      const serialized = JSON.stringify(desired, null, 2) + "\n";
      const currentSerialized = JSON.stringify(current, null, 2) + "\n";
      if (serialized !== currentSerialized) {
        if (backupTag) { try { fs.copyFileSync(p, `${p}.bak-${backupTag}`); } catch {} }
        atomicWrite(p, serialized);
        result.updated.push(p);
      } else {
        result.unchanged.push(p);
      }
    } else {
      result.unchanged.push(p);
    }
  }
  const out = { ok: result.drifted.length === 0, drifted: result.drifted };
  if (!checkOnly) { out.updated = result.updated; out.unchanged = result.unchanged; }
  return out;
}

export function buildSsotSummary(cfg) {
  const policy = cfg.modelPolicy || {};
  const syncResult = syncProviderConfigsFromSsot(cfg, { checkOnly: true });
  return {
    ssotPath: SSOT_PATH,
    plans: {
      glmPlan: cfg.glmPlan, startPlan: cfg.startPlan, glmOrchestrator: cfg.glmOrchestrator || "off",
      bailianTokenPlan: cfg.bailianTokenPlan, bailianApi: cfg.bailianApi, opencodeGoPlan: cfg.opencodeGoPlan,
    },
    openRouterActive: (policy.openRouterModels || []).filter((m) => m.enabled).map((m) => m.modelId),
    openRouterDisabled: (policy.openRouterModels || []).filter((m) => !m.enabled).map((m) => m.modelId),
    alwaysEnabled: (policy.alwaysEnabledModels || []).map((m) => `${m.providerId}/${m.modelId}`),
    alwaysDisabled: (policy.alwaysDisabledModels || []),
    providerConfigSync: syncResult,
  };
}

/** Pure M31 helper: inject a concise GLM mini-coordinator contract incl. E1 evidence anchors + recursion fuse (idempotent; minimizes parent Gemini turns). */
export function buildGlmOrchestratorPrompt(prompt, cwd = "", outFile = "") {
  const text = String(prompt || "");
  if (/\[GLM-ORCHESTRATOR\]/.test(text)) return text;
  const dir = cwd ? String(cwd) : "<cwd>";
  const out = outFile ? String(outFile) : "";
  const lines = [
    "[GLM-ORCHESTRATOR] Complete the FULL multi-step task end-to-end in this session (research -> edit -> test -> verify) to minimize parent Gemini turns.",
    `[GLM-ORCHESTRATOR] For parallel/fan-out/CWF-style leaf work (scans, audits, log triage, multi-file checks/tests), PREFER Huawei DevEco ($0, ~500M-1B/day free) via node $HOME/.agents/skills/antigravity-workflow-lite/scripts/dwf_lite.mjs run <script.dwf.ts> --backend deveco (or --backend auto) --cwd ${dir} --out <out.json> (honor DWF_DEPTH) instead of native CreateWorkflow (which cannot see DevEco and burns weekly GLM).`,
    "[GLM-ORCHESTRATOR] Always pass --no-glm-orchestrator (or ARD_ORCH_DEPTH=1) on child dispatch_ctl calls so they route to free pools (hmcode RPC does not forward shell env; dwf_lite passes --no-glm-orchestrator automatically); NEVER use GLM/GLM-5.3-Flash to audit GLM, and NEVER read signer keys or .env.",
    "[GLM-ORCHESTRATOR] E1 EVIDENCE CONTRACT (anti-hallucination): every claim in your final summary must carry a hard anchor — exact file:line, exact command, exact exit code; zero unsupported claims. Anything not mechanically verified must be labeled UNVERIFIED, never reported as done.",
    "[GLM-ORCHESTRATOR] Your diff will be red-teamed by an independent heterogeneous free critic (DevEco DeepSeek / WorkBuddy hy4flash / OpenRouter super-vl — NEVER GLM): do not self-certify; report failures and skipped steps as such.",
    `[GLM-ORCHESTRATOR] End with a compact <=15-line structured summary (Conclusion / Changed Files / Verification / Risks / Next)${out ? ` and write it to ${out}` : ""}.`,
  ];
  return `${text}\n${lines.join("\n")}`;
}

/** Pure M32 helper: append a concise 2-line E1 report contract (idempotent; Plan B token-saver for parent follow-up turns). */
export function applyReportContract(prompt, outFile = "") {
  const text = String(prompt || "");
  if (/\[REPORT-CONTRACT\]/.test(text)) return text;
  const out = outFile ? ` Write it to ${outFile}.` : "";
  const lines = [
    `[REPORT-CONTRACT] End with a compact <=15-line structured summary: Conclusion / Changed Files / Verification / Risks / Next.${out}`,
    "[REPORT-CONTRACT] Every claim carries an E1 anchor — exact file:line, exact command, exact exit code; anything not mechanically verified is labeled UNVERIFIED, never reported as done.",
  ];
  return `${text}\n${lines.join("\n")}`;
}

/** M32 Plan B token-saver: collapse the full multi-line `status` JSON into ONE compact line (pure formatter, 0 probes). */
export function formatBriefStatus(fullStatusObj) {
  const s = fullStatusObj || {};
  return JSON.stringify({
    bjt: s.bjt,
    window: s.window,
    inflight: s.inflight,
    glmOrchestrator: s.plans?.glmOrchestrator,
    deveco: s.deveco?.paused ? "paused" : "ok",
    workbuddy: s.workbuddy?.active,
    hmcodeFree: s.hmcode?.activeFreePools?.length,
    nextCore: s.next?.core,
  });
}

export function handleSsotCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die }) {
  if (cmd === "set-plan" || cmd === "set-glm" || cmd === "set-start-plan") {
    const map = {
      glm: ["glmPlan", ["on", "off", "auto"]],
      "start-plan": ["startPlan", ["on", "off"]],
      "bailian-token-plan": ["bailianTokenPlan", ["on", "off"]],
      "bailian-api": ["bailianApi", ["on", "off"]],
      "opencode-go": ["opencodeGoPlan", ["on", "off"]],
      "glm-orchestrator": ["glmOrchestrator", ["on", "off"]],
    };
    const name = cmd === "set-glm" ? "glm" : cmd === "set-start-plan" ? "start-plan" : String(pos[1] || "").toLowerCase();
    const mode = String(cmd === "set-plan" ? pos[2] : pos[1] || "").toLowerCase();
    if (!map[name] || !map[name][1].includes(mode)) die("Usage: set-plan <glm <on|off|auto> | start-plan <on|off> | bailian-token-plan <on|off> | bailian-api <on|off> | opencode-go <on|off> | glm-orchestrator <on|off>>");
    const key = map[name][0];
    cfg[key] = mode;
    saveBackendsConfig(cfg);
    const plans = { glmPlan: cfg.glmPlan || "auto", startPlan: cfg.startPlan || "on", bailianTokenPlan: cfg.bailianTokenPlan || "off", bailianApi: cfg.bailianApi || "off", opencodeGoPlan: cfg.opencodeGoPlan || "on", glmOrchestrator: cfg.glmOrchestrator || "off" };
    if (key === "glmOrchestrator") {
      // Nit #8: glmOrchestrator is a pure backends.json routing toggle (no modelPolicy.planModelBindings entry) — never rewrite provider_config.json.
      console.log(JSON.stringify({ ok: true, plans, synced: false, reason: "ssot_only_no_provider_config_change" }, null, 2));
      return true;
    }
    syncProviderConfigsFromSsot(cfg);
    console.log(JSON.stringify({ ok: true, plans, synced: true }, null, 2));
    return true;
  }

  if (cmd === "set-model") {
    const modelId = String(pos[1] || "");
    const action = String(pos[2] || "").toLowerCase();
    if (!modelId || !["enable", "disable"].includes(action)) die("Usage: set-model <modelId> <enable|disable> [--reason ...]");
    const models = cfg.modelPolicy.openRouterModels || [];
    const idx = models.findIndex((m) => m.modelId === modelId);
    if (idx < 0) die(`model ${modelId} not in openRouterModels`);
    models[idx].enabled = action === "enable";
    if (flags.reason) models[idx].reason = String(flags.reason);
    else if (action === "enable") delete models[idx].reason;
    saveBackendsConfig(cfg);
    syncProviderConfigsFromSsot(cfg);
    console.log(JSON.stringify({ ok: true, modelId, enabled: models[idx].enabled, synced: true }, null, 2));
    return true;
  }

  if (cmd === "sync-ssot") {
    console.log(JSON.stringify({ ok: true, ...syncProviderConfigsFromSsot(cfg, { checkOnly: Boolean(flags.check) }) }, null, 2));
    return true;
  }

  if (cmd === "ssot-summary") {
    console.log(JSON.stringify(buildSsotSummary(cfg), null, 2));
    return true;
  }

  return false;
}

/** Pure config/CLI command handlers (`set-backend`, `set-strategy`) with injected persistence + die. */
export function handleConfigCommand(cmd, pos, flags, cfg, { saveBackendsConfig, die }) {
  if (cmd === "set-backend") {
    const name = String(pos[1] || "").toLowerCase();
    const action = String(pos[2] || "").toLowerCase();
    if (!cfg.backends?.[name] || !["enable", "disable"].includes(action)) die("Usage: set-backend <workbuddy|deveco|hmcode|zcode> <enable|disable>");
    cfg.backends[name].enabled = action === "enable";
    if (action === "disable") cfg.backends[name].disabledReason = String(flags.reason || `Disabled at ${new Date().toISOString()}`);
    else delete cfg.backends[name].disabledReason;
    saveBackendsConfig(cfg);
    console.log(JSON.stringify({ ok: true, backend: name, enabled: cfg.backends[name].enabled }, null, 2));
    return true;
  }
  if (cmd === "set-strategy") {
    const st = String(pos[1] || "").toLowerCase();
    if (!["balanced", "priority"].includes(st)) die("Usage: set-strategy <balanced|priority>");
    cfg.strategy = st;
    saveBackendsConfig(cfg);
    console.log(JSON.stringify({ ok: true, strategy: st }, null, 2));
    return true;
  }
  return false;
}

/** Pure CLI arg parser: positional args + `--flag[=value]` / `--flag value` / boolean `--flag`. */
export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const k = a.slice(2), nxt = argv[i + 1];
        if (nxt !== undefined && !nxt.startsWith("--")) { flags[k] = nxt; i++; }
        else flags[k] = true;
      }
    } else pos.push(a);
  }
  return { pos, flags };
}

/** Pure JSON parse helper: returns null on any failure. */
export function tryParseJson(str) {
  try {
    return JSON.parse(String(str || "").trim());
  } catch {
    return null;
  }
}

/** Pure CLI usage/help printer. */
export function printHelp() {
  console.log(`dispatch_ctl.mjs — Unified Master Remote Dispatcher (Balanced Zero-Probe; zcode DISABLED)
Commands:
  status [--brief: 1-line compact JSON] | plan [--tier light|core] [--session sess_...] [--require-dwf] [--require-hmcode-ui] [--allow-arc] [--backend auto|workbuddy|deveco|hmcode|arc]
  run (--prompt TEXT | --prompt-file FILE) [--report-contract: <=15-line E1 summary contract] [--tier light|core] [--mode yolo|edit|readonly|inspect|none] (default: yolo)
      [--cwd DIR] [--data SLICE] [--pull-patch FILE] [--out FILE] [--wait|--async] [--session sess_...] [--require-dwf] [--require-hmcode-ui]
      [--backend auto|workbuddy|deveco|hmcode|arc] [--allow-arc] [--arc-host auto|remote-win-1|worker-node-2|remote-win-0] [--arc-model M]
      [--verbose] [--no-fallback] [--allow-credits] [--no-paid-fallback] [--max-turns N] [--json-schema S] [--timeout S]
  sync-health [--probe] | doctor [--fix] [--clean-stale-min N] | audit [--hours N]
  set-plan <glm <on|off|auto> | start-plan <on|off> | bailian-token-plan <on|off> | bailian-api <on|off> | opencode-go <on|off> | glm-orchestrator <on|off>>   Toggle plan (glm-orchestrator: backends.json only, no provider_config sync)
  set-model <modelId> <enable|disable> [--reason ...]                                    Toggle openRouterModels entry in backends.json (auto-syncs)
  sync-ssot [--check]                                                                    Sync provider_config.json from backends.json SSOT (--check: dry-run)
  ssot-summary                                                                           Print compact SSOT summary (live drift check)
  set-backend <workbuddy|deveco|hmcode|zcode> <enable|disable> | set-strategy <balanced|priority>
  hmcode <subcmd...> | workbuddy <subcmd...> | deveco <subcmd...> | self-test`);
}

/** Pure: assemble hmcode `send`/`create` CLI args from dispatch run options (no side effects). */
export function buildHmcodeRunArgs({ sid, promptFile, promptText, tier, mode = "yolo", cwd, workflowFlag, noWorkflowFlag, requireDwf, allowPeakGemini, explicitModel }) {
  const args = sid ? ["send", sid] : ["create"];
  if (promptFile) args.push("--prompt-file", String(promptFile));
  else args.push("--prompt", promptText);
  args.push("--tier", tier);
  const normMode = String(mode ?? "yolo").trim().toLowerCase();
  let hmMode;
  if (normMode === "plan") hmMode = "plan";
  else if (["readonly", "inspect", "none", "text"].includes(normMode)) { hmMode = "yolo"; args.push("--readonly-fence"); }
  else if (["edit", "yolo"].includes(normMode)) hmMode = "yolo";
  else throw new Error(`Invalid --mode "${mode}". Use: none | readonly | inspect | plan | edit | yolo`);
  args.push("--mode", hmMode);
  if (cwd) args.push("--workspace", String(cwd));
  if (sid) {
    if (workflowFlag) args.push("--workflow");
  } else {
    // Token saver: `--tier light` skips heavy `/workflow` DWF prompt overhead unless explicitly requested;
    // an explicit "do not use workflow" / "不要启动 workflow" prompt also opts out (core tier included).
    const promptForbidsWorkflow = !requireDwf && !workflowFlag && /do\s+not\s+(?:invoke|use|start)\s+(?:createworkflow|dynamic-workflow|\/workflow)|不要启动\s*\/?workflow/i.test(String(promptText || ""));
    const skipWorkflow = Boolean(noWorkflowFlag || (tier === "light" && !requireDwf && !workflowFlag) || promptForbidsWorkflow);
    if (skipWorkflow) args.push("--no-workflow");
  }
  if (allowPeakGemini) args.push("--allow-peak-gemini-fallback");
  if (explicitModel) args.push("--model", String(explicitModel));
  return args;
}

/** Pure: format a dispatch `run` result into the compact (or verbose) stdout object. */
export function formatRunOutput({ ok, backend, reason, model, sessionId, durationMs, outFile, preview, verbose, attempts, rawPayload, watchResult }) {
  if (verbose) {
    return { ok, backend, routingReason: reason, model, sessionId, durationMs, outFile: outFile || undefined, preview, attempts, payload: rawPayload, ...(watchResult ? { watchResult } : {}) };
  }
  return {
    ok,
    backend,
    model: model || null,
    sessionId: sessionId || null,
    ...(durationMs !== undefined && durationMs !== null ? { durationMs } : {}),
    ...(outFile ? { outFile } : {}),
    ...(preview ? { preview: String(preview).slice(0, 300) } : {}),
    ...(attempts && attempts.length > 1 ? { failoverFrom: attempts[0].backend } : {}),
    ...(!ok ? { reason } : {}),
    ...(!ok && watchResult?.interaction ? { interaction: watchResult.interaction } : {}),
  };
}

/** Pure M36 helper: format epoch ms as `YYYY-MM-DD HH:MM:SS +08:00` (Beijing time, tz-independent). */
function formatBjt(ms) {
  const d = new Date(Number(ms) || 0);
  const offsetMs = 8 * 60 * 60 * 1000;
  const ld = new Date(d.getTime() + offsetMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(ld.getUTCFullYear())}-${pad(ld.getUTCMonth() + 1)}-${pad(ld.getUTCDate())} ${pad(ld.getUTCHours())}:${pad(ld.getUTCMinutes())}:${pad(ld.getUTCSeconds())} +08:00`;
}

/** M36: All-Lanes-Full Gemini Self-Regulation Fallback (pure, zero probes, zero secrets, no side effects).
 * Scans wbSt/dvSt/hmSt pause/cooldown maps for the smallest untilMs > nowMs; builds the geminiFallback ladder. */
export function buildGeminiSelfFallback({
  tier = "light",
  mode = "edit",
  wbSt = null,
  dvSt = null,
  hmSt = null,
  nowMs = Date.now(),
} = {}) {
  const now = Number(nowMs) || Date.now();
  let earliestMs = null;
  let earliestKey = null;
  let earliestSource = null;
  const consider = (source, obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const key of Object.keys(obj)) {
      const untilMs = Number(obj[key]?.untilMs || 0);
      if (untilMs > now && (earliestMs === null || untilMs < earliestMs)) {
        earliestMs = untilMs;
        earliestKey = key;
        earliestSource = source;
      }
    }
  };
  consider("workbuddy", wbSt && wbSt.paused);
  consider("deveco", dvSt && dvSt.paused);
  consider("hmcode", hmSt && hmSt.cooldowns);
  const prefix = { workbuddy: "workbuddy:", deveco: "deveco:", hmcode: "hmcode:" }[earliestSource] || "";
  const earliestResetTarget = earliestKey === null ? null : `${prefix}${earliestKey}`;
  const normTier = String(tier || "light").toLowerCase() === "core" ? "core" : "light";
  const normMode = String(mode || "yolo").trim().toLowerCase();
  const isRoMode = ["readonly", "inspect", "none", "text"].includes(normMode);
  const recommendedSubagentModel = normTier === "light" || isRoMode ? "flash_lite" : "flash";
  const recommendedSubagentType = isRoMode ? "research" : "self";
  return {
    active: true,
    reason: "all_external_ard_lanes_paused_or_exhausted",
    recommendedSubagentType,
    recommendedSubagentModel,
    fanOutTool: "run_workflow",
    escalationModel: "inherit",
    earliestFreeResetMs: earliestMs,
    earliestFreeResetBjt: earliestMs === null ? null : formatBjt(earliestMs),
    earliestResetTarget,
    strategy: "1-3 tasks: invoke_subagent(TypeName=research|self, Model=flash_lite|flash); >=4 parallel/staged tasks: built-in run_workflow (parallel/pipeline with flash_lite|flash); never swarm unless /swarm; keep core synthesis in main Gemini; auto-return to ARD after earliestFreeResetBjt.",
  };
}
