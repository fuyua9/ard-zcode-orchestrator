#!/usr/bin/env node
/**
 * hmcode_ctl.mjs — Pure Local API Controller for /Applications/hmcode.app
 *
 * Transport: Owner-only Unix Domain Socket (~/.hmcode/.zcode/local-ctl.sock, mode 0600)
 *            running inside live hmcode.app Electron Host (clientMode: "desktop-continuous").
 *            - ZERO macOS Accessibility (AX) / ZERO browser / ZERO cloud relay / ZERO JWT
 *            - 100% Lock-Screen Safe (24/7 unattended operation)
 *            - Real-time GUI streaming inside hmcode.app + shared ~/.zcode/cli/db/db.sqlite
 *
 * Time-Aware Model Routing Policy (Beijing Time, Asia/Shanghai, UTC+8):
 *   - Weekday Mon–Fri 14:00–18:00 BJT (PEAK_WORKDAY_14_18):
 *       1. HARD-BAN BigModel Individual Coding Plan (account:bigmodel-individual-coding-plan/*)
 *       2. Priority 1: Active-Only Even Round-Robin over Quoted Master Pools (exhausted/no-quota pools are PAUSED and excluded from dispatch; only pools with quota share traffic evenly 1:1:...):
 *            - Pool A: a0abb28d/deepseek-v4.1-flash ($high, OpenCode Go 5h window)
 *            - Pool B: opencode-responses/subq-savant-1.4-free ($enabled, T1 0-quota 4M)
 *            - Pool C: OpenRouter Muse ($enabled, alternates openrouter-provider-2 <-> openrouter-provider-1 daily 1000x2 pool)
 *            - (Removed 2026-12-19: ffdd1465/DeepSeek-Flash MiniMax Token Plan expired / 2049 — never dispatched.)
 *       3. (Paused this month: bailian-token-plan-latest — opt-in via --include-bailian)
 *       4. Priority 2 (Peak Fallback / or Antigravity Gemini takeover when remaining quoted pools are insufficient): Gemini (752ddf0e-... / 2c9cd46c-...)
 *   - All other times (Mon–Fri <14:00 or >=18:00, Sat–Sun all day) (OFF_PEAK_NORMAL):
 *       1. Original policy: Start Plan (if enabled/available) -> BigModel Individual Coding Plan (GLM-5.4 core / GLM-5.3-Flash light & >450k) -> 4-Pool Free fallback
 *       2. HARD-BAN Gemini (all providers/models), Personal GLM-5.3, minimax-m4, ffdd1465 (MiniMax Token Plan, expired 2026-12-19), bigmodel-api/*, bigmodel-standard-api/*
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { decideAccountGuard, quotaExhaustedFromProbe, resumeInterrupted, sweepPending } from "./hmcode_resume.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HMCODE_DATA_ROOT = path.join(os.homedir(), ".hmcode/.zcode");
export const HMCODE_SOCK = process.env.HMCODE_LOCAL_CTL_SOCK || path.join(HMCODE_DATA_ROOT, "local-ctl.sock");
export const HMCODE_APP = "/Applications/hmcode.app";
export const HMCODE_PROVIDER_CONFIG = path.join(HMCODE_DATA_ROOT, "v2/provider_config.json");
export const SHARED_ZCODE_DB = process.env.ZCODE_DB || path.join(os.homedir(), ".zcode/cli/db/db.sqlite");
export const SYNC_PROVIDERS_SCRIPT = path.join(os.homedir(), 'code', 'hmcode', '.hmcode', 'bin', 'sync-providers.py');
export const HMCODE_LOCAL_CTL_TS = path.join(os.homedir(), 'code', 'hmcode', 'packages', 'desktop', 'src', 'host', 'localControlSocket.ts');
export const HMCODE_LOGS_DIR = process.env.HMCODE_LOGS_DIR || path.join(HMCODE_DATA_ROOT, "v2/logs");
export const SWITCH_BIGPLAN_SCRIPT = path.join(os.homedir(), "code/hmcode/.hmcode/bin/switch-bigplan-login.py");
export const HMCODE_OPS_SCRIPTS = path.join(os.homedir(), ".agents/skills/hmcode-ops/scripts");
export const ACCOUNT_PROFILES_DIR = path.join(os.homedir(), ".zcode/account");

export function parseStartPlanBalancePayload(payloadObj, nowMs = Date.now()) {
  const data = payloadObj?.payload?.data || payloadObj?.data || payloadObj || {};
  const plans = Array.isArray(data.plans) ? data.plans : [];
  const balances = Array.isArray(data.balances) ? data.balances : [];
  const activePlanIds = new Set(
    plans
      .filter((p) => String(p?.status || "").toLowerCase() === "active" && (!p?.ends_at || Number(p.ends_at) * 1000 > nowMs))
      .map((p) => String(p.user_plan_id || p.plan_id || ""))
  );
  const models = [];
  const seen = new Set();
  for (const b of balances) {
    const rem = Number(b?.remaining_units ?? b?.available_units ?? 0);
    const expMs = b?.expires_at ? Number(b.expires_at) * 1000 : 0;
    const planKey = String(b?.user_plan_id || b?.plan_id || "");
    if (activePlanIds.size > 0 && planKey && !activePlanIds.has(planKey)) continue;
    if (rem <= 0 || (expMs > 0 && expMs <= nowMs)) continue;
    let modelId = String(b?.show_name || "").trim();
    if (!modelId && Array.isArray(b?.capabilities) && b.capabilities[0]) {
      modelId = String(b.capabilities[0]).replace(/^model:/i, "").trim();
    }
    if (!modelId || seen.has(modelId.toLowerCase())) continue;
    seen.add(modelId.toLowerCase());
    models.push({
      providerId: PROVIDER_IDS.BIGMODEL_START,
      modelId,
      remainingUnits: rem,
      totalUnits: Number(b?.total_units || rem),
      expiresAtMs: expMs || null,
      tier: "start-plan",
      label: `Start Plan ${modelId} (rem=${rem})`,
    });
  }
  return { found: balances.length > 0 || plans.length > 0, active: models.length > 0, models };
}

export function readLiveStartPlanBalances({ logsDir = HMCODE_LOGS_DIR, nowMs = Date.now() } = {}) {
  try {
    if (!fs.existsSync(logsDir)) return { found: false, active: false, models: [], source: null };
    const files = fs
      .readdirSync(logsDir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.log$/.test(f))
      .sort()
      .reverse()
      .slice(0, 2);
    for (const f of files) {
      const full = path.join(logsDir, f);
      const st = fs.statSync(full);
      const readLen = Math.min(st.size, 3 * 1024 * 1024);
      const fd = fs.openSync(full, "r");
      const buf = Buffer.alloc(readLen);
      try {
        fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      } finally {
        fs.closeSync(fd);
      }
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes("billing/balance 请求完成")) continue;
        const idx = line.indexOf("{");
        if (idx < 0) continue;
        try {
          const obj = JSON.parse(line.slice(idx));
          return { ...parseStartPlanBalancePayload(obj, nowMs), source: full };
        } catch {}
      }
    }
  } catch {}
  return { found: false, active: false, models: [], source: null };
}

export function shouldAutoAcceptExitPlanMode(inter, autoApprove = true, sessionMode = "yolo") {
  if (!autoApprove || !inter) return false;
  if (String(sessionMode || "").trim().toLowerCase() === "plan") return false;
  return inter.kind === "userInput" && String(inter.toolName || "") === "ExitPlanMode";
}

export const POOL_SCHEDULER_STATE_PATH = process.env.HMCODE_POOL_STATE || path.join(HMCODE_DATA_ROOT, "hmcode-pool-scheduler.json");

// ============================================================================
// Known Provider Catalog (IDs only — zero secrets!)
// ============================================================================

export const PROVIDER_IDS = {
  BIGMODEL_PERSONAL: "account:bigmodel-individual-coding-plan",
  BIGMODEL_START: "account:bigmodel-start-plan",
  MINIMAX: "provider-placeholder-1",
  OPENCODE_RESPONSES: "opencode-responses",
  OPENCODE: "opencode-provider-1",
  OPENROUTER_2: "openrouter-provider-2",
  OPENROUTER_1: "openrouter-provider-1",
  BAILIAN_TOKEN_PLAN: "bailian-token-plan-latest",
  BAILIAN: "bailian",
  GEMINI_LOCAL: "gemini-local-provider",
  CLOUDFLARE_GATEWAY: "cloudflare-gateway-provider",
};

const BACKENDS_SSOT_PATH = path.join(os.homedir(), ".agents", "skills", "antigravity-remote-dispatch", "backends.json");

const BUILTIN_OPENROUTER_MODELS = [
  { modelId: "nvidia/nemotron-3.5-super-vl:free", enabled: true, contextWindow: 1000000 },
  { modelId: "recursive/flint-v1.1:free", enabled: true, contextWindow: 220000 },
  { modelId: "nvidia/nemotron-3-ultra-550b-a55b:free", enabled: false, contextWindow: 1000000 },
];

/** Read OpenRouter model policy from backends.json SSOT (fallback to built-in list). Honors enabled flags & priority order. */
export function readOpenRouterModels() {
  try {
    const raw = JSON.parse(fs.readFileSync(BACKENDS_SSOT_PATH, "utf8"));
    const models = raw?.modelPolicy?.openRouterModels;
    if (Array.isArray(models) && models.length) {
      return models.map((m) => ({ modelId: String(m.modelId), enabled: Boolean(m.enabled), contextWindow: Number(m.contextWindow || 0) }));
    }
  } catch {}
  return BUILTIN_OPENROUTER_MODELS.map((m) => ({ ...m }));
}

// 4 Independent Master Pools for Peak Even Round-Robin (each has its own 5h rolling or daily quota!)
const PEAK_MASTER_POOLS = [
  {
    poolId: "opencode-deepseek-v4.1-flash",
    candidates: [
      {
        poolId: "opencode-deepseek-v4.1-flash",
        providerId: PROVIDER_IDS.OPENCODE,
        modelId: "deepseek-v4.1-flash",
        options: { reasoningLevel: "high" },
        tier: "free",
        label: "OpenCode Go DeepSeek-V4.1-Flash (5h window)",
      },
    ],
  },
  {
    poolId: "opencode-subq-savant-1.4-free",
    candidates: [
      {
        poolId: "opencode-subq-savant-1.4-free",
        providerId: PROVIDER_IDS.OPENCODE_RESPONSES,
        modelId: "subq-savant-1.4-free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "Opencode Responses SubQ-Savant-1.4-Free (4M 0-quota)",
      },
    ],
  },
  {
    poolId: "openrouter-muse-free",
    candidates: [
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_2,
        modelId: "nvidia/nemotron-3.5-super-vl:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter2 Nemotron-3.5-Super-VL-120B Free (1M, primary)",
      },
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_1,
        modelId: "nvidia/nemotron-3.5-super-vl:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter1 Nemotron-3.5-Super-VL-120B Free (1M, primary)",
      },
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_2,
        modelId: "recursive/flint-v1.1:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter2 Recursive Flint-1.1 Free (256k Coding, 74.2% SWE-bench, backup)",
      },
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_1,
        modelId: "recursive/flint-v1.1:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter1 Recursive Flint-1.1 Free (256k Coding, 74.2% SWE-bench, backup)",
      },
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_2,
        modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter2 Nemotron-3-Ultra-550B Free (1M, upstream DEGRADED - demoted last)",
      },
      {
        poolId: "openrouter-muse-free",
        providerId: PROVIDER_IDS.OPENROUTER_1,
        modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
        options: { reasoningLevel: "enabled" },
        tier: "free",
        label: "OpenRouter1 Nemotron-3-Ultra-550B Free (1M, upstream DEGRADED - demoted last)",
      },
    ],
  },
];

// Flat reference list (kept in sync with PEAK_MASTER_POOLS)
const PEAK_FREE_POOL_CANDIDATES = PEAK_MASTER_POOLS.flatMap((p) => p.candidates);

/**
 * Units that mark a standalone 401 / 2049 as a MEASUREMENT (token count, duration, quota counter …), not a status code.
 * "input too large: 401 tokens over limit" / "request finished in 401 ms" / "2049 tokens" must never cool a healthy pool (M15 red team).
 */
const NOT_A_STATUS_CODE_UNITS = [
  "ms", "msecs?", "milliseconds?", "s", "secs?", "seconds?", "mins?", "minutes?",
  "tokens?", "chars?", "characters?", "bytes?", "words?", "items?", "units?",
  "requests?", "calls?", "turns?", "retries", "attempts?", "entries", "records?", "rows?", "messages?", "credits?", "points?",
];

/**
 * Auth-failure markers = a dead provider token (M15): HTTP 401, MiniMax "invalid api key (2049)", auth_failed,
 * "authentication failed", "invalid api key", provider_not_configured.
 * 401 / 2049 count ONLY as standalone status codes: word-bounded AND not followed by a measurement unit. The same digits inside a
 * hex request id ("…e401f…"), glued to a unit ("2049ms"), or used as a count ("1401 tokens", "401 tokens", "401 ms") are NOT auth failures.
 * Single source of truth: DB_HARD_QUOTA_RE, recordPoolOutcome, harvestRecentDbQuotaCooldowns and QUOTA_OR_TRANSIENT_ERROR_RE all embed this source.
 */
export const AUTH_FAILURE_RE = new RegExp(
  String.raw`\b(?:401|2049)\b(?!\s*(?:${NOT_A_STATUS_CODE_UNITS.join("|")})\b)|auth_failed|authentication failed|invalid api key|provider_not_configured`,
  "i"
);

/** A dead token stays out of the ladder for 2h on EVERY path: the live recordPoolOutcome and the passive ledger harvest alike. */
export const AUTH_FAILURE_COOLDOWN_MS = 2 * 60 * 60 * 1000;

/** Hard quota / auth-failure / upstream degraded provider markers that must cool a model down (never wall-bang). auth_failed = 2h, quota/degraded = 30min. */
export const DB_HARD_QUOTA_RE = new RegExp(
  `2056|2062|1005|3008|3009|进行中的请求过多|Start Plan is busy|用量上限|余额不足|Start Plan 余额|1310|no longer available|model_deprecated|ModelDeprecated|quota|exhausted|insufficient|balance|free-models-per-day|per-day|Provider returned error|invalid_model_request|DEGRADED function cannot be invoked|${AUTH_FAILURE_RE.source}`,
  "i"
);

/**
 * M26: an upstream-persistent DEGRADED model (OpenRouter 400 "Provider returned error" / invalid_model_request /
 * "DEGRADED function cannot be invoked") is NOT a transient blip: the endpoint stays broken for hours on EVERY key.
 * Such a model is cooled 2h on BOTH OpenRouter keys for that EXACT modelId only (healthy siblings stay usable).
 */
export const DEGRADED_MODEL_RE = /Provider returned error|invalid_model_request|DEGRADED function cannot be invoked/i;
export const DEGRADED_MODEL_COOLDOWN_MS = 2 * 60 * 60 * 1000;

/** OpenRouter daily 1,000 free-calls quota is ACCOUNT-level (per providerId), resets UTC 00:00 (08:00 BJT). */
export const OPENROUTER_DAILY_QUOTA_RE = /free-models-per-day|per-day|daily.*limit|1000.*day/i;

/** Next UTC 00:00:30 = next BJT 08:00:30 — the safe moment after OpenRouter daily pool reset. */
export function nextOpenRouterDailyResetMs(nowMs = Date.now()) {
  const d = new Date(Number(nowMs));
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 30, 0);
}

function isOpenRouterProvider(pid) {
  return pid === PROVIDER_IDS.OPENROUTER_1 || pid === PROVIDER_IDS.OPENROUTER_2;
}

function isOpenRouterDailyQuota(pid, err) {
  return isOpenRouterProvider(pid) && OPENROUTER_DAILY_QUOTA_RE.test(String(err || ""));
}

function openRouterProviderFreeModels(pid) {
  return [...new Set(PEAK_FREE_POOL_CANDIDATES.filter((c) => c.providerId === pid).map((c) => c.modelId))];
}

/** Passive Start Plan concurrency spike (3008/3009) = short 10min cool-off; exhausted Start Plan balance = 30min like other quota. */
const START_PLAN_BUSY_RE = /3008|3009|进行中的请求过多|Start Plan is busy/i;
const START_PLAN_BUSY_COOLDOWN_MS = 10 * 60 * 1000;
const START_PLAN_BALANCE_RE = /Start Plan 余额不足|Start Plan 余额/i;

export function harvestRecentDbQuotaCooldowns(st, nowMs = Date.now(), dbPath = SHARED_ZCODE_DB) {
  if (!dbPath || !fs.existsSync(dbPath)) return st;
  const known = new Set(PEAK_FREE_POOL_CANDIDATES.map((c) => `${c.providerId}/${c.modelId}`));
  const knownStartPlan = new Set([
    `${PROVIDER_IDS.BIGMODEL_START}/GLM-5.4`,
    `${PROVIDER_IDS.BIGMODEL_START}/GLM-5.3-Flash`,
  ]);
  for (const k of knownStartPlan) known.add(k);
  const cutoffMs = nowMs - 30 * 60 * 1000;
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true });
    const maxId = Number(db.prepare("SELECT MAX(rowid) AS m FROM message").get()?.m || 0);
    const rows = db.prepare("SELECT time_created, data FROM message WHERE rowid > ? ORDER BY rowid DESC").all(Math.max(0, maxId - 600));
    const latestByKey = new Map();
    for (const r of rows) {
      if (Number(r.time_created || 0) < cutoffMs) continue;
      let d;
      try { d = JSON.parse(r.data); } catch { continue; }
      if (d.role !== "assistant") continue;
      const pid = d.providerId || d.providerID || d.error?.data?.attribution?.providerId;
      const mid = d.modelId || d.modelID || d.error?.data?.attribution?.modelId;
      if (!pid || !mid) continue;
      const key = `${pid}/${mid}`;
      if (!known.has(key) || latestByKey.has(key)) continue;
      const err = String(
        [d.error?.data?.message, d.error?.data?.code, d.error?.message].filter(Boolean).join(" | ") ||
        (d.error ? JSON.stringify(d.error) : "")
      );
      if (!err && !d.finish) continue; // ignore empty in-flight/aborted placeholder rows
      if (err && /Model request was cancelled|client connection closed/i.test(err) && !DB_HARD_QUOTA_RE.test(err)) continue;
      const ts = Number(d.time?.completed || d.time?.created || r.time_created || 0);
      latestByKey.set(key, { ts, err, ok: !err && Boolean(d.finish), pid, mid });
    }
    for (const [key, rec] of latestByKey.entries()) {
      if (rec.ok || !rec.err || !DB_HARD_QUOTA_RE.test(rec.err)) continue;
      const manualResumeMs = Number(st.resumedAt?.[key] || 0);
      if (manualResumeMs > rec.ts) continue;
      // Dead token (401 / 2049 …): the SAME 2h as the live path, counted from the failure itself, so a lost state file or a restart
      // never lets a dead key back into the ladder after a few minutes (M15 red team). Other passive rows keep the 30min quota cooldown.
      const isAuth = AUTH_FAILURE_RE.test(rec.err);
      const isStartPlanBusy = knownStartPlan.has(key) && START_PLAN_BUSY_RE.test(rec.err) && !START_PLAN_BALANCE_RE.test(rec.err);
      const baseCooldownMs = isAuth
        ? AUTH_FAILURE_COOLDOWN_MS
        : isStartPlanBusy
          ? START_PLAN_BUSY_COOLDOWN_MS
          : 30 * 60 * 1000;
      let untilMs = rec.ts + baseCooldownMs;
      const rm = rec.err.match(/将在\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s*重置/);
      if (rm) {
        const pm = Date.parse(rm[1].replace(" ", "T") + "+08:00");
        if (Number.isFinite(pm) && pm > nowMs) untilMs = pm;
      }
      const orDaily = isOpenRouterDailyQuota(rec.pid, rec.err);
      // M26: persistent upstream DEGRADED model -> 2h on BOTH keys for this exact modelId (never the healthy siblings).
      const orDegraded = !orDaily && !isAuth && isOpenRouterProvider(rec.pid) && DEGRADED_MODEL_RE.test(rec.err);
      if (orDaily) untilMs = nextOpenRouterDailyResetMs(nowMs);
      if (orDegraded) untilMs = rec.ts + DEGRADED_MODEL_COOLDOWN_MS;
      const entry = {
        untilMs,
        reason: rec.err.slice(0, 160),
        pausedType: isAuth ? "auth_failed" : orDegraded ? "degraded_model_2h" : "db_passive_quota",
      };
      const cascadeKeys = orDaily
        ? openRouterProviderFreeModels(rec.pid).map((m) => `${rec.pid}/${m}`)
        : orDegraded
          ? [`${PROVIDER_IDS.OPENROUTER_1}/${rec.mid}`, `${PROVIDER_IDS.OPENROUTER_2}/${rec.mid}`]
          : [key];
      for (const ck of cascadeKeys) {
        if (untilMs > nowMs && untilMs > Number(st.cooldowns?.[ck]?.untilMs || 0)) st.cooldowns[ck] = entry;
      }
    }
  } catch {
  } finally {
    try { db?.close(); } catch {}
  }
  return st;
}

export function clearBigModelIndividualCooldowns(st, nowMs = Date.now()) {
  const cleared = [];
  if (!st || typeof st !== "object") return cleared;
  st.cooldowns = st.cooldowns && typeof st.cooldowns === "object" ? st.cooldowns : {};
  st.resumedAt = st.resumedAt && typeof st.resumedAt === "object" ? st.resumedAt : {};
  for (const k of Object.keys(st.cooldowns)) {
    if (k.startsWith("account:bigmodel-individual-coding-plan/")) {
      delete st.cooldowns[k];
      st.resumedAt[k] = nowMs;
      cleared.push(k);
    }
  }
  return cleared;
}

export function readPoolSchedulerState(statePath = POOL_SCHEDULER_STATE_PATH, { skipDbHarvest = false } = {}) {
  const def = { peakCursor: 0, offPeakCursor: 0, openrouterKeyCursor: 0, dispatchCounts: {}, cooldowns: {}, resumedAt: {}, updatedAt: 0 };
  let st = def;
  try {
    if (fs.existsSync(statePath)) {
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
      st = {
        peakCursor: Number.isInteger(raw.peakCursor) && raw.peakCursor >= 0 ? raw.peakCursor : 0,
        offPeakCursor: Number.isInteger(raw.offPeakCursor) && raw.offPeakCursor >= 0 ? raw.offPeakCursor : 0,
        openrouterKeyCursor: Number.isInteger(raw.openrouterKeyCursor) && raw.openrouterKeyCursor >= 0 ? raw.openrouterKeyCursor : 0,
        dispatchCounts: raw.dispatchCounts && typeof raw.dispatchCounts === "object" ? raw.dispatchCounts : {},
        cooldowns: raw.cooldowns && typeof raw.cooldowns === "object" ? raw.cooldowns : {},
        resumedAt: raw.resumedAt && typeof raw.resumedAt === "object" ? raw.resumedAt : {},
        updatedAt: Number(raw.updatedAt || 0),
      };
    }
  } catch {}
  if (!skipDbHarvest && statePath === POOL_SCHEDULER_STATE_PATH && !process.env.HMCODE_SKIP_DB_HARVEST) {
    harvestRecentDbQuotaCooldowns(st);
  }
  return st;
}

