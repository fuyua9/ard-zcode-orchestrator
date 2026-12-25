#!/usr/bin/env node
/**
 * workbuddy_ctl.mjs — Standalone Pure Headless CLI Controller for WorkBuddy / CodeBuddy
 *
 * Strictly independent from antigravity-command-zcode and antigravity-command-hmcode.
 * - Transport: Official CodeBuddy CLI (`@tencent-ai/codebuddy-code`) headless `-p --output-format json`
 * - Zero macOS AX / Zero browser / 100% Lock-Screen Safe (24/7 unattended operation)
 * - Data isolation: Uses `~/.codebuddy/` (never touches `~/.workbuddy/` desktop files or credentials)
 * - Credit Guardrail & Auto-Failover (3-tier):
 *     1) `--tier light` (default): `hy4.1-flash` (0 credits) -> `hy4flash-free` (0 credits) -> `deepseek-v4.1-flash` (low-cost credits) if paused/rate-limited!
 *     2) `--tier core`: `deepseek-v4.1-flash` (low-cost credits) -> `hy4.1-flash` -> `hy4flash-free`
 *     3) Heavy Flagships (`deepseek-v4-pro`, `glm-5.4`, `hy4std`, `hy4.1-flash-paid`, etc.): HARD-BLOCKED (exit 2)
 *        unless `--allow-credits` is explicitly passed.
 *     Pass `--no-paid-fallback` to restrict the ladder strictly to 0-credit `hy4.1-flash` -> `hy4flash-free`.
 * - Auto-Quota Pause: Tracks `rawUsage.quota.{percent, reset_at}` after every run; pauses automatically
 *   when `percent >= 100` or on quota/429 errors until `reset_at`.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CODEBUDDY_HOME = path.join(os.homedir(), ".codebuddy");
export const STATE_PATH =
  process.env.WORKBUDDY_CTL_STATE || path.join(CODEBUDDY_HOME, "antigravity-workbuddy-state.json");

export const FREE_MODELS = new Set(["hy4.1-flash", "hy4flash-free"]);

// User-authorized credit model: credits ONLY go to the new deepseek-v4.1-flash (never waste credits on paid hy4flash!)
export const LOW_COST_CREDIT_MODELS = new Set(["deepseek-v4.1-flash"]);

// Other paid/flagship credit models (including paid hy4.1-flash-paid and hy4flash): HARD-BLOCKED (exit 2) unless `--allow-credits` is explicitly passed
export const CREDIT_MODELS = new Set([
  "hy4.1-flash-paid",
  "hy4flash",
  "hy4std",
  "deepseek-v4-pro",
  "glm-5.4",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.2",
  "minimax-m3.1-flash",
  "minimax-m4",
  "kimi-k3.1-pro",
  "kimi-k3-1",
  "kimi-k2.8-preview",
  "step-5",
  "mimo-v2.6-pro",
  "space-bunny",
]);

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

export function formatBjt(epochMs) {
  if (!epochMs || !Number.isFinite(epochMs)) return null;
  const bjt = new Date(epochMs + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${bjt.getUTCFullYear()}-${pad(bjt.getUTCMonth() + 1)}-${pad(bjt.getUTCDate())} ${pad(bjt.getUTCHours())}:${pad(bjt.getUTCMinutes())}:${pad(bjt.getUTCSeconds())} +08:00`;
}

// ============================================================================
// Binary Discovery (global PATH -> cached npx -> npx fallback)
// ============================================================================

export function resolveCodebuddyBinary() {
  if (process.env.WORKBUDDY_CODEBUDDY_BIN && fs.existsSync(process.env.WORKBUDDY_CODEBUDDY_BIN)) {
    return { bin: process.env.WORKBUDDY_CODEBUDDY_BIN, argsPrefix: [], source: "env" };
  }

  // 1. Check global PATH (`which codebuddy`)
  const wh = spawnSync("which", ["codebuddy"], { encoding: "utf8", timeout: 3000 });
  if (wh.status === 0 && wh.stdout.trim() && fs.existsSync(wh.stdout.trim())) {
    return { bin: wh.stdout.trim(), argsPrefix: [], source: "path" };
  }

  // 2. Check cached npx binary under ~/.npm/_npx/*/node_modules/.bin/codebuddy (fast, offline, zero global install)
  const npxRoot = path.join(os.homedir(), ".npm", "_npx");
  if (fs.existsSync(npxRoot)) {
    try {
      const entries = fs.readdirSync(npxRoot);
      const hits = [];
      for (const e of entries) {
        const cand = path.join(npxRoot, e, "node_modules", ".bin", "codebuddy");
        if (fs.existsSync(cand)) {
          const st = fs.statSync(cand);
          hits.push({ cand, mtimeMs: st.mtimeMs });
        }
      }
      if (hits.length > 0) {
        hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return { bin: hits[0].cand, argsPrefix: [], source: "npx-cache" };
      }
    } catch {}
  }

  // 3. Fallback to `npx -y @tencent-ai/codebuddy-code`
  return { bin: "npx", argsPrefix: ["-y", "@tencent-ai/codebuddy-code"], source: "npx-live" };
}

// ============================================================================
// Credit Guardrail & Quota / Pause State
// ============================================================================

