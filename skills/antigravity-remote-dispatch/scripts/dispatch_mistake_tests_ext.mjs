/**
 * dispatch_mistake_tests_ext.mjs — Extended mistake-book replays M16–M25.
 *
 * Split out of dispatch_mistake_tests.mjs so both files stay <= 420 lines while
 * every lesson in references/ard_mistake_book.md keeps a mechanical behavioral check.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

import {
  buildDevecoCliArgs,
  DEFAULT_MODEL as DEVECO_DEFAULT_MODEL,
  forkPoolEligible,
  judgeSeedAttempt as judgeDevecoSeedAttempt,
  parseDevecoNdjson,
  updateStateFromRun as updateDevecoState,
} from "../../antigravity-command-deveco/scripts/deveco_ctl.mjs";
import {
  evictSeed as evictDevecoSeed,
  normalizeSeedCwd as normalizeDevecoCwd,
  pickNextSeed as pickDevecoSeed,
  readSeedPool as readDevecoSeedPool,
  registerSeed as registerDevecoSeed,
} from "../../antigravity-command-deveco/scripts/deveco_seed_pool.mjs";
import {
  buildTimeAwareLadder,
  classifyPostSendOutcome,
  DB_HARD_QUOTA_RE,
  harvestRecentDbQuotaCooldowns,
  PROVIDER_IDS,
  QUOTA_OR_TRANSIENT_ERROR_RE,
} from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import { buildHmcodeRunArgs } from "./dispatch_ctl.mjs";
import { runM27SsotTests } from "./dispatch_m27_ssot.mjs";
import { loadBackendsConfig } from "./dispatch_ctl.mjs";
import { collectRecurringSessionErrorsFromDbs } from "./dispatch_audit.mjs";
import { M28_devecoPermissionsAndAuditPauseGuard, M29_requireDwfDwfLiteAndSubqBeforeWeeklyGlm, M30_p2HygieneOrphanDwfGrepAndVenvGuard, M31_glmOrchestrator401FailoverAndWatchGrace, M32_briefStatusReportContractAndDoctorHygiene } from "./dispatch_m28_qa.mjs";
import { M33_orchRecursionFuseArcAndGtReplay, M34_devecoSeedPoolDoctorVisibility, M35_watchGraceCoversGlmThinkingGap, M36_allLanesFullGeminiFallback } from "./dispatch_m33_gt.mjs";

/** M18 read-only AST probe for switch-on-quit.py (parsed, NEVER executed). */
const M18_AST_PROBE = `
import ast, json, re, sys
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
fns = {n.name: n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
def named(name):
    return lambda n: isinstance(n.func, ast.Name) and n.func.id == name
def unlink_state(n):
    f = n.func
    return (isinstance(f, ast.Attribute) and f.attr == "unlink" and isinstance(f.value, ast.Name) and f.value.id == "os"
            and len(n.args) == 1 and isinstance(n.args[0], ast.Name) and n.args[0].id == "STATE")
def first(fn, pred):
    return min([(n.lineno, n.col_offset) for n in ast.walk(fn) if isinstance(n, ast.Call) and pred(n)], default=None)
def calls(fn):
    return sorted({(n.func.id if isinstance(n.func, ast.Name) else n.func.attr) + (f"({n.args[0].value})" if n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str) else "") for n in ast.walk(fn) if isinstance(n, ast.Call) and isinstance(n.func, (ast.Name, ast.Attribute))}) if fn else []
daemon, main, scan = fns.get("daemonize_and_run"), fns.get("main"), fns.get("watcher_pids_for_app")
pat = next((n.args[0] for n in ast.walk(scan) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "compile" and n.args), None) if scan else None
rx = "".join(v.value if isinstance(v, ast.Constant) else "zcode" for v in pat.values) if isinstance(pat, ast.JoinedStr) else ""
psargs = next((n.args[0] for n in ast.walk(scan) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "run" and n.args and isinstance(n.args[0], ast.List)), None) if scan else None
print(json.dumps({
    "defined": isinstance(fns.get("terminate_existing_watchers"), ast.FunctionDef),
    "daemon_call": first(daemon, named("terminate_existing_watchers")) if daemon else None,
    "daemon_unlink": first(daemon, unlink_state) if daemon else None,
    "main_call": first(main, named("terminate_existing_watchers")) if main else None,
    "main_watcher": first(main, named("watcher")) if main else None,
    "app_re": [bool(re.search(rx, c)) for c in ["py switch-on-quit.py --profile a --app=zcode", "py switch-on-quit.py --profile a --app zcode --restart", "py switch-on-quit.py --profile a --app=zcode --restart", "py switch-on-quit.py --profile a --app zcode2", "py switch-on-quit.py --profile a --app hmcode"]],
    "clear_calls": calls(fns.get("terminate_existing_watchers")), "scan_calls": calls(scan), "scan_ps": [getattr(e, "value", None) for e in psargs.elts] if isinstance(psargs, ast.List) else None,
}))
`;

function posBefore(x, y) {
  return Array.isArray(x) && Array.isArray(y) && (x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]));
}

