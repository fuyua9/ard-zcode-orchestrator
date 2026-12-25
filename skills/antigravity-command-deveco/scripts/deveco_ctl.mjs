#!/usr/bin/env node
/**
 * deveco_ctl.mjs — Standalone Headless CLI Controller for Huawei DevEco Code (<= 500 lines)
 *
 * Strictly independent from antigravity-command-workbuddy, antigravity-command-hmcode, and antigravity-command-zcode.
 * - Default model: `deveco/DeepSeek-V4.1-Flash-1017` (0-cost Huawei Mainland developer OAuth channel, 50 RPM)
 * - Strips HTTP(S)_PROXY / ALL_PROXY automatically so China Mainland Huawei endpoints never time out through local proxies
 * - Zero AX / Zero browser / Zero active LLM probes / 100% Lock-Screen Safe
 * - CWD-scoped --fork seed pool (M17): every mode reuses same-cwd seeds via "-s <seed> --fork" unless --resume / --continue / --no-fork-pool.
 *   It does NOT bypass the account-level "New session request rate exceeded" limit — launch stagger + 6s retry stay as the backstop;
 *   same-millisecond launches collide while opening the session DB (F8) and are retried as-is with jitter (startupRetried).
 * - The self-test lives in deveco_selftest.mjs (same entry point: `deveco_ctl.mjs self-test`).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLaunchStagger } from "./deveco_stagger.mjs";
import { MAX_SEEDS_PER_CWD, evictSeed, isDeadSeedError, normalizeSeedCwd, pickNextSeed, readSeedPool, registerSeed, resolveSeedPoolPath } from "./deveco_seed_pool.mjs";

export const DEVECO_DATA_DIR = path.join(os.homedir(), ".local", "share", "deveco");
export const STATE_PATH = process.env.DEVECO_CTL_STATE || path.join(DEVECO_DATA_DIR, "antigravity-deveco-state.json");
export const DEFAULT_MODEL = "deveco/DeepSeek-V4.1-Flash-1017";
export const ALLOWED_MODELS = new Set(["deveco/DeepSeek-V4.1-Flash-1017"]);
export const DEFAULT_TIMEOUT_SEC = 900;

function die(msg, code = 1) { process.stderr.write(`Error: ${msg}\n`); process.exit(code); }
function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = true;
  }
  return { pos, flags };
}
export function formatBjt(ms) {
  if (!ms || !Number.isFinite(ms)) return null;
  const bjt = new Date(ms + 8 * 3600 * 1000), p = (n) => String(n).padStart(2, "0");
  return `${bjt.getUTCFullYear()}-${p(bjt.getUTCMonth() + 1)}-${p(bjt.getUTCDate())} ${p(bjt.getUTCHours())}:${p(bjt.getUTCMinutes())}:${p(bjt.getUTCSeconds())} +08:00`;
}
export function cleanDirectEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete env[k];
  return env;
}
export function resolveDevecoBinary() {
  if (process.env.DEVECO_CLI_BIN && fs.existsSync(process.env.DEVECO_CLI_BIN)) return { bin: process.env.DEVECO_CLI_BIN, argsPrefix: [], source: "env" };
  const wh = spawnSync("which", ["deveco"], { encoding: "utf8", timeout: 3000 });
  if (wh.status === 0 && wh.stdout.trim() && fs.existsSync(wh.stdout.trim())) return { bin: wh.stdout.trim(), argsPrefix: [], source: "path" };
  const npxRoot = path.join(os.homedir(), ".npm", "_npx"), hits = [];
  try {
    if (fs.existsSync(npxRoot)) for (const e of fs.readdirSync(npxRoot)) {
      const cand = path.join(npxRoot, e, "node_modules", ".bin", "deveco");
      if (fs.existsSync(cand)) hits.push({ cand, mtimeMs: fs.statSync(cand).mtimeMs });
    }
  } catch {}
  if (hits.length > 0) { hits.sort((a, b) => b.mtimeMs - a.mtimeMs); return { bin: hits[0].cand, argsPrefix: [], source: "npx-cache" }; }
  return { bin: "npx", argsPrefix: ["-y", "@deveco/deveco-code@stable"], source: "npx-live" };
}
export function resolveDevecoVersion(binInfo = resolveDevecoBinary()) {
  try {
    if (binInfo.bin && binInfo.bin !== "npx" && fs.existsSync(binInfo.bin)) {
      const realBin = fs.realpathSync(binInfo.bin); fs.accessSync(realBin, fs.constants.X_OK);
      const pkgPath = path.resolve(path.dirname(realBin), "..", "package.json");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg?.version && /\d+\.\d+/.test(String(pkg.version))) return { ok: true, version: String(pkg.version).trim(), source: "package.json" };
      }
    }
  } catch {}
  const vr = spawnSync(binInfo.bin, [...binInfo.argsPrefix, "--version"], { encoding: "utf8", timeout: 8000, cwd: os.tmpdir(), env: cleanDirectEnv() });
  const ver = (vr.stdout || "").trim();
  return { ok: vr.status === 0 && /\d+\.\d+/.test(ver), version: ver, source: "cli" };
}
export function validateDevecoModel(modelId) {
  const m = String(modelId || DEFAULT_MODEL).trim();
  if (!ALLOWED_MODELS.has(m)) throw new Error(`HARNESS_MODEL_BLOCKED: Model "${m}" not in DevEco free allowlist (${[...ALLOWED_MODELS].join(", ")}).`);
  return m;
}
export function readState(statePath = STATE_PATH) {
  const def = { totalCalls: 0, totalCost: 0, totalTokens: 0, paused: {}, updatedAt: 0 };
  try {
    if (!fs.existsSync(statePath)) return def;
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { ...def, ...raw, paused: raw.paused && typeof raw.paused === "object" ? raw.paused : {} };
  } catch { return def; }
}
export function writeState(st, statePath = STATE_PATH) {
  const lockDir = `${statePath}.lock`, tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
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
    fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, statePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    process.stderr.write(`[deveco_ctl] writeState warn: ${e?.message || e}\n`);
  } finally { if (locked) try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} }
}
export function checkPaused(modelId = DEFAULT_MODEL, state = null, nowMs = Date.now()) {
  const p = (state || readState())?.paused?.[modelId];
  if (p && Number(p.untilMs || 0) > nowMs) return { paused: true, untilMs: p.untilMs, untilBjt: formatBjt(p.untilMs), reason: p.reason || "paused" };
  return null;
}

export function buildDevecoCliArgs({ prompt, modelId = DEFAULT_MODEL, mode = "yolo", session = null, fork = false, continueLatest = false, pure = true, cwd = null } = {}) {
  const args = ["run", "-m", modelId, "--format", "json"];
  if (cwd) args.push("--dir", path.resolve(String(cwd)));
  if (pure) args.push("--pure");
  if (session) { args.push("-s", String(session)); if (fork) args.push("--fork"); }
  else if (continueLatest) args.push("-c");

  const normMode = String(mode ?? "yolo").trim().toLowerCase();
  if (normMode === "none" || normMode === "text" || normMode === "readonly" || normMode === "inspect") {
    args.push("--agent", "plan");
  } else if (normMode === "edit" || normMode === "yolo") {
    args.push("--agent", "build", "--auto");
  } else {
    throw new Error(`Invalid --mode "${mode}". Use: none | readonly | inspect | edit | yolo`);
  }
  args.push(prompt);
  const ripgrepHint = "Invalid ripgrep JSON output";
  if (prompt && !String(prompt).includes(ripgrepHint)) {
    args[args.length - 1] = `${prompt}\n[提示: 内置 grep 已禁用/损坏（${ripgrepHint}），请直接在 bash 中执行 rg 或 grep；且永远不要运行 memory dream consolidation（dream-trigger 已禁用）。]`;
  }
  return args;
}

export function resolveEffectiveStallSec({ explicitStallSec = null, prompt = "" } = {}) {
  if (explicitStallSec !== null && explicitStallSec !== undefined && Number.isFinite(Number(explicitStallSec))) return Number(explicitStallSec);
  // Path 3: outer DevEco self-orchestrates a dwf_lite workflow inside bash; no JSON until bash ends, so widen stall.
  return /dwf_lite|\.dwf\.ts|antigravity-workflow-lite/i.test(String(prompt || "")) ? 300 : 120;
}

export function evaluateDevecoTimer({ elapsedMs, silentMs, timeoutSec, stallSec = 120, graceUsed = false, graceSec = 120 } = {}) {
  if (Number(silentMs) >= Number(stallSec) * 1000) return "stall";
  if (Number(elapsedMs) >= Number(timeoutSec) * 1000) return Number(silentMs) < 30000 && !graceUsed ? "grace" : "timeout";
  return "ok";
}

export function parseDevecoNdjson(rawStdout, rawStderr = "") {
  const lines = String(rawStdout || "").split(/\r?\n/).filter((l) => l.trim());
  const textParts = [];
  let sessionId = null, totalTokens = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cost = 0;
  let error = null, stepFinished = false, sawToolUse = false, textAfterLastTool = 0;
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.sessionID && !sessionId) sessionId = ev.sessionID;
    if (ev.type === "tool_use" || ev.type === "tool" || (ev.type === "step_finish" && ev.part?.reason === "tool-calls")) {
      sawToolUse = true;
      textAfterLastTool = 0;
    }
    if (ev.type === "text" && ev.part?.text) {
      const chunk = String(ev.part.text);
      textParts.push(chunk);
      if (sawToolUse) textAfterLastTool += chunk.trim().length;
    }
    if (ev.type === "step_finish" && ev.part) {
      stepFinished = true;
      const tk = ev.part.tokens || {};
      totalTokens += Number(tk.total || 0);
      inputTokens += Number(tk.input || 0);
      outputTokens += Number(tk.output || 0);
      cacheReadTokens += Number(tk.cache?.read || 0);
      cost += Number(ev.part.cost || 0);
    }
    if (ev.type === "error") {
      error = String(ev.error?.data?.message || ev.error?.message || ev.message || JSON.stringify(ev)).slice(0, 400);
    }
  }

  if (!error && sawToolUse && textAfterLastTool === 0) error = "truncated_after_tool_use_no_final_reply";
  const text = textParts.join("");
  const ok = !error && (Boolean(text) || stepFinished);
  const authSource = [error || "", String(rawStderr || ""), !text && !stepFinished ? String(rawStdout || "") : ""].join(" ");
  const authRequired = !ok && /unauthorized|401|not logged in|实名认证|认证失败|auth.*required|authenticat|invalid.?credential|token.?expired|login/i.test(authSource);
  // finished = 见到 step_finish（模型正常收尾）；「退出阶段的 EPIPE 算不算良性」靠它把关
  return { ok, authRequired, sessionId, text, finished: stepFinished, usage: { totalTokens, inputTokens, outputTokens, cacheReadTokens, cost }, error: error || (!text && !stepFinished ? String(rawStdout || "empty_stdout").slice(0, 300) : null) };
}

// 启动碰撞（F8）：多个 CLI 同几毫秒启动时，除最先到的那个外都在开库这一步 exit 1 —— stdout 全空、没建会话，stderr 只有 database is locked
// （deveco 0.3.1 先跑 PRAGMA journal_mode = WAL 再设 busy_timeout，撞上就立刻失败）。四条同时成立才算：没超时、没成功、stdout 空、stderr 有这句话。
export function isStartupDbCollision({ timedOut = false, parsed = null, stdout = "", stderr = "" } = {}) {
  return !timedOut && !parsed?.ok && !String(stdout || "").trim() && /database is locked/i.test(String(stderr || ""));
}
// 碰撞重试要等多久：基数 × 第几次重试 + 0 到「基数 − 1」ms 的随机抖动。基数默认 1000（即任务书写的 1000×次数 + 0–999ms）；
// 自检经环境变量 DEVECO_STARTUP_RETRY_BASE_MS 把它调小（1–10000），免得每条检查白等 1–5 秒，公式不变
export const STARTUP_RETRY_BASE_MS = Math.min(10_000, Math.max(1, Number(process.env?.DEVECO_STARTUP_RETRY_BASE_MS) || 1000));
export function startupRetryDelayMs(retried, { baseMs = 1000, rand = Math.random() } = {}) {
  return baseMs * Math.max(1, Math.floor(Number(retried) || 1)) + Math.floor(rand * baseMs);
}

// 失败时把子进程的 stderr 露出来：去 ANSI、压成一行、取最后 300 字；像密钥的片段（24 位以上的字母数字串、token/key/secret 后面的长串）打码
export function stderrTail(stderr) {
  const one = String(stderr || "").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();
  return one.slice(-300).replace(/(token|key|secret)["'`]?\s*[:=]\s*["'`]?[A-Za-z0-9_\-./+=]{8,}/gi, "$1=***").replace(/[A-Za-z0-9_\-]{24,}/g, "***");
}

export function updateStateFromRun(modelId, parsed, { timedOut = false } = {}, statePath = STATE_PATH, nowMs = Date.now()) {
  const st = readState(statePath);
  st.totalCalls += 1;
  if (parsed?.ok) {
    st.totalCost = Number((st.totalCost + Number(parsed.usage?.cost || 0)).toFixed(6));
    st.totalTokens += Number(parsed.usage?.totalTokens || 0);
    delete st.paused[modelId];
  } else if (!timedOut) {
    // A single heavy task timeout must NOT pause the whole channel. Only real rate/quota/auth failures pause.
    const err = String(parsed?.error || "");
    if (/new session request|rate.?exceeded/i.test(err)) {
      // Short passive pause: a 5s burst must not bench DevEco for minutes.
      st.paused[modelId] = { untilMs: nowMs + 20 * 1000, reason: err.slice(0, 160) };
    } else if (/429|rpm|rate.?limit|too many|503|502|overloaded/i.test(err)) {
      st.paused[modelId] = { untilMs: nowMs + 60 * 1000, reason: err.slice(0, 160) };
    } else if (/quota|exhausted|实名|forbidden|403|401|unauthorized|Sign in with HUAWEI ID/i.test(err)) {
      st.paused[modelId] = { untilMs: nowMs + 30 * 60 * 1000, reason: err.slice(0, 160) };
    }
  }
  writeState(st, statePath);
  return st;
}

// 停掉整棵子进程树：deveco 是 node 包装器再拉起真正的二进制，包装器被 SIGKILL 时来不及转发，孙进程会留下来一直占着 stdout/stderr 管道。
// 先按父子关系把后代收齐再动手（父进程一死，子进程就被过继给 launchd，再按 ppid 找不到），然后从最深的往上发信号。
function killTree(pid, sig) {
  const kids = (p) => { try { return (spawnSync("pgrep", ["-P", String(p)], { encoding: "utf8", timeout: 2000 }).stdout || "").trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
  const all = [], seen = new Set();
  for (let frontier = [pid]; frontier.length; ) { const next = []; for (const p of frontier) { if (seen.has(p)) continue; seen.add(p); all.push(p); next.push(...kids(p)); } frontier = next; }
  for (const p of all.reverse()) { try { process.kill(p, sig); } catch {} }
}

export function runDevecoAsync(binInfo, cliArgs, { cwd, timeoutSec = DEFAULT_TIMEOUT_SEC, stallSec = 120, skipStagger = false, tickMs = 5000, killGraceMs = 10_000, forceResolveMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    if (!skipStagger) acquireLaunchStagger();
    const child = spawn(binInfo.bin, [...binInfo.argsPrefix, ...cliArgs], {
      cwd: cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanDirectEnv(process.env),
    });
    const startedAt = Date.now();
    let lastDataAt = startedAt, stdout = "", stderr = "", timedOut = false, stalled = false, graceUsed = false, settled = false, escalate = null, force = null;
    const effStallSec = Math.max(0.1, Number(stallSec || 120)); // 下限 0.1 秒：自检用零点几秒的桩验证停不掉的进程，线上一律是 120/300 秒
    let budgetSec = Math.max(15, Number(timeoutSec || DEFAULT_TIMEOUT_SEC));
    // 结果只落定一次：'close'（管道全部关闭）、'error'，或下面的强制落定
    const finish = (extra) => {
      if (settled) return;
      settled = true; clearInterval(ticker); clearTimeout(escalate); clearTimeout(force);
      if (extra.forced) { child.stdout.destroy(); child.stderr.destroy(); child.unref(); } // 还有进程占着管道：别让本进程挂在事件循环上
      resolve({ exitCode: 1, signal: null, forced: false, ...extra, timedOut, stalled, stallSec: effStallSec, stdout, stderr });
    };
    // 停：先 SIGTERM 直接子进程（node 包装器会转发给真正的二进制）；killGraceMs 后还没退就 SIGKILL 整棵树；
    // 停了 forceResolveMs（须大于 killGraceMs）仍有进程占着管道（'close' 一直不来）就强制落定 —— run 不许越过超时无限挂住
    const stop = () => {
      try { child.kill("SIGTERM"); } catch {}
      escalate = setTimeout(() => killTree(child.pid, "SIGKILL"), killGraceMs);
      force = setTimeout(() => finish({ exitCode: null, forced: true }), forceResolveMs);
    };
    const ticker = setInterval(() => {
      const now = Date.now();
      const verdict = evaluateDevecoTimer({ elapsedMs: now - startedAt, silentMs: now - lastDataAt, timeoutSec: budgetSec, stallSec: effStallSec, graceUsed });
      if (verdict === "grace") { graceUsed = true; budgetSec += 120; }
      else if (verdict === "stall") { stalled = true; timedOut = true; clearInterval(ticker); stop(); }
      else if (verdict === "timeout") { timedOut = true; clearInterval(ticker); stop(); }
    }, tickMs);
    child.stdout.on("data", (d) => { lastDataAt = Date.now(); stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { lastDataAt = Date.now(); stderr += d.toString("utf8"); });
    child.on("close", (code, signal) => finish({ exitCode: code ?? 1, signal: signal || null }));
    child.on("error", (err) => finish({ timedOut: false, stalled: false, stderr: String(err?.message || err) }));
  });
}

// run 是否走 fork 池：除了 --resume / --continue / --no-fork-pool，所有 mode 默认走（yolo 探针实测：plan 态种子 fork 出的子会话在
// yolo 下照常干活、种子没被写脏）；--fork-pool 继续接受，传了也不报错，但不再是前提
export function forkPoolEligible({ resume = null, continueLatest = false, noForkPool = false } = {}) {
  return !resume && !continueLatest && !noForkPool;
}

// 一次 fork 尝试结束后怎么处置种子（纯函数：self-test 与 M17 契约共用）。
// dead    = 会话已不存在（stdout 的 error 或 stderr 里带 session 语义的 not found / does not exist）→ 驱逐并回退一次；
// stalled = 静默判死且没答完 → 驱逐并回退一次；
// hung    = 答完了但到时限还不退出（F2 的挂法）→ 回答照收、种子驱逐、不回退；
// 普通超时、限流、其它失败与种子无关，不动种子。
export function judgeSeedAttempt({ seedPick = null, timedOut = false, stalled = false, parsed = null, stderr = "" } = {}) {
  if (!seedPick?.seedId) return { evict: false, fallback: false, why: "no_seed" };
  if (!parsed?.ok && isDeadSeedError(`${parsed?.error || ""}\n${stderr || ""}`)) return { evict: true, fallback: true, why: "dead" };
  if (!timedOut) return { evict: false, fallback: false, why: parsed?.ok ? "ok" : "task_failed" };
  return parsed?.ok ? { evict: true, fallback: false, why: "hung" } : stalled ? { evict: true, fallback: true, why: "stalled" } : { evict: false, fallback: false, why: "timeout" };
}

import { DEVECO_SESSION_DB, latestContinuedSessionId, verifyCleanSeed } from "./deveco_sessiondb.mjs";
export { DEVECO_SESSION_DB, latestContinuedSessionId, verifyCleanSeed };
export const stripDevecoMemoryBanner = (t) => String(t || "").replace(/^(?:💡\s*Recalled\s+\d+\s+memor(?:y|ies):[^\n]*\n*)+/i, "").trim();

// 退出阶段 EPIPE 算不算良性：要模型正常收尾（step_finish）、有完整回答，且 stderr 的最后一条「消息行」就是 EPIPE / broken pipe。
// 尾部的堆栈帧与 Node 的 unhandled-error 版式行（at … / throw er; / Emitted '…' / node:events）跳过；EPIPE 后面还有别的错误就不算。
export function benignEpipeShutdown({ parsed = null, stderr = "" } = {}) {
  if (!parsed?.ok || !parsed.finished || !String(parsed.text || "").length) return false;
  const last = String(stderr || "").split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).filter((l) => !/^\s*(at\s|throw er;|\^|Emitted '|node:internal|node:events)/.test(l)).pop() || "";
  return /EPIPE|broken pipe/i.test(last);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || cmd === "help" || flags.help) {
    return console.log(`deveco_ctl.mjs — Standalone Headless Controller for Huawei DevEco Code (default: ${DEFAULT_MODEL})
Commands: status | models | pool-resume [model|all] | seed-status [--cwd DIR] | seed-add <ses_...> --cwd DIR | seed-warm --cwd DIR [--count 3] [--gap-sec 65] [--timeout 180] | seed-evict <ses_...> [--cwd DIR] | run (--prompt TEXT | --prompt-file FILE) [--mode yolo|edit|readonly|inspect|none (default: yolo)] [--cwd DIR] [--out FILE] [--model ID] [--resume SID] [--continue] [--no-fork-pool | --fork-pool] [--ignore-pause] [--with-plugins] [--timeout S] [--stall-sec S] | self-test
Fork pool (M17): every mode reuses same-cwd seeds via "-s <seed> --fork" (cwd normalized to realpath) and skips the launch stagger, unless --resume / --continue / --no-fork-pool is given (--fork-pool is accepted and implied). It still meets "New session request rate exceeded" under account-level bursts (6s retry stays). Startup collision: same-millisecond launches fail while opening the session DB ("database is locked", exit 1, empty stdout, no session created) and are retried as-is with the same seed up to 2 times after 1s x retry + 0-999ms jitter (startupRetried; no re-pick, no extra uses). Dead / stalled / hung seeds are evicted; output carries seedId/path/attempts/firstError/startupRetried/evicted, failures add stderrTail.
Flags: --resume SID continues that session (never forks; evicts it from the pool first) | --continue resumes the latest session in cwd (never forks; evicts it from the pool first too) | --ignore-pause skips the passive channel pause | --with-plugins drops --pure | cwd defaults to the current directory, except that running from the home directory uses the system temp directory.`);
  }
  if (cmd === "self-test" || cmd === "harness-check") return (await import("./deveco_selftest.mjs")).runSelfTest();
  if (cmd === "models") return console.log(JSON.stringify({ ok: true, defaultModel: DEFAULT_MODEL, allowedModels: [...ALLOWED_MODELS] }, null, 2));

  if (cmd === "status" || cmd === "ping") {
    const binInfo = resolveDevecoBinary();
    const vr = resolveDevecoVersion(binInfo);
    const authExists = fs.existsSync(path.join(DEVECO_DATA_DIR, "auth.json"));
    const st = readState();
    const nowMs = Date.now();
    const activePauses = Object.fromEntries(Object.entries(st.paused || {}).filter(([, v]) => Number(v?.untilMs || 0) > nowMs));
    return console.log(JSON.stringify({ ok: vr.ok && authExists, cliBinary: binInfo.bin, cliSource: binInfo.source, cliVersion: vr.version, authPresent: authExists, defaultModel: DEFAULT_MODEL, totalCalls: st.totalCalls, totalCost: st.totalCost, totalTokens: st.totalTokens, activePauses }, null, 2));
  }

  if (cmd === "pool-resume") {
    const target = pos[1] || "all";
    const st = readState();
    if (target === "all") st.paused = {};
    else delete st.paused[target];
    writeState(st);
    return console.log(JSON.stringify({ ok: true, resumed: target }, null, 2));
  }

  if (cmd === "seed-status") {
    const st = readSeedPool(), key = flags.cwd ? normalizeSeedCwd(String(flags.cwd)) : null;
    if (!key) return console.log(JSON.stringify({ ok: true, poolPath: resolveSeedPoolPath(), byCwd: st.byCwd }, null, 2));
    // 没有这个桶也给一个空桶（形状与有桶一致，免得调用方按 .seeds 取值时炸）；同一个目录只是大小写写法不同的桶单独列出（B12/B18）
    const caseVariants = Object.keys(st.byCwd).filter((k) => k !== key && k.toLowerCase() === key.toLowerCase());
    return console.log(JSON.stringify({ ok: true, poolPath: resolveSeedPoolPath(), byCwd: { [key]: st.byCwd[key] || { cursor: 0, lastCreatedAtMs: 0, seeds: [] } }, ...(caseVariants.length ? { caseVariantBuckets: caseVariants } : {}) }, null, 2));
  }

  if (cmd === "seed-add") {
    if (!pos[1] || !flags.cwd) die("Usage: deveco_ctl.mjs seed-add <ses_...> --cwd <dir>");
    // 只有干净的 1 轮种子才能进池：入池前只读查库，不是干净的直接拒绝、非 0 退出（B3）
    const normCwd = normalizeSeedCwd(String(flags.cwd)), verdict = verifyCleanSeed(String(pos[1]), normCwd);
    if (!verdict.ok) {
      console.log(JSON.stringify({ ok: false, seedId: String(pos[1]), cwd: normCwd, why: verdict.why, detail: verdict.detail || null, hint: "seed-add only takes a clean 1-turn session created in this exact directory; use seed-warm to make one" }, null, 2));
      return process.exit(4);
    }
    let reg;
    try { reg = registerSeed({ id: String(pos[1]), cwd: normCwd }); } catch (e) { reg = { ok: false, why: "register_failed", detail: String(e?.message || e).slice(0, 160) }; } // 锁超时、磁盘满…也要给出一行 JSON，别让调用方只拿到 Fatal
    console.log(JSON.stringify({ ok: reg.ok !== false, ...reg, poolPath: resolveSeedPoolPath() }, null, 2));
    return reg.ok === false ? process.exit(5) : undefined;
  }

  // seed-evict <ses_...> [--cwd DIR]：把一颗种子移出池（不带 --cwd 时所有桶都删）。挂死的种子不会自己好，靠这条人工清理。
  if (cmd === "seed-evict") {
    if (!pos[1]) die("Usage: deveco_ctl.mjs seed-evict <ses_...> [--cwd <dir>]");
    return console.log(JSON.stringify({ ok: true, ...evictSeed({ id: String(pos[1]), cwd: flags.cwd ? String(flags.cwd) : null }), poolPath: resolveSeedPoolPath() }, null, 2));
  }

  if (cmd === "seed-warm") {
    if (!flags.cwd) die("Usage: deveco_ctl.mjs seed-warm --cwd <dir> [--count 3] [--gap-sec 65] [--timeout 180]");
    const count = flags.count === true ? NaN : Number(flags.count ?? 3), gapSec = Number(flags["gap-sec"] ?? 65), warmTimeoutSec = Number(flags.timeout ?? 180);
    if (!Number.isInteger(count) || count < 1 || count > MAX_SEEDS_PER_CWD || !Number.isFinite(gapSec) || gapSec < 0 || !Number.isFinite(warmTimeoutSec) || warmTimeoutSec < 15) die("seed-warm: --count must be an integer in 1..8, --gap-sec a number >= 0, --timeout a number >= 15");
    const cwd = normalizeSeedCwd(String(flags.cwd)), gapMs = Math.round(gapSec * 1000), binInfo = resolveDevecoBinary(), made = [], failed = [];
    for (let i = 0; i < count; i++) {
      if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      const raw = await runDevecoAsync(binInfo, ["run", "-m", DEFAULT_MODEL, "--format", "json", "--dir", cwd, "--pure", "--agent", "plan", "Reply ONLY OK"], { cwd, timeoutSec: warmTimeoutSec, stallSec: 120 });
      const parsed = parseDevecoNdjson(raw.stdout, raw.stderr);
      // 三道门都过才入池：调用成功、回复就是一个 OK、库里确实只有 1 个 user 轮且 0 个工具调用（B3/B8）
      const cleanReply = stripDevecoMemoryBanner(parsed.text);
      const verdict = !parsed.ok ? { ok: false, why: String(parsed.error || `exit_${raw.exitCode}`).slice(0, 160) }
        : cleanReply !== "OK" ? { ok: false, why: `reply_not_ok:${JSON.stringify(cleanReply.slice(0, 40))}` }
        : verifyCleanSeed(parsed.sessionId, cwd);
      let regErr = "";
      if (verdict.ok) { try { registerSeed({ id: parsed.sessionId, cwd }); } catch (e) { regErr = String(e?.message || e).slice(0, 120); } }
      if (verdict.ok && !regErr) made.push(parsed.sessionId);
      else { failed.push({ turn: i + 1, sessionId: parsed.sessionId || null, why: regErr ? "register_failed:" + regErr : verdict.why }); process.stderr.write(`[seed-warm] turn ${i + 1} not registered: ${regErr ? "register_failed:" + regErr : verdict.why}\n`); }
    }
    console.log(JSON.stringify({ ok: made.length === count, cwd, created: made.length, requested: count, seeds: made, failed, poolPath: resolveSeedPoolPath() }, null, 2));
    if (made.length < count) process.exit(1); // 没暖够就是没暖够，不许报成功（B8）
    return;
  }

  if (cmd === "run") {
    let prompt = flags.prompt ? String(flags.prompt) : "";
    if (flags["prompt-file"]) prompt = fs.readFileSync(String(flags["prompt-file"]), "utf8");
    if (!prompt.trim()) die("Usage: deveco_ctl.mjs run (--prompt TEXT | --prompt-file FILE) [--mode readonly|edit|none] [--cwd DIR] [--out FILE]");

    let modelId;
    try { modelId = validateDevecoModel(flags.model); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }

    if (!flags["ignore-pause"]) {
      const p = checkPaused(modelId);
      if (p) {
        console.log(JSON.stringify({ ok: false, reason: "POOL_PAUSED_NO_QUOTA", model: modelId, ...p }, null, 2));
        process.exit(6);
      }
    }

    const binInfo = resolveDevecoBinary();
    // cwd 一律归一成 realpath：--dir、spawn.cwd、种子桶键用的是同一个写法，fork 请求的目录与种子创建时逐字一致
    const cwd = normalizeSeedCwd(flags.cwd ? String(flags.cwd) : process.cwd() !== os.homedir() ? process.cwd() : os.tmpdir());
    const baseOpts = { prompt, modelId, mode: String(flags.mode || "yolo"), continueLatest: Boolean(flags.continue), pure: !flags["with-plugins"], cwd };
    const timeoutSec = flags.timeout ? Number(flags.timeout) : DEFAULT_TIMEOUT_SEC;
    const stallSec = resolveEffectiveStallSec({ explicitStallSec: flags["stall-sec"], prompt });
    // 先把参数拼好（非法 --mode 在这一步就抛），再取种子：没跑成的运行不白白消耗一次轮转
    let cliArgs = buildDevecoCliArgs({ ...baseOpts, session: flags.resume ? String(flags.resume) : null });
    // seedId / path(new|resume|fork|fallback) / attempts / firstError / startupRetried / evicted 全部写进输出，fork 这一路走得怎么样不用靠池文件反推
    const meta = { seedId: null, path: flags.resume ? "resume" : "new", attempts: 0, firstError: null, evicted: null, evictReason: null, rateLimitRetried: false, startupRetried: 0 };
    // 种子池只是加速器：取种子、驱逐任何一步抛错（池目录不可写、锁超时、磁盘满…）都降级成普通新建会话，不让它成为派单的单点故障
    const seedOp = (what, fn) => { try { return fn(); } catch (e) { process.stderr.write(`[deveco_ctl] seed pool ${what} failed, continuing without it: ${e?.message || e}\n`); return null; } };
    if (flags.resume) {
      // 续写（-s 不带 --fork）会把任务轮写进会话：这个 id 若还在池里，先驱逐，别让种子变脏
      if (seedOp("evict-before-resume", () => evictSeed({ id: String(flags.resume), cwd: null }))?.removed > 0) { meta.evicted = String(flags.resume); meta.evictReason = "resume"; }
    } else if (baseOpts.continueLatest) {
      // -c 续写的是同目录最近更新的顶层会话（刚暖完种子时就是最新的那颗）：它在池里就先驱逐，续写会把任务轮写进去
      const latest = seedOp("lookup-before-continue", () => latestContinuedSessionId(cwd));
      if (latest?.id && seedOp("evict-before-continue", () => evictSeed({ id: latest.id, cwd }))?.removed > 0) { meta.evicted = latest.id; meta.evictReason = "continue"; }
    } else if (forkPoolEligible({ noForkPool: Boolean(flags["no-fork-pool"]) })) {
      const pick = seedOp("pick", () => pickNextSeed({ cwd }));
      if (pick?.seedId) { meta.seedId = pick.seedId; meta.path = "fork"; cliArgs = buildDevecoCliArgs({ ...baseOpts, session: pick.seedId, fork: true }); }
    }
    const forkMeta = () => ({ seedId: meta.seedId, path: meta.path, attempts: meta.attempts, firstError: meta.firstError, evicted: meta.evicted, evictReason: meta.evictReason, rateLimitRetried: meta.rateLimitRetried, startupRetried: meta.startupRetried });
    const t0 = Date.now();
    let skipStag = meta.path === "fork", fellBack = false, raw, parsed;
    for (;;) {
      raw = await runDevecoAsync(binInfo, cliArgs, { cwd, timeoutSec, stallSec, skipStagger: skipStag });
      meta.attempts += 1;
      parsed = parseDevecoNdjson(raw.stdout, raw.stderr);
      if (!meta.firstError && !parsed.ok) meta.firstError = String(parsed.error || (raw.timedOut ? (raw.stalled ? "stalled" : "timeout") : `exit_${raw.exitCode}`)).slice(0, 200);
      if (isStartupDbCollision({ timedOut: raw.timedOut, parsed, stdout: raw.stdout, stderr: raw.stderr })) {
        if (meta.firstError === "empty_stdout") meta.firstError = "startup_db_locked";
        // 开库碰撞（F8）：CLI 还没建会话就死了，同一份参数、同一颗种子原样重来（不重取种子、不加 uses、不驱逐、不回退），最多 2 次；等 1s×次数 + 0–999ms 抖动，把同批撞在一起的几路错开
        if (meta.startupRetried < 2) {
          meta.startupRetried += 1;
          const waitMs = startupRetryDelayMs(meta.startupRetried, { baseMs: STARTUP_RETRY_BASE_MS });
          process.stderr.write(`[deveco_ctl] deveco 启动时开库被锁（database is locked，尚未建会话），${waitMs}ms 后原样重试 ${meta.startupRetried}/2\n`);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }
      const act = judgeSeedAttempt({ seedPick: meta.path === "fork" ? meta : null, timedOut: raw.timedOut, stalled: raw.stalled, parsed, stderr: raw.stderr });
      if (act.evict) { meta.evicted = meta.seedId; meta.evictReason = act.why; seedOp("evict", () => evictSeed({ id: meta.seedId, cwd })); }
      if (act.fallback && !fellBack) { fellBack = true; meta.path = "fallback"; skipStag = false; cliArgs = buildDevecoCliArgs({ ...baseOpts, session: null }); continue; } // 种子坏了：只回退一次到普通新建会话
      if (!raw.timedOut && !parsed.ok && /new session request|rate.?exceeded/i.test(String(parsed.error || "")) && !meta.rateLimitRetried) { meta.rateLimitRetried = true; skipStag = false; await new Promise((r) => setTimeout(r, 6000)); continue; } // 限流：等 6 秒原样重试一次；重试不再跳过启动错峰
      break;
    }
    const durationMs = Date.now() - t0;
    const lingered = Boolean(raw.timedOut && parsed.ok); // 答完了、只是进程没按时退出
    // 续写会把任务轮写进会话：非 fork 这一路跑完再看一眼，本次写过的会话若还在池里就驱逐（开跑前的驱逐没赶上时兜底）
    if (meta.path !== "fork" && parsed.sessionId && seedOp("evict-dirtied", () => evictSeed({ id: parsed.sessionId, cwd: null }))?.removed > 0) { meta.evicted = parsed.sessionId; meta.evictReason = "dirtied"; }

    if (raw.timedOut && !parsed.ok) {
      updateStateFromRun(modelId, { ok: false, error: "timeout" }, { timedOut: true, timeoutSec });
      console.log(JSON.stringify({ ok: false, reason: raw.stalled ? "STALLED" : "TIMEOUT", stalled: Boolean(raw.stalled), model: modelId, sessionId: parsed.sessionId, timeoutSec, stallSec, durationMs, lingered: false, exitCode: raw.exitCode ?? null, signal: raw.signal || null, forced: Boolean(raw.forced), stderrTail: stderrTail(raw.stderr), ...forkMeta() }, null, 2));
      process.exit(124);
    }

    if (parsed.authRequired) {
      updateStateFromRun(modelId, parsed);
      console.log(JSON.stringify({ ok: false, reason: "AUTH_REQUIRED", model: modelId, sessionId: parsed.sessionId, hint: "Run deveco in a clean directory without proxy to refresh Huawei OAuth login.", ...forkMeta() }, null, 2));
      process.exit(3);
    }

    updateStateFromRun(modelId, parsed);
    const outFile = flags.out ? String(flags.out) : "";
    if (outFile && parsed.text) {
      fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
      fs.writeFileSync(outFile, parsed.text, "utf8");
    }
    // 退出阶段的 EPIPE 是良性的，但只在「模型正常收尾（step_finish）+ 有完整回答 + stderr 最后一条消息就是 EPIPE/broken pipe」时才认；
    // 滞留（lingered）的进程是我们自己停掉的，退出码不作数；其它非 0 退出照常失败
    const benignShutdownEpipe = benignEpipeShutdown({ parsed, stderr: raw.stderr });
    const ok = parsed.ok && (raw.exitCode === 0 || lingered || benignShutdownEpipe);
    console.log(JSON.stringify({ ok, transport: "deveco-cli", model: modelId, sessionId: parsed.sessionId, cwd, durationMs, usage: parsed.usage, replyChars: parsed.text.length, forked: meta.path === "fork", lingered, exitCode: raw.exitCode, signal: raw.signal || null, forced: Boolean(raw.forced), ...forkMeta(), ...(outFile ? { outFile, replyPreview: parsed.text.slice(0, 400) } : { result: parsed.text }), ...(ok ? {} : { error: parsed.error || raw.stderr.slice(0, 300), stderrTail: stderrTail(raw.stderr) }) }, null, 2));
    if (!ok) process.exit(1);
    if (raw.forced) process.exit(0); // 强制落定：可能还有进程占着管道，别让本进程挂在事件循环上
    return;
  }

  die(`Unknown command: ${cmd}`);
}

const isCli = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })();
if (isCli) main().catch((e) => (process.stderr.write(`Fatal: ${e?.message || e}\n`), process.exit(1)));