export function resolveModelLadderForTier({
  tier = "light",
  explicitModel = null,
  allowCredits = false,
  noPaidFallback = false,
  state = null,
  ignorePause = false,
  nowMs = Date.now(),
} = {}) {
  let rawModels;
  if (explicitModel && String(explicitModel).trim() && String(explicitModel).trim() !== "auto") {
    rawModels = [String(explicitModel).trim()];
  } else {
    const norm = String(tier || "light").toLowerCase();
    if (noPaidFallback) {
      rawModels = ["hy4.1-flash", "hy4flash-free"];
    } else if (norm === "core" || norm === "heavy" || norm === "reasoning") {
      rawModels = ["deepseek-v4.1-flash", "hy4.1-flash", "hy4flash-free"];
    } else if (norm === "light" || norm === "free" || norm === "scan") {
      rawModels = ["hy4.1-flash", "hy4flash-free", "deepseek-v4.1-flash"];
    } else {
      throw new Error(`Invalid --tier "${tier}". Use: light | core`);
    }
  }

  const active = [];
  const skippedPaused = [];
  for (const m of rawModels) {
    const meta = validateWorkbuddyModel(m, { allowCredits });
    const p = !ignorePause && state ? checkModelPaused(m, state, nowMs) : null;
    if (p) {
      skippedPaused.push({ modelId: m, ...p });
    } else {
      active.push(meta);
    }
  }
  return { active, skippedPaused };
}

export function validateWorkbuddyModel(modelId, { allowCredits = false } = {}) {
  const m = String(modelId || "hy4.1-flash").trim();
  if (!m) throw new Error("Model ID must not be empty");
  if (FREE_MODELS.has(m)) {
    return { modelId: m, tier: "free", usesCredits: false };
  }
  if (LOW_COST_CREDIT_MODELS.has(m)) {
    return { modelId: m, tier: "low-cost-credits", usesCredits: true };
  }
  if (!allowCredits) {
    throw new Error(
      `HARNESS_CREDIT_BLOCKED: Model "${m}" is a heavy-credit flagship model. Default tiers are --tier light ("hy4.1-flash" / "hy4flash-free", 0 credits) and --tier core ("deepseek-v4.1-flash", low-cost credits). Pass --allow-credits explicitly for flagship models.`
    );
  }
  if (!CREDIT_MODELS.has(m)) {
    throw new Error(
      `HARNESS_MODEL_UNKNOWN: Model "${m}" is not in the verified CodeBuddy CLI catalog (${[...FREE_MODELS, ...LOW_COST_CREDIT_MODELS, ...CREDIT_MODELS].join(", ")}).`
    );
  }
  return { modelId: m, tier: "flagship-credits", usesCredits: true };
}

export function readState(statePath = STATE_PATH) {
  const def = {
    totalCalls: 0,
    freeCalls: 0,
    creditCalls: 0,
    totalCreditsSpent: 0,
    totalCreditsSaved: 0,
    quotas: {},
    paused: {},
    updatedAt: 0,
  };
  try {
    if (!fs.existsSync(statePath)) return def;
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      ...def,
      ...raw,
      quotas: raw.quotas && typeof raw.quotas === "object" ? raw.quotas : {},
      paused: raw.paused && typeof raw.paused === "object" ? raw.paused : {},
    };
  } catch {
    return def;
  }
}

export function writeState(st, statePath = STATE_PATH) {
  const lockDir = `${statePath}.lock`;
  const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
  let locked = false;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    for (let i = 0; i < 40; i++) {
      try { fs.mkdirSync(lockDir); locked = true; break; } catch (e) {
        if (e?.code !== "EEXIST") break;
        try { if (Date.now() - fs.statSync(lockDir).mtimeMs > 10000) fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        const end = Date.now() + 15; while (Date.now() < end) {}
      }
    }
    fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2), "utf8");
    fs.renameSync(tmp, statePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    process.stderr.write(`[workbuddy_ctl] writeState warn: ${e?.message || e}\n`);
  } finally {
    if (locked) try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}

export function checkModelPaused(modelId, state, nowMs = Date.now()) {
  const p = state?.paused?.[modelId];
  if (!p) return null;
  if (Number(p.untilMs || 0) > nowMs) {
    return {
      paused: true,
      untilMs: p.untilMs,
      untilBjt: formatBjt(p.untilMs),
      reason: p.reason || "quota_exhausted",
    };
  }
  return null;
}

