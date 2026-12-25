/**
 * dispatch_mistake_tests.mjs — Cross-Backend Mistake-Book Behavioral Contract Matrix (M01–M15)
 *
 * Keeps dispatch_selftest.mjs slim (<= 500 lines) while mechanically enforcing every
 * lesson in references/ard_mistake_book.md across ALL enabled backends in backends.json.
 * M16–M25 live in dispatch_mistake_tests_ext.mjs so BOTH files stay <= 420 lines.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildDevecoCliArgs,
  DEFAULT_MODEL as DEVECO_DEFAULT_MODEL,
  evaluateDevecoTimer,
  parseDevecoNdjson,
  resolveEffectiveStallSec,
  updateStateFromRun as updateDevecoState,
} from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import {
  buildTimeAwareLadder,
  clearBigModelIndividualCooldowns,
  DB_HARD_QUOTA_RE,
  nextOpenRouterDailyResetMs,
  PROVIDER_IDS,
  readPoolSchedulerState,
  recordPoolOutcome,
} from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import {
  parseCodebuddyJsonOutput,
  updateStateFromResult as updateWorkbuddyState,
} from "../../antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";
import { buildHmcodeRunArgs, loadBackendsConfig } from "./dispatch_ctl.mjs";
import { collectZcode, detectRecurringSessionErrors, detectWasteAnomalies, minimaxInHmcodePools } from "./dispatch_audit.mjs";
import { buildDispatchPlan, isChannelOrQuotaFailure } from "./dispatch_planner.mjs";
import { runExtendedMistakeTests } from "./dispatch_mistake_tests_ext.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const MISTAKE_IDS = ["M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "M09", "M10", "M11", "M12", "M13", "M14", "M15", "M16", "M17", "M18", "M19", "M20", "M21", "M22", "M23", "M24", "M25", "M26", "M27", "M28", "M29", "M30", "M31", "M32", "M33", "M34", "M35", "M36"];
const BANNED_ACTIVE_MODELS = ["z-ai/glm-5.3:free", "meta/muse-ember-1.1:free", "opencode-responses/muse-ember-1.1-free"];
const KNOWN_BACKENDS = new Set(["deveco", "workbuddy", "hmcode"]);

function readText(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return ""; }
}

export function runMistakeBookMatrix() {
  const results = {};
  const cfg = loadBackendsConfig();
  const enabledBackends = Object.entries(cfg.backends || {}).filter(([, v]) => v?.enabled).map(([k]) => k);
  const allCovered = enabledBackends.every((b) => KNOWN_BACKENDS.has(b));

  // Book sync check: every M01..M07 is documented in references/ard_mistake_book.md
  const book = readText(path.join(SCRIPT_DIR, "..", "references", "ard_mistake_book.md"));
  results.book = MISTAKE_IDS.every((id) => book.includes(id)) && allCovered;

  // M01: Explicit working-directory propagation across EVERY enabled backend (never silently fall back to "/")
  const testDir = "/tmp/ard-mb-cwd-test";
  const dvArgs = buildDevecoCliArgs({ prompt: "ok", cwd: testDir });
  const dvDirIdx = dvArgs.indexOf("--dir");
  const hmArgs = buildHmcodeRunArgs({ sid: null, promptText: "ok", tier: "core", cwd: testDir });
  const wbSrc = readText(path.join(SKILLS_DIR, "antigravity-command-workbuddy", "scripts", "workbuddy_ctl.mjs"));
  results.M01_cwd =
    dvDirIdx >= 0 && dvArgs[dvDirIdx + 1] === path.resolve(testDir) &&
    hmArgs.includes("--workspace") && hmArgs.includes(testDir) &&
    /spawn\([\s\S]{0,160}cwd\s*:/m.test(wbSrc);

  // M02: DevEco stall early-failover (120s silence) + active-output grace (+120s once) + grep fallback hint
  results.M02_stall =
    evaluateDevecoTimer({ elapsedMs: 60_000, silentMs: 10_000, timeoutSec: 360, stallSec: 120, graceUsed: false }) === "ok" &&
    evaluateDevecoTimer({ elapsedMs: 125_000, silentMs: 120_000, timeoutSec: 360, stallSec: 120, graceUsed: false }) === "stall" &&
    evaluateDevecoTimer({ elapsedMs: 360_000, silentMs: 5_000, timeoutSec: 360, stallSec: 120, graceUsed: false }) === "grace" &&
    evaluateDevecoTimer({ elapsedMs: 480_000, silentMs: 5_000, timeoutSec: 360, stallSec: 120, graceUsed: true }) === "timeout" &&
    dvArgs[dvArgs.length - 1].includes("Invalid ripgrep JSON output");

  // M03: Chinese hard-quota (12h credit pause) + explicit UTC+8 reset timestamp parsing
  const tmpWb = path.join(os.tmpdir(), `ard-mb-wb-${process.pid}.json`);
  const now = Date.parse("2026-12-18T12:00:00+08:00");
  try {
    updateWorkbuddyState("deepseek-v4.1-flash", { usesCredits: true }, { parsed: true, ok: false, error: "Error: 429 额度已用尽，请购买加量包" }, tmpWb, now);
    updateWorkbuddyState("hy4flash-free", { usesCredits: false }, { parsed: true, ok: false, error: "Error: 429 您的使用量已超出频率限制，将在 2026-12-18 16:17:10 UTC+8 重置" }, tmpWb, now);
    const wbSt = JSON.parse(fs.readFileSync(tmpWb, "utf8"));
    results.M03_cn429 =
      wbSt.paused?.["deepseek-v4.1-flash"]?.untilMs >= now + 11 * 3600_000 &&
      wbSt.paused?.["hy4flash-free"]?.untilMs === Date.parse("2026-12-18T16:17:10+08:00");
  } finally {
    try { fs.unlinkSync(tmpWb); } catch {}
  }

  // M04: Single-task timeout MUST NOT channel-pause DevEco
  const tmpDv = path.join(os.tmpdir(), `ard-mb-dv-${process.pid}.json`);
  try {
    const dvSt = updateDevecoState(DEVECO_DEFAULT_MODEL, { ok: false, error: "TIMEOUT_360s" }, { timedOut: true }, tmpDv, now);
    results.M04_noTimeoutPause = Object.keys(dvSt.paused || {}).length === 0;
  } finally {
    try { fs.unlinkSync(tmpDv); } catch {}
  }

  // M05: OpenRouter free-models-per-day cascades across ALL models on that key until next 08:00 BJT, leaving other key intact
  const tmpHm = path.join(os.tmpdir(), `ard-mb-hm-${process.pid}.json`);
  try {
    recordPoolOutcome(
      { poolId: "openrouter-muse-free", providerId: PROVIDER_IDS.OPENROUTER_1, modelId: "nvidia/nemotron-3-ultra-550b-a55b:free" },
      { ok: false, error: "Rate limit exceeded: free-models-per-day" },
      tmpHm
    );
    const hmSt = readPoolSchedulerState(tmpHm, { skipDbHarvest: true });
    const resetTarget = nextOpenRouterDailyResetMs(Date.now());
    const or1Keys = [
      `${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3-ultra-550b-a55b:free`,
      `${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3.5-super-vl:free`,
      `${PROVIDER_IDS.OPENROUTER_1}/recursive/flint-v1.1:free`,
    ];
    const or2Key = `${PROVIDER_IDS.OPENROUTER_2}/nvidia/nemotron-3-ultra-550b-a55b:free`;
    results.M05_orCascade =
      or1Keys.every((k) => Number(hmSt.cooldowns?.[k]?.untilMs || 0) >= resetTarget - 60_000) &&
      !hmSt.cooldowns?.[or2Key];
  } finally {
    try { fs.unlinkSync(tmpHm); } catch {}
  }

  // M06 & M07: No banned/storm models in active hmcode ladder or ZAS preflight OPENROUTER_MODELS
  const activeHmIds = buildTimeAwareLadder({ dateInput: "2026-12-18T15:00:00+08:00", nowMs: now, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} } }).ladder.map((x) => x.modelId);
  const zasSrc = readText(path.join(os.homedir(), ".zcode", "workflows", "trading-smart-address-zas-preflight.py"));
  const zasOrBlock = (zasSrc.match(/OPENROUTER_MODELS\s*=\s*\(([\s\S]*?)\)/) || ["", ""])[1];
  results.M06_noBanned =
    BANNED_ACTIVE_MODELS.every((m) => !activeHmIds.includes(m) && !zasOrBlock.includes(m)) &&
    !activeHmIds.includes("nvidia/nemotron-3-ultra-550b-a55b:free"); // M27: ultra-550b disabled in SSOT, must not be dispatched

  // M08: Cross-session recurring error clustering — noise(<3) dropped, warn(>=3), high(>=10)
  const m08 = detectRecurringSessionErrors([
    { tag: "command_not_found:timeout", count: 1, sessions: 1, sample: "zsh: command not found: timeout" },
    { tag: "module_not_found:example-kit", count: 5, sessions: 4, sample: "ModuleNotFoundError: No module named 'example-kit'" },
    { tag: "missing_script:check_repository_contract.py", count: 90, sessions: 12, sample: "python3: can't open file 'check_repository_contract.py'" },
  ]);
  const byTag = Object.fromEntries(m08.map((x) => [x.tag, x]));
  results.M08_sessionScan =
    m08.length === 2 &&
    !m08.some((x) => x.tag === "command_not_found:timeout") &&
    byTag["module_not_found:example-kit"]?.severity === "warn" &&
    byTag["missing_script:check_repository_contract.py"]?.severity === "high" &&
    m08.every((x) => x.code === "recurring_session_error" && x.channel === "sessions");

  // M09: Free daily DevEco strictly BEFORE paid BigModel Individual; saturated DevEco overflows; rate-exceeded/EPIPE failover
  const m09Base = {
    config: { ...cfg, glmPlan: "auto", glmOrchestrator: "off" }, // hermetic: a live glmPlan=off or glmOrchestrator=on toggle must not reroute this off-peak core case
    tier: "core",
    mode: "edit",
    dateInput: "2026-12-18T20:00:00+08:00",
    workbuddyState: { paused: {} },
    devecoState: { paused: {} },
    devecoAuthPresent: true,
    hmcodeSchedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: { "provider-placeholder-1/DeepSeek-Flash": { untilMs: 999999, reason: "2056" }, "opencode-provider-1/deepseek-v4.1-flash": { untilMs: 999999, reason: "rolling" } } },
    hmcodeLiveStartPlan: { found: true, active: false, models: [] },
    dispatchState: { peakTicketCursor: 0, offPeakLightCursor: 0 },
    capacityProfile: null,
    nowMs: 1000,
  };
  const m09Idle = buildDispatchPlan({ ...m09Base, inflightLeases: [] });
  const m09Sat = buildDispatchPlan({ ...m09Base, inflightLeases: [{ pid: process.pid, backend: "deveco" }] });
  const m09Dwf = buildDispatchPlan({ ...m09Base, requireDwf: true, inflightLeases: [] });
  results.M09_devecoBeforeGlm =
    m09Idle.plan[0]?.backend === "deveco" &&
    m09Idle.reason === "priority_l2_free_deveco_before_glm" &&
    m09Sat.plan.some((x) => x.backend === "hmcode") &&
    m09Sat.plan.some((x) => x.backend === "workbuddy") &&
    m09Dwf.plan.length === 1 &&
    m09Dwf.plan[0].backend === "hmcode" &&
    isChannelOrQuotaFailure({ exitCode: 1, reason: "New session request rate exceeded" }) &&
    isChannelOrQuotaFailure({ exitCode: 1, reason: "EPIPE: broken pipe" });

  // M10: WorkBuddy stderr-only Chinese 429 must surface exact text (never "empty stdout")
  const m10Err = parseCodebuddyJsonOutput("", "429 您的使用量已超出频率限制，将在 2026-12-19 16:21:23 UTC+8 重置");
  const m10Empty = parseCodebuddyJsonOutput("", "");
  results.M10_wbStderr429 = !m10Err.ok && m10Err.error.includes("2026-12-19 16:21:23 UTC+8") && m10Empty.error === "empty stdout";

  // M11: dwf-lite lossless --prompt-file/--out + stagger + --retry-failed + DevEco nested error & benign shutdown EPIPE
  const dvNested = parseDevecoNdjson(JSON.stringify({ type: "error", error: { name: "UnknownError", data: { message: "New session request rate exceeded." } } }));
  const dvCtlSrc = readText(path.join(SKILLS_DIR, "antigravity-command-deveco", "scripts", "deveco_ctl.mjs"));
  const dwfBeSrc = readText(path.join(SKILLS_DIR, "antigravity-workflow-lite", "scripts", "dwf_backends.mjs"));
  const dwfLiteSrc = readText(path.join(SKILLS_DIR, "antigravity-workflow-lite", "scripts", "dwf_lite.mjs"));
  results.M11_dwfLosslessAndDevecoEpipe =
    !dvNested.ok &&
    dvNested.error.includes("New session request rate exceeded") &&
    dvCtlSrc.includes("benignShutdownEpipe") &&
    dwfBeSrc.includes("--prompt-file") &&
    dwfBeSrc.includes("DEVECO_STAGGER_MS") &&
    dwfLiteSrc.includes("--retry-failed");

  // M12: DevEco auto-raises stallSec to 300s for dwf_lite/.dwf.ts self-orchestration unless explicit
  results.M12_dwfStall300 =
    resolveEffectiveStallSec({ prompt: "run dwf_lite.mjs test.dwf.ts" }) === 300 &&
    resolveEffectiveStallSec({ prompt: "plain task" }) === 120 &&
    resolveEffectiveStallSec({ explicitStallSec: 90, prompt: "run dwf_lite.mjs" }) === 90;

  // M13: No Python cpu_count call leaked into Node .mjs scripts
  const pyCpuNeedle = `os.${"cpu_count("}`;
  const mjsFiles = fs.readdirSync(SCRIPT_DIR).filter((f) => f.endsWith(".mjs"));
  results.M13_noPyCpuCount = mjsFiles.every((f) => !readText(path.join(SCRIPT_DIR, f)).includes(pyCpuNeedle));

  // M14: Live-quota account-guard clears stale BigModel Individual [1310] cooldowns without touching other pools
  const m14St = {
    cooldowns: {
      "account:bigmodel-individual-coding-plan/GLM-5.4": { untilMs: 9999999999999, reason: "1310" },
      "account:bigmodel-individual-coding-plan/GLM-5.3-Flash": { untilMs: 9999999999999, reason: "1310" },
      "provider-placeholder-1/DeepSeek-Flash": { untilMs: 9999999999999, reason: "2056" },
    },
    resumedAt: {},
  };
  const m14Cleared = clearBigModelIndividualCooldowns(m14St, 123456);
  const hmCtlSrc = readText(path.join(SKILLS_DIR, "antigravity-command-hmcode", "scripts", "hmcode_ctl.mjs"));
  results.M14_clearStaleGlmCooldown =
    m14Cleared.length === 2 &&
    !m14St.cooldowns["account:bigmodel-individual-coding-plan/GLM-5.4"] &&
    !m14St.cooldowns["account:bigmodel-individual-coding-plan/GLM-5.3-Flash"] &&
    Boolean(m14St.cooldowns["provider-placeholder-1/DeepSeek-Flash"]) &&
    m14St.resumedAt["account:bigmodel-individual-coding-plan/GLM-5.4"] === 123456 &&
    hmCtlSrc.includes("clearBigModelIndividualCooldowns(schedSt") &&
    /account:bigmodel-[\s\S]{0,80}delete st\.cooldowns\[k\][\s\S]{0,160}resumedAt\[k\]/m.test(hmCtlSrc);

  // M15: Expired MiniMax (ffdd1465/DeepSeek-Flash, removed 2026-12-19) must be absent from every hmcode ladder AND pausedPools:
  //      weekday peak / off-peak / weekend x (no cooldown | a stale MiniMax cooldown key). Ladders must be non-empty and hold a live
  //      pool (an empty ladder must never pass `.every`), the live audit's pool check must say "not a member", detector #4 must go
  //      silent once minimax.active=false (while still firing without the flag), the live collector must actually set that flag
  //      (3h window keeps the read-only DB probe ~40ms), and 401/2049 auth failures must hit the cooldown regex.
  const m15Dead = /ffdd1465|deepseek-flash|minimax-m3\.1-flash/i;
  const m15Key = `${PROVIDER_IDS.MINIMAX}/DeepSeek-Flash`;
  const m15Ladders = ["2026-12-18T15:00:00+08:00", "2026-12-18T20:00:00+08:00", "2026-12-19T15:00:00+08:00"].flatMap((dateInput) =>
    [{}, { [m15Key]: { untilMs: 9999999999999, reason: "invalid api key (2049)" } }].map((cooldowns) =>
      buildTimeAwareLadder({ dateInput, nowMs: now, liveStartPlan: { found: true, active: false, models: [] }, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns } })
    )
  );
  const m15Members = m15Ladders.flatMap((l) => [...l.ladder, ...l.pausedPools]);
  const m15Mm = { turns5h: 40, turns24h: 200, quotaErr5h: 0 };
  const m15Exp5h = (minimax) => detectWasteAnomalies({ nowMs: now, minimax, deveco: { turns5h: 300 }, subq: { turns5h: 300 } }).anomalies.some((a) => a.code === "expiring_5h_window_underutilized");
  // Must be a REAL probe (source:"live") that flagged MiniMax inactive: the silent fallback also carries active:false, so
  // accepting it would make this sub-assertion vacuous on a machine with no ledger / broken probe (red-team M15 finding).
  const m15LiveFlagged = (() => { try { const z = collectZcode(3, Date.now()); return z?.source === "live" && z?.minimax?.active === false; } catch { return false; } })();
  results.M15_noDeadMiniMaxAndAuth401Cooldown =
    m15Ladders.length === 6 &&
    m15Ladders.every((l) => l.ladder.length > 0 && l.ladder.some((x) => x.modelId === "nvidia/nemotron-3.5-super-vl:free")) && // M27: super-vl is now the OpenRouter primary (ultra disabled)
    m15Members.every((x) => !m15Dead.test(JSON.stringify(x))) &&
    !minimaxInHmcodePools({ cooldowns: {} }, now) &&
    m15LiveFlagged &&
    m15Exp5h(m15Mm) &&
    m15Exp5h({ turns5h: 0, turns24h: 0, quotaErr5h: 0, active: true }) && // still-active pool with ZERO turns = worst case: must alarm (no turns guard)
    !m15Exp5h({ ...m15Mm, active: false }) &&
    DB_HARD_QUOTA_RE.test("Provider authentication failed.") &&
    DB_HARD_QUOTA_RE.test("invalid api key (2049)");

  // M16–M25: extended replays live in dispatch_mistake_tests_ext.mjs so both files stay <= 420 lines.
  const ext = runExtendedMistakeTests({ SKILLS_DIR, SCRIPT_DIR, readText });
  Object.assign(results, ext.results);

  const ok = Object.values(results).every(Boolean);
  return { ok, enabledBackends, results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}