/** Exported so out-of-band state repairs take the SAME lock the guardian / account-guard / dispatch paths take (never write the state file unlocked). */
export function withHmcodeFileLock(targetFile, fn, { timeoutMs = 4000, staleMs = 15000 } = {}) {
  const lockDir = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {}
      const end = Date.now() + 15 + Math.floor(Math.random() * 20);
      while (Date.now() < end) {}
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export function writePoolSchedulerState(state, statePath = POOL_SCHEDULER_STATE_PATH) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2), "utf8");
    fs.renameSync(tmp, statePath);
  } catch {}
}

/**
 * Atomically claim the next active pool cursor BEFORE firing the network call,
 * so concurrent hmcode dispatches arriving milliseconds apart pick distinct pools!
 */
export const CAPACITY_PROFILE_PATH =
  process.env.ARD_CAPACITY_CACHE || path.join(os.homedir(), ".hmcode", ".zcode", "ard-capacity-profile.json");
export const DEFAULT_HMCODE_POOL_WEIGHTS = {
  "opencode-deepseek-v4.1-flash": 4,
  "bigmodel-individual": 4,
  "openrouter-muse-free": 3,
  "opencode-subq-savant-1.4-free": 2,
};

/** OpenCode Go 2x quota multiplier windows: weekday UTC 01-04 (BJT 09-12) & UTC 06-10 (BJT 14-18). */
export function isOpenCode2xWindow(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcDay = d.getUTCDay();
  if (utcDay < 1 || utcDay > 5) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

/**
 * Quota-expiry priority tiers (lower = burn first so expiring windows never go to waste):
 *   1   = 5h rolling (OpenCode DS4.1 OFF-2x)
 *   2   = daily-resetting free (OpenRouter daily 08:00 reset; OpenCode DS4.1 during weekday 2x)
 *   2.5 = 0-cost free overflow (SubQ 4M) — ALWAYS burns BEFORE weekly paid!
 *   3   = weekly-resetting paid (BigModel Individual GLM-5.4, 7-day cap — burns LAST!
 *         NEVER starves L1/L2/L2.5 free pools!)
 */
export function getPoolPriorityTier(poolId, nowMs = Date.now()) {
  if (poolId === "opencode-deepseek-v4.1-flash") return isOpenCode2xWindow(nowMs) ? 2 : 1;
  if (poolId === "openrouter-muse-free") return 2;
  if (poolId === "opencode-subq-savant-1.4-free") return 2.5;
  if (poolId === "bigmodel-individual") return 3;
  return 2;
}

export function readHmcodePoolWeights(profilePath = CAPACITY_PROFILE_PATH) {
  const weights = { ...DEFAULT_HMCODE_POOL_WEIGHTS };
  try {
    if (profilePath && fs.existsSync(profilePath)) {
      const raw = JSON.parse(fs.readFileSync(profilePath, "utf8"));
      if (raw?.pools && typeof raw.pools === "object") {
        for (const [k, v] of Object.entries(raw.pools)) {
          const w = Math.round(Number(v?.weight || 0));
          if (w >= 1 && w <= 12) weights[k] = w;
        }
      }
    }
  } catch {}
  return weights;
}

export function buildSwrrPoolSequence(poolIds, weightsMap = DEFAULT_HMCODE_POOL_WEIGHTS) {
  const items = (poolIds || [])
    .map((id) => ({ id, weight: Math.max(1, Math.round(Number(weightsMap?.[id] ?? DEFAULT_HMCODE_POOL_WEIGHTS[id] ?? 1))) }));
  const total = items.reduce((s, x) => s + x.weight, 0);
  if (total === 0) return [];
  const cur = items.map((x) => ({ ...x, cw: 0 }));
  const seq = [];
  for (let i = 0; i < total; i++) {
    let best = cur[0];
    for (const it of cur) {
      it.cw += it.weight;
      if (it.cw > best.cw) best = it;
    }
    best.cw -= total;
    seq.push(best.id);
  }
  return seq;
}

export function reserveNextHmcodeState(statePath = POOL_SCHEDULER_STATE_PATH, { dateInput = undefined, nowMs = Date.now() } = {}) {
  return withHmcodeFileLock(statePath, () => {
    const st = readPoolSchedulerState(statePath);
    const snapshot = { ...st, cooldowns: { ...(st.cooldowns || {}) }, dispatchCounts: { ...(st.dispatchCounts || {}) } };
    const timeInfo = getBeijingTimeInfo(dateInput);
    const { active } = buildRotatedFreePool({ schedulerState: st, nowMs });
    if (timeInfo.isBigModelPeak) {
      if (active.length > 0) {
        st.peakCursor = ((Number(st.peakCursor) || 0) + 1) % 1_000_000;
        if (active[0].poolId === "openrouter-muse-free") {
          st.openrouterKeyCursor = (st.openrouterKeyCursor + 1) % 2;
        }
        writePoolSchedulerState(st, statePath);
      }
    } else {
      // Off-Peak capacity-weighted SWRR cursor across BigModel Individual + active 5h/daily free pools
      st.offPeakCursor = ((Number(st.offPeakCursor) || 0) + 1) % 1_000_000;
      if (active.length > 0) {
        st.openrouterKeyCursor = (st.openrouterKeyCursor + 1) % 2;
      }
      writePoolSchedulerState(st, statePath);
    }
    return snapshot;
  });
}

export function nextCursorAfterDispatch(_cand, state) {
  return ((Number(state?.peakCursor) || 0) + 1) % 1_000_000;
}

export function recordPoolOutcome(cand, { ok, error = "", cursorAlreadyReserved = false } = {}, statePath = POOL_SCHEDULER_STATE_PATH) {
  if (!cand || !cand.providerId || !cand.modelId) return;
  withHmcodeFileLock(statePath, () => {
    const st = readPoolSchedulerState(statePath);
    const key = `${cand.providerId}/${cand.modelId}`;
    if (ok) {
      if (cand.poolId) {
        st.dispatchCounts[cand.poolId] = Number(st.dispatchCounts[cand.poolId] || 0) + 1;
        if (!cursorAlreadyReserved) {
          st.peakCursor = nextCursorAfterDispatch(cand, st);
          if (cand.poolId === "openrouter-muse-free") {
            st.openrouterKeyCursor = (st.openrouterKeyCursor + 1) % 2;
          }
        }
        delete st.cooldowns[cand.poolId];
      } else if (isBigModelIndividualPlan(cand.providerId)) {
        st.dispatchCounts["bigmodel-individual"] = Number(st.dispatchCounts["bigmodel-individual"] || 0) + 1;
      }
      delete st.cooldowns[key];
    } else {
      const err = String(error || "");
      // A host restart / account switch cancels in-flight turns ("Model request was cancelled") - that is NOT a pool outage, never cool the pool down.
      if (/Model request was cancelled|client connection closed/i.test(err) && !/quota|1310|429|rate/i.test(err.replace(/Model request was cancelled/gi, ""))) return;
      const isAuthFailure = AUTH_FAILURE_RE.test(err);
      const isHardQuota = DB_HARD_QUOTA_RE.test(err);
      const orDaily = isOpenRouterDailyQuota(cand.providerId, err);
      // M26: OpenRouter upstream-persistent DEGRADED model -> 2h on BOTH keys for this exact modelId only.
      const orDegraded = !orDaily && !isAuthFailure && isOpenRouterProvider(cand.providerId) && DEGRADED_MODEL_RE.test(err);
      // Auth failure (HTTP 401 / 2049 / invalid api key) is a dead provider token: cool 2h instead of wall-banging.
      let untilMs = Date.now() + (isAuthFailure
        ? AUTH_FAILURE_COOLDOWN_MS
        : orDegraded
          ? DEGRADED_MODEL_COOLDOWN_MS
          : isHardQuota ? 30 * 60 * 1000 : 3 * 60 * 1000);
      const resetMatch = err.match(/将在\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s*重置/);
      if (resetMatch) {
        const parsedMs = Date.parse(resetMatch[1].replace(" ", "T") + "+08:00");
        if (Number.isFinite(parsedMs) && parsedMs > Date.now()) untilMs = parsedMs;
      }
      if (orDaily) untilMs = nextOpenRouterDailyResetMs(Date.now());
      if (orDegraded) untilMs = Date.now() + DEGRADED_MODEL_COOLDOWN_MS;
      const entry = {
        untilMs,
        reason: err.slice(0, 160) || "failed",
        pausedType: isAuthFailure ? "auth_failed" : orDegraded ? "degraded_model_2h" : isHardQuota ? "quota_exhausted" : "transient_limit",
      };
      st.cooldowns[key] = entry;
      if (orDaily) {
        for (const m of openRouterProviderFreeModels(cand.providerId)) st.cooldowns[`${cand.providerId}/${m}`] = entry;
      } else if (orDegraded) {
        for (const pid of [PROVIDER_IDS.OPENROUTER_1, PROVIDER_IDS.OPENROUTER_2]) {
          st.cooldowns[`${pid}/${cand.modelId}`] = entry;
        }
      }
      if (isBigModelIndividualPlan(cand.providerId) && /1310|每周\/每月使用上限|已达到.*上限/i.test(err)) {
        st.cooldowns[`${PROVIDER_IDS.BIGMODEL_PERSONAL}/GLM-5.4`] = entry;
        st.cooldowns[`${PROVIDER_IDS.BIGMODEL_PERSONAL}/GLM-5.3-Flash`] = entry;
      }
    }
    writePoolSchedulerState(st, statePath);
  });
}

// Bailian Token Plan & Bailian API candidates (governed by backends.json bailianTokenPlan / bailianApi switches; default off)
const PEAK_OTHER_NON_BIGMODEL_CANDIDATES = [
  { providerId: PROVIDER_IDS.BAILIAN_TOKEN_PLAN, modelId: "qwen4-max", tier: "third-party-plan", label: "Bailian Token Plan Qwen4-Max" },
  { providerId: PROVIDER_IDS.BAILIAN_TOKEN_PLAN, modelId: "deepseek-v4.1-flash-1017", options: { reasoningLevel: "high" }, tier: "third-party-plan", label: "Bailian Token Plan DeepSeek-v4.1-Flash" },
];
const BAILIAN_API_CANDIDATES = [
  { providerId: PROVIDER_IDS.BAILIAN, modelId: "deepseek-v4.1-flash-1017", options: { reasoningLevel: "high" }, tier: "third-party-api", label: "Bailian API DeepSeek-v4.1-Flash" },
  { providerId: PROVIDER_IDS.BAILIAN, modelId: "qwen4-max", tier: "third-party-api", label: "Bailian API Qwen4-Max" },
];

const PEAK_GEMINI_FALLBACK_CANDIDATES = [
  { providerId: PROVIDER_IDS.GEMINI_LOCAL, modelId: "gemini-4-carbon", options: { reasoningLevel: "high" }, tier: "peak-gemini-fallback", label: "Gemini 4 Carbon (Peak Fallback)" },
  { providerId: PROVIDER_IDS.GEMINI_LOCAL, modelId: "gemini-3.8-flash", tier: "peak-gemini-fallback", label: "Gemini 3.8 Flash (Peak Fallback)" },
  { providerId: PROVIDER_IDS.CLOUDFLARE_GATEWAY, modelId: "google/gemini-4-carbon", options: { reasoningLevel: "high" }, tier: "peak-gemini-fallback", label: "Cloudflare Gemini 4 Carbon (Peak Fallback)" },
];

function die(msg, code = 1) {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const nxt = argv[i + 1];
        if (nxt !== undefined && !nxt.startsWith("--")) {
          flags[k] = nxt;
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

// ============================================================================
// Beijing Time (Asia/Shanghai, UTC+8) Workday 14:00–18:00 Policy Engine
// ============================================================================

export function getBeijingTimeInfo(dateInput) {
  const d =
    dateInput instanceof Date
      ? dateInput
      : dateInput
        ? new Date(dateInput)
        : process.env.HMCODE_TEST_NOW
          ? new Date(process.env.HMCODE_TEST_NOW)
          : new Date();
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${dateInput}`);

  // Deterministic UTC+8 math (China has no DST since 1991)
  const bjtMs = d.getTime() + 8 * 3600 * 1000;
  const bjt = new Date(bjtMs);
  const year = bjt.getUTCFullYear();
  const month = bjt.getUTCMonth() + 1;
  const day = bjt.getUTCDate();
  const hour = bjt.getUTCHours();
  const minute = bjt.getUTCMinutes();
  const second = bjt.getUTCSeconds();
  const jsDow = bjt.getUTCDay(); // 0=Sun .. 6=Sat
  const isoWeekday = jsDow === 0 ? 7 : jsDow; // 1=Mon .. 7=Sun
  const weekdayNames = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const isWorkday = isoWeekday >= 1 && isoWeekday <= 5;
  const isBigModelPeak = isWorkday && hour >= 14 && hour < 18;

  const pad2 = (n) => String(n).padStart(2, "0");
  return {
    isoUtc: d.toISOString(),
    bjtFormatted: `${year}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)} +08:00`,
    weekday: weekdayNames[isoWeekday],
    isoWeekday,
    hour,
    minute,
    isWorkday,
    isBigModelPeak,
    window: isBigModelPeak ? "PEAK_WORKDAY_14_18" : "OFF_PEAK_NORMAL",
  };
}

export function isGeminiProviderOrModel(providerId, modelId) {
  const p = String(providerId || "").toLowerCase();
  const m = String(modelId || "").toLowerCase();
  return (
    p === PROVIDER_IDS.GEMINI_LOCAL ||
    (p === PROVIDER_IDS.CLOUDFLARE_GATEWAY && m.includes("gemini")) ||
    p.includes("gemini") ||
    p.includes("google") ||
    m.includes("gemini")
  );
}

export function isBigModelIndividualPlan(providerId) {
  return /bigmodel-individual-coding-plan/i.test(String(providerId || ""));
}

export function isBigModelStartPlan(providerId) {
  return /bigmodel-start-plan/i.test(String(providerId || ""));
}

export const DISPATCH_BACKENDS_PATH =
  process.env.DISPATCH_BACKENDS_CONFIG ||
  path.join(os.homedir(), ".agents/skills/antigravity-remote-dispatch/backends.json");

function readPlanSwitch(key, { explicit = undefined, envVar = "", allowed = ["on", "off"], fallback = "off", backendsPath = DISPATCH_BACKENDS_PATH } = {}) {
  const raw = explicit ?? (envVar ? process.env[envVar] : undefined);
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const v = String(raw).trim().toLowerCase();
    if (allowed.includes(v)) return v;
  }
  try {
    if (backendsPath && fs.existsSync(backendsPath)) {
      const cfg = JSON.parse(fs.readFileSync(backendsPath, "utf8"));
      const v = String(cfg?.[key] || "").trim().toLowerCase();
      if (allowed.includes(v)) return v;
    }
  } catch {}
  return fallback;
}

/** Single source of truth for the 5 independent plan switches in backends.json. */
export const readGlmPlanMode = (explicit, bp) => readPlanSwitch("glmPlan", { explicit, envVar: "ARD_GLM_PLAN", allowed: ["on", "off", "auto"], fallback: "auto", backendsPath: bp });
export const readStartPlanMode = (explicit, bp) => readPlanSwitch("startPlan", { explicit, envVar: "ARD_START_PLAN", fallback: "on", backendsPath: bp });
export const readBailianTokenPlanMode = (explicit, bp) => readPlanSwitch("bailianTokenPlan", { explicit, envVar: "ARD_BAILIAN_TOKEN_PLAN", fallback: "off", backendsPath: bp });
export const readBailianApiMode = (explicit, bp) => readPlanSwitch("bailianApi", { explicit, envVar: "ARD_BAILIAN_API", fallback: "off", backendsPath: bp });
export const readOpenCodeGoPlanMode = (explicit, bp) => readPlanSwitch("opencodeGoPlan", { explicit, envVar: "ARD_OPENCODE_GO_PLAN", fallback: "on", backendsPath: bp });

/**
 * Validate an explicit or candidate modelSelection against the active BJT policy window & plan switches.
 * Throws Error("HARNESS_MODEL_BLOCKED: ...") when forbidden.
 */
export function validateModelSelection(
  selection,
  timeInfo,
  { allowPeakGeminiFallback = false, glmPlan = undefined, startPlan = undefined, bailianTokenPlan = undefined, bailianApi = undefined, opencodeGoPlan = undefined } = {}
) {
  if (!selection || !selection.providerId || !selection.modelId) {
    throw new Error("Invalid modelSelection: requires providerId and modelId");
  }
  const { providerId, modelId } = selection;

  // Always-banned models (both peak and off-peak)
  if (/minimax[-_ ]?m4/i.test(modelId)) {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — minimax-m4 is permanently banned (use opencode-deepseek-v4.1-flash / opencode-subq-savant-1.4-free / openrouter-muse-free)`);
  }
  // MiniMax Token Plan provider: its key expired 2026-12-19 (HTTP 401 "invalid api key (2049)"). Banned by PROVIDER, before any plan
  // switch, so neither an explicit --model nor a model name variant under it can ever be dispatched (M15).
  if (String(providerId).toLowerCase() === PROVIDER_IDS.MINIMAX) {
    throw new Error(
      `HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — MiniMax Token Plan (ffdd1465) expired 2026-12-19 (HTTP 401 invalid api key 2049) and is permanently banned (use opencode-deepseek-v4.1-flash / opencode-subq-savant-1.4-free / openrouter-muse-free)`
    );
  }
  if (/(^|:)bigmodel-(standard-)?api$/i.test(providerId)) {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — paid bigmodel-api/bigmodel-standard-api is permanently banned`);
  }
  if (isBigModelIndividualPlan(providerId) && /^glm[-_ ]?5\.3$/i.test(modelId)) {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — Personal GLM-5.3 is permanently banned (use GLM-5.4 or GLM-5.3-Flash)`);
  }

  // Start Plan / Bailian Token Plan / Bailian API 独立开关
  const spMode = readStartPlanMode(startPlan);
  if (isBigModelStartPlan(providerId) && spMode === "off") {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — Start Plan 开关已关闭（startPlan=off）。开启: dispatch_ctl.mjs set-plan start-plan on`);
  }
  if (providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN && readBailianTokenPlanMode(bailianTokenPlan) === "off") {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — 阿里百炼 Token Plan 开关已关闭（bailianTokenPlan=off）。开启: dispatch_ctl.mjs set-plan bailian-token-plan on`);
  }
  if (providerId === PROVIDER_IDS.BAILIAN && readBailianApiMode(bailianApi) === "off") {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — 阿里百炼 API 开关已关闭（bailianApi=off）。开启: dispatch_ctl.mjs set-plan bailian-api on`);
  }
  if (providerId === PROVIDER_IDS.OPENCODE && readOpenCodeGoPlanMode(opencodeGoPlan) === "off") {
    throw new Error(`HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — OpenCode Go 套餐开关已关闭（opencodeGoPlan=off，不影响 opencode-responses 免费模型）。开启: dispatch_ctl.mjs set-plan opencode-go on`);
  }

  // GLM 套餐开关 (ONLY governs account:bigmodel-individual-coding-plan; NEVER blocks account:bigmodel-start-plan!)
  const glmMode = readGlmPlanMode(glmPlan);
  const allowPersonal = glmMode === "on" ? true : glmMode === "off" ? false : !timeInfo.isBigModelPeak;
  if (isBigModelIndividualPlan(providerId) && !allowPersonal) {
    throw new Error(
      glmMode === "off"
        ? `HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — GLM 套餐（bigmodel-individual）已被开关关闭（glmPlan=off，不影响 Start Plan）。开启: dispatch_ctl.mjs set-glm on`
        : `HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — Workday BJT 14:00-18:00 is BigModel Individual Plan peak window (${timeInfo.bjtFormatted}). Must use free/third-party pool (OpenCode Go DeepSeek-V4.1-Flash / Opencode SubQ-Savant-1.4-Free / OpenRouter Nemotron free) with Gemini fallback.`
    );
  }

  // Peak window rule: Mon–Fri 14:00–18:00 BJT (Gemini fallback-only)
  if (timeInfo.isBigModelPeak) {
    if (isGeminiProviderOrModel(providerId, modelId) && !allowPeakGeminiFallback) {
      throw new Error(
        `HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — Gemini is fallback-only during peak (only allowed after free/third-party pool is exhausted, or with --allow-peak-gemini-fallback).`
      );
    }
    return selection;
  }

  // Off-Peak window rule: all other times (strictly matches original ZCode policy — Gemini ALWAYS banned!)
  if (isGeminiProviderOrModel(providerId, modelId)) {
    throw new Error(
      `HARNESS_MODEL_BLOCKED: ${providerId}/${modelId} — Gemini is strictly BANNED outside weekday BJT 14:00-18:00 peak (current: ${timeInfo.bjtFormatted} ${timeInfo.weekday}).`
    );
  }

  return selection;
}

export function parseModelSpec(spec) {
  if (!spec) return null;
  const raw = String(spec).trim();
  if (!raw || raw === "auto") return null;
  const slash = raw.indexOf("/");
  if (slash <= 0) {
    throw new Error(`Model spec must be "<providerId>/<modelId>[$<reasoningLevel>]", got: "${raw}"`);
  }
  const providerId = raw.slice(0, slash).trim();
  const rest = raw.slice(slash + 1).trim();
  const dollar = rest.indexOf("$");
  if (dollar > 0 && dollar < rest.length - 1) {
    const modelId = rest.slice(0, dollar).trim();
    const rl = rest.slice(dollar + 1).trim();
    return {
      providerId,
      modelId,
      options: { reasoningLevel: rl },
    };
  }
  const rawObj = { providerId, modelId: rest };
  if (/^account:bigmodel-(start|individual-coding)-plan$/i.test(providerId) && /^GLM-(5\.4|5\.3-Flash)$/i.test(rest)) {
    rawObj.options = { reasoningLevel: "max" };
  }
  return rawObj;
}

export function readConfiguredHmcodeProviders(configPath = HMCODE_PROVIDER_CONFIG) {
  if (!fs.existsSync(configPath)) return { found: false, providerIds: new Set(), modelsByProvider: new Map() };
  try {
    const doc = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const cfg = doc?.config || {};
    const pr = cfg?.providerConfigRules?.providerRules || [];
    const pmr = cfg?.modelConfigRules?.providerModelRules || [];
    const mpmr = cfg?.modelConfigRules?.manualProviderModelRules || [];
    const providerIds = new Set();
    const modelsByProvider = new Map();
    for (const r of Array.isArray(pr) ? pr : []) {
      if (r && typeof r === "object" && r.providerId) {
        const pid = String(r.providerId);
        providerIds.add(pid);
        const pm = r?.config?.personalModelIds;
        if (Array.isArray(pm)) {
          if (!modelsByProvider.has(pid)) modelsByProvider.set(pid, []);
          const arr = modelsByProvider.get(pid);
          for (const mid of pm) {
            if (mid && !arr.includes(String(mid))) arr.push(String(mid));
          }
        }
      }
    }
    for (const m of [...(Array.isArray(pmr) ? pmr : []), ...(Array.isArray(mpmr) ? mpmr : [])]) {
      if (m && typeof m === "object" && m.providerId && m.modelId) {
        const pid = String(m.providerId);
        providerIds.add(pid);
        if (!modelsByProvider.has(pid)) modelsByProvider.set(pid, []);
        const arr = modelsByProvider.get(pid);
        if (!arr.includes(String(m.modelId))) arr.push(String(m.modelId));
      }
    }
    return { found: true, providerIds, modelsByProvider };
  } catch {
    return { found: false, providerIds: new Set(), modelsByProvider: new Map() };
  }
}

export function buildRotatedFreePool({ hasProvider = () => true, schedulerState = null, nowMs = Date.now(), evalMs = undefined, includePaused = false, poolWeights = null } = {}) {
  const st = schedulerState || readPoolSchedulerState();
  const weightsMap = poolWeights || readHmcodePoolWeights();
  const tierNowMs = Number.isFinite(evalMs) ? evalMs : nowMs;

  const getPause = (c) => {
    const key = `${c.providerId}/${c.modelId}`;
    const cd = st.cooldowns?.[key] || st.cooldowns?.[c.poolId];
    return cd && Number(cd.untilMs || 0) > nowMs ? cd : null;
  };

  const healthyPools = [];
  const paused = [];

  for (const pool of PEAK_MASTER_POOLS) {
    let cands = pool.candidates.filter((c) => hasProvider(c.providerId));
    if (pool.poolId === "openrouter-muse-free") {
      const orModels = readOpenRouterModels();
      const enabled = new Set(orModels.filter((m) => m.enabled).map((m) => m.modelId));
      const orderIndex = new Map(orModels.filter((m) => m.enabled).map((m, i) => [m.modelId, i]));
      cands = cands.filter((c) => enabled.has(c.modelId));
      cands.sort((a, b) => (orderIndex.get(a.modelId) ?? 999) - (orderIndex.get(b.modelId) ?? 999));
    }
    if (pool.poolId === "openrouter-muse-free" && cands.length > 1) {
      const rot = ((Number(st.openrouterKeyCursor) || 0) % 2 + 2) % 2;
      if (rot === 1) {
        const swapped = [...cands];
        for (let i = 0; i + 1 < swapped.length; i += 2) {
          if (swapped[i].modelId === swapped[i + 1].modelId) {
            [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
          }
        }
        cands = swapped;
      }
    }
    if (cands.length === 0) continue;
    const avail = [];
    for (const c of cands) {
      const p = getPause(c);
      if (p) paused.push({ ...c, pausedUntilMs: p.untilMs, pauseReason: p.reason || "paused" });
      else avail.push(c);
    }
    if (avail.length > 0) {
      const priorityTier = getPoolPriorityTier(pool.poolId, tierNowMs);
      healthyPools.push({
        poolId: pool.poolId,
        priorityTier,
        primary: { ...avail[0], priorityTier },
        backups: avail.slice(1).map((x) => ({ ...x, priorityTier })),
      });
    }
  }

  // Quota-Expiry Tiered SWRR: L1 (expiring 5h) -> L2 (daily / 2x) -> L3 (unlimited overflow), SWRR within each tier!
  const tiers = [...new Set(healthyPools.map((p) => p.priorityTier))].sort((a, b) => a - b);
  const ordered = [];
  for (const t of tiers) {
    const grp = healthyPools.filter((p) => p.priorityTier === t);
    const seq = buildSwrrPoolSequence(grp.map((p) => p.poolId), weightsMap);
    const pickedId = seq.length > 0 ? seq[((Number(st.peakCursor) || 0) % seq.length + seq.length) % seq.length] : null;
    if (pickedId) {
      ordered.push(...grp.filter((p) => p.poolId === pickedId), ...grp.filter((p) => p.poolId !== pickedId));
    } else {
      ordered.push(...grp);
    }
  }

  const healthyPrimary = ordered.map((p) => p.primary);
  const healthyBackup = ordered.flatMap((p) => p.backups);
  const l1FreePoolIds = healthyPools.filter((p) => p.priorityTier === 1).map((p) => p.poolId);
  const l2FreePoolIds = healthyPools.filter((p) => p.priorityTier === 2).map((p) => p.poolId);
  const l3FreePoolIds = healthyPools.filter((p) => p.priorityTier === 3).map((p) => p.poolId);

  // Strictly exclude paused/exhausted pools from active dispatch unless explicitly requested
  const active = [...healthyPrimary, ...healthyBackup];
  return { active: includePaused ? [...active, ...paused] : active, paused, poolWeights: weightsMap, l1FreePoolIds, l2FreePoolIds, l3FreePoolIds };
}

/**
 * Build the exact ordered failover ladder for the current Beijing time & task tier.
 */
export function buildTimeAwareLadder({
  dateInput,
  tier = "core",
  latestInputTokens = 0,
  explicitModel = null,
  includeBailian = false,
  includeStartPlan = true,
  liveStartPlan = null,
  configuredProviders = null,
  allowPeakGeminiFallback = false,
  schedulerState = null,
  poolWeights = null,
  glmPlan = undefined,
  startPlan = undefined,
  bailianTokenPlan = undefined,
  bailianApi = undefined,
  opencodeGoPlan = undefined,
  nowMs = Date.now(),
} = {}) {
  const timeInfo = getBeijingTimeInfo(dateInput);
  const glmMode = readGlmPlanMode(glmPlan);
  const spMode = readStartPlanMode(startPlan);
  const btpMode = includeBailian ? "on" : readBailianTokenPlanMode(bailianTokenPlan);
  const bapiMode = readBailianApiMode(bailianApi);
  const ocGoMode = readOpenCodeGoPlanMode(opencodeGoPlan);
  const allowPersonal = glmMode === "on" ? true : glmMode === "off" ? false : !timeInfo.isBigModelPeak;
  const normTier = String(tier || "core").toLowerCase() === "light" ? "light" : "core";
  const force1M = Number(latestInputTokens) > 450000;

  if (explicitModel) {
    const sel = typeof explicitModel === "string" ? parseModelSpec(explicitModel) : explicitModel;
    if (sel) {
      if (force1M && isBigModelIndividualPlan(sel.providerId) && sel.modelId === "GLM-5.4") {
        throw new Error(`HARNESS_MODEL_BLOCKED: Context is ${latestInputTokens} tokens (>450k). Use GLM-5.3-Flash instead of 500k GLM-5.4.`);
      }
      validateModelSelection(sel, timeInfo, { allowPeakGeminiFallback, glmPlan: glmMode, startPlan: spMode, bailianTokenPlan: btpMode, bailianApi: bapiMode, opencodeGoPlan: ocGoMode });
      return {
        timeInfo,
        glmPlan: glmMode,
        startPlan: spMode,
        bailianTokenPlan: btpMode,
        bailianApi: bapiMode,
        opencodeGoPlan: ocGoMode,
        allowBigModelIndividual: allowPersonal,
        ladder: [{ ...sel, tier: "explicit", label: `${sel.providerId}/${sel.modelId}` }],
        pausedPools: [],
        startPlanModels: [],
        startPlanCount: 0,
        bigmodelAvailableCount: 1,
      };
    }
  }

  const hasProvider = (pid) => {
    if (pid === PROVIDER_IDS.OPENCODE && ocGoMode === "off") return false;
    if (!configuredProviders || !configuredProviders.found) return true;
    if (pid.startsWith("account:")) return true;
    return configuredProviders.providerIds.has(pid);
  };

  const st = schedulerState || readPoolSchedulerState();
  const isModelPaused = (pid, mid) => {
    const cd = st?.cooldowns?.[`${pid}/${mid}`];
    return cd && Number(cd.untilMs || 0) > nowMs ? cd : null;
  };

  const parsedEvalMs = dateInput !== undefined ? new Date(dateInput).getTime() : nowMs;
  const evalMs = Number.isFinite(parsedEvalMs) ? parsedEvalMs : nowMs;
  const ladder = [];
  const { active: rotatedFree, paused: pausedPools, poolWeights: activeWeights, l1FreePoolIds, l2FreePoolIds, l3FreePoolIds } = buildRotatedFreePool({ hasProvider, schedulerState: st, nowMs, evalMs, poolWeights });
  const pausedBigmodel = [];
  let startPlanModels = [];
  let bigmodelAvailableCount = 0;

  const pushOptionalBailian = () => {
    if (btpMode === "on") {
      for (const c of PEAK_OTHER_NON_BIGMODEL_CANDIDATES) if (hasProvider(c.providerId)) ladder.push({ ...c });
    }
    if (bapiMode === "on") {
      for (const c of BAILIAN_API_CANDIDATES) if (hasProvider(c.providerId)) ladder.push({ ...c });
    }
  };

  if (timeInfo.isBigModelPeak && !allowPersonal) {
    // Workday BJT 14:00–18:00 (and glmPlan is not explicitly "on"):
    //   1) Active-Only Weighted SWRR over Quoted Master Free Pools (paused/exhausted pools excluded!)
    //   2) Optional Bailian Token Plan / Bailian API (only when switched on)
    //   3) Automatic Gemini fallback ONLY if all quoted free pools fail!
    ladder.push(...rotatedFree);
    pushOptionalBailian();
    for (const c of PEAK_GEMINI_FALLBACK_CANDIDATES) {
      if (hasProvider(c.providerId)) ladder.push({ ...c });
    }
  } else {
    // Off-Peak (or user explicitly set glmPlan=on):
    //   1) Dynamic Start Plan (off-peak only; NEVER blocked by glmPlan=off!)
    //   2) BigModel Individual Coding Plan (ONLY when allowPersonal=true; excluded when glmPlan=off!)
    //   3) Active Free Pool SWRR (NO Gemini off-peak; peak+glmPlan=on keeps Gemini at tail)
    if (includeStartPlan && spMode === "on" && !timeInfo.isBigModelPeak) {
      const spInfo = liveStartPlan !== null ? liveStartPlan : readLiveStartPlanBalances({ nowMs });
      const rawSp = Array.isArray(spInfo?.models) ? spInfo.models : [];
      const rankSp = (m) => {
        const id = String(m.modelId || "").toLowerCase();
        if (force1M) return /flash/i.test(id) ? 0 : 99;
        if (normTier === "light") return /flash/i.test(id) ? 0 : /5\.4/i.test(id) ? 1 : 2;
        return /5\.4/i.test(id) ? 0 : /flash/i.test(id) ? 1 : 2;
      };
      const orderedSp = rawSp
        .filter((m) => !force1M || /flash/i.test(String(m.modelId || "")))
        .sort((a, b) => rankSp(a) - rankSp(b));
      for (const m of orderedSp) {
        const p = isModelPaused(PROVIDER_IDS.BIGMODEL_START, m.modelId);
        if (p) {
          pausedBigmodel.push({ ...m, pausedUntilMs: p.untilMs, pauseReason: p.reason || "paused" });
          continue;
        }
        const cand = {
          providerId: PROVIDER_IDS.BIGMODEL_START,
          modelId: m.modelId,
          ...(/^GLM-/i.test(m.modelId) ? { options: { reasoningLevel: "max" } } : {}),
          tier: "start-plan",
          remainingUnits: m.remainingUnits,
          label: `Start Plan ${m.modelId}`,
        };
        ladder.push(cand);
        startPlanModels.push(cand);
        bigmodelAvailableCount++;
      }
    }
    // BigModel Individual quota is SHARED across all models -> never burn it on GLM-5.3-Flash (no savings); only the >450k-context 1M exception uses 5.3-Flash.
    const activePersonal = [];
    if (allowPersonal) {
      const personalModels = force1M ? ["GLM-5.3-Flash"] : ["GLM-5.4"];
      for (const m of personalModels) {
        const p = isModelPaused(PROVIDER_IDS.BIGMODEL_PERSONAL, m);
        if (p) {
          pausedBigmodel.push({ providerId: PROVIDER_IDS.BIGMODEL_PERSONAL, modelId: m, tier: "bigmodel-personal", pausedUntilMs: p.untilMs, pauseReason: p.reason || "paused" });
          continue;
        }
        activePersonal.push({
          poolId: "bigmodel-individual",
          providerId: PROVIDER_IDS.BIGMODEL_PERSONAL,
          modelId: m,
          ...(/^(GLM-5\.4|GLM-5\.3-Flash)$/i.test(m) ? { options: { reasoningLevel: "max" } } : {}),
          tier: "bigmodel-personal",
          label: `BigModel Individual ${m}`,
        });
        bigmodelAvailableCount++;
      }
    }
    if (force1M || startPlanModels.length > 0) {
      // >450k context forces 1M GLM-5.3-Flash first (if allowPersonal); active daily Start Plan is already at head of ladder
      ladder.push(...activePersonal);
      ladder.push(...rotatedFree);
    } else {
      // Capacity-Weighted Smooth Round-Robin (SWRR) across BigModel Individual (if allowPersonal) + all active 5h/daily free pools!
      const offPools = [];
      if (activePersonal.length > 0) {
        offPools.push({ poolId: "bigmodel-individual", primary: activePersonal[0], backups: activePersonal.slice(1) });
      }
      const freeByPool = new Map();
      for (const c of rotatedFree) {
        const pid = c.poolId || `${c.providerId}/${c.modelId}`;
        if (!freeByPool.has(pid)) freeByPool.set(pid, []);
        freeByPool.get(pid).push(c);
      }
      for (const p of PEAK_MASTER_POOLS) {
        const arr = freeByPool.get(p.poolId);
        if (arr && arr.length > 0) offPools.push({ poolId: p.poolId, primary: arr[0], backups: arr.slice(1) });
      }
      if (offPools.length > 0) {
        const offWithTier = offPools.map((p) => ({ ...p, priorityTier: getPoolPriorityTier(p.poolId, evalMs) }));
        const tiers = [...new Set(offWithTier.map((p) => p.priorityTier))].sort((a, b) => a - b);
        const orderedOff = [];
        for (const t of tiers) {
          const grp = offWithTier.filter((p) => p.priorityTier === t);
          const offSeq = buildSwrrPoolSequence(grp.map((p) => p.poolId), activeWeights);
          const pickedOff = offSeq[((Number(st.offPeakCursor) || 0) % offSeq.length + offSeq.length) % offSeq.length];
          orderedOff.push(...grp.filter((p) => p.poolId === pickedOff), ...grp.filter((p) => p.poolId !== pickedOff));
        }
        for (const p of orderedOff) ladder.push(p.primary);
        for (const p of orderedOff) ladder.push(...p.backups);
      }
    }
    pushOptionalBailian();
    if (timeInfo.isBigModelPeak) {
      for (const c of PEAK_GEMINI_FALLBACK_CANDIDATES) {
        if (hasProvider(c.providerId)) ladder.push({ ...c });
      }
    }
  }

  return {
    timeInfo,
    glmPlan: glmMode,
    startPlan: spMode,
    bailianTokenPlan: btpMode,
    bailianApi: bapiMode,
    opencodeGoPlan: ocGoMode,
    allowBigModelIndividual: allowPersonal,
    ladder,
    pausedPools: [...pausedPools, ...pausedBigmodel],
    startPlanModels,
    startPlanCount: startPlanModels.length,
    bigmodelAvailableCount,
    l1FreePoolIds,
    l2FreePoolIds,
    l3FreePoolIds,
  };
}

// ============================================================================
// Pure Local Unix Domain Socket Client (~/.hmcode/.zcode/local-ctl.sock)
// ============================================================================

export function callLocalCtl(payload, { sockPath = HMCODE_SOCK, timeoutMs = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: sockPath });
    let settled = false;
    const chunks = [];
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        let hint = "";
        try {
          const sa = spawnSync("pgrep", ["-x", "SecurityAgent"], { encoding: "utf8", timeout: 1500 });
          if (sa.status === 0 && sa.stdout.trim()) {
            hint = " (HMCODE_WAITING_KEYCHAIN_PROMPT: macOS SecurityAgent is waiting for one-time '始终允许' click after rebuild)";
          }
        } catch {}
        reject(new Error(`local-ctl.sock timeout (${timeoutMs}ms) on action=${payload?.action}${hint}`));
      }
    }, timeoutMs);

    client.once("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on("data", (buf) => chunks.push(buf));
    client.once("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return reject(new Error("Empty response from local-ctl.sock"));
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error(`Invalid JSON from local-ctl.sock: ${raw.slice(0, 200)}`));
      }
    });
    client.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function ensureHmcodeReady({ autoLaunch = true, waitSec = 25 } = {}) {
  try {
    const p = await callLocalCtl({ action: "ping" }, { timeoutMs: 2500 });
    if (p?.ok) return p;
  } catch {}
  if (!autoLaunch) {
    throw new Error(`hmcode local-ctl.sock not reachable at ${HMCODE_SOCK}. Start /Applications/hmcode.app first.`);
  }
  if (!fs.existsSync(HMCODE_APP)) {
    throw new Error(`hmcode app not found at ${HMCODE_APP}`);
  }
  spawnSync("/usr/bin/open", ["-g", "-a", HMCODE_APP], { stdio: "ignore", timeout: 8000 });
  const deadline = Date.now() + waitSec * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800));
    try {
      const p = await callLocalCtl({ action: "ping" }, { timeoutMs: 2000 });
      if (p?.ok) return p;
    } catch {}
  }
  throw new Error(`Timed out waiting ${waitSec}s for hmcode local-ctl.sock at ${HMCODE_SOCK}`);
}

// ============================================================================
// Shared SQLite Read-Only Helpers (~/.zcode/cli/db/db.sqlite)
// ============================================================================

function runPyJson(code, args = []) {
  const out = execFileSync("python3", ["-c", code, SHARED_ZCODE_DB, ...args], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(out);
}

function querySessionMeta(sessionId) {
  const py = `
import sqlite3, json, sys, os
db, sid = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
row = con.execute("SELECT id, title, directory, time_updated, last_outcome FROM session WHERE id=?", (sid,)).fetchone()
if not row:
    print(json.dumps({"found": False}))
    sys.exit(0)
seq = con.execute("SELECT coalesce(max(sequence), 0) FROM message WHERE session_id=?", (sid,)).fetchone()[0]
tok = con.execute("""
  SELECT coalesce(json_extract(p.data, '$.tokens.input'), json_extract(p.data, '$.tokens.total'), 0)
  FROM part p JOIN message m ON m.id = p.message_id
  WHERE m.session_id=? AND json_extract(p.data, '$.type')='step-finish'
  ORDER BY m.sequence DESC, p.rowid DESC LIMIT 1
""", (sid,)).fetchone()
print(json.dumps({
  "found": True,
  "id": row[0],
  "title": row[1] or "",
  "directory": row[2] or "",
  "updatedAt": row[3] or 0,
  "lastOutcome": row[4],
  "latestSeq": seq,
  "latestInputTokens": tok[0] if tok else 0,
}))
`;
  return runPyJson(py, [sessionId]);
}

function queryMessagesAfterSeq(sessionId, afterSeq) {
  const py = `
import sqlite3, json, sys
db, sid, after_seq = sys.argv[1], sys.argv[2], int(sys.argv[3])
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
rows = con.execute("SELECT sequence, time_updated, data FROM message WHERE session_id=? AND sequence > ? ORDER BY sequence ASC", (sid, after_seq)).fetchall()
out = []
for seq, tu, raw in rows:
    d = json.loads(raw)
    err = d.get("error")
    err_str = ""
    if isinstance(err, dict):
        err_str = json.dumps(err, ensure_ascii=False)
    elif err:
        err_str = str(err)
    out.append({
        "seq": seq,
        "role": d.get("role"),
        "providerID": (d.get("model") or {}).get("providerID") or d.get("providerID"),
        "modelID": (d.get("model") or {}).get("modelID") or d.get("modelID"),
        "finish": d.get("finish"),
        "error": err_str,
        "updatedAt": tu,
    })
print(json.dumps(out))
`;
  return runPyJson(py, [sessionId, String(afterSeq)]);
}

function queryRunningDwfWatermark(sessionId) {
  const py = `
import sqlite3, json, sys
db, sid = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
def safe(sql, params):
    try:
        return con.execute(sql, params).fetchall()
    except Exception:
        return []
runs = safe("SELECT id, coalesce(spent_tokens,0), coalesce(time_updated,0) FROM dwf_run WHERE parent_session_id=? AND status='running'", (sid,))
run_count = len(runs)
tokens_sum = sum(int(r[1] or 0) for r in runs)
latest_updated = max([int(r[2] or 0) for r in runs] + [0])
run_ids = [str(r[0]) for r in runs if r[0]]
events_count = 0
latest_event = 0
if run_ids:
    placeholders = ",".join(["?"] * len(run_ids))
    ev = safe("SELECT count(*), coalesce(max(time_created),0) FROM dwf_event WHERE run_id IN (" + placeholders + ")", tuple(run_ids))
    if ev:
        events_count = int(ev[0][0] or 0)
        latest_event = int(ev[0][1] or 0)
watermark = "%d:%d:%d:%d:%d" % (run_count, tokens_sum, latest_updated, events_count, latest_event)
print(json.dumps({
    "runCount": run_count,
    "tokensSum": tokens_sum,
    "latestUpdatedMs": latest_updated,
    "eventCount": events_count,
    "latestEventMs": latest_event,
    "runIds": run_ids,
    "watermark": watermark,
}))
`;
  return runPyJson(py, [sessionId]);
}

function queryRecentSessions(limit = 15, search = "") {
  const py = `
import sqlite3, json, sys, datetime
db, lim, q = sys.argv[1], int(sys.argv[2]), sys.argv[3].lower()
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
rows = con.execute("SELECT id, title, directory, time_created, time_updated, last_outcome FROM session WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?", (lim * 4 if q else lim,)).fetchall()
out = []
for r in rows:
    if q and q not in (r[1] or "").lower() and q not in (r[0] or "").lower():
        continue
    out.append({
        "id": r[0],
        "title": r[1] or "",
        "directory": r[2] or "",
        "createdAt": datetime.datetime.fromtimestamp((r[3] or 0)/1000).strftime("%Y-%m-%d %H:%M:%S"),
        "updatedAt": datetime.datetime.fromtimestamp((r[4] or 0)/1000).strftime("%Y-%m-%d %H:%M:%S"),
        "lastOutcome": r[5],
    })
    if len(out) >= lim:
        break
print(json.dumps(out, ensure_ascii=False))
`;
  return runPyJson(py, [String(limit), search]);
}

function findNewestSessionInWorkspace(workspacePath, minCreatedMs) {
  const py = `
import sqlite3, json, sys
db, ws, mc = sys.argv[1], sys.argv[2], int(sys.argv[3])
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
row = con.execute("SELECT id, title, directory, time_created FROM session WHERE parent_id IS NULL AND directory=? AND time_created >= ? ORDER BY time_created DESC LIMIT 1", (ws, mc)).fetchone()
if not row:
    print(json.dumps({"found": False}))
else:
    print(json.dumps({"found": True, "id": row[0], "title": row[1] or "", "directory": row[2] or "", "timeCreated": row[3]}))
`;
  return runPyJson(py, [workspacePath, String(minCreatedMs)]);
}

// Retryable provider / quota / transient errors = the failover + cooldown gate for create / send / watch. Auth-failure markers are
// embedded from AUTH_FAILURE_RE (M15): a dead token must ALSO fail over and cool down when the engine's error text carries no
// standalone "401" (e.g. bare "Provider authentication failed." / "invalid api key (2049)" / provider_not_configured).
export const QUOTA_OR_TRANSIENT_ERROR_RE = new RegExp(
  `1310|1305|1302|1005|2056|2062|3008|3009|Start Plan is busy|用量上限|余额不足|请切换模型|进行中的请求过多|请求过多|Start Plan 余额|quota|rate.?limit|429|insufficient|balance|exhausted|billing|limit exceeded|too many requests|503|502|504|overloaded|upstream|unavailable|401|403|provider registry|model creation failed|Provider returned error|invalid_model_request|DEGRADED function cannot be invoked|provider_business|${AUTH_FAILURE_RE.source}`,
  "i"
);

export function classifyPostSendOutcome(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0) {
    return { status: "NO_DB_MESSAGE", retryable: false, error: "" };
  }
  const assistants = msgs.filter((m) => m.role === "assistant");
  for (const a of assistants) {
    const err = String(a.error || "");
    if (!err) continue;
    if (QUOTA_OR_TRANSIENT_ERROR_RE.test(err)) {
      return { status: "PROVIDER_OR_QUOTA_ERROR", retryable: true, error: err };
    }
    if (/context.?length|maximum context|token.?limit|too long/i.test(err)) {
      return { status: "CONTEXT_OVERFLOW", retryable: true, jumpTo1M: true, error: err };
    }
    return { status: "ASSISTANT_ERROR", retryable: false, error: err };
  }
  if (assistants.length > 0) {
    return { status: "ACCEPTED", retryable: false, error: "" };
  }
  return { status: "USER_ONLY_PENDING", retryable: false, error: "" };
}

/**
 * Whether a failed candidate must be written to the pool scheduler (recordPoolOutcome => cooldown).
 * An explicit --model bypasses the scheduler by design (no cursor / no counts / no cooldowns) - EXCEPT a dead token:
 * a 401 / 2049 on any provider cools it for 2h even when it was named explicitly, otherwise the next automatic
 * dispatch walks into the same wall (M15 red team). create and send MUST both go through this predicate.
 */
export function shouldRecordPoolFailure(explicitModel, verdict) {
  if (!verdict || verdict.retryable !== true) return false;
  if (!explicitModel) return true;
  return AUTH_FAILURE_RE.test(String(verdict.error || ""));
}

// Pure, unit-testable watch activity policy.
// Refreshes lastActivityMs ONLY on real forward progress:
//   - new DB messages, OR
//   - a running-DWF watermark that advanced (time_updated / spent_tokens / events)
// A hung DWF whose watermark is unchanged MUST NOT keep resetting lastActivityMs,
// otherwise --stall-sec can never fire.
export function evaluateWatchActivity({
  nowMs,
  lastActivityMs,
  prevDwfWatermark,
  currDwfWatermark,
  hasNewMsgs,
  hasRunningDwfs,
  dwfLatestUpdatedMs,
}) {
  let nextLastActivityMs = lastActivityMs;
  let refreshed = false;

  if (hasNewMsgs) {
    nextLastActivityMs = nowMs;
    refreshed = true;
  } else if (prevDwfWatermark !== undefined && prevDwfWatermark !== null) {
    if (currDwfWatermark !== undefined && currDwfWatermark !== null && currDwfWatermark !== prevDwfWatermark) {
      nextLastActivityMs = nowMs;
      refreshed = true;
    }
  } else {
    // First poll: seed from the running DWF's own watermark timestamp if it is
    // sane (in the past). Do NOT bump to nowMs, so an already-hung DWF is
    // detected immediately instead of being masked for another stall window.
    const seed = Number(dwfLatestUpdatedMs);
    if (hasRunningDwfs && Number.isFinite(seed) && seed > 0 && seed <= nowMs) {
      nextLastActivityMs = seed;
    }
  }

  return { lastActivityMs: nextLastActivityMs, refreshed };
}

// Pure, unit-testable watch-grace "still active" window (M35).
// Scales with --stall-sec, clamped to [60s, 240s]. The former hardcoded 60s cutoff refused grace to any model whose single
// thinking/tool turn is longer (GLM-5.4 48h ledger n=4111: P90 TTFT 148s, P90 turn 216s, thinking bundled into output): the
// deadline expired mid-thought, watch answered reason:"timeout", and the caller stopped a LIVE session
// (watch_timeout_auto_stopped, 12 sessions at a 240-360s deadline). A hung session is still caught by --stall-sec: for
// stallSec >= 60 the window is <= stallSec, so "active recently" always implies "not stalled".
export function computeWatchActiveWindowMs(stallSec = 360) {
  return Math.max(60_000, Math.min(Number(stallSec || 360) * 1000, 240_000));
}

// True exactly when the deadline has passed but the session made forward progress inside the active window AND the bounded
// multi-grace ceiling (maxWatchSec) is not reached yet. Past the window or the ceiling it is false, so a dead session still ends.
export function shouldExtendWatchGrace({ nowMs, startMs, deadlineMs, lastActivityMs, timeoutSec, stallSec = 360, maxWatchSec }) {
  return nowMs >= deadlineMs && timeoutSec >= 60 && (nowMs - lastActivityMs) < computeWatchActiveWindowMs(stallSec) && (nowMs - startMs) < maxWatchSec * 1000;
}

// Pure, unit-testable --after-seq guard.
// A bogus requested seq ahead of the session's latest seq can never be reached,
// so clamp it down to latestSeq and signal that we did.
export function normalizeWatchAfterSeq(requestedAfterSeq, latestSeq) {
  const latest = Number(latestSeq) || 0;
  if (
    requestedAfterSeq === undefined ||
    requestedAfterSeq === null ||
    !Number.isFinite(Number(requestedAfterSeq))
  ) {
    return { afterSeq: latest, clamped: false };
  }
  const requested = Number(requestedAfterSeq);
  if (requested > latest) {
    return { afterSeq: latest, clamped: true, requested, clampedTo: latest };
  }
  return { afterSeq: Math.max(0, requested), clamped: false };
}

async function waitAndVerifyTurn(sessionId, afterSeq, verifySec = 10) {
  const deadline = Date.now() + verifySec * 1000;
  let lastMsgs = [];
  let verdict = { status: "NO_DB_MESSAGE", retryable: false, error: "" };
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    lastMsgs = queryMessagesAfterSeq(sessionId, afterSeq);
    if (lastMsgs.length > 0) {
      verdict = classifyPostSendOutcome(lastMsgs);
      if (verdict.status === "USER_ONLY_PENDING") {
        const curM = querySessionMeta(sessionId);
        if (curM?.lastOutcome === "error") {
          verdict = { status: "PROVIDER_OR_QUOTA_ERROR", retryable: true, error: "model_creation_or_turn_failed_before_assistant" };
          break;
        }
      } else if (verdict.status === "ACCEPTED") {
        // Only break early once assistant has a real finish reason; keep watching empty placeholders through verifySec so fast stream 2056/429 errors trigger instant failover!
        if (lastMsgs.some((m) => m.role === "assistant" && m.finish)) break;
      } else {
        break;
      }
    }
  }
  return { verdict, msgs: lastMsgs };
}

// ============================================================================
// Red-Team Self-Test & Harness-Check
// ============================================================================

function runSelfTest() {
  const prevEnv = { g: process.env.ARD_GLM_PLAN, s: process.env.ARD_START_PLAN, bt: process.env.ARD_BAILIAN_TOKEN_PLAN, ba: process.env.ARD_BAILIAN_API, og: process.env.ARD_OPENCODE_GO_PLAN };
  process.env.ARD_GLM_PLAN = "auto"; // isolate legacy assertions from live backends.json toggles
  process.env.ARD_START_PLAN = "on";
  process.env.ARD_BAILIAN_TOKEN_PLAN = "off";
  process.env.ARD_BAILIAN_API = "off";
  process.env.ARD_OPENCODE_GO_PLAN = "on";
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  // 1. BJT weekday 14:00–18:00 boundary matrix
  const tMon1359 = getBeijingTimeInfo("2026-12-14T13:59:59+08:00"); // Mon 13:59 -> OFF_PEAK
  const tMon1400 = getBeijingTimeInfo("2026-12-14T14:00:00+08:00"); // Mon 14:00 -> PEAK
  const tWed1630 = getBeijingTimeInfo("2026-12-16T16:30:00+08:00"); // Wed 16:30 -> PEAK
  const tFri1759 = getBeijingTimeInfo("2026-12-18T17:59:59+08:00"); // Fri 17:59 -> PEAK
  const tFri1800 = getBeijingTimeInfo("2026-12-18T18:00:00+08:00"); // Fri 18:00 -> OFF_PEAK
  const tSat1500 = getBeijingTimeInfo("2026-12-19T15:00:00+08:00"); // Sat 15:00 -> OFF_PEAK (weekend!)
  const tSun1600 = getBeijingTimeInfo("2026-12-20T16:00:00+08:00"); // Sun 16:00 -> OFF_PEAK (weekend!)
  check(
    "bjt_workday_14_18_exact_boundaries",
    !tMon1359.isBigModelPeak &&
      tMon1400.isBigModelPeak &&
      tWed1630.isBigModelPeak &&
      tFri1759.isBigModelPeak &&
      !tFri1800.isBigModelPeak &&
      !tSat1500.isBigModelPeak &&
      !tSun1600.isBigModelPeak,
    `Mon13:59=${tMon1359.window} Mon14:00=${tMon1400.window} Fri17:59=${tFri1759.window} Fri18:00=${tFri1800.window} Sat15:00=${tSat1500.window} Sun16:00=${tSun1600.window}`
  );

  // 2. Peak ladder: NO BigModel Individual Plan, Free Pool FIRST, Gemini LAST (uses isolated empty schedulerState)
  const cleanState = { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} };
  const peakAuto = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", schedulerState: cleanState });
  const peakHasBigModel = peakAuto.ladder.some((x) => isBigModelIndividualPlan(x.providerId));
  const peakFirstIsFree =
    peakAuto.ladder[0]?.tier === "free" &&
    peakAuto.ladder.some((x) => x.modelId === "deepseek-v4.1-flash") &&
    !peakAuto.ladder.some((x) => x.providerId === PROVIDER_IDS.MINIMAX);
  const peakFirstGeminiIdx = peakAuto.ladder.findIndex((x) => isGeminiProviderOrModel(x.providerId, x.modelId));
  const peakLastFreeIdx = peakAuto.ladder.map((x) => x.tier).lastIndexOf("free");
  check(
    "peak_ladder_bans_bigmodel_prefers_free_then_gemini_fallback",
    !peakHasBigModel && peakFirstIsFree && peakFirstGeminiIdx > peakLastFreeIdx && peakFirstGeminiIdx > 0,
    `first=${peakAuto.ladder[0]?.modelId} lastFreeIdx=${peakLastFreeIdx} firstGeminiIdx=${peakFirstGeminiIdx} hasBigModel=${peakHasBigModel}`
  );

  // 3. Peak explicit BigModel Individual Plan MUST throw HARNESS_MODEL_BLOCKED
  let peakBigModelBlocked = false;
  try {
    buildTimeAwareLadder({ dateInput: "2026-12-14T14:30:00+08:00", explicitModel: "account:bigmodel-individual-coding-plan/GLM-5.4" });
  } catch (e) {
    peakBigModelBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e));
  }
  check("peak_explicit_bigmodel_individual_blocked", peakBigModelBlocked, `blocked=${peakBigModelBlocked}`);

  // 4. Off-Peak (and Weekend 15:00): Quota-Expiry Tiered SWRR puts L1 5h pools (OpenCode DS4.1 off-2x + BigModel) FIRST (6:6 over 12 turns), ZERO Gemini, explicit Gemini MUST throw
  const noSp = { found: true, active: false, models: [] };
  const offPeakAuto = buildTimeAwareLadder({ dateInput: "2026-12-14T12:30:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: cleanState, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS });
  const offPeakRot12 = Array.from({ length: 12 }, (_, c) => buildTimeAwareLadder({ dateInput: "2026-12-14T22:00:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: { ...cleanState, offPeakCursor: c }, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS }).ladder[0]?.poolId);
  const offCounts = offPeakRot12.reduce((acc, p) => ((acc[p] = (acc[p] || 0) + 1), acc), {});
  const weekendAuto = buildTimeAwareLadder({ dateInput: "2026-12-19T15:00:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: cleanState, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS });
  let offPeakGeminiBlocked = false;
  let weekendGeminiBlocked = false;
  try {
    buildTimeAwareLadder({ dateInput: "2026-12-14T19:00:00+08:00", explicitModel: `${PROVIDER_IDS.GEMINI_LOCAL}/gemini-4-carbon`, allowPeakGeminiFallback: true });
  } catch (e) {
    offPeakGeminiBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e));
  }
  try {
    buildTimeAwareLadder({ dateInput: "2026-12-19T15:00:00+08:00", explicitModel: `${PROVIDER_IDS.CLOUDFLARE_GATEWAY}/google/gemini-4-carbon`, allowPeakGeminiFallback: true });
  } catch (e) {
    weekendGeminiBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e));
  }
  const offNoGoLadder = buildTimeAwareLadder({ dateInput: "2026-12-14T22:00:00+08:00", tier: "core", opencodeGoPlan: "off", liveStartPlan: noSp, schedulerState: cleanState, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS }).ladder;
  const offOrIdx = offNoGoLadder.findIndex((x) => x.poolId === "openrouter-muse-free");
  const offGlmIdx = offNoGoLadder.findIndex((x) => x.poolId === "bigmodel-individual");
  const offSubqIdx = offNoGoLadder.findIndex((x) => x.poolId === "opencode-subq-savant-1.4-free");
  const offWeightMatch =
    offCounts["opencode-deepseek-v4.1-flash"] === 12 &&
    !offCounts["bigmodel-individual"] &&
    !offCounts["minimax-m3.1-flash"] &&
    !offCounts["opencode-subq-savant-1.4-free"] &&
    !offCounts["openrouter-muse-free"] &&
    offOrIdx >= 0 && offSubqIdx > offOrIdx && offGlmIdx > offSubqIdx;
  check(
    "offpeak_and_weekend_tiered_5h_first_swrr_and_hard_ban_gemini",
    offWeightMatch &&
      !offPeakAuto.ladder.some((x) => isGeminiProviderOrModel(x.providerId, x.modelId)) &&
      !weekendAuto.ladder.some((x) => isGeminiProviderOrModel(x.providerId, x.modelId)) &&
      offPeakGeminiBlocked &&
      weekendGeminiBlocked,
    `offCounts=${JSON.stringify(offCounts)} offPeakGeminiBlocked=${offPeakGeminiBlocked} weekendGeminiBlocked=${weekendGeminiBlocked}`
  );

  // 5. Always-banned models: Personal GLM-5.3, minimax-m4, the expired MiniMax provider (M15: banned by providerId), bigmodel-api/*.
  //    Every spec must be blocked in ALL THREE windows (weekday peak / weekday off-peak / weekend) - one window passing is not enough.
  const alwaysBanned = [
    "account:bigmodel-individual-coding-plan/GLM-5.3",
    `${PROVIDER_IDS.MINIMAX}/minimax-m4`,
    `${PROVIDER_IDS.MINIMAX}/DeepSeek-Flash`,
    `${PROVIDER_IDS.MINIMAX}/MiniMax-M3.1-Flash`,
    `${PROVIDER_IDS.MINIMAX.toUpperCase()}/DeepSeek-Flash`,
    "bigmodel-api/GLM-5.4",
    "bigmodel-standard-api/GLM-5.3-Flash",
  ];
  const bannedWindows = ["2026-12-16T15:30:00+08:00", "2026-12-16T20:00:00+08:00", "2026-12-19T12:00:00+08:00"];
  const notBlocked = [];
  for (const spec of alwaysBanned) {
    for (const when of bannedWindows) {
      try {
        buildTimeAwareLadder({ dateInput: when, explicitModel: spec });
        notBlocked.push(`${spec}@${when}`);
      } catch (e) {
        if (!/HARNESS_MODEL_BLOCKED/.test(String(e))) notBlocked.push(`${spec}@${when}`);
      }
    }
  }
  check("always_banned_models_blocked", alwaysBanned.length >= 7 && notBlocked.length === 0, `tested=${alwaysBanned.length * bannedWindows.length} notBlocked=${notBlocked.length}`);

  // 6. >450k context off-peak forces 1M GLM-5.3-Flash (never 500k GLM-5.4)
  const bigCtx = buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", tier: "core", latestInputTokens: 480000, liveStartPlan: noSp, schedulerState: cleanState });
  check(
    "context_over_450k_forces_1m_flash",
    bigCtx.ladder[0]?.providerId === PROVIDER_IDS.BIGMODEL_PERSONAL &&
      bigCtx.ladder[0]?.modelId === "GLM-5.3-Flash" &&
      !bigCtx.ladder.some((x) => x.modelId === "GLM-5.4"),
    `first=${bigCtx.ladder[0]?.modelId}`
  );

  // 7. localControlSocket.ts full V4 command coverage check
  const sockSrc = fs.existsSync(HMCODE_LOCAL_CTL_TS) ? fs.readFileSync(HMCODE_LOCAL_CTL_TS, "utf8") : "";
  const sockV4Ok =
    sockSrc.includes('action === "getSnapshot"') &&
    sockSrc.includes('action === "resolveInteraction"') &&
    sockSrc.includes('action === "approvePending"') &&
    sockSrc.includes('action === "resumeWorkflowRun"') &&
    sockSrc.includes("dynamicWorkflowEnabled");
  check("hmcode_local_ctl_socket_v4_complete", sockV4Ok, sockV4Ok ? "getSnapshot+resolveInteraction+approvePending+resumeWorkflowRun+dwf" : "missing V4 actions");

  // 8. Zero AX / zero browser verification
  const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const zeroAxOk = !selfSrc.includes("AXUI" + "Element") && !selfSrc.includes("zcode_desktop_" + "ax.mjs");
  check("pure_api_zero_ax_lockscreen_safe", zeroAxOk, zeroAxOk ? "0-AX local-ctl.sock only" : "unexpected AX reference");

  // 9. Post-send classifier triggers failover on 429/1310/2056/503 and stops on clean accept.
  //    (M15) A dead token MUST be retryable even when the text has no standalone "401" - create/send/watch only fail over + cool a
  //    candidate when this classifier says retryable. A plain tool failure stays non-retryable (guards against "everything retries").
  const c429 = classifyPostSendOutcome([{ role: "assistant", error: "HTTP 429 rate limit exceeded" }]);
  const c1310 = classifyPostSendOutcome([{ role: "assistant", error: "code 1310 insufficient quota" }]);
  const c2056 = classifyPostSendOutcome([{ role: "assistant", error: "MiniMax 2056 用量上限" }]);
  const cOk = classifyPostSendOutcome([{ role: "assistant", finish: "tool-calls", error: "" }]);
  const cAuthTexts = [
    "Provider authentication failed.",
    "invalid api key (2049)",
    "provider_not_configured",
    JSON.stringify({ name: "AiSdkModelAdapterError", data: { message: "Provider authentication failed.", code: "provider_not_configured", attribution: { statusCode: 401 } } }),
  ];
  const cAuth = cAuthTexts.map((t) => classifyPostSendOutcome([{ role: "assistant", error: t }]));
  const cAuthOk = cAuth.every((v) => v.retryable === true && v.status === "PROVIDER_OR_QUOTA_ERROR");
  const cPlain = classifyPostSendOutcome([{ role: "assistant", error: "tool exec failed: exit 1" }]);
  //    (M15 red team) An explicit --model used to skip recordPoolOutcome on failure, so a 401 on a named provider never cooled it.
  //    The predicate is now the single gate: explicit + dead token => cool; explicit + any other error => scheduler untouched (as before).
  const vAuth = { retryable: true, error: "Provider authentication failed." };
  const v429 = { retryable: true, error: "HTTP 429 rate limit exceeded" };
  const recOk =
    shouldRecordPoolFailure("a/b$high", vAuth) === true &&
    shouldRecordPoolFailure("a/b$high", v429) === false &&
    shouldRecordPoolFailure(undefined, v429) === true &&
    shouldRecordPoolFailure(null, vAuth) === true &&
    shouldRecordPoolFailure(undefined, { retryable: false, error: vAuth.error }) === false &&
    shouldRecordPoolFailure(undefined, null) === false;
  const recCalls = (selfSrc.match(/if \(shouldRecordPoolFailure\(flags\.model, verdict\)\) recordPoolOutcome\(cand, \{ ok: false, error: verdict\.error \}\);/g) || []).length;
  const oldGuardLeft = (selfSrc.match(/!flags\.model && verdict\.retryable\) recordPoolOutcome/g) || []).length;
  check(
    "post_send_classifier_failover_rules",
    c429.retryable && c1310.retryable && c2056.retryable && cOk.status === "ACCEPTED" && !cOk.retryable && cAuthOk && !cPlain.retryable && cAuthTexts.length === 4 && recOk && recCalls === 2 && oldGuardLeft === 0,
    `429=${c429.retryable} 1310=${c1310.retryable} 2056=${c2056.retryable} ok=${cOk.status} authRetryable=${cAuth.filter((v) => v.retryable).length}/${cAuthTexts.length} plainToolErrRetryable=${cPlain.retryable} recordFailurePredicate=${recOk} callSites=${recCalls}/2 oldGuardLeft=${oldGuardLeft}`
  );

  // 10. Bailian paused by default & broken a0abb28d/subq-savant-1.4-free excluded
  const peakWithBailian = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", includeBailian: true });
  const noBrokenSubq = !peakAuto.ladder.some((x) => x.providerId === PROVIDER_IDS.OPENCODE && x.modelId === "subq-savant-1.4-free");
  const noDefaultBailian =
    !peakAuto.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN) &&
    !offPeakAuto.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN);
  const optInBailianWorks = peakWithBailian.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN);
  check(
    "bailian_paused_by_default_and_broken_opencode_chat_excluded",
    noBrokenSubq && noDefaultBailian && optInBailianWorks,
    `noBrokenSubq=${noBrokenSubq} noDefaultBailian=${noDefaultBailian} optInBailianWorks=${optInBailianWorks}`
  );

  // 11. Active-only Quota-Expiry Tiered SWRR: L2 (OpenCode DS4.1 2x + OpenRouter daily 4:3) -> L3 (SubQ unlimited) + OR2/OR1 alternation; paused pools excluded; L1 = OpenCode DS4.1 off-2x
  const simRun = (steps, pausedMap) => {
    const st = { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: pausedMap };
    const picked = [];
    for (let i = 0; i < steps; i++) {
      const res = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", nowMs: 1000, schedulerState: st, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS });
      const first = res.ladder[0];
      picked.push(first?.poolId);
      st.peakCursor = nextCursorAfterDispatch(first, st);
      if (first?.poolId === "openrouter-muse-free") st.openrouterKeyCursor = (st.openrouterKeyCursor + 1) % 2;
    }
    return picked;
  };
  // L1 probe: off-2x timestamp + opencodeGoPlan=on makes OpenCode DS4.1 the expiring-5h L1 pool (MiniMax removed 2026-12-19).
  const l1Probe = buildTimeAwareLadder({ dateInput: "2026-12-16T20:00:00+08:00", nowMs: 1000, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} }, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS, opencodeGoPlan: "on" });
  const l1Ok = l1Probe.l1FreePoolIds.includes("opencode-deepseek-v4.1-flash") && !l1Probe.l1FreePoolIds.some((p) => p.includes("minimax"));
  const rrL2 = simRun(7, {});
  const countsL2 = rrL2.reduce((acc, p) => ((acc[p] = (acc[p] || 0) + 1), acc), {});
  const exactL2 = countsL2["opencode-deepseek-v4.1-flash"] === 4 && countsL2["openrouter-muse-free"] === 3 && Object.keys(countsL2).length === 2 && !countsL2["minimax-m3.1-flash"];
  const pausedDsMap = { [`${PROVIDER_IDS.OPENCODE}/deepseek-v4.1-flash`]: { untilMs: 999999, reason: "rolling" } };
  const ladderWithDsPaused = buildTimeAwareLadder({
    dateInput: "2026-12-14T15:00:00+08:00",
    nowMs: 1000,
    schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: pausedDsMap },
    poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS,
  });
  const pausedExcluded = !ladderWithDsPaused.ladder.some((x) => x.modelId === "deepseek-v4.1-flash") && ladderWithDsPaused.pausedPools.length === 1;
  const pausedL12Map = {
    ...pausedDsMap,
    "openrouter-muse-free": { untilMs: 999999, reason: "0" },
  };
  const rrL3 = simRun(4, pausedL12Map);
  const countsL3 = rrL3.reduce((acc, p) => ((acc[p] = (acc[p] || 0) + 1), acc), {});
  const exactL3 = countsL3["opencode-subq-savant-1.4-free"] === 4 && Object.keys(countsL3).length === 1;
  // With DS4.1 paused, openrouter-muse-free is the sole L2 pool; verify 2-way OR2/OR1 alternation on nvidia/nemotron-3.5-super-vl:free
  const orCand0 = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", nowMs: 1000, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: pausedDsMap }, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS }).ladder[0];
  const orCand1 = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", nowMs: 1000, schedulerState: { peakCursor: 0, openrouterKeyCursor: 1, cooldowns: pausedDsMap }, poolWeights: DEFAULT_HMCODE_POOL_WEIGHTS }).ladder[0];
  const or2Way = new Set([orCand0?.providerId, orCand1?.providerId]).size === 2 && orCand0?.modelId === "nvidia/nemotron-3.5-super-vl:free" && orCand1?.modelId === "nvidia/nemotron-3.5-super-vl:free";
  check(
    "peak_active_only_tiered_swrr_and_pause_exclusion",
    l1Ok && pausedExcluded && exactL2 && exactL3 && or2Way,
    `l1Ok=${l1Ok} pausedExcluded=${pausedExcluded} l2=${JSON.stringify(countsL2)} l3=${JSON.stringify(countsL3)} or2Way=${or2Way}`
  );

  // 12. watch must NOT reset activity on an unchanged running-DWF watermark (hung DWF),
  //     and MUST refresh when the watermark advances (healthy long-running DWF).
  {
    const now = 10_000_000_000;
    const stale = now - 60 * 60 * 1000; // DWF silent for 60 minutes
    const hung = evaluateWatchActivity({
      nowMs: now,
      lastActivityMs: stale,
      prevDwfWatermark: "1:5:1000:2:900",
      currDwfWatermark: "1:5:1000:2:900",
      hasNewMsgs: false,
      hasRunningDwfs: true,
      dwfLatestUpdatedMs: stale,
    });
    const healthy = evaluateWatchActivity({
      nowMs: now,
      lastActivityMs: stale,
      prevDwfWatermark: "1:5:1000:2:900",
      currDwfWatermark: "1:9:2000:4:1900",
      hasNewMsgs: false,
      hasRunningDwfs: true,
      dwfLatestUpdatedMs: now,
    });
    const firstPollHung = evaluateWatchActivity({
      nowMs: now,
      lastActivityMs: now,
      prevDwfWatermark: null,
      currDwfWatermark: "1:5:1000:2:900",
      hasNewMsgs: false,
      hasRunningDwfs: true,
      dwfLatestUpdatedMs: stale,
    });
    const stallFires = (now - hung.lastActivityMs) / 1000 >= 360;
    check(
      "watch_stalled_dwf_does_not_reset_activity",
      hung.lastActivityMs === stale &&
        hung.refreshed === false &&
        stallFires &&
        healthy.lastActivityMs === now &&
        healthy.refreshed === true &&
        firstPollHung.lastActivityMs === stale &&
        firstPollHung.refreshed === false,
      `hung=${hung.lastActivityMs} refreshed=${hung.refreshed} stallFires=${stallFires} healthy=${healthy.lastActivityMs} healthyRefreshed=${healthy.refreshed} firstPoll=${firstPollHung.lastActivityMs}`
    );
  }

  // 13. --after-seq guard: a bogus seq ahead of latestSeq must be clamped, valid seqs untouched.
  {
    const bogus = normalizeWatchAfterSeq(14883, 52);
    const valid = normalizeWatchAfterSeq(0, 52);
    const missing = normalizeWatchAfterSeq(undefined, 52);
    const backward = normalizeWatchAfterSeq(-5, 52);
    check(
      "watch_after_seq_clamps_out_of_range",
      bogus.afterSeq === 52 &&
        bogus.clamped === true &&
        bogus.requested === 14883 &&
        bogus.clampedTo === 52 &&
        valid.afterSeq === 0 &&
        valid.clamped === false &&
        missing.afterSeq === 52 &&
        missing.clamped === false &&
        backward.afterSeq === 0 &&
        backward.clamped === false,
      `bogus=${JSON.stringify(bogus)} valid=${JSON.stringify(valid)} missing=${JSON.stringify(missing)} backward=${JSON.stringify(backward)}`
    );
  }

  // 14. V4 createSession requires literal "session"; watch approval fallback tries fullAccess->session->once in yolo, session->once in plan
  check(
    "hmcode_permission_scope_v4_schema_and_approval_fallback",
    resolveHmcodePermissionScope("yolo") === "session" &&
      resolveHmcodePermissionScope("plan") === "session" &&
      resolveApprovalFallbackOrder("fullAccess", "yolo").join(",") === "fullAccess,session,once" &&
      resolveApprovalFallbackOrder("fullAccess", "plan").join(",") === "session,once",
    `createScope=${resolveHmcodePermissionScope("yolo")} yoloFallback=${resolveApprovalFallbackOrder("fullAccess", "yolo").join(">")} planFallback=${resolveApprovalFallbackOrder("fullAccess", "plan").join(">")}`
  );

  // 15. Off-peak Start Plan dynamic balance priority + independent-model cooldown skip + zero BigModel count when all cooled
  {
    const mockSp = parseStartPlanBalancePayload({
      data: {
        plans: [{ user_plan_id: "u1", status: "active", ends_at: 2000000000 }],
        balances: [
          { user_plan_id: "u1", show_name: "GLM-5.4", total_units: 3000000, remaining_units: 3000000, expires_at: 2000000000 },
          { user_plan_id: "u1", show_name: "GLM-5.3-Flash", total_units: 5000000, remaining_units: 5000000, expires_at: 2000000000 },
          { user_plan_id: "u1", show_name: "GLM-5.3", total_units: 1000000, remaining_units: 0, expires_at: 2000000000 },
        ],
      },
    }, 1000);
    const offCore = buildTimeAwareLadder({ dateInput: "2026-12-14T19:00:00+08:00", tier: "core", liveStartPlan: mockSp, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} }, nowMs: 1000 });
    const sp54Paused = buildTimeAwareLadder({
      dateInput: "2026-12-14T19:00:00+08:00",
      tier: "core",
      liveStartPlan: mockSp,
      schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: { "account:bigmodel-start-plan/GLM-5.4": { untilMs: 999999, reason: "1310" } } },
      nowMs: 1000,
    });
    const allBmPaused = buildTimeAwareLadder({
      dateInput: "2026-12-14T19:00:00+08:00",
      tier: "core",
      liveStartPlan: { found: true, active: false, models: [] },
      schedulerState: {
        peakCursor: 0,
        openrouterKeyCursor: 0,
        cooldowns: {
          "account:bigmodel-individual-coding-plan/GLM-5.4": { untilMs: 999999, reason: "1310" },
          "account:bigmodel-individual-coding-plan/GLM-5.3-Flash": { untilMs: 999999, reason: "1310" },
        },
      },
      nowMs: 1000,
    });
    const peakNoSp = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", liveStartPlan: mockSp, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} }, nowMs: 1000 });
    check(
      "offpeak_start_plan_dynamic_balances_cooldown_skip_and_peak_isolation",
      mockSp.models.length === 2 &&
        offCore.ladder[0]?.providerId === PROVIDER_IDS.BIGMODEL_START &&
        offCore.ladder[0]?.modelId === "GLM-5.4" &&
        offCore.ladder[1]?.modelId === "GLM-5.3-Flash" &&
        sp54Paused.ladder[0]?.providerId === PROVIDER_IDS.BIGMODEL_START &&
        sp54Paused.ladder[0]?.modelId === "GLM-5.3-Flash" &&
        allBmPaused.bigmodelAvailableCount === 0 &&
        !peakNoSp.ladder.some((x) => x.providerId === PROVIDER_IDS.BIGMODEL_START),
      `spCount=${mockSp.models.length} first=${offCore.ladder[0]?.modelId} after54Paused=${sp54Paused.ladder[0]?.modelId} allPausedBm=${allBmPaused.bigmodelAvailableCount}`
    );
  }

  // 16. ExitPlanMode auto-accepts ONLY in yolo/autoApprove, NEVER in plan mode or AskUserQuestion
  check(
    "exit_plan_mode_auto_accept_yolo_only_ask_user_preserved",
    shouldAutoAcceptExitPlanMode({ kind: "userInput", toolName: "ExitPlanMode" }, true, "yolo") === true &&
      shouldAutoAcceptExitPlanMode({ kind: "userInput", toolName: "ExitPlanMode" }, true, "plan") === false &&
      shouldAutoAcceptExitPlanMode({ kind: "userInput", toolName: "ExitPlanMode" }, false, "yolo") === false &&
      shouldAutoAcceptExitPlanMode({ kind: "userInput", toolName: "AskUserQuestion" }, true, "yolo") === false,
    "yoloExitPlan=true plan=false askUser=false"
  );

  // 17. GLM-5.4 reasoningLevel:"max" required by hmcode protocol + Chinese Start Plan/concurrency error classification
  {
    const mockSp54 = parseStartPlanBalancePayload({
      data: {
        plans: [{ user_plan_id: "u1", status: "active", ends_at: 2000000000 }],
        balances: [{ user_plan_id: "u1", show_name: "GLM-5.4", total_units: 3000000, remaining_units: 3000000, expires_at: 2000000000 }],
      },
    }, 1000);
    const l54 = buildTimeAwareLadder({ dateInput: "2026-12-14T19:00:00+08:00", tier: "core", liveStartPlan: mockSp54, schedulerState: cleanState, nowMs: 1000 });
    const sp54Opt = l54.ladder.find((x) => x.providerId === PROVIDER_IDS.BIGMODEL_START && x.modelId === "GLM-5.4")?.options?.reasoningLevel;
    const ind54Opt = l54.ladder.find((x) => x.providerId === PROVIDER_IDS.BIGMODEL_PERSONAL && x.modelId === "GLM-5.4")?.options?.reasoningLevel;
    const cnBal = classifyPostSendOutcome([{ role: "assistant", error: "Start Plan 余额不足，请切换模型或订阅 Coding Plan" }]);
    const cnBusy = classifyPostSendOutcome([{ role: "assistant", error: "进行中的请求过多，请稍后重试。" }]);
    check(
      "glm54_reasoning_level_and_cn_quota_failover_classification",
      sp54Opt === "max" && ind54Opt === "max" && cnBal.retryable === true && cnBusy.retryable === true,
      `sp54=${sp54Opt} ind54=${ind54Opt} cnBal=${cnBal.retryable} cnBusy=${cnBusy.retryable}`
    );
  }

  // 18. Manual glmPlan switch (on|off|auto): off blocks bigmodel-individual everywhere WITHOUT affecting Start Plan; on overrides peak
  {
    const mockSp18 = { found: true, active: true, models: [{ modelId: "GLM-5.4", remainingUnits: 2000000 }] };
    const offNoSp = buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: cleanState, glmPlan: "off", nowMs: 1000 });
    const offWithSp = buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", tier: "core", liveStartPlan: mockSp18, schedulerState: cleanState, glmPlan: "off", nowMs: 1000 });
    let offExpBlocked = false;
    try { buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", explicitModel: "account:bigmodel-individual-coding-plan/GLM-5.4", glmPlan: "off" }); } catch (e) { offExpBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
    const onPeak = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: cleanState, glmPlan: "on", nowMs: 1000 });
    const onExpOk = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", explicitModel: "account:bigmodel-individual-coding-plan/GLM-5.4", glmPlan: "on" }).ladder[0]?.modelId === "GLM-5.4";
    const spOff = buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", tier: "core", liveStartPlan: mockSp18, schedulerState: cleanState, glmPlan: "on", startPlan: "off", nowMs: 1000 });
    let spOffExpBlocked = false, btpOffExpBlocked = false, bapiOffExpBlocked = false;
    try { buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", explicitModel: "account:bigmodel-start-plan/GLM-5.4", startPlan: "off" }); } catch (e) { spOffExpBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
    try { buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", explicitModel: `${PROVIDER_IDS.BAILIAN_TOKEN_PLAN}/qwen4-max`, bailianTokenPlan: "off" }); } catch (e) { btpOffExpBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
    try { buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", explicitModel: `${PROVIDER_IDS.BAILIAN}/qwen4-max`, bailianApi: "off" }); } catch (e) { bapiOffExpBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
    const btpOn = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", schedulerState: cleanState, bailianTokenPlan: "on", bailianApi: "off", nowMs: 1000 });
    const bapiOn = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", schedulerState: cleanState, bailianTokenPlan: "off", bailianApi: "on", nowMs: 1000 });
    const ocGoOff = buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", tier: "core", liveStartPlan: noSp, schedulerState: cleanState, opencodeGoPlan: "off", nowMs: 1000 });
    let ocGoOffExpBlocked = false;
    try { buildTimeAwareLadder({ dateInput: "2026-12-14T20:00:00+08:00", explicitModel: `${PROVIDER_IDS.OPENCODE}/deepseek-v4.1-flash`, opencodeGoPlan: "off" }); } catch (e) { ocGoOffExpBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
    const ocFreeStillOk = ocGoOff.ladder.some((x) => x.providerId === PROVIDER_IDS.OPENCODE_RESPONSES && x.modelId === "subq-savant-1.4-free") && !ocGoOff.ladder.some((x) => x.providerId === PROVIDER_IDS.OPENCODE);
    check(
      "five_plan_switches_glm_start_bailian_and_opencode_go_independent",
      !offNoSp.ladder.some((x) => isBigModelIndividualPlan(x.providerId)) &&
        offWithSp.ladder[0]?.providerId === PROVIDER_IDS.BIGMODEL_START &&
        !offWithSp.ladder.some((x) => isBigModelIndividualPlan(x.providerId)) &&
        offExpBlocked &&
        onPeak.ladder.some((x) => isBigModelIndividualPlan(x.providerId)) &&
        onExpOk &&
        spOff.startPlanCount === 0 &&
        !spOff.ladder.some((x) => isBigModelStartPlan(x.providerId)) &&
        spOffExpBlocked &&
        btpOffExpBlocked &&
        bapiOffExpBlocked &&
        btpOn.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN) &&
        !btpOn.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN) &&
        bapiOn.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN) &&
        !bapiOn.ladder.some((x) => x.providerId === PROVIDER_IDS.BAILIAN_TOKEN_PLAN) &&
        ocGoOffExpBlocked &&
        ocFreeStillOk,
      `glmOff=${offExpBlocked} spOff=${spOffExpBlocked} btpOff=${btpOffExpBlocked} bapiOff=${bapiOffExpBlocked} ocGoOff=${ocGoOffExpBlocked} ocFreeOk=${ocFreeStillOk}`
    );
  }

  // 19. Scheduler state (throwaway temp files / temp sqlite only - the live state is never touched):
  //     (a) OpenRouter per-account daily 1000 exhaustion cascades to ALL :free models of THAT key (never the other key) until next UTC 00:00:30 (08:00:30 BJT)
  //     (b) (M15) Auth failure = dead token: exactly 2h as pausedType=auth_failed on the LIVE path (recordPoolOutcome) AND on the PASSIVE
  //         path (harvestRecentDbQuotaCooldowns, counted from the failure itself). Standalone 401/2049 status codes still count as auth;
  //         digits that are a measurement (hex request id, "2049ms", "1401 tokens", "401 tokens", "401 ms") never do.
  //     (c) (M15 red team) sync-preflight / pool-resume write the state file under withHmcodeFileLock (unlocked read-modify-write lost updates).
  {
    const tmpOr = path.join(os.tmpdir(), `hmcode-or-daily-${process.pid}.json`);
    const tmpAuthFiles = [];
    const tmpLedger = path.join(os.tmpdir(), `hmcode-ledger-${process.pid}.sqlite`);
    try {
      recordPoolOutcome(
        { providerId: PROVIDER_IDS.OPENROUTER_1, modelId: "nvidia/nemotron-3-ultra-550b-a55b:free" },
        { ok: false, error: "Rate limit exceeded: free-models-per-day" },
        tmpOr
      );
      const stOr = readPoolSchedulerState(tmpOr, { skipDbHarvest: true });
      const nowMs = Date.now();
      const expectMs = nextOpenRouterDailyResetMs(nowMs);
      const or1 = openRouterProviderFreeModels(PROVIDER_IDS.OPENROUTER_1);
      const or2 = openRouterProviderFreeModels(PROVIDER_IDS.OPENROUTER_2);
      const or1Cooled = or1.length === 3 && or1.every((m) => Math.abs(Number(stOr.cooldowns[`${PROVIDER_IDS.OPENROUTER_1}/${m}`]?.untilMs || 0) - expectMs) <= 1000);
      const or2Free = or2.length === 3 && or2.every((m) => !(Number(stOr.cooldowns[`${PROVIDER_IDS.OPENROUTER_2}/${m}`]?.untilMs || 0) > nowMs));
      const d = new Date(expectMs);
      const resetOk = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 30;
      // (b) live path
      const wrappedAuthErr = JSON.stringify({ name: "AiSdkModelAdapterError", data: { message: "Provider authentication failed.", code: "provider_not_configured", attribution: { statusCode: 401 } } });
      const authCand = { providerId: PROVIDER_IDS.OPENCODE_RESPONSES, modelId: "subq-savant-1.4-free" };
      const coolCase = (idx, errText) => {
        const tmpA = path.join(os.tmpdir(), `hmcode-auth-cool-${process.pid}-${idx}.json`);
        tmpAuthFiles.push(tmpA);
        const t0 = Date.now();
        recordPoolOutcome(authCand, { ok: false, error: errText }, tmpA);
        const t1 = Date.now();
        const entry = readPoolSchedulerState(tmpA, { skipDbHarvest: true }).cooldowns[`${authCand.providerId}/${authCand.modelId}`] || {};
        const untilSecs = Number(entry.untilMs || 0) / 1000;
        return { type: entry.pausedType, minSecs: untilSecs - t0 / 1000, maxSecs: untilSecs - t1 / 1000 };
      };
      const isAuthCool = (r) => r.type === "auth_failed" && r.minSecs >= 7200 && r.maxSecs <= 7200;
      const isShortCool = (r) => r.type === "transient_limit" && r.maxSecs > 0 && r.maxSecs < 600;
      const authErrs = [
        "Provider authentication failed.",
        "invalid api key (2049)",
        wrappedAuthErr,
        "HTTP 401 Unauthorized",
        '{"error":{"message":"No auth credentials found","code":401}}',
        "request failed with status code 401",
        "Upstream returned 401",
      ];
      const notAuthErrs = [
        'HTTP 429 {"error":{"message":"Rate limit exceeded"},"request_id":"0775b3e401fab"}',
        "HTTP 502 Local relay upstream error after 2049ms",
        "HTTP 400 input too large: 1401 tokens over limit",
        "HTTP 400 input too large: 401 tokens over limit",
        "request finished in 401 ms",
        "input too large: 2049 tokens over limit",
      ];
      const authRes = authErrs.map((t, i) => coolCase(i, t));
      const notAuthRes = notAuthErrs.map((t, i) => coolCase(10 + i, t));
      const fmtCool = (rs) => rs.map((r) => `${r.type}@${Math.round(r.minSecs)}s`).join("|");
      const authCoolOk = authErrs.length === 7 && authRes.every(isAuthCool);
      const notAuthCoolOk = notAuthErrs.length === 6 && notAuthRes.every(isShortCool);
      // (b) passive path: a synthetic ledger with one auth row per known key, a daily-quota control, a "401 tokens" false positive and a MiniMax row
      let passiveOk = false;
      let passiveDetail = "not run";
      try {
        const ldb = new DatabaseSync(tmpLedger);
        ldb.exec("CREATE TABLE message (id INTEGER PRIMARY KEY AUTOINCREMENT, time_created INTEGER NOT NULL, data TEXT NOT NULL)");
        const lNow = Date.now();
        const insL = ldb.prepare("INSERT INTO message (time_created, data) VALUES (?, ?)");
        const lRow = (pid, mid, error, agoMs) => insL.run(lNow - agoMs, JSON.stringify({ role: "assistant", providerId: pid, modelId: mid, error, time: { completed: lNow - agoMs } }));
        const OC_AGO = 29 * 60_000;
        const SQ_AGO = 20 * 60_000;
        lRow(PROVIDER_IDS.OPENCODE, "deepseek-v4.1-flash", wrappedAuthErr, OC_AGO);
        lRow(PROVIDER_IDS.OPENCODE_RESPONSES, "subq-savant-1.4-free", "invalid api key (2049)", SQ_AGO);
        lRow(PROVIDER_IDS.OPENROUTER_1, "nvidia/nemotron-3-ultra-550b-a55b:free", "Rate limit exceeded: free-models-per-day", 10 * 60_000);
        lRow(PROVIDER_IDS.OPENROUTER_2, "recursive/flint-v1.1:free", "HTTP 400 input too large: 401 tokens over limit", 9 * 60_000);
        lRow(PROVIDER_IDS.MINIMAX, "DeepSeek-Flash", wrappedAuthErr, 8 * 60_000);
        ldb.close();
        const lSt = { cooldowns: {}, resumedAt: {} };
        harvestRecentDbQuotaCooldowns(lSt, lNow, tmpLedger);
        const oc = lSt.cooldowns[`${PROVIDER_IDS.OPENCODE}/deepseek-v4.1-flash`] || {};
        const sq = lSt.cooldowns[`${PROVIDER_IDS.OPENCODE_RESPONSES}/subq-savant-1.4-free`] || {};
        const ocSince = Number(oc.untilMs || 0) - (lNow - OC_AGO);
        const sqSince = Number(sq.untilMs || 0) - (lNow - SQ_AGO);
        const orCtl = lSt.cooldowns[`${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3-ultra-550b-a55b:free`] || {};
        const fpCooled = Boolean(lSt.cooldowns[`${PROVIDER_IDS.OPENROUTER_2}/recursive/flint-v1.1:free`]);
        const mmCooled = Object.keys(lSt.cooldowns).some((k) => k.startsWith(PROVIDER_IDS.MINIMAX));
        passiveOk =
          oc.pausedType === "auth_failed" && ocSince === AUTH_FAILURE_COOLDOWN_MS &&
          sq.pausedType === "auth_failed" && sqSince === AUTH_FAILURE_COOLDOWN_MS &&
          orCtl.pausedType === "db_passive_quota" && !fpCooled && !mmCooled;
        passiveDetail = `oc=${oc.pausedType}@${ocSince / 60000}m sq=${sq.pausedType}@${sqSince / 60000}m orCtl=${orCtl.pausedType} fp401tokensCooled=${fpCooled} minimaxCooled=${mmCooled}`;
      } catch (e) {
        passiveDetail = "error: " + String(e?.message || e).slice(0, 80);
      }
      // (c) every write of the live state file made by these two commands must sit inside a withHmcodeFileLock block
      const cmdBlock = (name) => {
        const start = selfSrc.indexOf(`if (cmd === "${name}") {`);
        const next = start < 0 ? -1 : selfSrc.indexOf('\n  if (cmd === "', start + 1);
        return start < 0 ? "" : selfSrc.slice(start, next < 0 ? undefined : next);
      };
      const unlockedWriters = ["sync-preflight", "pool-resume"].filter((n) => {
        const b = cmdBlock(n);
        const lockIdx = b.indexOf("withHmcodeFileLock(POOL_SCHEDULER_STATE_PATH");
        return !(lockIdx >= 0 && b.lastIndexOf("writePoolSchedulerState(") > lockIdx);
      });
      const lockedWritesOk = unlockedWriters.length === 0;
      check(
        "openrouter_daily_1000_cascades_provider_scope_until_next_utc_reset",
        or1Cooled && or2Free && resetOk && authCoolOk && notAuthCoolOk && passiveOk && lockedWritesOk,
        `or1Cooled=${or1Cooled} or2Free=${or2Free} resetUtc=${d.toISOString()} authCool2h=${authCoolOk}(${fmtCool(authRes)}) notAuth=${notAuthCoolOk}(${fmtCool(notAuthRes)}) passiveAuth2h=${passiveOk}(${passiveDetail}) lockedWrites=${2 - unlockedWriters.length}/2${unlockedWriters.length ? " unlocked=" + unlockedWriters.join(",") : ""}`
      );
    } finally {
      for (const f of [tmpOr, ...tmpAuthFiles, tmpLedger, `${tmpLedger}-journal`, `${tmpLedger}-wal`, `${tmpLedger}-shm`]) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
  }

  // 20. (M35) watch grace "still active" window scales with --stall-sec, clamped to [60s, 240s] — NOT a hardcoded 60s.
  //     GLM-5.4 single-turn thinking gaps (48h ledger n=4111: P90 TTFT 148s, P90 turn 216s) must keep earning +120s grace up to
  //     maxWatchSec; a session silent past the window, or past maxWatchSec, must NOT get grace, so a dead one is still stopped.
  {
    const win = (s) => computeWatchActiveWindowMs(s);
    const base = { startMs: 0, deadlineMs: 240_000, timeoutSec: 240, stallSec: 360, maxWatchSec: 1800 };
    // Silence is exact in every probe: lastActivityMs is derived from the EFFECTIVE nowMs, never from the base deadline.
    const grace = (silentMs, over = {}) => {
      const nowMs = over.nowMs ?? base.deadlineMs + 1;
      return shouldExtendWatchGrace({ ...base, nowMs, lastActivityMs: nowMs - silentMs, ...over });
    };
    const windowOk = win() === 240_000 && win(360) === 240_000 && win(600) === 240_000 && win(240) === 240_000 && win(120) === 120_000 && win(90) === 90_000 && win(30) === 60_000 && win(0) === 240_000;
    const coversThinkingGap = grace(150_000) === true && grace(216_000) === true && grace(239_999) === true;
    const deadStillEnds = grace(240_000) === false && grace(260_000) === false && grace(359_000) === false;
    // Same 5s silence: granted 1ms before the ceiling, refused AT the ceiling — isolates the maxWatchSec term.
    const ceilingOk = grace(5_000, { nowMs: 1_800_000, deadlineMs: 1_700_000 }) === false && grace(5_000, { nowMs: 1_799_999, deadlineMs: 1_700_000 }) === true;
    const guardsOk = grace(5_000, { nowMs: base.deadlineMs - 1 }) === false && grace(5_000, { timeoutSec: 30 }) === false;
    const smallStallOk = grace(89_000, { stallSec: 90 }) === true && grace(91_000, { stallSec: 90 }) === false;
    // Negative guards are built by concatenation so this test's own text never self-matches (same idiom as the AX check in #8).
    const retiredNeedles = ["const activeRecently = silentMs < 60_" + "000;", "lastActivityMs < 60_" + "000 && Date.now() - startMs < maxWatchSec"];
    const wiredOk = /if \(shouldExtendWatchGrace\(\{ nowMs: Date\.now\(\), startMs, deadlineMs, lastActivityMs, timeoutSec, stallSec, maxWatchSec \}\)\) \{/.test(selfSrc) &&
      /const activeRecently = silentMs < computeWatchActiveWindowMs\(stallSec\);/.test(selfSrc) &&
      retiredNeedles.every((n) => !selfSrc.includes(n));
    check(
      "watch_grace_covers_glm_thinking_gap",
      windowOk && coversThinkingGap && deadStillEnds && ceilingOk && guardsOk && smallStallOk && wiredOk,
      `window=${windowOk} covers150/216s=${coversThinkingGap} deadStillEnds=${deadStillEnds} ceiling=${ceilingOk} guards=${guardsOk} smallStall=${smallStallOk} wired=${wiredOk}`
    );
  }

  for (const [k, v] of [["ARD_GLM_PLAN", prevEnv.g], ["ARD_START_PLAN", prevEnv.s], ["ARD_BAILIAN_TOKEN_PLAN", prevEnv.bt], ["ARD_BAILIAN_API", prevEnv.ba], ["ARD_OPENCODE_GO_PLAN", prevEnv.og]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const passed = checks.filter((c) => c.ok).length;
  const ok = passed === checks.length;
  console.log(JSON.stringify({ selfTest: ok ? "PASS" : "FAIL", ok, passed, total: checks.length, checks }, null, 2));
  if (!ok) process.exit(2);
}

export function resolveHmcodePermissionScope(_mode = "yolo") {
  // V4 createSession schema strictly validates z.literal("session"); passing "fullAccess" causes ACK_REJECTED on every create!
  return "session";
}

export function resolveApprovalFallbackOrder(requestedScope = "fullAccess", sessionMode = "yolo") {
  const isPlan = String(sessionMode || "").trim().toLowerCase() === "plan";
  if (isPlan || requestedScope === "session") return ["session", "once"];
  if (requestedScope === "once") return ["once"];
  return ["fullAccess", "session", "once"];
}

function printHelp() {
  console.log(`hmcode_ctl.mjs — Pure Local API Controller for /Applications/hmcode.app (0-AX, Lock-Screen Safe)

Usage:
  node hmcode_ctl.mjs <command> [options]

Commands:
  ping                                    Ping ~/.hmcode/.zcode/local-ctl.sock (auto-launches hmcode.app unless --no-auto-launch)
  policy [--at ISO] [--tier core|light] [--tokens N]
                                          Inspect active BJT time window (PEAK_WORKDAY_14_18 vs OFF_PEAK_NORMAL) & exact failover ladder
  providers                               List configured non-secret providers/models in ~/.hmcode/.zcode/v2/provider_config.json
  sync-providers [--apply]                Sync third-party providers (e.g. opencode-responses) from ZCode -> hmcode (0 secrets printed)
  tasks                                   List live tasks inside hmcode.app via local-ctl.sock
  sessions [--limit 15] [--search STR]    List sessions from shared ~/.zcode/cli/db/db.sqlite
  status <sessionId>                      Inspect session metadata, latest messages, and live lifecycle
  snapshot <sessionId> [--full]           Read live V4 ConversationSnapshot (phase, pendingInteractions, queue, workflowRuns)
  create (--prompt TEXT | --prompt-file FILE) [--workspace PATH] [--tier core|light] [--model provider/model] [--mode yolo] [--no-workflow] [--verify-sec 10]
                                          Create session with Dynamic Workflow + automatic BJT peak/off-peak failover (live-streams in hmcode.app!)
  send <sessionId> (--prompt TEXT | --prompt-file FILE) [--tier core|light] [--model provider/model] [--mode yolo] [--delivery startNow|queue|guide] [--verify-sec 10]
                                          Send prompt into live hmcode.app with automatic BJT peak/off-peak failover
  approve <sessionId> [--interaction ID] [--scope session|once|fullAccess]
                                          0-AX approve pending CreateWorkflow / permission card via local-ctl.sock
  answer <sessionId> (--option ID | --text STR | --text-file FILE | --action accept|decline|cancel | --content-json JSON) [--interaction ID]
                                          0-AX answer AskUserQuestion / elicitation card via local-ctl.sock
  resume-dwf <sessionId> --run <dwfrun-...> [--name TITLE]
                                          0-token, 0-AX direct Dynamic Workflow resume via V4 resumeWorkflowRun
  cancel-dwf <sessionId> --run <dwfrun-...>
                                          0-AX cancel running Dynamic Workflow via V4 cancelBackgroundWork
  delete-queue <sessionId> --queue-item <id>
                                          0-AX delete queued message (auto-fetches CAS baseRevision)
  stop <sessionId> | compact <sessionId>  0-AX stop active turn or compact context
  watch <sessionId> [--after-seq N] [--stall-sec 360] [--timeout 5400] [--out FILE] [--no-auto-approve]
                                          Monitor session in SQLite + 0-AX auto-approve CreateWorkflow cards (100% lock-screen safe!)
  self-test | harness-check               Run full offline red-team verification suite
`);
}

// ============================================================================
// Main CLI Dispatch
// ============================================================================

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "self-test" || cmd === "harness-check") {
    runSelfTest();
    return;
  }

  if (cmd === "pool-status") {
    const st = readPoolSchedulerState();
    const nowMs = Date.now();
    const activeCooldowns = Object.fromEntries(
      Object.entries(st.cooldowns || {}).filter(([, v]) => Number(v?.untilMs || 0) > nowMs)
    );
    const startPlan = readLiveStartPlanBalances({ nowMs });
    console.log(JSON.stringify({ ok: true, statePath: POOL_SCHEDULER_STATE_PATH, ...st, activeCooldowns, startPlan }, null, 2));
    return;
  }

  if (cmd === "account-status") {
    const lr = spawnSync("python3", [SWITCH_BIGPLAN_SCRIPT, "list"], { encoding: "utf8", timeout: 10_000 });
    const rawList = String(lr.stdout || "");
    const hmLine = rawList.split("\n").find((l) => /hmcode\s+账号/.test(l)) || "";
    const curMask = (hmLine.match(/账号\s+([^\s（]+)/) || [])[1] || null;
    const profiles = [];
    for (const line of rawList.split("\n")) {
      const m = line.match(/(account\d+):\s+账号\s+([^\s（]+)/);
      if (m) profiles.push({ name: m[1], accountMasked: m[2], currentOnHmcode: Boolean(curMask && m[2] === curMask) });
    }
    const currentProfile = profiles.find((p) => p.currentOnHmcode)?.name || null;
    const standbyProfile = profiles.find((p) => !p.currentOnHmcode)?.name || null;
    const startPlan = readLiveStartPlanBalances();
    console.log(JSON.stringify({ ok: lr.status === 0, currentProfile, currentAccountMasked: curMask, standbyProfile, profiles, startPlan }, null, 2));
    return;
  }

  if (cmd === "switch-account") {
    const lr = spawnSync("python3", [SWITCH_BIGPLAN_SCRIPT, "list"], { encoding: "utf8", timeout: 10_000 });
    const rawList = String(lr.stdout || "");
    const hmLine = rawList.split("\n").find((l) => /hmcode\s+账号/.test(l)) || "";
    const curMask = (hmLine.match(/账号\s+([^\s（]+)/) || [])[1] || null;
    const profiles = [];
    for (const line of rawList.split("\n")) {
      const m = line.match(/(account\d+):\s+账号\s+([^\s（]+)/);
      if (m) profiles.push({ name: m[1], accountMasked: m[2], currentOnHmcode: Boolean(curMask && m[2] === curMask) });
    }
    const reqTarget = String(flags.to || "auto").toLowerCase();
    const target = reqTarget === "auto" ? profiles.find((p) => !p.currentOnHmcode)?.name : reqTarget;
    if (!target || !profiles.some((p) => p.name === target)) {
      die(`Cannot resolve target profile "${reqTarget}". Available: ${profiles.map((p) => p.name).join(", ")}`);
    }
    // Safety guard 1: never kill hmcode.app while active DWFs are running unless --force
    const activeDwfPy = `
import sqlite3, json, sys, time
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
cut = int((time.time() - 900)*1000)
rows = con.execute("SELECT id, parent_session_id FROM dwf_run WHERE status='running' AND time_updated >= ?", (cut,)).fetchall()
print(json.dumps(rows))
`;
    const activeDwfs = fs.existsSync(SHARED_ZCODE_DB) ? runPyJson(activeDwfPy, []) : [];
    if (activeDwfs.length > 0 && !flags.force && !flags["dry-run"]) {
      console.log(JSON.stringify({ ok: false, reason: "ACTIVE_DWFS_RUNNING", activeDwfCount: activeDwfs.length, target, hint: "Wait for active DWFs to finish or pass --force." }, null, 2));
      process.exit(4);
    }
    // Safety guard 2: read-only quota probe on target profile BEFORE restarting hmcode.app
    const probeScript = path.join(HMCODE_OPS_SCRIPTS, "probe-subscription.js");
    const profDir = path.join(ACCOUNT_PROFILES_DIR, target);
    let targetQuota = null;
    if (fs.existsSync(probeScript) && fs.existsSync(profDir)) {
      const pr = spawnSync(process.execPath, [probeScript, "--profile", profDir, "--quota"], { encoding: "utf8", timeout: 15_000 });
      const rawOut = String(pr.stdout || pr.stderr || "");
      let targetExhausted = false;
      try {
        const qObj = JSON.parse(rawOut);
        const limits = Array.isArray(qObj?.quota?.limits) ? qObj.quota.limits : [];
        if (limits.length > 0 && limits.some((l) => Number(l.usedPercent || 0) >= 100 || Number(l.remaining ?? 1) <= 0)) {
          targetExhausted = true;
        }
      } catch {}
      targetQuota = { status: pr.status, targetExhausted, summary: rawOut.slice(0, 400) };
      if (targetExhausted && !flags.force && !flags["dry-run"]) {
        console.log(JSON.stringify({ ok: false, reason: "TARGET_ACCOUNT_ALSO_EXHAUSTED", target, targetQuota }, null, 2));
        process.exit(6);
      }
    }
    if (flags["dry-run"]) {
      console.log(JSON.stringify({ ok: true, dryRun: true, from: profiles.find((p) => p.currentOnHmcode)?.name || null, to: target, activeDwfCount: activeDwfs.length, targetQuota }, null, 2));
      return;
    }
    const swScript = path.join(HMCODE_OPS_SCRIPTS, "switch-on-quit.py");
    const sr = spawnSync("python3", ["-I", swScript, "--profile", target, "--app", "hmcode", "--restart", "--delay", String(flags.delay || 3)], { encoding: "utf8", timeout: 120_000 });
    let switchStatus = null;
    if (sr.status === 0 && !flags["no-wait"]) {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        const stRes = spawnSync("python3", ["-I", swScript, "--status"], { encoding: "utf8", timeout: 8000 });
        const rawSt = String(stRes.stdout || "");
        try {
          const m = rawSt.match(/\{[\s\S]*\}/);
          if (m) switchStatus = JSON.parse(m[0]);
        } catch {}
        const ph = String(switchStatus?.phase || switchStatus?.stage || "").toLowerCase();
        if (ph === "done" || /failed|error|timeout|cancelled/.test(ph)) break;
        if (!switchStatus && /done|完成/.test(rawSt)) break;
      }
    }
    const switchOk = sr.status === 0 && (!switchStatus || String(switchStatus.phase || switchStatus.stage || "done").toLowerCase() === "done");
    // Post-switch E1 entitlement verification per hmcode-ops/SKILL.md §6 (never silently succeed when host 权益 FAILs)
    const verifyScript = path.join(HMCODE_OPS_SCRIPTS, "verify-entitlement.py");
    const launchScript = path.join(HMCODE_OPS_SCRIPTS, "launch-app.sh");
    const runVerifyEntitlement = () => {
      if (!fs.existsSync(verifyScript)) return { ok: true, skipped: true, summary: "" };
      const vr = spawnSync("python3", ["-I", verifyScript, "--app", "hmcode"], { encoding: "utf8", timeout: 45_000 });
      const out = String(vr.stdout || "") + String(vr.stderr || "");
      return { ok: vr.status === 0 && !/FAIL\s+host 权益/.test(out), status: vr.status, summary: out.slice(-800) };
    };
    let entitlementCheck = switchOk ? runVerifyEntitlement() : { ok: false, skipped: true, summary: "" };
    // If host 权益 failed on first boot (e.g. stale project-key-location just recreated a fresh zcode-api-key on BigModel),
    // wait briefly for BigModel propagation and perform ONE clean restart via launch-app.sh hmcode before failing closed.
    let healedRestart = false;
    if (switchOk && !entitlementCheck.ok && !flags["no-wait"] && fs.existsSync(launchScript)) {
      await new Promise((r) => setTimeout(r, 15_000));
      spawnSync("python3", ["-c", `
import os, signal, subprocess, time
def pids():
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,comm="], capture_output=True, text=True).stdout
    rows, ms, hs = [], [], []
    for l in out.splitlines():
        p = l.strip().split(None, 2)
        if len(p) < 3: continue
        pid, ppid, c = int(p[0]), int(p[1]), os.path.basename(p[2].strip())
        rows.append((pid, ppid, c))
        if c == "hmcode": ms.append(pid)
    mset = set(ms)
    for pid, ppid, c in rows:
        if c.startswith("zcode-host") and ppid in mset: hs.append(pid)
    return ms, hs
ms, hs = pids()
for p in ms + hs:
    try: os.kill(p, signal.SIGTERM)
    except ProcessLookupError: pass
t0 = time.time() + 20
while time.time() < t0:
    m2, h2 = pids()
    if not m2 and not h2: break
    time.sleep(1)
m2, h2 = pids()
for p in m2 + h2:
    try: os.kill(p, signal.SIGKILL)
    except ProcessLookupError: pass
`], { timeout: 30_000 });
      const lr2 = spawnSync("bash", [launchScript, "hmcode"], { encoding: "utf8", timeout: 90_000 });
      if (lr2.status === 0) {
        await new Promise((r) => setTimeout(r, 18_000));
        healedRestart = true;
        entitlementCheck = runVerifyEntitlement();
      }
    }
    const finalOk = switchOk && entitlementCheck.ok;
    // Only clear BigModel cooldowns AFTER both switch and entitlement verification succeed (never wipe old exhausted cooldowns on failed switch!)
    if (finalOk) {
      withHmcodeFileLock(POOL_SCHEDULER_STATE_PATH, () => {
        const st = readPoolSchedulerState(POOL_SCHEDULER_STATE_PATH, { skipDbHarvest: true });
        const now = Date.now();
        for (const k of Object.keys(st.cooldowns || {})) {
          if (k.startsWith("account:bigmodel-")) {
            delete st.cooldowns[k];
            st.resumedAt = st.resumedAt && typeof st.resumedAt === "object" ? st.resumedAt : {};
            st.resumedAt[k] = now;
          }
        }
        writePoolSchedulerState(st);
      });
    }
    // Always resume interrupted DWFs whenever hmcode restarted cleanly (even if BigModel entitlement failed, third-party pools still run)
    const resumedDwfs = [];
    const switchStartMs = Date.now() - 4 * 60 * 1000;
    if (switchOk && activeDwfs.length > 0 && flags["resume-active"]) {
      try {
        await ensureHmcodeReady({ autoLaunch: false, waitSec: 30 });
        for (const [runId, psid] of activeDwfs) {
          const meta = querySessionMeta(psid);
          const rr = await callLocalCtl({ action: "resumeWorkflowRun", sessionId: psid, workspacePath: meta.directory || "", workId: runId }, { timeoutMs: 10_000 }).catch((e) => ({ ok: false, error: e.message }));
          resumedDwfs.push({ runId, sessionId: psid, ok: Boolean(rr?.ok), error: rr?.error || null });
        }
      } catch {}
    }
    // Auto-resume sessions cut by the restart (default ON; --no-resume to skip). Window = 25 min before the switch.
    let resumedSessions = null;
    if (switchOk && !flags["no-resume"] && !flags["dry-run"]) {
      try {
        await ensureHmcodeReady({ autoLaunch: false, waitSec: 40 });
        resumedSessions = await resumeInterrupted({ ctl: fileURLToPath(import.meta.url), sinceMs: switchStartMs - 25 * 60 * 1000 });
      } catch (e) { resumedSessions = { error: String(e?.message || e).slice(0, 160) }; }
    }
    console.log(JSON.stringify({ ok: finalOk, ...(!finalOk && switchOk ? { reason: "ENTITLEMENT_VERIFY_FAILED" } : {}), switchedTo: target, healedRestart, entitlementCheck, targetQuota, switchStatus, ...(resumedDwfs.length ? { resumedDwfs } : {}), ...(resumedSessions ? { resumedSessions: { candidates: resumedSessions.candidates, resumed: resumedSessions.resumed, error: resumedSessions.error } } : {}), stdout: String(sr.stdout || "").slice(-600), stderr: String(sr.stderr || "").slice(-400) }, null, 2));
    if (!finalOk) process.exit(sr.status || 7);
    return;
  }

  if (cmd === "guardian") {
    // Zero-LLM-token background guardian (replaces the Antigravity cron that burned model tokens every tick):
    // every N sec: approve stalled permission/CreateWorkflow cards + account-guard --apply (switch+resume+quota re-pin). Single instance via pidfile.
    const gdir = path.join(os.homedir(), ".hmcode", ".zcode");
    const pidFile = path.join(gdir, "hmcode-guardian.pid");
    const logFile = path.join(gdir, "hmcode-guardian.log");
    const alive = () => { try { const p = Number(fs.readFileSync(pidFile, "utf8")); if (p > 0) { process.kill(p, 0); return p; } } catch {} return 0; };
    if (flags.status) { console.log(JSON.stringify({ ok: true, running: alive() || false, log: logFile })); return; }
    if (flags.stop) { const p = alive(); if (p) process.kill(p, "SIGTERM"); console.log(JSON.stringify({ ok: true, stopped: p || false })); return; }
    if (!flags.loop) {
      const p = alive();
      if (p) { console.log(JSON.stringify({ ok: true, running: p, already: true })); return; }
      fs.mkdirSync(gdir, { recursive: true });
      // MUST be a new process group (detached) — a nohup child of the caller's shell is killed when the caller's session ends (2026-12-15 bug).
      const { spawn: spawnDetached } = await import("node:child_process");
      const out = fs.openSync(logFile, "a");
      const child = spawnDetached(process.execPath, [fileURLToPath(import.meta.url), "guardian", "--loop"], { detached: true, stdio: ["ignore", out, out] });
      child.unref();
      console.log(JSON.stringify({ ok: true, started: child.pid })); return;
    }
    if (alive() && alive() !== process.pid) return;
    fs.writeFileSync(pidFile, String(process.pid));
    const fastMs = Math.max(15, Number(process.env.GUARDIAN_SWEEP_SEC || flags.interval || 30)) * 1000;
    const guardEveryMs = Math.max(120, Number(process.env.GUARDIAN_ACCOUNT_SEC || 300)) * 1000;
    const watchdogEveryMs = Math.max(60, Number(process.env["GUARDIAN_WATCHDOG_SEC"] || 120)) * 1000;
    const self = fileURLToPath(import.meta.url);
    const log = (o) => { try { fs.appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n"); } catch {} };
    log({ event: "start", pid: process.pid, sweepSec: fastMs / 1000, guardSec: guardEveryMs / 1000 });
    let lastGuardMs = 0;
    let lastWatchdogMs = 0;
    for (;;) {
      try {
        const load1 = Math.round(os.loadavg()[0]);
        const sw = load1 > 600 ? { scanned: 0, approved: [], needHuman: [], failed: [] } : await sweepPending({ ctl: self, sinceMs: Date.now() - 24 * 3600_000, fastOnly: true });
        let gj = null, wj = null;
        if (Date.now() - lastGuardMs >= guardEveryMs && load1 <= 250) {
          lastGuardMs = Date.now();
          const g = spawnSync(process.execPath, [self, "account-guard", "--apply"], { encoding: "utf8", timeout: 600_000 });
          try { gj = JSON.parse(g.stdout); } catch {}
        }
        // 0-token stuck-task watchdog runs independently of the load1 gate: high load is exactly when tasks stall.
        if (Date.now() - lastWatchdogMs >= watchdogEveryMs) {
          lastWatchdogMs = Date.now();
          const wdScript = path.join(os.homedir(), ".agents/skills/antigravity-remote-dispatch/scripts/dispatch_watchdog.mjs");
          if (fs.existsSync(wdScript)) {
            const w = spawnSync(process.execPath, [wdScript, "--notify"], { encoding: "utf8", timeout: 15_000 });
            try { wj = JSON.parse(w.stdout); } catch {}
          }
        }
        if (sw.approved.length || sw.needHuman.length || sw.failed.length || gj?.applied || gj?.repinned?.resumed || wj?.newlyNotified?.length) {
          log({ event: "tick", load1, scanned: sw.scanned, approved: sw.approved.length, needHuman: sw.needHuman, failed: sw.failed.length, ...(gj ? { guard: gj.decision?.reason, switched: Boolean(gj.applied), repinned: gj.repinned?.resumed || 0 } : {}), ...(wj?.newlyNotified?.length ? { stuckNotified: wj.newlyNotified } : {}) });
        }
      } catch (e) { log({ event: "error", msg: String(e?.message || e).slice(0, 160) }); }
      await new Promise((r) => setTimeout(r, fastMs));
    }
  }

  if (cmd === "resume-interrupted") {
    const sinceMin = Number(flags["since-min"] || 30);
    const ids = flags.ids ? String(flags.ids).split(",").filter(Boolean) : null;
    const r = await resumeInterrupted({ ctl: fileURLToPath(import.meta.url), sinceMs: Date.now() - sinceMin * 60_000, dryRun: Boolean(flags["dry-run"]), ids, max: Number(flags.max || 0), concurrency: Number(flags.concurrency || 3) });
    console.log(JSON.stringify({ ok: true, ...r }, null, 2));
    return;
  }

  if (cmd === "account-guard") {
    // 0-LLM-token proactive guard: switch only when glmPlan != off AND current account has NO live Start Plan AND is quota-exhausted AND standby is not.
    const glmMode = readGlmPlanMode();
    if (glmMode === "off" && !flags.force) {
      console.log(JSON.stringify({ ok: true, glmPlan: "off", decision: { switch: false, reason: "glm_plan_disabled_by_user" }, applied: null }, null, 2));
      return;
    }
    const lr = spawnSync("python3", [SWITCH_BIGPLAN_SCRIPT, "list"], { encoding: "utf8", timeout: 10_000 });
    const rawList = String(lr.stdout || "");
    const curMask = ((rawList.split("\n").find((l) => /hmcode\s+账号/.test(l)) || "").match(/账号\s+([^\s（]+)/) || [])[1] || null;
    const profiles = [];
    for (const line of rawList.split("\n")) {
      const m = line.match(/(account\d+):\s+账号\s+([^\s（]+)/);
      if (m) profiles.push({ name: m[1], currentOnHmcode: Boolean(curMask && m[2] === curMask) });
    }
    const cur = profiles.find((p) => p.currentOnHmcode)?.name || null;
    const standby = profiles.find((p) => !p.currentOnHmcode)?.name || null;
    const probe = (name) => {
      if (!name) return null;
      const pr = spawnSync(process.execPath, [path.join(HMCODE_OPS_SCRIPTS, "probe-subscription.js"), "--profile", path.join(ACCOUNT_PROFILES_DIR, name), "--quota"], { encoding: "utf8", timeout: 20_000 });
      return quotaExhaustedFromProbe(pr.stdout);
    };
    const sp = readStartPlanMode() === "on" ? readLiveStartPlanBalances() : { found: false, active: false, models: [] };
    const curEx = sp.models.length > 0 ? false : probe(cur);
    let clearedStaleCooldowns = [];
    if (curEx === false) {
      withHmcodeFileLock(POOL_SCHEDULER_STATE_PATH, () => {
        const schedSt = readPoolSchedulerState(POOL_SCHEDULER_STATE_PATH, { skipDbHarvest: true });
        clearedStaleCooldowns = clearBigModelIndividualCooldowns(schedSt, Date.now());
        if (clearedStaleCooldowns.length > 0) writePoolSchedulerState(schedSt, POOL_SCHEDULER_STATE_PATH);
      });
    }
    const stbEx = curEx ? probe(standby) : null;
    const dstPath = path.join(os.homedir(), ".hmcode", ".zcode", "hmcode-account-guard.json");
    let lastSwitchMs = 0;
    try { lastSwitchMs = Number(JSON.parse(fs.readFileSync(dstPath, "utf8")).lastSwitchMs || 0); } catch {}
    const d = decideAccountGuard({ startPlanCount: sp.models.length, currentExhausted: curEx === true, standbyExhausted: stbEx, standbyName: standby, lastSwitchMs });
    let applied = null;
    if (d.switch && flags.apply) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      const sw = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "switch-account", "--to", d.to, "--delay", "2", "--resume-active"], { encoding: "utf8", timeout: 400_000 });
      if (sw.status === 0) fs.writeFileSync(dstPath, JSON.stringify({ lastSwitchMs: Date.now(), from: cur, to: d.to }));
      applied = { status: sw.status, out: String(sw.stdout || "").slice(-300) };
    }
    // Re-pin sessions stalled on a quota error when switch did not succeed (`send` re-selects via live ladder).
    let repinned = null;
    if (flags.apply && (!applied || applied.status !== 0)) {
      repinned = await resumeInterrupted({ ctl: fileURLToPath(import.meta.url), sinceMs: Date.now() - 20 * 60_000, quotaOnly: true, max: 4, dedupMs: 5 * 60_000 }).catch(() => null);
    }
    console.log(JSON.stringify({ ok: true, current: cur, standby, startPlanModels: sp.models.length, currentExhausted: curEx, standbyExhausted: stbEx, clearedStaleCooldowns, decision: d, applied, ...(repinned ? { repinned: { candidates: repinned.candidates, resumed: repinned.resumed } } : {}) }, null, 2));
    return;
  }

  if (cmd === "sync-preflight") {
    const pfScript = path.join(os.homedir(), ".zcode/workflows/trading-smart-address-zas-preflight.py");
    const r = spawnSync("python3", [pfScript, ""], { encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0 || !r.stdout.trim()) {
      die(`Preflight failed (rc=${r.status}): ${(r.stderr || "").slice(0, 300)}`);
    }
    const pf = JSON.parse(r.stdout.trim().split("\n").pop());
    const defaultPauseMs = 30 * 60 * 1000;
    const nowMs = Date.now();
    const ocResetMs = pf.opencodeUsableAt ? Date.parse(pf.opencodeUsableAt) : NaN;
    // Read-modify-write MUST hold the scheduler lock: unlocked it races the guardian / account-guard / dispatch writes and can drop a
    // just-recorded auth cooldown or resurrect a deleted key (M15 red team). The slow preflight probe already ran above - lock stays short.
    let st;
    withHmcodeFileLock(POOL_SCHEDULER_STATE_PATH, () => {
      st = readPoolSchedulerState();
      const setOrClear = (key, healthy, reason, untilMs = nowMs + defaultPauseMs) => {
        if (healthy) {
          delete st.cooldowns[key];
        } else {
          st.cooldowns[key] = { untilMs, reason: String(reason || "unhealthy_per_preflight").slice(0, 160), pausedType: "preflight_unhealthy" };
        }
      };
      setOrClear(
        `${PROVIDER_IDS.OPENCODE}/deepseek-v4.1-flash`,
        Boolean(pf.opencodeHealthy),
        pf.opencodeError || pf.opencodeReason,
        !Number.isNaN(ocResetMs) && ocResetMs > nowMs ? ocResetMs : nowMs + defaultPauseMs
      );
      setOrClear(`${PROVIDER_IDS.OPENCODE_RESPONSES}/subq-savant-1.4-free`, Boolean(pf.opencodeSubqHealthy), pf.opencodeSubqError || pf.opencodeSubqAction);
      setOrClear(`${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3-ultra-550b-a55b:free`, Boolean(pf.openrouterKey1Healthy), pf.openrouterKey1Error || "remaining=0");
      setOrClear(`${PROVIDER_IDS.OPENROUTER_2}/nvidia/nemotron-3-ultra-550b-a55b:free`, Boolean(pf.openrouterKey2Healthy), pf.openrouterKey2Error || "remaining=0");
      writePoolSchedulerState(st);
    });
    const cfg = readConfiguredHmcodeProviders();
    const pol = buildTimeAwareLadder({ configuredProviders: cfg, schedulerState: st, nowMs });
    console.log(
      JSON.stringify(
        {
          ok: true,
          checkedAt: pf.checkedAt,
          activeFreePools: pol.ladder.filter((x) => x.tier === "free").map((x) => `${x.providerId}/${x.modelId}`),
          pausedPools: pol.pausedPools.map((x) => ({ model: `${x.providerId}/${x.modelId}`, reason: x.pauseReason })),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "pool-resume") {
    const target = pos[1] || "all";
    // Unlocked read-modify-write here could silently drop a concurrent cooldown / counter write (M15 red team) - take the scheduler lock.
    const st = withHmcodeFileLock(POOL_SCHEDULER_STATE_PATH, () => {
      const s = readPoolSchedulerState();
      if (target === "all") {
        s.cooldowns = {};
      } else {
        for (const k of Object.keys(s.cooldowns || {})) {
          if (k.includes(target)) delete s.cooldowns[k];
        }
      }
      writePoolSchedulerState(s);
      return s;
    });
    console.log(JSON.stringify({ ok: true, resumed: target, remainingCooldowns: st.cooldowns }, null, 2));
    return;
  }

  if (cmd === "policy") {
    const cfg = readConfiguredHmcodeProviders();
    const res = buildTimeAwareLadder({
      dateInput: flags.at ? String(flags.at) : undefined,
      tier: String(flags.tier || "core"),
      latestInputTokens: Number(flags.tokens || 0),
      includeBailian: Boolean(flags["include-bailian"]),
      includeStartPlan: !flags["no-start-plan"],
      configuredProviders: cfg,
    });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "providers") {
    const cfg = readConfiguredHmcodeProviders();
    const list = [];
    for (const pid of cfg.providerIds) {
      list.push({ providerId: pid, models: cfg.modelsByProvider.get(pid) || [] });
    }
    console.log(JSON.stringify({ ok: true, configPath: HMCODE_PROVIDER_CONFIG, count: list.length, providers: list }, null, 2));
    return;
  }

  if (cmd === "sync-providers") {
    const args = flags.apply ? [SYNC_PROVIDERS_SCRIPT, "--apply"] : [SYNC_PROVIDERS_SCRIPT];
    const r = spawnSync("python3", args, { encoding: "utf8", timeout: 30_000 });
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    process.exit(r.status ?? 1);
  }

  if (cmd === "sessions") {
    const list = queryRecentSessions(Number(flags.limit || 15), String(flags.search || ""));
    console.log(JSON.stringify({ ok: true, count: list.length, sessions: list }, null, 2));
    return;
  }

  const autoLaunch = !flags["no-auto-launch"];

  if (cmd === "ping") {
    const p = await ensureHmcodeReady({ autoLaunch });
    console.log(JSON.stringify(p, null, 2));
    return;
  }

  if (cmd === "tasks") {
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({ action: "listTasks" });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "status") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die("Usage: hmcode_ctl.mjs status <sessionId>");
    const meta = querySessionMeta(sid);
    let lifecycle = null;
    try {
      await ensureHmcodeReady({ autoLaunch: false });
      lifecycle = await callLocalCtl({ action: "lifecycle", sessionId: sid, workspacePath: meta.directory || undefined }, { timeoutMs: 5000 });
    } catch {}
    const recent = meta.found ? queryMessagesAfterSeq(sid, Math.max(0, meta.latestSeq - 5)) : [];
    console.log(JSON.stringify({ ok: meta.found, meta, lifecycle, recentMessages: recent }, null, 2));
    return;
  }

  if (cmd === "snapshot") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die("Usage: hmcode_ctl.mjs snapshot <sessionId> [--full]");
    const meta = querySessionMeta(sid);
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({
      action: "getSnapshot",
      sessionId: sid,
      workspacePath: String(flags.workspace || meta.directory || ""),
      full: Boolean(flags.full),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "create") {
    let text = flags.prompt ? String(flags.prompt) : "";
    if (flags["prompt-file"]) text = fs.readFileSync(String(flags["prompt-file"]), "utf8");
    if (!text.trim()) die("Usage: hmcode_ctl.mjs create (--prompt TEXT | --prompt-file FILE) [--workspace PATH] [--tier core|light] [--model provider/model] [--no-workflow]");

    const useWorkflow = !flags["no-workflow"];
    if (useWorkflow && !/^\s*\/workflow\b/i.test(text)) {
      text = `/workflow ${text}`;
    }

    const cfg = readConfiguredHmcodeProviders();
    const reservedSt = flags.model ? null : reserveNextHmcodeState();
    const { timeInfo, ladder } = buildTimeAwareLadder({
      dateInput: flags.at ? String(flags.at) : undefined,
      tier: String(flags.tier || "core"),
      latestInputTokens: 0,
      explicitModel: flags.model ? String(flags.model) : null,
      includeBailian: Boolean(flags["include-bailian"]),
      includeStartPlan: !flags["no-start-plan"],
      configuredProviders: cfg,
      allowPeakGeminiFallback: Boolean(flags["allow-peak-gemini-fallback"]),
      ...(reservedSt ? { schedulerState: reservedSt } : {}),
    });

    await ensureHmcodeReady({ autoLaunch });
    const workspacePath = String(
      flags.workspace || path.join(HMCODE_DATA_ROOT, "workspace", `draft-api-${crypto.randomUUID().slice(0, 8)}`)
    );
    fs.mkdirSync(workspacePath, { recursive: true });
    const verifySec = Math.max(4, Number(flags["verify-sec"] || 10));
    const mode = String(flags.mode || "yolo");
    if (flags["readonly-fence"] && !/\[READONLY_HARD_FENCE\]/.test(text)) {
      text = `[READONLY_HARD_FENCE] 严格只读排查模式：严禁修改/新建/删除任何文件，严禁执行写盘/git commit/实盘/启停进程命令，仅允许只读查询与分析。\n\n${text}`;
    }

    // P1-4 dedup guard: prevent 5-6s twin/quad duplicate session storm on identical (workspace + prompt)
    const recentCreatePath = path.join(HMCODE_DATA_ROOT, "hmcode-recent-creates.json");
    const dedupKey = crypto.createHash("sha256").update(`${workspacePath}\n${text}`).digest("hex").slice(0, 24);
    if (!flags["no-dedup"] && flags.workspace) {
      try {
        const rec = fs.existsSync(recentCreatePath) ? JSON.parse(fs.readFileSync(recentCreatePath, "utf8")) : {};
        const hit = rec[dedupKey];
        if (hit && Date.now() - Number(hit.ts || 0) < 15_000 && hit.sessionId && querySessionMeta(hit.sessionId)?.found) {
          console.log(JSON.stringify({ ok: true, deduplicated: true, transport: "hmcode-local-ctl-sock", sessionId: hit.sessionId, workspacePath, timeInfo, selected: hit.selected || null }, null, 2));
          return;
        }
      } catch {}
    }

    const attempts = [];
    let sessionId = null;
    let cursorSeq = -1;

    for (const cand of ladder) {
      const modelSelection = {
        providerId: cand.providerId,
        modelId: cand.modelId,
        ...(cand.options ? { options: cand.options } : {}),
      };
      const minCreatedMs = Date.now() - 3000;
      let res;
      if (!sessionId) {
        res = await callLocalCtl({
          action: "createSession",
          workspacePath,
          text,
          mode,
          modelSelection,
          permissionScope: resolveHmcodePermissionScope(mode),
          dynamicWorkflowEnabled: useWorkflow,
          dynamicWorkflowMode: useWorkflow ? "alwaysOn" : undefined,
        });
      } else {
        res = await callLocalCtl({
          action: "sendText",
          workspacePath,
          sessionId,
          text,
          mode,
          requestedDelivery: "startNow",
          modelSelection,
        });
      }

      if (!res?.ok) {
        attempts.push({ ...cand, outcome: "ACK_REJECTED", ack: res?.ack, error: res?.error || res?.ack?.reasonCode || "" });
        continue;
      }

      if (!sessionId) {
        sessionId = res?.ack?.result?.sessionId || res?.ack?.sessionId || null;
        if (!sessionId) {
          for (let i = 0; i < 24; i++) {
            await new Promise((r) => setTimeout(r, 500));
            const found = findNewestSessionInWorkspace(workspacePath, minCreatedMs);
            if (found.found) {
              sessionId = found.id;
              break;
            }
          }
        }
        // P0-3 fix: createSession in localControlSocket.ts only puts mode in firstInput, leaving db.sqlite session.permission as "build"!
        // Persist mode="yolo" into session.permission immediately via switchCollaborationMode so multi-turn/restarts never revert to build!
        if (sessionId && mode === "yolo") {
          await callLocalCtl({ action: "switchCollaborationMode", sessionId, workspacePath, mode: "yolo" }, { timeoutMs: 5000 }).catch(() => {});
        }
        if (sessionId && flags.workspace) {
          try {
            withHmcodeFileLock(recentCreatePath, () => {
              const rec = fs.existsSync(recentCreatePath) ? JSON.parse(fs.readFileSync(recentCreatePath, "utf8")) : {};
              const nowT = Date.now();
              for (const k of Object.keys(rec)) { if (nowT - Number(rec[k]?.ts || 0) > 60_000) delete rec[k]; }
              rec[dedupKey] = { sessionId, ts: nowT, selected: cand };
              fs.writeFileSync(recentCreatePath, JSON.stringify(rec), "utf8");
            });
          } catch {}
        }
      }

      if (!sessionId) {
        attempts.push({ ...cand, outcome: "CREATED_NO_SESSION_ID", ack: res.ack });
        console.log(JSON.stringify({ ok: false, reason: "SESSION_ID_UNCONFIRMED", timeInfo, workspacePath, attempts }, null, 2));
        process.exit(1);
      }

      const { verdict, msgs } = await waitAndVerifyTurn(sessionId, cursorSeq, verifySec);
      if (msgs.length > 0) cursorSeq = Math.max(cursorSeq, ...msgs.map((m) => Number(m.seq || 0)));
      attempts.push({ ...cand, outcome: verdict.status, error: verdict.error });

      if (verdict.status === "ACCEPTED" || verdict.status === "USER_ONLY_PENDING") {
        if (!flags.model) recordPoolOutcome(cand, { ok: true, cursorAlreadyReserved: true });
        console.log(
          JSON.stringify(
            {
              ok: true,
              transport: "hmcode-local-ctl-sock",
              sessionId,
              workspacePath,
              timeInfo,
              selected: cand,
              attempts,
              verifiedDbMessages: msgs,
            },
            null,
            2
          )
        );
        return;
      }
      if (shouldRecordPoolFailure(flags.model, verdict)) recordPoolOutcome(cand, { ok: false, error: verdict.error });
      if (!verdict.retryable) {
        console.log(
          JSON.stringify(
            { ok: false, reason: verdict.status, sessionId, workspacePath, timeInfo, attempts, verifiedDbMessages: msgs },
            null,
            2
          )
        );
        process.exit(12);
      }
    }

    console.log(JSON.stringify({ ok: false, reason: "ALL_LADDER_CANDIDATES_FAILED", sessionId, workspacePath, timeInfo, attempts }, null, 2));
    process.exit(6);
  }

  if (cmd === "send") {
    const sid = pos[1] || String(flags.session || "");
    let text = flags.prompt ? String(flags.prompt) : "";
    if (flags["prompt-file"]) text = fs.readFileSync(String(flags["prompt-file"]), "utf8");
    if (!sid || !text.trim()) {
      die("Usage: hmcode_ctl.mjs send <sessionId> (--prompt TEXT | --prompt-file FILE) [--tier core|light] [--model provider/model] [--workflow]");
    }
    if (flags.workflow && !/^\s*\/workflow\b/i.test(text)) {
      text = `/workflow ${text}`;
    }
    const meta = querySessionMeta(sid);
    if (!meta.found) die(`Session not found in shared SQLite: ${sid}`);
    const workspacePath = String(flags.workspace || meta.directory);

    const cfg = readConfiguredHmcodeProviders();
    const reservedSt = flags.model ? null : reserveNextHmcodeState();
    const { timeInfo, ladder } = buildTimeAwareLadder({
      dateInput: flags.at ? String(flags.at) : undefined,
      tier: String(flags.tier || "core"),
      latestInputTokens: meta.latestInputTokens,
      explicitModel: flags.model ? String(flags.model) : null,
      includeBailian: Boolean(flags["include-bailian"]),
      includeStartPlan: !flags["no-start-plan"],
      configuredProviders: cfg,
      allowPeakGeminiFallback: Boolean(flags["allow-peak-gemini-fallback"]),
      ...(reservedSt ? { schedulerState: reservedSt } : {}),
    });

    await ensureHmcodeReady({ autoLaunch });

    // Pre-send queue & pending-interaction guard via live snapshot
    if (!flags["allow-queue"]) {
      try {
        const snap = await callLocalCtl({ action: "getSnapshot", sessionId: sid, workspacePath }, { timeoutMs: 8000 });
        if (snap?.ok && Array.isArray(snap.pendingInteractions) && snap.pendingInteractions.length > 0) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                reason: "SESSION_HAS_PENDING_INTERACTION",
                sessionId: sid,
                pendingInteractions: snap.pendingInteractions,
                hint: "Resolve pending approval/question first via `approve` or `answer`, or pass --allow-queue.",
              },
              null,
              2
            )
          );
          process.exit(4);
        }
        if (snap?.ok && snap.queueCount > 0) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                reason: "SESSION_ALREADY_HAS_QUEUED_INPUT",
                sessionId: sid,
                queueCount: snap.queueCount,
                queueItems: snap.queueItems,
                hint: "Session already has queued inputs; wait or delete-queue, or pass --allow-queue.",
              },
              null,
              2
            )
          );
          process.exit(4);
        }
      } catch {}
    }

    const verifySec = Math.max(4, Number(flags["verify-sec"] || 10));
    const mode = String(flags.mode || "yolo");
    if (flags["readonly-fence"] && !/\[READONLY_HARD_FENCE\]/.test(text)) {
      text = `[READONLY_HARD_FENCE] 严格只读排查模式：严禁修改/新建/删除任何文件，严禁执行写盘/git commit/实盘/启停进程命令，仅允许只读查询与分析。\n\n${text}`;
    }
    if (mode === "yolo") {
      await callLocalCtl({ action: "switchCollaborationMode", sessionId: sid, workspacePath, mode: "yolo" }, { timeoutMs: 5000 }).catch(() => {});
    }
    const requestedDelivery = String(flags.delivery || "startNow");
    let cursorSeq = meta.latestSeq;
    let skipNon1M = false;
    const attempts = [];

    for (const cand of ladder) {
      if (skipNon1M && cand.modelId === "GLM-5.4") {
        attempts.push({ ...cand, skipped: true, reason: "skipped_500k_after_overflow" });
        continue;
      }
      const modelSelection = {
        providerId: cand.providerId,
        modelId: cand.modelId,
        ...(cand.options ? { options: cand.options } : {}),
      };
      const res = await callLocalCtl({
        action: "sendText",
        workspacePath,
        sessionId: sid,
        text,
        mode,
        requestedDelivery,
        modelSelection,
      });
      if (!res?.ok) {
        attempts.push({ ...cand, outcome: "ACK_REJECTED", ack: res?.ack, error: res?.error || res?.ack?.reasonCode || "" });
        continue;
      }

      const { verdict, msgs } = await waitAndVerifyTurn(sid, cursorSeq, verifySec);
      if (msgs.length > 0) cursorSeq = Math.max(cursorSeq, ...msgs.map((m) => Number(m.seq || 0)));
      attempts.push({ ...cand, outcome: verdict.status, error: verdict.error });

      if (verdict.status === "ACCEPTED" || verdict.status === "USER_ONLY_PENDING") {
        if (!flags.model) recordPoolOutcome(cand, { ok: true, cursorAlreadyReserved: true });
        console.log(
          JSON.stringify(
            {
              ok: true,
              transport: "hmcode-local-ctl-sock",
              sessionId: sid,
              workspacePath,
              timeInfo,
              selected: cand,
              attempts,
              verifiedDbMessages: msgs,
            },
            null,
            2
          )
        );
        return;
      }
      if (shouldRecordPoolFailure(flags.model, verdict)) recordPoolOutcome(cand, { ok: false, error: verdict.error });
      if (verdict.jumpTo1M) skipNon1M = true;
      if (!verdict.retryable) {
        console.log(
          JSON.stringify({ ok: false, reason: verdict.status, sessionId: sid, timeInfo, attempts, verifiedDbMessages: msgs }, null, 2)
        );
        process.exit(12);
      }
    }

    console.log(JSON.stringify({ ok: false, reason: "ALL_LADDER_CANDIDATES_FAILED", sessionId: sid, timeInfo, attempts }, null, 2));
    process.exit(6);
  }

  if (cmd === "approve") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die("Usage: hmcode_ctl.mjs approve <sessionId> [--interaction ID] [--scope session|once|fullAccess]");
    const meta = querySessionMeta(sid);
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({
      action: "approvePending",
      sessionId: sid,
      workspacePath: String(flags.workspace || meta.directory || ""),
      interactionId: flags.interaction ? String(flags.interaction) : undefined,
      scope: String(flags.scope || "session"),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "answer") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die("Usage: hmcode_ctl.mjs answer <sessionId> (--option ID | --text STR | --text-file FILE | --action accept|decline|cancel | --content-json JSON) [--interaction ID]");
    const meta = querySessionMeta(sid);
    const workspacePath = String(flags.workspace || meta.directory || "");
    await ensureHmcodeReady({ autoLaunch });

    let interactionId = flags.interaction ? String(flags.interaction) : "";
    if (!interactionId) {
      const snap = await callLocalCtl({ action: "getSnapshot", sessionId: sid, workspacePath });
      const target = (snap?.pendingInteractions || []).find((p) => p.kind !== "permission") || snap?.pendingInteractions?.[0];
      if (!target) {
        console.log(JSON.stringify({ ok: false, found: false, reason: "NO_PENDING_INTERACTION", sessionId: sid }, null, 2));
        process.exit(1);
      }
      interactionId = target.interactionId;
    }

    const answer = {};
    if (flags.option) answer.optionId = String(flags.option);
    if (flags.text) answer.freeText = String(flags.text);
    if (flags["text-file"]) answer.freeText = fs.readFileSync(String(flags["text-file"]), "utf8");
    if (flags.action) answer.action = String(flags.action);
    if (flags["content-json"]) answer.content = JSON.parse(String(flags["content-json"]));
    if (Object.keys(answer).length === 0) die("Provide at least one of --option, --text, --text-file, --action, --content-json");

    const res = await callLocalCtl({ action: "resolveInteraction", sessionId: sid, workspacePath, interactionId, answer });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "resume-dwf" || cmd === "cancel-dwf") {
    const sid = pos[1] || String(flags.session || "");
    const workId = String(flags.run || flags["work-id"] || pos[2] || "");
    if (!sid || !workId) die(`Usage: hmcode_ctl.mjs ${cmd} <sessionId> --run <dwfrun-...>`);
    const meta = querySessionMeta(sid);
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({
      action: cmd === "resume-dwf" ? "resumeWorkflowRun" : "cancelBackgroundWork",
      sessionId: sid,
      workspacePath: String(flags.workspace || meta.directory || ""),
      workId,
      ...(flags.name ? { name: String(flags.name) } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "delete-queue") {
    const sid = pos[1] || String(flags.session || "");
    const queueItemId = String(flags["queue-item"] || pos[2] || "");
    if (!sid || !queueItemId) die("Usage: hmcode_ctl.mjs delete-queue <sessionId> --queue-item <id>");
    const meta = querySessionMeta(sid);
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({
      action: "deleteQueueItem",
      sessionId: sid,
      workspacePath: String(flags.workspace || meta.directory || ""),
      queueItemId,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "stop" || cmd === "compact") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die(`Usage: hmcode_ctl.mjs ${cmd} <sessionId>`);
    const meta = querySessionMeta(sid);
    await ensureHmcodeReady({ autoLaunch });
    const res = await callLocalCtl({
      action: cmd,
      sessionId: sid,
      workspacePath: String(flags.workspace || meta.directory || ""),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "watch") {
    const sid = pos[1] || String(flags.session || "");
    if (!sid) die("Usage: hmcode_ctl.mjs watch <sessionId> [--after-seq N] [--stall-sec 360] [--timeout 5400] [--out FILE] [--no-auto-approve]");
    const meta0 = querySessionMeta(sid);
    if (!meta0.found) die(`Session not found: ${sid}`);
    const workspacePath = String(flags.workspace || meta0.directory);
    const afterSeqInfo = normalizeWatchAfterSeq(flags["after-seq"], meta0.latestSeq);
    let afterSeq = afterSeqInfo.afterSeq;
    if (afterSeqInfo.clamped) {
      process.stderr.write(
        `watch: --after-seq ${afterSeqInfo.requested} exceeds session latestSeq ${afterSeqInfo.clampedTo}; clamping to ${afterSeqInfo.clampedTo}\n`
      );
    }
    const afterSeqClampedField = afterSeqInfo.clamped
      ? { afterSeqClamped: { requested: afterSeqInfo.requested, clampedTo: afterSeqInfo.clampedTo } }
      : {};
    const stallSec = flags["stall-sec"] !== undefined ? Number(flags["stall-sec"]) : 360;
    const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 5400;
    if (!Number.isFinite(stallSec) || stallSec <= 0) die(`Invalid --stall-sec "${flags["stall-sec"]}" (must be > 0)`);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) die(`Invalid --timeout "${flags.timeout}" (must be > 0)`);
    const autoApprove = !flags["no-auto-approve"];
    const approveScope = String(flags["approve-scope"] || "fullAccess");
    const outFile = flags.out ? String(flags.out) : "";

    const startMs = Date.now();
    let deadlineMs = startMs + timeoutSec * 1000;
    const maxWatchSec = Math.max(1800, timeoutSec * 3);
    let graceCount = 0;
    let lastActivityMs = Date.now();
    let prevDwfWatermark = null;
    let lastSeq = afterSeq;
    const approvedIds = new Set();
    const autoFailover = !flags["no-auto-failover"];
    const maxAutoFailovers = Math.max(0, Number(flags["max-failovers"] ?? 5));
    const autoFailovers = [];
    const failedModelKeys = new Set();

    while (Date.now() < deadlineMs) {
      await new Promise((r) => setTimeout(r, 3000));
      let snap = null;
      try {
        snap = await callLocalCtl({ action: "getSnapshot", sessionId: sid, workspacePath }, { timeoutMs: 8000 });
      } catch {}

      if (snap?.ok && Array.isArray(snap.pendingInteractions) && snap.pendingInteractions.length > 0) {
        for (const inter of snap.pendingInteractions) {
          const isPerm = inter.kind === "permission";
          const sessionMode = snap?.mode || snap?.sessionMode || "";
          if (isPerm && autoApprove && !approvedIds.has(inter.interactionId)) {
            approvedIds.add(inter.interactionId);
            const scopeOrder = resolveApprovalFallbackOrder(approveScope, sessionMode);
            for (const sc of scopeOrder) {
              try {
                const ar = await callLocalCtl({
                  action: "approvePending",
                  sessionId: sid,
                  workspacePath,
                  interactionId: inter.interactionId,
                  scope: sc,
                });
                if (ar?.ok && ar?.ack?.status !== "failed") {
                  lastActivityMs = Date.now();
                  break;
                }
              } catch {}
            }
          } else if (shouldAutoAcceptExitPlanMode(inter, autoApprove, sessionMode) && !approvedIds.has(inter.interactionId)) {
            approvedIds.add(inter.interactionId);
            try {
              await callLocalCtl({
                action: "resolveInteraction",
                sessionId: sid,
                workspacePath,
                interactionId: inter.interactionId,
                answer: { action: "accept" },
              });
              lastActivityMs = Date.now();
            } catch {}
          } else if (!isPerm || !autoApprove) {
            console.log(
              JSON.stringify(
                {
                  ok: false,
                  reason: isPerm ? "approval_pending" : "question_pending",
                  transport: "hmcode-local-ctl-sock",
                  sessionId: sid,
                  interaction: inter,
                },
                null,
                2
              )
            );
            return;
          }
        }
      }

      let msgs = [];
      try {
        msgs = queryMessagesAfterSeq(sid, lastSeq);
      } catch {}
      if (msgs.length > 0) {
        lastSeq = Math.max(lastSeq, ...msgs.map((m) => Number(m.seq || 0)));
        lastActivityMs = Date.now();
      }

      const wfRuns = Array.isArray(snap?.workflowRuns)
        ? snap.workflowRuns
        : Array.isArray(snap?.workflowRuns?.runs)
          ? snap.workflowRuns.runs
          : [];
      const runningDwfs = wfRuns.filter((r) => r.status === "running");
      let dwfWm = null;
      try {
        dwfWm = queryRunningDwfWatermark(sid);
      } catch {}
      const snapDwfSig = runningDwfs
        .map((r) => {
          const id = String(r.runId || r.id || "");
          const upd = Number(r.updatedAt || r.timeUpdated || r.lastUpdatedAt || 0);
          const tok = Number(r.spentTokens || r.tokens || 0);
          const evc = Number(r.eventsCount || r.eventCount || 0);
          return `${id}:${upd}:${tok}:${evc}`;
        })
        .sort()
        .join("|");
      const currDwfWatermark = `${dwfWm?.watermark || ""}#${snapDwfSig}`;
      const dwfLatestUpdatedMs = Math.max(
        Number(dwfWm?.latestUpdatedMs || 0),
        Number(dwfWm?.latestEventMs || 0)
      );
      const activity = evaluateWatchActivity({
        nowMs: Date.now(),
        lastActivityMs,
        prevDwfWatermark,
        currDwfWatermark,
        hasNewMsgs: msgs.length > 0,
        hasRunningDwfs: runningDwfs.length > 0,
        dwfLatestUpdatedMs,
      });
      lastActivityMs = activity.lastActivityMs;
      prevDwfWatermark = currDwfWatermark;

      const isTerminalPhase = ["idle", "completedSuccess", "completedError", "completed", "error"].includes(String(snap?.phase || ""));
      let curMeta = null;
      if (snap?.ok && isTerminalPhase && runningDwfs.length === 0) {
        try { curMeta = querySessionMeta(sid); } catch {}
      }
      const earlyDbError = Boolean(curMeta && curMeta.lastOutcome === "error");
      const completedBeforeWatch = Boolean(snap?.ok && isTerminalPhase && runningDwfs.length === 0 && lastSeq === afterSeq && lastSeq > 0 && (afterSeqInfo.clamped || Date.now() - startMs >= 6000));
      if (snap?.ok && isTerminalPhase && runningDwfs.length === 0 && (lastSeq > afterSeq || completedBeforeWatch || earlyDbError)) {
        const finalPy = `
import sqlite3, json, sys
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
row = con.execute("SELECT id, json_extract(data,'$.error') FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' ORDER BY sequence DESC LIMIT 1", (sys.argv[2],)).fetchone()
mrow = con.execute("SELECT coalesce(json_extract(data,'$.model.providerID'), json_extract(data,'$.providerID')), coalesce(json_extract(data,'$.model.modelID'), json_extract(data,'$.modelID')) FROM message WHERE session_id=? AND coalesce(json_extract(data,'$.model.providerID'), json_extract(data,'$.providerID')) IS NOT NULL ORDER BY sequence DESC LIMIT 1", (sys.argv[2],)).fetchone()
txt = ""
err = None
if row:
    err = row[1]
    for (raw,) in con.execute("SELECT data FROM part WHERE message_id=? ORDER BY time_created ASC", (row[0],)):
        d = json.loads(raw)
        if d.get("type") == "text": txt += d.get("text", "")
print(json.dumps({"text": txt, "error": err, "providerId": mrow[0] if mrow else None, "modelId": mrow[1] if mrow else None}))
`;
        const finalObj = runPyJson(finalPy, [sid]);
        const errStr = finalObj.error ? String(finalObj.error) : "";
        const isErrPhase = ["error", "completedError"].includes(String(snap?.phase || "")) || earlyDbError || Boolean(errStr);

        // Mid-run same-session auto-failover when Start Plan / quota / concurrency error stops a turn!
        if (isErrPhase && autoFailover && autoFailovers.length < maxAutoFailovers && QUOTA_OR_TRANSIENT_ERROR_RE.test(errStr)) {
          if (finalObj.providerId && finalObj.modelId) {
            failedModelKeys.add(`${finalObj.providerId}/${finalObj.modelId}`);
            recordPoolOutcome({ providerId: finalObj.providerId, modelId: finalObj.modelId }, { ok: false, error: errStr });
          }
          const cfg = readConfiguredHmcodeProviders();
          const { ladder } = buildTimeAwareLadder({
            tier: String(flags.tier || "core"),
            latestInputTokens: Number(curMeta?.latestInputTokens || 0),
            configuredProviders: cfg,
          });
          const nextCand = ladder.find((c) => !failedModelKeys.has(`${c.providerId}/${c.modelId}`));
          if (nextCand) {
            const nextSel = {
              providerId: nextCand.providerId,
              modelId: nextCand.modelId,
              ...(nextCand.options ? { options: nextCand.options } : {}),
            };
            const sendRes = await callLocalCtl({
              action: "sendText",
              workspacePath,
              sessionId: sid,
              text: "上一步因当前模型额度/并发限制中断，已自动切换至下一可用模型，请直接从中断处继续完成剩余任务。",
              mode: snap?.mode === "plan" ? "plan" : "yolo",
              requestedDelivery: "startNow",
              modelSelection: nextSel,
            }).catch(() => null);
            if (sendRes?.ok) {
              autoFailovers.push({
                from: `${finalObj.providerId}/${finalObj.modelId}`,
                to: `${nextCand.providerId}/${nextCand.modelId}`,
                reason: errStr.slice(0, 160),
              });
              process.stderr.write(`watch: mid-run auto-failover ${finalObj.providerId}/${finalObj.modelId} -> ${nextCand.providerId}/${nextCand.modelId}\n`);
              afterSeq = lastSeq;
              lastActivityMs = Date.now();
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }
          }
        }

        if (outFile) fs.writeFileSync(outFile, finalObj.text || "", "utf8");
        console.log(
          JSON.stringify(
            {
              ok: !isErrPhase,
              reason: isErrPhase ? "session_error" : "completed",
              phase: snap?.phase || null,
              error: errStr ? errStr.slice(0, 400) : earlyDbError ? "session_last_outcome_error" : null,
              transport: "hmcode-local-ctl-sock",
              sessionId: sid,
              latestSeq: lastSeq,
              durationSec: Math.round((Date.now() - startMs) / 1000),
              replyChars: (finalObj.text || "").length,
              replyPreview: (finalObj.text || "").slice(0, 400),
              ...(outFile ? { fullOutputFile: outFile } : {}),
              ...(autoFailovers.length ? { autoFailovers } : {}),
              ...afterSeqClampedField,
            },
            null,
            2
          )
        );
        return;
      }

      if ((Date.now() - lastActivityMs) / 1000 >= stallSec) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              reason: "all_activity_stalled",
              transport: "hmcode-local-ctl-sock",
              sessionId: sid,
              latestSeq: lastSeq,
              silentSec: Math.round((Date.now() - lastActivityMs) / 1000),
              runningDwfIds: runningDwfs.map((r) => r.runId || r.id).filter(Boolean),
              ...afterSeqClampedField,
            },
            null,
            2
          )
        );
        return;
      }
      if (shouldExtendWatchGrace({ nowMs: Date.now(), startMs, deadlineMs, lastActivityMs, timeoutSec, stallSec, maxWatchSec })) {
        graceCount++;
        deadlineMs = Math.min(deadlineMs + 120_000, startMs + maxWatchSec * 1000);
        process.stderr.write(`[hmcode watch] ${sid.slice(0, 14)} still active (seq=${lastSeq}, silent=${Math.round((Date.now() - lastActivityMs) / 1000)}s/${Math.round(computeWatchActiveWindowMs(stallSec) / 1000)}s); extending +120s grace (#${graceCount})\n`);
      }
    }

    const silentMs = Date.now() - lastActivityMs;
    const silentSec = Math.round(silentMs / 1000);
    const activeRecently = silentMs < computeWatchActiveWindowMs(stallSec);
    console.log(JSON.stringify({ ok: false, reason: activeRecently ? "still_running_timeout" : "timeout", activeRecently, activeWindowSec: Math.round(computeWatchActiveWindowMs(stallSec) / 1000), silentSec, graceCount, maxWatchSec, sessionId: sid, latestSeq: lastSeq, ...afterSeqClampedField }, null, 2));
    return;
  }

  die(`Unknown command: ${cmd}. Run with --help.`);
}

const isCli =
  process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })();
if (isCli) {
  main().catch((err) => {
    process.stderr.write(`Fatal: ${err?.message || err}\n`);
    process.exit(1);
  });
}