export function parseCodebuddyJsonOutput(rawStdout, rawStderr = "") {
  const trimmed = String(rawStdout || "").trim();
  const stderrTrimmed = String(rawStderr || "").trim();
  if (!trimmed) {
    // Newer codebuddy prints 429/quota errors to stderr with EMPTY stdout: surface stderr, not "empty stdout".
    if (stderrTrimmed) return { parsed: false, ok: false, error: stderrTrimmed.slice(0, 400) };
    return { parsed: false, ok: false, error: "empty stdout" };
  }
  let events = null;
  try {
    const obj = JSON.parse(trimmed);
    events = Array.isArray(obj) ? obj : [obj];
  } catch {
    // Handle case where stdout has leading non-JSON lines before final JSON array/object
    const idxArr = trimmed.indexOf("[");
    const idxObj = trimmed.indexOf("{");
    const start = idxArr >= 0 && (idxObj < 0 || idxArr < idxObj) ? idxArr : idxObj;
    if (start >= 0) {
      try {
        const obj = JSON.parse(trimmed.slice(start));
        events = Array.isArray(obj) ? obj : [obj];
      } catch {}
    }
  }
  if (!events) {
    const authErr = /authentication required|please use \/login/i.test(trimmed);
    if (stderrTrimmed) {
      return { parsed: false, ok: false, authRequired: authErr, error: stderrTrimmed.slice(0, 400) };
    }
    return {
      parsed: false,
      ok: false,
      authRequired: authErr,
      error: trimmed.slice(0, 400),
    };
  }

  let resultEvent = null;
  let lastAssistant = null;
  let rawUsage = null;
  let lastQuotaObj = null;
  let actualModel = null;
  let requestModelId = null;

  let totalCredit = 0;
  let totalOriginalCredit = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "result") resultEvent = ev;
    if (ev.type === "message" && ev.role === "assistant") {
      lastAssistant = ev;
      if (ev.providerData?.rawUsage) {
        rawUsage = ev.providerData.rawUsage;
        totalCredit += Number(rawUsage.credit ?? 0);
        totalOriginalCredit += Number(rawUsage.original_credit ?? 0);
        if (rawUsage.quota && typeof rawUsage.quota === "object") lastQuotaObj = rawUsage.quota;
      }
      if (ev.providerData?.model) actualModel = ev.providerData.model;
      if (ev.providerData?.requestModelId) requestModelId = ev.providerData.requestModelId;
    }
  }

  const text =
    (resultEvent && typeof resultEvent.result === "string" ? resultEvent.result : "") ||
    (Array.isArray(lastAssistant?.content)
      ? lastAssistant.content
          .filter((c) => c && (c.type === "output_text" || c.type === "text"))
          .map((c) => c.text || "")
          .join("")
      : "");

  const credit = Number(totalCredit.toFixed(4));
  const originalCredit = Number(totalOriginalCredit.toFixed(4));
  const quotaObj = lastQuotaObj;
  const quotaPercent = quotaObj?.percent !== undefined ? Number(quotaObj.percent) : null;
  const resetAtSec = quotaObj?.reset_at ? Number(quotaObj.reset_at) : null;
  const resetAtMs = resetAtSec && Number.isFinite(resetAtSec) ? resetAtSec * 1000 : null;

  const isError = Boolean(resultEvent?.is_error);
  return {
    parsed: true,
    ok: !isError && Boolean(resultEvent || lastAssistant),
    isError,
    sessionId: resultEvent?.session_id || lastAssistant?.sessionId || null,
    actualModel: actualModel || requestModelId || null,
    durationMs: resultEvent?.duration_ms ?? null,
    numTurns: resultEvent?.num_turns ?? null,
    text,
    usage: {
      inputTokens: resultEvent?.usage?.input_tokens ?? rawUsage?.prompt_tokens ?? 0,
      outputTokens: resultEvent?.usage?.output_tokens ?? rawUsage?.completion_tokens ?? 0,
      reasoningTokens: rawUsage?.completion_thinking_tokens ?? rawUsage?.completion_tokens_details?.reasoning_tokens ?? 0,
      credit,
      originalCredit,
      quotaPercent,
      resetAtMs,
      resetAtBjt: formatBjt(resetAtMs),
    },
    error: isError ? String(resultEvent?.result || "codebuddy_error").slice(0, 400) : null,
  };
}

export function buildCliArgs({
  prompt,
  modelId = "hy4.1-flash",
  mode = "yolo",
  maxTurns = 40,
  effort = null,
  resumeSession = null,
  continueLatest = false,
  jsonSchema = null,
  systemPrompt = null,
  fullPrompt = false,
} = {}) {
  const args = ["-p", prompt, "--model", modelId, "--output-format", "json"];

  const normMode = String(mode ?? "yolo").trim().toLowerCase();
  const effectiveTurns = maxTurns !== undefined && maxTurns !== null ? Number(maxTurns) : normMode === "none" ? 2 : 40;
  if (effectiveTurns > 0) {
    args.push("--max-turns", String(Math.floor(effectiveTurns)));
  }
  if (effort) {
    args.push("--effort", String(effort));
  }
  if (resumeSession) {
    args.push("--resume", String(resumeSession));
  } else if (continueLatest) {
    args.push("--continue");
  }
  if (jsonSchema) {
    args.push("--json-schema", String(jsonSchema));
  }
  if (systemPrompt) {
    args.push("--append-system-prompt", String(systemPrompt));
  } else if (!fullPrompt && (normMode === "none" || normMode === "text")) {
    // E1 benchmark: cuts per-call system prompt bloat from 5,981 -> 2,376 tokens (-60.3%)
    args.push("--system-prompt", "Be concise, accurate, and follow instructions exactly.");
  }
  if (!fullPrompt && (normMode === "none" || normMode === "text" || normMode === "readonly" || normMode === "inspect")) {
    args.push("--setting-sources", "");
  }

  if (normMode === "none" || normMode === "text") {
    args.push("--tools", "");
  } else if (normMode === "readonly") {
    args.push(
      "--tools",
      "Read,Glob,Grep,LS",
      "--allowedTools",
      "Read",
      "Glob",
      "Grep",
      "LS",
      "--permission-mode",
      "dontAsk"
    );
  } else if (normMode === "inspect") {
    args.push(
      "--tools",
      "Read,Glob,Grep,LS,Bash",
      "--allowedTools",
      "Read",
      "Glob",
      "Grep",
      "LS",
      "Bash(git:*)",
      "Bash(pytest:*)",
      "Bash(python3:*)",
      "--permission-mode",
      "dontAsk"
    );
  } else if (normMode === "edit" || normMode === "yolo") {
    args.push("-y", "--permission-mode", "bypassPermissions", "--subagent-permission-mode", "bypassPermissions");
  } else {
    throw new Error(`Invalid --mode "${mode}". Use: none | readonly | inspect | edit | yolo`);
  }

  return args;
}