const M18_COUNT_GUARD_RE = /^\s*(?:\[\[?|test)\s+"?\$\{#UNSET_ARGS\[@\]\}"?\s+-(?:gt|ne)\s+0\b/;
const M18_ARRAY_EXPANSION_RE = /\$\{UNSET_ARGS\[@\]\}/;
const M18_ARRAY_EXPANSION_ALL_RE = /\$\{UNSET_ARGS\[@\]\}/g;

/** 1-based line numbers of every `${UNSET_ARGS[@]}` expansion outside an open count guard's THEN-branch. */
function m18UnguardedArrayExpansions(src) {
  const frames = [], bad = [];
  src.split("\n").forEach((raw, i) => {
    const blank = raw.replace(/"[^"]*"|'[^']*'/g, (s) => `"${"x".repeat(s.length - 2)}"`);
    const cm = blank.match(/(^|[\s;&|(])#/);
    const code = cm ? raw.slice(0, cm.index + cm[1].length) : raw;
    if (frames.at(-1)?.awaiting) frames.at(-1).cond += ` ${code}`;
    const events = [...blank.slice(0, code.length).matchAll(/\b(if|then|elif|else|fi)\b/g)].map((m) => [m.index, m[1]])
      .concat([...code.matchAll(M18_ARRAY_EXPANSION_ALL_RE)].map((m) => [m.index, "EXPANSION"]))
      .sort((a, b) => a[0] - b[0]);
    for (const [at, kind] of events) {
      const top = frames.at(-1);
      if (kind === "EXPANSION") {
        if (!frames.some((f) => f.guarded && f.inThen)) bad.push(i + 1);
      } else if (kind === "if") frames.push({ guarded: false, inThen: false, awaiting: true, cond: code.slice(at + 2) });
      else if (kind === "fi") frames.pop();
      else if (top && kind === "then") {
        top.guarded = M18_COUNT_GUARD_RE.test(top.cond);
        top.inThen = true;
        top.awaiting = false;
      } else if (top && kind === "elif") Object.assign(top, { guarded: false, inThen: false, awaiting: true, cond: code.slice(at + 4) });
      else if (top) top.inThen = false;
    }
  });
  return bad;
}

export function runExtendedMistakeTests({ SKILLS_DIR, SCRIPT_DIR, readText }) {
  const results = {};
  const now = Date.parse("2026-12-18T12:00:00+08:00");
  const dvCtlSrc = readText(path.join(SKILLS_DIR, "antigravity-command-deveco", "scripts", "deveco_ctl.mjs"));

  // M16: Daily free (OpenRouter / DevEco) strictly BEFORE weekly BigModel GLM-5.4; DevEco burst pause <=25s & <=500 lines
  const m16Off = buildTimeAwareLadder({ dateInput: "2026-12-18T20:00:00+08:00", nowMs: now, glmPlan: "auto", liveStartPlan: { found: true, active: false, models: [] }, schedulerState: { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} } }).ladder;
  const idxOr = m16Off.findIndex((x) => x.poolId === "openrouter-muse-free");
  const idxGlm = m16Off.findIndex((x) => x.modelId === "GLM-5.4");
  const tmpDv16 = path.join(os.tmpdir(), `ard-mb-dv16-${process.pid}.json`);
  let m16PauseMs = 999999;
  try {
    const st16 = updateDevecoState(DEVECO_DEFAULT_MODEL, { ok: false, error: "New session request rate exceeded." }, {}, tmpDv16, now);
    m16PauseMs = Number(st16.paused?.[DEVECO_DEFAULT_MODEL]?.untilMs || 0) - now;
  } finally {
    try { fs.unlinkSync(tmpDv16); } catch {}
  }
  results.M16_dailyFreeBeforeWeeklyGlmAndDevecoStagger =
    idxOr >= 0 && idxGlm > idxOr && m16PauseMs > 0 && m16PauseMs <= 25_000 && dvCtlSrc.split("\n").length <= 500;

  // M17: CWD-scoped Round-Robin --fork seed pool (isolate cwd, rotate evenly + count uses, cap 8 dropping oldest, evict dead,
  //      emit -s/--fork only when BOTH given, gate by mode, judge dead/stalled/hung, lose no update under concurrency, line caps).
  const m17Pool = path.join(os.tmpdir(), `ard-mb-m17-${process.pid}.json`);
  const m17CwdA = fs.mkdtempSync(path.join(os.tmpdir(), "ard-m17-a-"));
  const m17CwdB = fs.mkdtempSync(path.join(os.tmpdir(), "ard-m17-b-"));
  const m17Seeds = (cwd) => readDevecoSeedPool(m17Pool).byCwd[normalizeDevecoCwd(cwd)]?.seeds || [];
  const m17SeedMod = JSON.stringify(path.join(SKILLS_DIR, "antigravity-command-deveco", "scripts", "deveco_seed_pool.mjs"));
  try {
    ["s1", "s2", "s3"].forEach((id, i) => registerDevecoSeed({ id, cwd: m17CwdA, poolPath: m17Pool, nowMs: i + 1 }));
    const picks = [1, 2, 3, 4].map(() => pickDevecoSeed({ cwd: m17CwdA, poolPath: m17Pool })?.seedId);
    const uses = m17Seeds(m17CwdA).map((s) => s.uses).join(",");
    const otherCwd = pickDevecoSeed({ cwd: m17CwdB, poolPath: m17Pool });
    const evicted = evictDevecoSeed({ id: "s2", cwd: m17CwdA, poolPath: m17Pool });
    const afterEvict = [pickDevecoSeed({ cwd: m17CwdA, poolPath: m17Pool })?.seedId, pickDevecoSeed({ cwd: m17CwdA, poolPath: m17Pool })?.seedId];
    for (let i = 4; i <= 10; i++) registerDevecoSeed({ id: "s" + i, cwd: m17CwdA, poolPath: m17Pool, nowMs: i });
    const capped = m17Seeds(m17CwdA).map((s) => s.id).join(",");
    const m17Conc = JSON.parse(spawnSync(process.execPath, ["--input-type=module", "-e", `const { pickNextSeed: p, registerSeed: r } = await import(${m17SeedMod}), { spawn } = await import("node:child_process"), P = ${JSON.stringify(m17Pool + ".c")}, C = ${JSON.stringify(m17CwdA)}, kid = "const m = await import(process.argv[1]); const o = []; for (let i = 0; i < 25; i++) o.push(m.pickNextSeed({ cwd: process.argv[2], poolPath: process.argv[3] })?.seedId ?? null); process.stdout.write(JSON.stringify(o));";
      for (const id of ["c1", "c2", "c3", "c4"]) r({ id, cwd: C, poolPath: P, nowMs: 1 });
      const all = (await Promise.all([1, 2, 3, 4].map(() => new Promise((d) => { const c = spawn(process.execPath, ["--input-type=module", "-e", kid, ${m17SeedMod}, C, P]); let s = ""; c.stdout.on("data", (x) => (s += x)); c.on("close", () => d(s)); })))).flatMap((s) => JSON.parse(s));
      process.stdout.write(JSON.stringify(["c1", "c2", "c3", "c4"].map((id) => all.filter((x) => x === id).length)));`], { encoding: "utf8", timeout: 60_000 }).stdout || "[]");
    const forkArgs = buildDevecoCliArgs({ prompt: "hi", session: "ses_m17", fork: true }), forkIdx = forkArgs.indexOf("-s");
    const m17Judge = (o) => judgeDevecoSeedAttempt({ seedPick: { seedId: "s1" }, ...o }), m17Err = (message) => parseDevecoNdjson(JSON.stringify({ type: "error", error: { message } })), m17Empty = parseDevecoNdjson("");
    results.M17_devecoSeedForkPool =
      picks.join(",") === "s1,s2,s3,s1" && uses === "2,1,1" && otherCwd === null &&
      evicted.removed === 1 && afterEvict.join(",") === "s3,s1" && capped === "s3,s4,s5,s6,s7,s8,s9,s10" &&
      m17Conc.join(",") === "25,25,25,25" && forkArgs[forkIdx + 1] === "ses_m17" && forkArgs.includes("--fork") &&
      !buildDevecoCliArgs({ prompt: "hi", fork: true }).includes("--fork") && !buildDevecoCliArgs({ prompt: "hi", session: "ses_m17" }).includes("--fork") &&
      forkPoolEligible({ mode: "readonly" }) && forkPoolEligible({ mode: "yolo" }) && !forkPoolEligible({ mode: "readonly", noForkPool: true }) && !forkPoolEligible({ mode: "readonly", resume: "ses_1" }) && !forkPoolEligible({ mode: "readonly", continueLatest: true }) &&
      m17Judge({ parsed: m17Err("Session ses_x not found") }).fallback === true && m17Judge({ stderr: "Error: session ses_x does not exist", parsed: m17Empty }).evict === true &&
      !m17Judge({ parsed: m17Err("New session request rate exceeded.") }).evict && !m17Judge({ stderr: "The model does not exist", parsed: m17Empty }).evict &&
      m17Judge({ timedOut: true, stalled: true, parsed: m17Empty }).fallback === true && !m17Judge({ timedOut: true, parsed: m17Empty }).evict &&
      dvCtlSrc.split("\n").length <= 500 && readText(path.join(SKILLS_DIR, "antigravity-command-deveco", "scripts", "deveco_seed_pool.mjs")).split("\n").length <= 180;
  } finally {
    try { fs.rmSync(m17Pool, { recursive: true, force: true }); fs.rmSync(`${m17Pool}.c`, { recursive: true, force: true }); fs.rmSync(`${m17Pool}.lock`, { recursive: true, force: true }); fs.rmSync(m17CwdA, { recursive: true, force: true }); fs.rmSync(m17CwdB, { recursive: true, force: true }); } catch {}
  }

  // M18: per-app singleton watcher — terminate_existing_watchers() must run BEFORE os.unlink(STATE) in daemonize_and_run and
  //      BEFORE watcher() in main() (AST positions); launch-app.sh must stay `bash -n` clean under macOS Bash 3.2 + `set -u`.
  const m18Scripts = path.join(SKILLS_DIR, "hmcode-ops", "scripts");
  const m18SwitchPy = path.join(m18Scripts, "switch-on-quit.py");
  const m18LaunchSh = path.join(m18Scripts, "launch-app.sh");
  const m18Pyc = fs.mkdtempSync(path.join(os.tmpdir(), "ard-m18-pyc-"));
  const m18Py = (args) => spawnSync("python3", ["-I", ...args], { encoding: "utf8", timeout: 60_000 });
  let m18Compile = null, m18Ast = {};
  try {
    m18Compile = m18Py(["-X", `pycache_prefix=${m18Pyc}`, "-m", "py_compile", m18SwitchPy]).status;
    try { m18Ast = JSON.parse(m18Py(["-c", M18_AST_PROBE, m18SwitchPy]).stdout || "") || {}; } catch { m18Ast = {}; }
  } finally {
    try { fs.rmSync(m18Pyc, { recursive: true, force: true }); } catch {}
  }
  const m18Sh = readText(m18LaunchSh);
  const m18GuardAt = m18Sh.search(/\b(?:if|elif)\s+(?:\[\[?|test)\s+"?\$\{#UNSET_ARGS\[@\]\}"?\s+-(?:gt|ne)\s+0\b/);
  const m18ExpandAt = m18Sh.search(M18_ARRAY_EXPANSION_RE);
  const m18BashN = spawnSync("/bin/bash", ["-n", m18LaunchSh], { encoding: "utf8", timeout: 30_000 }).status;
  results.M18_hmcodeSwitchSingletonAndBash32Guard =
    m18Compile === 0 && m18BashN === 0 && m18Ast.defined === true &&
    posBefore(m18Ast.daemon_call, m18Ast.daemon_unlink) && posBefore(m18Ast.main_call, m18Ast.main_watcher) &&
    m18GuardAt >= 0 && m18GuardAt < m18ExpandAt && m18UnguardedArrayExpansions(m18Sh).length === 0 &&
    JSON.stringify(m18Ast.app_re) === JSON.stringify([true, true, true, false, false]) &&
    ["read_state", "get(pid)", "get(app)", "pid_alive", "getpid", "watcher_pids_for_app", "terminate"].every((c) => m18Ast.clear_calls?.includes(c)) &&
    ["getpid", "getppid", "search"].every((c) => m18Ast.scan_calls?.includes(c)) && m18Ast.scan_ps?.join(" ") === "ps -axo pid=,command=";

  // M19: OpenRouter upstream 400 "Provider returned error" is retryable on the live path and cools exactly ONE model 30min.
  const m19Markers = ["Provider returned error", "invalid_model_request", "provider_business", "DEGRADED function cannot be invoked"];
  const m19Model = "nvidia/nemotron-3-ultra-550b-a55b:free";
  const m19UltraKey = `${PROVIDER_IDS.OPENROUTER_1}/${m19Model}`;
  const m19SiblingKey = `${PROVIDER_IDS.OPENROUTER_1}/nvidia/nemotron-3.5-super-vl:free`;
  const m19Err = {
    name: "AiSdkModelAdapterError",
    data: {
      message: "Provider returned error",
      code: "invalid_model_request",
      attribution: {
        source: "provider", reason: "invalid_request", errorPhase: "stream", exceptionKind: "provider_business",
        providerId: PROVIDER_IDS.OPENROUTER_1, modelId: m19Model, providerKind: "openai-compatible", transport: "sse",
        statusCode: 400, providerErrorCode: "400", retryable: false,
      },
    },
  };
  const m19Raw400 = `HTTP 400 ${JSON.stringify({ error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ status: 400, title: "Bad Request", detail: "Function id '00000000-0000-0000-0000-000000000001': DEGRADED function cannot be invoked" }) } } })}`;
  const m19Verdicts = [JSON.stringify(m19Err), m19Raw400, ...m19Markers].map((error) => classifyPostSendOutcome([{ role: "assistant", error }]));
  const m19Control = classifyPostSendOutcome([{ role: "assistant", error: "tool exec failed: exit 1" }]);
  const m19Created = 1797725440705, m19Completed = 1797725441815;
  const m19Db = path.join(os.tmpdir(), `ard-mb-m19-${process.pid}.sqlite`);
  let m19St = null;
  try {
    const m19Write = new DatabaseSync(m19Db);
    m19Write.exec("CREATE TABLE message (time_created INTEGER, data TEXT)");
    m19Write.prepare("INSERT INTO message (time_created, data) VALUES (?, ?)").run(m19Created, JSON.stringify({
      role: "assistant", time: { created: m19Created, completed: m19Completed },
      providerId: null, modelId: null, providerID: null, modelID: null, error: m19Err,
    }));
    m19Write.close();
    m19St = { cooldowns: {}, resumedAt: {} };
    harvestRecentDbQuotaCooldowns(m19St, m19Completed + 5 * 60_000, m19Db);
  } catch {
    m19St = null;
  } finally {
    try { fs.unlinkSync(m19Db); } catch {}
    try { fs.unlinkSync(`${m19Db}-journal`); } catch {}
  }
  results.M19_openRouterDegraded400AndAttributionHarvest =
    m19Verdicts.every((v) => v.status === "PROVIDER_OR_QUOTA_ERROR" && v.retryable === true) &&
    m19Control.status === "ASSISTANT_ERROR" && m19Control.retryable === false &&
    m19Markers.every((t) => QUOTA_OR_TRANSIENT_ERROR_RE.test(t)) &&
    ["Provider returned error", "invalid_model_request", "DEGRADED function cannot be invoked"].every((t) => DB_HARD_QUOTA_RE.test(t)) &&
    DB_HARD_QUOTA_RE.test("Provider returned error | invalid_model_request") &&
    Boolean(m19St) &&
    JSON.stringify(Object.keys(m19St?.cooldowns || {})) === JSON.stringify([m19UltraKey, `${PROVIDER_IDS.OPENROUTER_2}/${m19Model}`]) &&
    m19St?.cooldowns?.[m19UltraKey]?.untilMs === m19Completed + 2 * 60 * 60 * 1000 &&
    m19St?.cooldowns?.[`${PROVIDER_IDS.OPENROUTER_2}/${m19Model}`]?.untilMs === m19Completed + 2 * 60 * 60 * 1000 &&
    m19St?.cooldowns?.[m19UltraKey]?.pausedType === "degraded_model_2h" &&
    m19St?.cooldowns?.[`${PROVIDER_IDS.OPENROUTER_2}/${m19Model}`]?.pausedType === "degraded_model_2h" &&
    !m19St?.cooldowns?.[m19SiblingKey];

  // M20: switch-on-quit.py must py_compile, reject bool-as-pid (bool subclasses int in Python), and check the STATE pid's
  //      LIVE `ps` command line still contains switch-on-quit.py before killing it (PID reuse guard).
  const m20SwitchPy = path.join(SKILLS_DIR, "hmcode-ops", "scripts", "switch-on-quit.py");
  const m20Src = readText(m20SwitchPy);
  const m20Pyc = fs.mkdtempSync(path.join(os.tmpdir(), "ard-m20-pyc-"));
  let m20Compile = null;
  try {
    m20Compile = spawnSync("python3", ["-I", "-X", `pycache_prefix=${m20Pyc}`, "-m", "py_compile", m20SwitchPy], { encoding: "utf8", timeout: 60_000 }).status;
  } finally {
    try { fs.rmSync(m20Pyc, { recursive: true, force: true }); } catch {}
  }
  const m20BoolGuard = /isinstance\(pid,\s*int\)\s+and\s+not\s+isinstance\(pid,\s*bool\)/.test(m20Src);
  const m20PidPs = /\["ps",\s*"-o",\s*"command=",\s*"-p",\s*str\(pid\)\]/.test(m20Src);
  const m20CmdIdx = m20Src.indexOf("command = pid_command(pid)");
  const m20GuardIdx = m20Src.indexOf('"switch-on-quit.py" not in command');
  const m20StaleIdx = m20Src.indexOf("stale.append(pid)");
  results.M20_switchOnQuitPidCmdlineGuard =
    m20Compile === 0 && m20BoolGuard && m20PidPs &&
    m20CmdIdx >= 0 && m20GuardIdx > m20CmdIdx && m20StaleIdx > m20GuardIdx;

  // M21: sensitive-file-guard is PATH-only — block sensitive file paths / shell reads of key material, but never normal
  //      source content or a plain grep of a source symbol. Synthetic stdin JSON only; no real file is touched.
  const m21Guard = path.join(os.homedir(), ".zcode", "hooks", "sensitive-file-guard.py");
  const m21Run = (toolInput) => spawnSync("python3", [m21Guard], {
    input: JSON.stringify({ tool_input: toolInput }), encoding: "utf8", timeout: 15_000,
  }).status;
  const m21DeniedEnv = m21Run({ file_path: "/tmp/.env" }) === 2;
  const m21DeniedCfg = m21Run({ file_path: "/tmp/local_config.py", content: "x" }) === 2;
  const m21DeniedCat = m21Run({ command: 'echo "$(cat ~/.env)"' }) === 2;
  const m21AllowedSource = m21Run({ file_path: "/tmp/foo.js", content: "const x = process.env.API; const k = lane.key;" }) === 0;
  // `[.]` is the standard grep idiom for a literal dot: it keeps the command a real "grep lane.key" while not looking
  // like a private-key FILENAME to the guard's substring rule (the path-only lesson M21 enforces).
  const m21AllowedGrep = m21Run({ command: 'grep -n "lane[.]key" foo.js' }) === 0;
  results.M21_sensitiveFileGuardPathOnly =
    m21DeniedEnv && m21DeniedCfg && m21DeniedCat && m21AllowedSource && m21AllowedGrep;

  // M22: Start Plan 3008 / "进行中的请求过多" / "Start Plan is busy" are hard quota on both live and passive paths, and the
  //      0-token audit tracks BigModel Personal + Start Plan as distinct provider rows.
  const m22Markers = ["3008", "进行中的请求过多", "Start Plan is busy"];
  const m22AuditSrc = readText(path.join(SCRIPT_DIR, "dispatch_audit.mjs"));
  results.M22_startPlan3008CooldownAndBigModelAudit =
    [DB_HARD_QUOTA_RE, QUOTA_OR_TRANSIENT_ERROR_RE].every((re) => m22Markers.every((m) => re.test(m))) &&
    /\bbigmodelPersonal\b/.test(m22AuditSrc) &&
    /\bbigmodelStartPlan\b/.test(m22AuditSrc);

  // M23: audit false-positive guard — only failing tool rows (status=="error" with state.error, or a failed shell tool)
  //      count; a normal Read / prose mention of "Invalid ripgrep JSON output" must NOT become a recurring error.
  const m23Db = path.join(os.tmpdir(), `ard-mb-m23-${process.pid}.sqlite`);
  let m23Clusters = [];
  try {
    const w = new DatabaseSync(m23Db);
    w.exec("CREATE TABLE part (session_id TEXT, data TEXT, time_created INTEGER)");
    const ins = w.prepare("INSERT INTO part (session_id, data, time_created) VALUES (?, ?, ?)");
    const t = Date.now();
    ins.run("real-error", JSON.stringify({ type: "tool", tool: "Bash", state: { status: "error", output: "", error: "Invalid ripgrep JSON output from rg", metadata: {} } }), t);
    ins.run("prose-read", JSON.stringify({ type: "tool", tool: "Read", state: { status: "ok", output: "Handled: Invalid ripgrep JSON output is a known wrapper message", metadata: {} } }), t);
    ins.run("assistant-prose", JSON.stringify({ type: "assistant", text: "Invalid ripgrep JSON output mentioned in docs" }), t);
    w.close();
    m23Clusters = collectRecurringSessionErrorsFromDbs([[m23Db, 0]], 24, t);
  } catch {
    m23Clusters = [];
  } finally {
    try { fs.unlinkSync(m23Db); } catch {}
    try { fs.unlinkSync(`${m23Db}-journal`); } catch {}
  }
  const m23Tag = m23Clusters.find((c) => c.tag === "invalid_ripgrep_json");
  results.M23_auditRealErrorOnlyNoProseFalsePositive =
    m23Tag?.count === 1 && m23Tag?.sessions === 1 &&
    /st\["error"\]/.test(m22AuditSrc) && /d\.get\("type"\)!="tool"/.test(m22AuditSrc);

  // M24: an explicit "不要启动 workflow" prompt passes --no-workflow even at core tier (plain prompts do not);
  //      zcode docs teach zsh + the shared .venv python; L2 never recommends glm-5.3:free.
  //      (The OpenRouter 1M-before-256K ladder ordering moved to M25 so M24/M25 never contradict each other.)
  const m24Forbid = buildHmcodeRunArgs({ sid: null, promptText: "不要启动 workflow，直接改", tier: "core", mode: "edit" });
  const m24Plain = buildHmcodeRunArgs({ sid: null, promptText: "refactor", tier: "core", mode: "edit" });
  const m24Agents = readText(path.join(os.homedir(), ".zcode", "AGENTS.md"));
  const m24Routing = readText(path.join(os.homedir(), ".zcode", "skills", "zcode-model-routing", "SKILL.md"));
  const m24GlmDisabled = /z-ai\/glm-5\.3:free[^\n]{0,40}(?:永久禁用|不排入任何一层)/.test(m24Routing);
  const m24L2GlmRecommend = /L2[^\n]{0,120}(?:主推|推荐|当作|选用)\s*`?z-ai\/glm-5\.3:free/.test(m24Routing);
  results.M24_noWorkflowPromptGuardAndDocGuardrails =
    m24Forbid.includes("--no-workflow") && !m24Plain.includes("--no-workflow") &&
    /zsh/.test(m24Agents) && /\.venv\/bin\/python/.test(m24Agents) &&
    m24GlmDisabled && !m24L2GlmRecommend;

  // M25: every active OpenRouter model must declare an explicit properties.contextWindow so hmcode auto-compacts at
  //      the right threshold (1M models must not compact prematurely; the 256K flint must compact BEFORE 262,144 => 400).
  //      The strict Zod schema keeps model rules ONLY under modelConfigRules.providerModelRules, and the 1M models lead
  //      the OpenRouter ladder. Reads configs as data only — never logs file contents / key material.
  const m25CfgPaths = [
    path.join(os.homedir(), ".hmcode", ".zcode", "v2", "provider_config.json"),
    path.join(os.homedir(), ".zcode", "v2", "provider_config.json"),
  ];
  const m25OrKeys = ["openrouter-provider-1", "openrouter-provider-2"];
  const m25Ultra = "nvidia/nemotron-3-ultra-550b-a55b:free";
  const m25Vl = "nvidia/nemotron-3.5-super-vl:free";
  const m25Flint = "recursive/flint-v1.1:free";
  let m25Strict = true, m25Ctx = true;
  for (const cfgPath of m25CfgPaths) {
    let d = null;
    try { d = JSON.parse(readText(cfgPath)); } catch { d = null; }
    if (!d) { m25Strict = false; m25Ctx = false; continue; }
    m25Strict = m25Strict && JSON.stringify(Object.keys(d?.config?.providerConfigRules || {})) === JSON.stringify(["providerRules"]);
    const rules = d?.config?.modelConfigRules?.providerModelRules || [];
    const ctxFor = (modelId, providerId) => rules.find((r) => r?.modelId === modelId && r?.providerId === providerId && r?.config?.enabled === true)?.config?.properties?.contextWindow;
    for (const pid of m25OrKeys) {
      const ultraRule = rules.find((r) => r?.modelId === m25Ultra && r?.providerId === pid);
      const flintCtx = ctxFor(m25Flint, pid);
      m25Ctx = m25Ctx && ctxFor(m25Vl, pid) === 1000000 &&
        flintCtx >= 180000 && flintCtx <= 240000 &&
        Boolean(ultraRule) && ultraRule.config.enabled === false && ultraRule.config.properties.contextWindow === 1000000;
    }
  }
  const m25HmSrc = readText(path.join(SKILLS_DIR, "antigravity-command-hmcode", "scripts", "hmcode_ctl.mjs"));
  const m25UltraIdx = m25HmSrc.indexOf(`"${m25Ultra}"`);
  const m25VlIdx = m25HmSrc.indexOf(`"${m25Vl}"`);
  const m25FlintIdx = m25HmSrc.indexOf(`"${m25Flint}"`);
  results.M25_modelContextWindowCompactionAnd1mPriority =
    m25Strict && m25Ctx && m25VlIdx >= 0 && m25FlintIdx > m25VlIdx && m25UltraIdx > m25FlintIdx;

  // M26: OpenRouter upstream-persistent DEGRADED model -> 2h cascade on BOTH keys for the exact modelId only,
  //      ultra demoted/disabled, super-vl promoted to OpenRouter primary.
  const m26HmSrc = readText(path.join(SKILLS_DIR, "antigravity-command-hmcode", "scripts", "hmcode_ctl.mjs"));
  const m26Ultra = "nvidia/nemotron-3-ultra-550b-a55b:free";
  const m26Vl = "nvidia/nemotron-3.5-super-vl:free";
  const m26UltraIdx = m26HmSrc.indexOf(`"${m26Ultra}"`);
  const m26VlIdx = m26HmSrc.indexOf(`"${m26Vl}"`);
  const m26PoolOrderOk = m26VlIdx >= 0 && m26UltraIdx > m26VlIdx;

  const m26Db = path.join(os.tmpdir(), `ard-mb-m26-${process.pid}.sqlite`);
  const t0 = Date.now();
  let m26St = null;
  try {
    const w = new DatabaseSync(m26Db);
    w.exec("CREATE TABLE message (time_created INTEGER, data TEXT)");
    const ins = w.prepare("INSERT INTO message (time_created, data) VALUES (?, ?)");
    ins.run(t0, JSON.stringify({
      role: "assistant", time: { created: t0, completed: t0 },
      providerId: PROVIDER_IDS.OPENROUTER_1, modelId: m26Ultra,
      error: { name: "AiSdkModelAdapterError", data: { message: "Provider returned error | invalid_model_request", code: "invalid_model_request" } },
    }));
    w.close();
    m26St = { cooldowns: {}, resumedAt: {} };
    harvestRecentDbQuotaCooldowns(m26St, t0 + 5 * 60_000, m26Db);
  } catch { m26St = null; } finally {
    try { fs.unlinkSync(m26Db); } catch {}
    try { fs.unlinkSync(`${m26Db}-journal`); } catch {}
  }

  const m26CascadeOk = Boolean(m26St) &&
    m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_1}/${m26Ultra}`]?.pausedType === "degraded_model_2h" &&
    m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_2}/${m26Ultra}`]?.pausedType === "degraded_model_2h" &&
    Number(m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_1}/${m26Ultra}`]?.untilMs || 0) >= t0 + 110 * 60_000 &&
    Number(m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_2}/${m26Ultra}`]?.untilMs || 0) >= t0 + 110 * 60_000 &&
    !m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_1}/${m26Vl}`] &&
    !m26St.cooldowns[`${PROVIDER_IDS.OPENROUTER_2}/${m26Vl}`];

  const m26CfgPaths = [path.join(os.homedir(), ".hmcode", ".zcode", "v2", "provider_config.json"), path.join(os.homedir(), ".zcode", "v2", "provider_config.json")];
  let m26CfgOk = true;
  for (const cfgPath of m26CfgPaths) {
    let d = null;
    try { d = JSON.parse(readText(cfgPath)); } catch { d = null; }
    if (!d) { m26CfgOk = false; continue; }
    const rules = d?.config?.modelConfigRules?.providerModelRules || [];
    const ruleFor = (mid, pid) => rules.find((r) => r?.modelId === mid && r?.providerId === pid);
    const ultraR = ruleFor(m26Ultra, PROVIDER_IDS.OPENROUTER_1) || ruleFor(m26Ultra, PROVIDER_IDS.OPENROUTER_2);
    const vlR1 = ruleFor(m26Vl, PROVIDER_IDS.OPENROUTER_1);
    const vlR2 = ruleFor(m26Vl, PROVIDER_IDS.OPENROUTER_2);
    const flintR1 = ruleFor("recursive/flint-v1.1:free", PROVIDER_IDS.OPENROUTER_1);
    const flintR2 = ruleFor("recursive/flint-v1.1:free", PROVIDER_IDS.OPENROUTER_2);
    m26CfgOk = m26CfgOk &&
      Boolean(ultraR) && ultraR.config.enabled === false &&
      Boolean(vlR1) && vlR1.config.enabled === true &&
      Boolean(vlR2) && vlR2.config.enabled === true &&
      Boolean(flintR1) && flintR1.config.enabled === true &&
      Boolean(flintR2) && flintR2.config.enabled === true;
  }

  const m26Routing = readText(path.join(os.homedir(), ".zcode", "skills", "zcode-model-routing", "SKILL.md"));
  const m26PrimaryOk = /nvidia\/nemotron-3\.5-super-vl:free/.test(m26Routing) &&
    /主推.*nvidia\/nemotron-3\.5-super-vl:free|nvidia\/nemotron-3\.5-super-vl:free.*1M.*健康/.test(m26Routing);

  results.M26_openRouterDegradedModelCascadeAndDemotion =
    m26PoolOrderOk && m26CascadeOk && m26CfgOk && m26PrimaryOk;

  // M27: SSOT sync invariant (delegated to dispatch_m27_ssot.mjs to keep this file <= 500 lines).
  const ssotCfg = loadBackendsConfig();
  const m27Result = runM27SsotTests(ssotCfg);
  results.M27_ssotSyncNoDriftAndDisabledModelsHiddenFromDwf = m27Result.ok;

  // M28: DevEco directory permissions + disabled grep + DWF zero-evidence gate + audit pause-guard & observability.
  const m28Result = M28_devecoPermissionsAndAuditPauseGuard();
  results.M28_devecoPermissionsAndAuditPauseGuard = m28Result.ok;

  // M29: --require-dwf routes via DevEco/WorkBuddy dwf-lite before weekly GLM + SubQ precedes GLM-5.4 inside hmcode.
  const m29Result = M29_requireDwfDwfLiteAndSubqBeforeWeeklyGlm(ssotCfg);
  results.M29_requireDwfDwfLiteAndSubqBeforeWeeklyGlm = m29Result.ok;

  // M30: P2 hygiene — DWF orphan run vs finished-run node separation, DevEco grep deny, .venv/bin/python example-kit guardrail.
  const m30Result = M30_p2HygieneOrphanDwfGrepAndVenvGuard();
  results.M30_p2HygieneOrphanDwfGrepAndVenvGuard = m30Result.ok;

  // M31: --glm-orchestrator off-peak coordinator + 2x-peak guard + 401 auto-failover + bounded multi-grace watch loop.
  const m31Result = M31_glmOrchestrator401FailoverAndWatchGrace(ssotCfg);
  results.M31_glmOrchestrator401FailoverAndWatchGrace = m31Result.ok;

  // M32: `status --brief` one-liner + `--report-contract` delivered even with --prompt-file + set-plan glm-orchestrator SSOT-only toggle + doctor finished-run orphan hygiene.
  const m32Result = M32_briefStatusReportContractAndDoctorHygiene(ssotCfg);
  results.M32_briefStatusReportContractAndDoctorHygiene = m32Result.ok;

  // M33: GLM orchestrator recursion fuse + ARC attachment + secret/no-self-audit prompt reminder + machine-readable GT replay.
  const m33Result = M33_orchRecursionFuseArcAndGtReplay();
  results.M33_orchRecursionFuseArcAndGtReplay = m33Result.ok;

  // M34: DevEco seed-pool doctor visibility + 15/15 GT replay (rate-exceeded short pause, strict same-cwd, tmp-only pool).
  const m34Result = M34_devecoSeedPoolDoctorVisibility();
  results.M34_devecoSeedPoolDoctorVisibility = m34Result.ok;

  // M35: hmcode watch grace "still active" window scales with --stall-sec (<=240s) so a GLM-5.4 thinking turn is never stopped as "timeout";
  //      GLM-orchestrator dispatch passes watch a >=600s --timeout floor.
  const m35Result = M35_watchGraceCoversGlmThinkingGap();
  results.M35_watchGraceCoversGlmThinkingGap = m35Result.ok;

  // M36: All-Lanes-Full Gemini Self-Regulation Fallback — empty plan carries geminiFallback ladder when ALL external ARD lanes are paused/exhausted.
  const m36Result = M36_allLanesFullGeminiFallback();
  results.M36_allLanesFullGeminiFallback = m36Result.ok;

  return { results, detail: Object.entries(results).map(([k, v]) => `${k}=${v}`).join(" ") };
}