export function updateStateFromResult(modelId, modelMeta, parsed, statePath = STATE_PATH, nowMs = Date.now()) {
  const st = readState(statePath);
  st.totalCalls += 1;
  if (modelMeta.usesCredits) st.creditCalls += 1;
  else st.freeCalls += 1;

  if (parsed.parsed) {
    const credit = Number(parsed.usage?.credit || 0);
    const orig = Number(parsed.usage?.originalCredit || 0);
    st.totalCreditsSpent = Number((st.totalCreditsSpent + credit).toFixed(4));
    if (!modelMeta.usesCredits && orig > credit) {
      st.totalCreditsSaved = Number((st.totalCreditsSaved + (orig - credit)).toFixed(4));
    }

    if (parsed.usage?.quotaPercent !== null && parsed.usage?.quotaPercent !== undefined) {
      st.quotas[modelId] = {
        percent: parsed.usage.quotaPercent,
        resetAtMs: parsed.usage.resetAtMs,
        resetAtBjt: parsed.usage.resetAtBjt,
        checkedAtMs: nowMs,
        checkedAtBjt: formatBjt(nowMs),
      };
      if (parsed.usage.quotaPercent >= 100) {
        const untilMs = parsed.usage.resetAtMs && parsed.usage.resetAtMs > nowMs ? parsed.usage.resetAtMs : nowMs + 30 * 60 * 1000;
        st.paused[modelId] = { untilMs, reason: `quota_percent_${parsed.usage.quotaPercent}` };
      } else if (parsed.ok) {
        delete st.paused[modelId];
      }
    } else if (parsed.ok) {
      delete st.paused[modelId];
    }
  }

  if (!parsed.ok && parsed.error) {
    const err = String(parsed.error);
    // Chinese quota-exhaustion messages (CodeBuddy 429) MUST count as hard, otherwise we misjudge them as a
    // 3-minute soft cooldown and hammer the same exhausted credit pool all day (37x 429 in one session).
    const HARD_QUOTA_RE = /quota|exhausted|insufficient|credit|额度已用尽|购买加量包|用量上限|余额不足|无可用额度|超出频率限制|使用量已超出|将在[^。]*重置/i;
    if (/429|quota|rate.?limit|limit exceeded|exhausted|insufficient|credit|额度已用尽|购买加量包|用量上限|余额不足|无可用额度|超出频率限制|使用量已超出|将在[^。]*重置/i.test(err)) {
      const isHard = HARD_QUOTA_RE.test(err);
      let untilMs;
      let reason;
      if (isHard && !FREE_MODELS.has(modelId)) {
        // Credit/quota model exhausted: 12h long pause. A short cooldown just re-hits the same dead pool.
        untilMs = nowMs + 12 * 60 * 60 * 1000;
        reason = "credits_exhausted_12h";
      } else if (isHard) {
        // Free model (hy4flash-free): parse explicit "将在 YYYY-MM-DD HH:MM:SS UTC+8 重置" or use tracked resetAtMs (never 3 min).
        const mReset = err.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*UTC\+8/i);
        const parsedResetMs = mReset ? Date.parse(`${mReset[1]}T${mReset[2]}+08:00`) : 0;
        const resetAtMs = parsedResetMs > nowMs ? parsedResetMs : st.quotas?.[modelId]?.resetAtMs;
        untilMs = resetAtMs && resetAtMs > nowMs ? resetAtMs : nowMs + 30 * 60 * 1000;
        reason = err.slice(0, 160);
      } else {
        untilMs = nowMs + 3 * 60 * 1000;
        reason = err.slice(0, 160);
      }
      st.paused[modelId] = { untilMs, reason };
    }
  }

  writeState(st, statePath);
  return st;
}

function runCodebuddyAsync(binInfo, cliArgs, { cwd, timeoutSec = 600 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(binInfo.bin, [...binInfo.argsPrefix, ...cliArgs], {
      cwd: cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    }, Math.max(10, Number(timeoutSec || 600)) * 1000);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, timedOut, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, timedOut: false, stdout, stderr: String(err?.message || err) });
    });
  });
}

// ============================================================================
// Offline Red-Team Self-Test (9 checks)
// ============================================================================

function runSelfTest() {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  // 1. CodeBuddy CLI binary resolution
  const binInfo = resolveCodebuddyBinary();
  const verRes = spawnSync(binInfo.bin, [...binInfo.argsPrefix, "--version"], { encoding: "utf8", timeout: 8000 });
  const ver = (verRes.stdout || "").trim();
  check("codebuddy_cli_binary_resolved", verRes.status === 0 && /\d+\.\d+/.test(ver), `source=${binInfo.source} version=${ver}`);

  // 2. Credit dispatch uses deepseek-v4.1-flash ONLY (no paid hy4flash!); light starts 0-credit hy4.1-flash -> hy4flash-free -> deepseek-v4.1-flash; --no-paid-fallback locks to hy4.1-flash -> hy4flash-free
  const lightLadder = resolveModelLadderForTier({ tier: "light", state: { paused: {} }, nowMs: 1000 });
  const coreLadder = resolveModelLadderForTier({ tier: "core", state: { paused: {} }, nowMs: 1000 });
  const coreStrictFree = resolveModelLadderForTier({ tier: "core", noPaidFallback: true, state: { paused: {} }, nowMs: 1000 });
  const pausedFreeLadder = resolveModelLadderForTier({
    tier: "light",
    state: { paused: { "hy4.1-flash": { untilMs: 999999, reason: "429" } } },
    nowMs: 1000,
  });
  const strictFreePaused = resolveModelLadderForTier({
    tier: "light",
    noPaidFallback: true,
    state: { paused: { "hy4.1-flash": { untilMs: 999999, reason: "429" }, "hy4flash-free": { untilMs: 999999, reason: "429" } } },
    nowMs: 1000,
  });
  const freeOk = lightLadder.active[0];
  check(
    "credit_tier_uses_deepseek_v41_flash_only_and_honors_no_paid_fallback",
    lightLadder.active.map((x) => x.modelId).join(",") === "hy4.1-flash,hy4flash-free,deepseek-v4.1-flash" &&
      coreLadder.active.map((x) => x.modelId).join(",") === "deepseek-v4.1-flash,hy4.1-flash,hy4flash-free" &&
      coreStrictFree.active.map((x) => x.modelId).join(",") === "hy4.1-flash,hy4flash-free" &&
      pausedFreeLadder.active[0]?.modelId === "hy4flash-free" &&
      strictFreePaused.active.length === 0,
    `light=[${lightLadder.active.map((x) => x.modelId)}] core=[${coreLadder.active.map((x) => x.modelId)}] coreNoPaid=[${coreStrictFree.active.map((x) => x.modelId)}]`
  );

  // 2a. Official 0-credit hy4.1-flash is primary free model (tier=free, usesCredits=false); hy4flash-free stays free secondary
  const hy41Meta = validateWorkbuddyModel("hy4.1-flash");
  const hy41DefaultMeta = validateWorkbuddyModel();
  const hy4FlashMeta = validateWorkbuddyModel("hy4flash-free");
  check(
    "hy41_flash_is_primary_free_model_zero_credits",
    hy41Meta.tier === "free" && hy41Meta.usesCredits === false && hy41DefaultMeta.modelId === "hy4.1-flash" &&
      hy4FlashMeta.tier === "free" && hy4FlashMeta.usesCredits === false &&
      FREE_MODELS.has("hy4.1-flash") && FREE_MODELS.has("hy4flash-free"),
    `hy4.1-flash=${hy41Meta.tier}/${hy41Meta.usesCredits} default=${hy41DefaultMeta.modelId} secondary=${hy4FlashMeta.tier}/${hy4FlashMeta.usesCredits}`
  );

  // 2b. Paid hy4.1-flash-paid is HARD-BLOCKED without --allow-credits, unlocked only when explicitly allowed
  let paidBlocked = false;
  try {
    validateWorkbuddyModel("hy4.1-flash-paid", { allowCredits: false });
  } catch (e) {
    paidBlocked = /HARNESS_CREDIT_BLOCKED/.test(String(e));
  }
  const paidAllowed = validateWorkbuddyModel("hy4.1-flash-paid", { allowCredits: true });
  check(
    "hy41_flash_paid_hard_blocked_unless_allow_credits",
    paidBlocked && CREDIT_MODELS.has("hy4.1-flash-paid") && paidAllowed.usesCredits === true && paidAllowed.tier === "flagship-credits",
    `blocked=${paidBlocked} allowed=${paidAllowed.tier}/${paidAllowed.usesCredits}`
  );

  // 3. Heavy/flagship credit models STILL HARD-BLOCKED without --allow-credits
  const creditTargets = ["hy4.1-flash-paid", "hy4std", "deepseek-v4-pro", "glm-5.4", "kimi-k3.1-pro", "minimax-m4"];
  const allCreditBlocked = creditTargets.every((m) => {
    try {
      validateWorkbuddyModel(m, { allowCredits: false });
      return false;
    } catch (e) {
      return /HARNESS_CREDIT_BLOCKED/.test(String(e));
    }
  });
  check("credit_models_hard_blocked_by_default", allCreditBlocked, `tested=${creditTargets.length}`);

  // 4. Explicit --allow-credits unlocks catalog credit models (and still blocks unknown junk)
  const unlocked = validateWorkbuddyModel("deepseek-v4-pro", { allowCredits: true });
  let unknownBlocked = false;
  try {
    validateWorkbuddyModel("nonexistent-model-xyz", { allowCredits: true });
  } catch (e) {
    unknownBlocked = /HARNESS_MODEL_UNKNOWN/.test(String(e));
  }
  check("explicit_allow_credits_and_unknown_guard", unlocked.usesCredits && unknownBlocked, `unlocked=${unlocked.modelId} unknownBlocked=${unknownBlocked}`);

  // 5. JSON telemetry parser extracts 0-credit + quota.percent + reset_at
  const mockJson = JSON.stringify([
    {
      type: "message",
      role: "assistant",
      sessionId: "sess-test-1",
      providerData: {
        model: "hy4-flash-free",
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          completion_thinking_tokens: 10,
          credit: 0,
          original_credit: 0.11,
          quota: { model: "hy4flash-free", percent: 100, reset_at: "1797318527" },
        },
      },
      content: [{ type: "output_text", text: "HELLO_OK" }],
    },
    { type: "result", subtype: "success", is_error: false, result: "HELLO_OK", session_id: "sess-test-1", duration_ms: 1200, num_turns: 1 },
  ]);
  const parsed = parseCodebuddyJsonOutput(mockJson);
  check(
    "telemetry_parser_extracts_credit_and_quota",
    parsed.ok && parsed.text === "HELLO_OK" && parsed.usage.credit === 0 && parsed.usage.originalCredit === 0.11 && parsed.usage.quotaPercent === 100,
    `credit=${parsed.usage.credit} saved=${parsed.usage.originalCredit} quotaPct=${parsed.usage.quotaPercent}`
  );

  // 6. Auto-pause triggers when quotaPercent >= 100 and blocks dispatch until reset_at
  const tmpState = path.join(os.tmpdir(), `wb-ctl-test-${process.pid}.json`);
  try {
    const st = updateStateFromResult("hy4flash-free", freeOk, parsed, tmpState, 1797232127000);
    const p = checkModelPaused("hy4flash-free", st, 1797232128000);
    const afterReset = checkModelPaused("hy4flash-free", st, 1797318528000);
    check(
      "auto_pause_on_100pct_and_auto_resume_after_reset",
      Boolean(p?.paused) && afterReset === null && st.totalCreditsSaved === 0.11,
      `paused=${Boolean(p?.paused)} afterReset=${afterReset === null} saved=${st.totalCreditsSaved}`
    );
  } finally {
    try {
      fs.unlinkSync(tmpState);
    } catch {}
  }

  // 7. Default/edit/yolo use full-permission (-y + bypassPermissions + subagent bypass); explicit readonly keeps strict tool fence
  const defArgs = buildCliArgs({ prompt: "fix" });
  const editArgs = buildCliArgs({ prompt: "fix", mode: "edit" });
  const roArgs = buildCliArgs({ prompt: "scan", mode: "readonly" });
  const fullPermOk =
    defArgs.includes("-y") &&
    defArgs.includes("bypassPermissions") &&
    defArgs.includes("--subagent-permission-mode") &&
    editArgs.includes("-y") &&
    editArgs.includes("bypassPermissions");
  const roOk =
    roArgs.includes("Read,Glob,Grep,LS") &&
    roArgs.includes("--allowedTools") &&
    roArgs.includes("Glob") &&
    roArgs.includes("Grep") &&
    roArgs.includes("dontAsk") &&
    roArgs.includes("40") &&
    !roArgs.includes("bypassPermissions") &&
    !roArgs.includes("-y");
  check("default_full_permission_and_readonly_tool_fence", fullPermOk && roOk, `fullPerm=${fullPermOk} ro=${roOk}`);

  // 8. Standalone isolation check: zero AX, zero browser, zero zcode/hmcode mixing
  const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const isolated =
    !selfSrc.includes("AXUI" + "Element") &&
    !selfSrc.includes("hmcode_" + "ctl.mjs") &&
    !selfSrc.includes("zcode_desktop_" + "ax.mjs");
  check("standalone_zero_ax_zero_mixing", isolated, isolated ? "isolated pure CLI (~/.codebuddy)" : "unexpected cross-skill reference");

  // 9. Chinese 429 quota exhaustion on a credit model => 12h pause; core ladder auto-skips it to free hy4.1-flash
  const hardErrState = path.join(os.tmpdir(), `wb-ctl-hard-test-${process.pid}.json`);
  try {
    const tNow = 1_800_000_000_000;
    const hardParsed = { parsed: true, ok: false, error: "Error: 429 额度已用尽，请访问以下链接，购买加量包" };
    const dsMeta = validateWorkbuddyModel("deepseek-v4.1-flash");
    const hardSt = updateStateFromResult("deepseek-v4.1-flash", dsMeta, hardParsed, hardErrState, tNow);
    const hardPause = hardSt.paused["deepseek-v4.1-flash"];
    const pauseHours = hardPause ? (hardPause.untilMs - tNow) / (60 * 60 * 1000) : 0;
    const coreAfterHard = resolveModelLadderForTier({ tier: "core", state: hardSt, nowMs: tNow });
    check(
      "chinese_429_hard_exhaustion_12h_pause_and_core_ladder_skips_to_free",
      pauseHours >= 11 &&
        hardPause.reason === "credits_exhausted_12h" &&
        coreAfterHard.active.length === 2 &&
        coreAfterHard.active[0].modelId === "hy4.1-flash" &&
        coreAfterHard.active[1].modelId === "hy4flash-free" &&
        coreAfterHard.skippedPaused.some((x) => x.modelId === "deepseek-v4.1-flash"),
      `pauseHours=${pauseHours.toFixed(2)} reason=${hardPause?.reason} coreActive=[${coreAfterHard.active.map((x) => x.modelId)}]`
    );
  } finally {
    try { fs.unlinkSync(hardErrState); } catch {}
  }

  // 10. Empty stdout + 429 on stderr (newer codebuddy): stderr must be surfaced, and must drive exact pause logic
  const stderrFree = parseCodebuddyJsonOutput("", "429 您的使用量已超出频率限制，将在 2026-12-19 16:21:23 UTC+8 重置");
  const stderrCredit = parseCodebuddyJsonOutput("", "429 额度已用尽，购买加量包");
  const emptyBoth = parseCodebuddyJsonOutput("", "");
  const stErrState = path.join(os.tmpdir(), `wb-ctl-stderr-test-${process.pid}.json`);
  try {
    const tNow = Date.parse("2026-12-19T10:00:00+08:00");
    const freeMeta = validateWorkbuddyModel("hy4flash-free");
    const dsMeta = validateWorkbuddyModel("deepseek-v4.1-flash");
    const freePausedSt = updateStateFromResult("hy4flash-free", freeMeta, stderrFree, stErrState, tNow);
    const expectFreeUntil = Date.parse("2026-12-19T16:21:23+08:00");
    const observedFreeStr = formatBjt(freePausedSt.paused["hy4flash-free"]?.untilMs);
    const creditPausedSt = updateStateFromResult("deepseek-v4.1-flash", dsMeta, stderrCredit, stErrState, tNow);
    const creditPause = creditPausedSt.paused["deepseek-v4.1-flash"];
    const creditHours = creditPause ? (creditPause.untilMs - tNow) / (60 * 60 * 1000) : 0;
    check(
      "empty_stdout_stderr_429_surfaces_text_and_pauses_exactly",
      stderrFree.error.includes("2026-12-19 16:21:23") &&
        !stderrFree.error.includes("empty stdout") &&
        stderrFree.parsed === false &&
        freePausedSt.paused["hy4flash-free"]?.untilMs === expectFreeUntil &&
        creditHours >= 11.9 &&
        creditPause.reason === "credits_exhausted_12h" &&
        emptyBoth.error === "empty stdout",
      `freeErr=${stderrFree.error.slice(0, 40)} freeUntil=${observedFreeStr} creditHours=${creditHours.toFixed(2)} emptyBoth=${emptyBoth.error}`
    );
  } finally {
    try { fs.unlinkSync(stErrState); } catch {}
  }

  const passed = checks.filter((c) => c.ok).length;
  const ok = passed === checks.length;
  console.log(JSON.stringify({ selfTest: ok ? "PASS" : "FAIL", ok, passed, total: checks.length, checks }, null, 2));
  if (!ok) process.exit(2);
}

function printHelp() {
  console.log(`workbuddy_ctl.mjs — Standalone Pure Headless CLI Controller for WorkBuddy / CodeBuddy (0-AX, Lock-Screen Safe)

Usage:
  node workbuddy_ctl.mjs <command> [options]

Commands:
  status | ping                           Verify CodeBuddy CLI binary, version, and current hy4.1-flash / hy4flash-free quota/pause state
  models                                  List free-tier (default) vs credit-tier (opt-in --allow-credits) models
  quota                                   Show tracked quota usage, credits spent, credits saved, and active pauses
  pool-resume [model|all]                 Clear pause state for a model or all models
  run (--prompt TEXT | --prompt-file FILE) [options]
      --tier <light|core>                 light: hy4.1-flash -> hy4flash-free -> deepseek-v4.1-flash; core: deepseek-v4.1-flash -> hy4.1-flash -> hy4flash-free
      --no-paid-fallback                  Restrict the ladder to 0-credit hy4.1-flash -> hy4flash-free (no automatic paid failover)
      --model <id>                        Explicit model override (flagship credit models REQUIRE --allow-credits!)
      --allow-credits                     Explicitly permit spending WorkBuddy credits on flagship models (deepseek-v4-pro, glm-5.4, hy4std, hy4.1-flash-paid, etc.)
      --mode <yolo|edit|readonly|inspect|none>  Default: yolo (full permission: -y + bypassPermissions + subagent bypass); readonly strictly Read/Glob/Grep/LS
      --cwd <dir>                         Working directory / target repo or worktree
      --max-turns <N>                     Default: 40 (2 for --mode none)
      --effort <minimal|low|medium|high|xhigh|max>
      --json-schema <json|@file>          Enforce strict JSON Schema structured output
      --resume <sessionId> | --continue   Continue an existing CodeBuddy session
      --out <file>                        Write full text output to file (keeps stdout JSON compact)
      --timeout <sec>                     Default: 600
      --ignore-pause                      Override active pause check (use carefully)
  self-test | harness-check               Run offline red-team verification suite (13 checks)
`);
}

// ============================================================================
// Main CLI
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

  if (cmd === "models") {
    console.log(
      JSON.stringify(
        {
          ok: true,
          tierMapping: { light: "hy4.1-flash", core: "deepseek-v4.1-flash" },
          freeModels: [...FREE_MODELS],
          lowCostCreditModels: [...LOW_COST_CREDIT_MODELS],
          flagshipCreditModelsOptIn: [...CREDIT_MODELS],
          note: "light -> hy4.1-flash primary free (0 credits), hy4flash-free secondary free; core -> deepseek-v4.1-flash (authorized low-cost credits); flagship models including hy4.1-flash-paid HARD-BLOCKED (exit 2) unless --allow-credits is passed.",
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "status" || cmd === "ping" || cmd === "quota") {
    const binInfo = resolveCodebuddyBinary();
    const verRes = spawnSync(binInfo.bin, [...binInfo.argsPrefix, "--version"], { encoding: "utf8", timeout: 8000 });
    const st = readState();
    const nowMs = Date.now();
    const activePauses = Object.fromEntries(
      Object.entries(st.paused || {})
        .filter(([, v]) => Number(v?.untilMs || 0) > nowMs)
        .map(([k, v]) => [k, { ...v, untilBjt: formatBjt(v.untilMs) }])
    );
    console.log(
      JSON.stringify(
        {
          ok: verRes.status === 0,
          cliBinary: binInfo.bin,
          cliSource: binInfo.source,
          cliVersion: (verRes.stdout || "").trim() || null,
          statePath: STATE_PATH,
          totalCalls: st.totalCalls,
          freeCalls: st.freeCalls,
          creditCalls: st.creditCalls,
          totalCreditsSpent: st.totalCreditsSpent,
          totalCreditsSaved: st.totalCreditsSaved,
          quotas: st.quotas,
          activePauses,
        },
        null,
        2
      )
    );
    if (verRes.status !== 0) process.exit(1);
    return;
  }

  if (cmd === "pool-resume") {
    const target = pos[1] || "all";
    const st = readState();
    if (target === "all") {
      st.paused = {};
    } else {
      delete st.paused[target];
    }
    writeState(st);
    console.log(JSON.stringify({ ok: true, resumed: target, remainingPauses: st.paused }, null, 2));
    return;
  }

  if (cmd === "run") {
    let prompt = flags.prompt ? String(flags.prompt) : "";
    if (flags["prompt-file"]) prompt = fs.readFileSync(String(flags["prompt-file"]), "utf8");
    if (!prompt.trim()) die("Usage: workbuddy_ctl.mjs run (--prompt TEXT | --prompt-file FILE) [--model hy4.1-flash] [--mode readonly|none|edit|yolo]");

    const st0 = readState();
    const allowCredits = Boolean(flags["allow-credits"]);
    const noPaidFallback = Boolean(flags["no-paid-fallback"]);
    let ladderRes;
    try {
      ladderRes = resolveModelLadderForTier({
        tier: String(flags.tier || "light"),
        explicitModel: flags.model ? String(flags.model) : null,
        allowCredits,
        noPaidFallback,
        state: st0,
        ignorePause: Boolean(flags["ignore-pause"]),
      });
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }

    if (ladderRes.active.length === 0) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            reason: "POOL_PAUSED_NO_QUOTA",
            skippedPaused: ladderRes.skippedPaused,
            hint: "All candidate models in this tier are paused. Wait for resetAt, omit --no-paid-fallback, or run `pool-resume`.",
          },
          null,
          2
        )
      );
      process.exit(6);
    }

    let jsonSchema = flags["json-schema"] ? String(flags["json-schema"]) : null;
    if (jsonSchema && jsonSchema.startsWith("@")) {
      jsonSchema = fs.readFileSync(jsonSchema.slice(1), "utf8");
    }
    let systemPrompt = flags["system-prompt"] ? String(flags["system-prompt"]) : null;
    if (flags["system-prompt-file"]) {
      systemPrompt = fs.readFileSync(String(flags["system-prompt-file"]), "utf8");
    }

    const binInfo = resolveCodebuddyBinary();
    const cwd = flags.cwd ? path.resolve(String(flags.cwd)) : process.cwd();
    const timeoutSec = flags.timeout ? Number(flags.timeout) : 600;
    const attempts = [];

    for (const modelMeta of ladderRes.active) {
      const modelId = modelMeta.modelId;
      const cliArgs = buildCliArgs({
        prompt,
        modelId,
        mode: String(flags.mode || "yolo"),
        maxTurns: flags["max-turns"] !== undefined ? Number(flags["max-turns"]) : undefined,
        effort: flags.effort ? String(flags.effort) : null,
        resumeSession: flags.resume ? String(flags.resume) : null,
        continueLatest: Boolean(flags.continue),
        jsonSchema,
        systemPrompt,
        fullPrompt: Boolean(flags["full-prompt"]),
      });

      const raw = await runCodebuddyAsync(binInfo, cliArgs, { cwd, timeoutSec });
      if (raw.timedOut) {
        // One oversized task timing out does NOT mean the whole model is broken. Do NOT pause it:
        // return TIMEOUT for this request and let the ARD failover chain handle it, so concurrent
        // requests on the same healthy model are not collateral damage.
        attempts.push({ model: modelId, tier: modelMeta.tier, ok: false, reason: "TIMEOUT" });
        continue;
      }

      const parsed = parseCodebuddyJsonOutput(raw.stdout, raw.stderr);
      if (parsed.authRequired) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              reason: "AUTH_REQUIRED",
              model: modelId,
              hint: "Run `npx -y @tencent-ai/codebuddy-code` and type `/login` to re-authenticate ~/.codebuddy/.",
            },
            null,
            2
          )
        );
        process.exit(3);
      }

      updateStateFromResult(modelId, modelMeta, parsed);
      attempts.push({ model: modelId, tier: modelMeta.tier, ok: parsed.ok && raw.exitCode === 0, error: parsed.error || null });

      if (parsed.ok && raw.exitCode === 0) {
        const outFile = flags.out ? String(flags.out) : "";
        if (outFile && parsed.text) {
          fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
          fs.writeFileSync(outFile, parsed.text, "utf8");
        }
        const replyPreview = outFile ? parsed.text.slice(0, 600) : parsed.text;
        console.log(
          JSON.stringify(
            {
              ok: true,
              transport: "workbuddy-codebuddy-cli",
              cliSource: binInfo.source,
              model: parsed.actualModel || modelId,
              tier: modelMeta.tier,
              sessionId: parsed.sessionId,
              cwd,
              durationMs: parsed.durationMs,
              numTurns: parsed.numTurns,
              usage: parsed.usage,
              skippedPaused: ladderRes.skippedPaused,
              attempts,
              replyChars: (parsed.text || "").length,
              ...(outFile ? { outFile, replyPreview } : { result: replyPreview }),
            },
            null,
            2
          )
        );
        return;
      }

      const retryableErr = /429|quota|rate.?limit|limit exceeded|exhausted|insufficient|overloaded|503|502|504|timeout|empty.?stdout|额度已用尽|购买加量包|用量上限|余额不足|无可用额度/i.test(
        String(parsed.error || raw.stderr || "")
      );
      if (!retryableErr) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              transport: "workbuddy-codebuddy-cli",
              model: modelId,
              skippedPaused: ladderRes.skippedPaused,
              attempts,
              error: parsed.error || raw.stderr.slice(0, 400) || `exit_${raw.exitCode}`,
            },
            null,
            2
          )
        );
        process.exit(1);
      }
    }

    const allTimedOut = attempts.length > 0 && attempts.every((a) => a.reason === "TIMEOUT");
    console.log(
      JSON.stringify(
        {
          ok: false,
          reason: allTimedOut ? `TIMEOUT_${timeoutSec}s` : "ALL_CANDIDATES_FAILED",
          skippedPaused: ladderRes.skippedPaused,
          attempts,
        },
        null,
        2
      )
    );
    process.exit(6);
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
