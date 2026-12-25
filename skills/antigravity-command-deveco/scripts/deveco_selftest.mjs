/**
 * deveco_selftest.mjs — deveco_ctl.mjs 的自检（`deveco_ctl.mjs self-test` / `harness-check` 仍是入口）。
 * 从 deveco_ctl.mjs 拆出来是为了换回它的 500 行余量；检查名与原有 14 条一一保留，只增不删。
 * 只读：不新建会话、不碰真实种子池与真实会话库（种子校验用临时库），stdout 只打印一份 JSON。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_SEC,
  benignEpipeShutdown,
  buildDevecoCliArgs,
  checkPaused,
  cleanDirectEnv,
  evaluateDevecoTimer,
  forkPoolEligible,
  isStartupDbCollision,
  judgeSeedAttempt,
  latestContinuedSessionId,
  parseDevecoNdjson,
  readState,
  resolveDevecoBinary,
  resolveDevecoVersion,
  resolveEffectiveStallSec,
  runDevecoAsync,
  stderrTail,
  updateStateFromRun,
  validateDevecoModel,
  verifyCleanSeed,
} from "./deveco_ctl.mjs";
import { evictSeed, isDeadSeedError, normalizeSeedCwd, pickNextSeed, readSeedPool, registerSeed } from "./deveco_seed_pool.mjs";
import { withDirLock } from "./deveco_lock.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCK_MOD = JSON.stringify(path.join(SCRIPT_DIR, "deveco_lock.mjs"));
const seedsOf = (poolPath, cwd) => readSeedPool(poolPath).byCwd[cwd]?.seeds || []; // 锁外只读一眼 uses 即可
const ndjson = (events) => events.map((e) => JSON.stringify(e)).join("\n");
const finishedRun = () => parseDevecoNdjson(ndjson([{ type: "text", sessionID: "ses_child", part: { text: "done" } }, { type: "step_finish", sessionID: "ses_child", part: { reason: "stop" } }]));
const errorRun = (message, nested = false) => parseDevecoNdjson(ndjson([{ type: "error", error: nested ? { data: { message } } : { message } }]));

export async function runSelfTest() {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  // 1. Binary resolved
  const binInfo = resolveDevecoBinary();
  const vr = resolveDevecoVersion(binInfo);
  check("deveco_cli_binary_resolved", vr.ok, `source=${binInfo.source} ver=${vr.version} via=${vr.source}`);

  // 2. Proxy env stripped for China Mainland Huawei endpoints
  const cleaned = cleanDirectEnv({ HTTP_PROXY: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:7890", PATH: "/usr/bin" });
  check("proxy_env_stripped_for_mainland_huawei", !cleaned.HTTP_PROXY && !cleaned.HTTPS_PROXY && cleaned.PATH === "/usr/bin", "clean_direct");

  // 3. Default model is deveco/DeepSeek-V4.1-Flash-1017; deveco/GLM-5.3 & any other model MUST be hard-blocked!
  const defM = validateDevecoModel();
  let glm53Blocked = false;
  let unknownBlocked = false;
  try { validateDevecoModel("deveco/GLM-5.3"); } catch (e) { glm53Blocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
  try { validateDevecoModel("openai/gpt-5"); } catch (e) { unknownBlocked = /HARNESS_MODEL_BLOCKED/.test(String(e)); }
  check("only_deepseek_v41_flash_allowed_glm53_blocked", defM === DEFAULT_MODEL && glm53Blocked && unknownBlocked, `default=${defM} glm53Blocked=${glm53Blocked}`);

  // 4. Default mode is full-permission (--agent build --auto); explicit readonly uses --pure --agent plan (never --auto!)
  const defArgs = buildDevecoCliArgs({ prompt: "fix" });
  const roArgs = buildDevecoCliArgs({ prompt: "scan", mode: "readonly" });
  check("default_yolo_auto_and_explicit_readonly_plan", defArgs.includes("build") && defArgs.includes("--auto") && roArgs.includes("--pure") && roArgs.includes("plan") && !roArgs.includes("--auto"), `def=[${defArgs.slice(0, -1).join(" ")}] ro=[${roArgs.slice(0, -1).join(" ")}]`);

  // 5. NDJSON parser extracts text, sessionID, tokens, 0 cost, and NEVER false-positives authRequired when text mentions 401/login
  const mock = [
    JSON.stringify({ type: "text", sessionID: "ses_test1", part: { text: "OK_PARSED checked 401 login path" } }),
    JSON.stringify({ type: "step_finish", sessionID: "ses_test1", part: { tokens: { total: 100, input: 2, output: 8, cache: { read: 90 } }, cost: 0 } }),
  ].join("\n");
  const p = parseDevecoNdjson(mock);
  const authFail = parseDevecoNdjson(JSON.stringify({ type: "error", error: { message: "HTTP 401 Unauthorized" } }));
  const stderrAuthFail = parseDevecoNdjson("", "Error: Authentication failed (401)");
  const textOnly401 = parseDevecoNdjson(JSON.stringify({ type: "text", sessionID: "s2", part: { text: "checked 401 login path" } }));
  check("ndjson_parser_extracts_text_zero_cost_and_accurate_auth", p.ok && !p.authRequired && p.text.includes("OK_PARSED") && p.sessionId === "ses_test1" && p.usage.cost === 0 && !authFail.ok && authFail.authRequired && !stderrAuthFail.ok && stderrAuthFail.authRequired && textOnly401.ok && !textOnly401.authRequired, `ok=${p.ok} falseAuth=${p.authRequired} realAuth=${authFail.authRequired} stderrAuth=${stderrAuthFail.authRequired} textOnly=${!textOnly401.authRequired}`);

  // 5b. 退出阶段的 EPIPE：只在「正常收尾 + 完整回答 + stderr 最后一条消息就是 EPIPE」时算良性；EPIPE 后面还有别的错误不算
  const B = (parsed, stderr) => benignEpipeShutdown({ parsed, stderr });
  const noFinish = parseDevecoNdjson(ndjson([{ type: "text", part: { text: "partial" } }]));
  const bunStyle = "node:events:368\n      throw er; // Unhandled 'error' event\nError: write EPIPE\n    at afterWriteDispatched (internal/stream_base_commons:161:23)\nerrno: -32, code: 'EPIPE', syscall: 'write'\n";
  const pipeThenOther = B(finishedRun(), "warning: broken pipe on a leftover stream\nError: cleanup failed for real");
  check("epipe_benign_only_when_last_message_line", B(finishedRun(), bunStyle) && B(finishedRun(), "Error: write EPIPE\n    at Socket.<anonymous> (x:1:1)") && !pipeThenOther && !B(finishedRun(), "") && !B(finishedRun(), "earlier EPIPE\n\nError: real failure\n    at foo (bar.js:1:1)") && !B(noFinish, bunStyle) && !B(errorRun("boom"), bunStyle), `tailStack=${B(finishedRun(), bunStyle)} tailFrames=${B(finishedRun(), "Error: write EPIPE\n    at Socket.<anonymous> (x:1:1)")} pipeThenOther=${pipeThenOther} empty=${B(finishedRun(), "")} noFinish=${B(noFinish, bunStyle)} withError=${B(errorRun("boom"), bunStyle)}`);

  // 6. Passive pause on 429 & auto-clear on success
  const tmpSt = path.join(os.tmpdir(), `deveco-st-test-${process.pid}.json`);
  try {
    updateStateFromRun(DEFAULT_MODEL, { ok: false, error: "HTTP 429 RPM limit" }, {}, tmpSt, 1000);
    const p1 = checkPaused(DEFAULT_MODEL, readState(tmpSt), 2000);
    updateStateFromRun(DEFAULT_MODEL, p, {}, tmpSt, 3000);
    const p2 = checkPaused(DEFAULT_MODEL, readState(tmpSt), 4000);
    check("passive_pause_on_429_and_clear_on_ok", Boolean(p1?.paused) && p2 === null, `paused=${Boolean(p1?.paused)} cleared=${p2 === null}`);
  } finally {
    try { fs.unlinkSync(tmpSt); } catch {}
  }

  // 6b. Single-task timeout must NOT pause the whole channel; real 429/quota errors still do
  const tmpToSt = path.join(os.tmpdir(), `deveco-to-test-${process.pid}.json`);
  try {
    updateStateFromRun(DEFAULT_MODEL, { ok: false, error: "timeout" }, { timedOut: true, timeoutSec: 240 }, tmpToSt, 1000);
    const toPause = checkPaused(DEFAULT_MODEL, readState(tmpToSt), 2000);
    updateStateFromRun(DEFAULT_MODEL, { ok: false, error: "HTTP 429 rate limit" }, {}, tmpToSt, 3000);
    const ratePause = checkPaused(DEFAULT_MODEL, readState(tmpToSt), 4000);
    updateStateFromRun(DEFAULT_MODEL, { ok: false, error: "quota exhausted" }, {}, tmpToSt, 5000);
    const quotaPause = checkPaused(DEFAULT_MODEL, readState(tmpToSt), 6000);
    check(
      "single_timeout_no_channel_pause_429_quota_still_pause",
      toPause === null && Boolean(ratePause?.paused) && Boolean(quotaPause?.paused),
      `timeoutPaused=${Boolean(toPause)} ratePaused=${Boolean(ratePause?.paused)} quotaPaused=${Boolean(quotaPause?.paused)}`
    );
  } finally {
    try { fs.unlinkSync(tmpToSt); } catch {}
  }

  // 6c. Default timeout is 900s
  check("default_timeout_sec_is_900", DEFAULT_TIMEOUT_SEC === 900, `DEFAULT_TIMEOUT_SEC=${DEFAULT_TIMEOUT_SEC}`);

  // 6g. "New session request rate exceeded" -> short 20s passive pause (<=25s), never the old 120s
  const tmpNsSt = path.join(os.tmpdir(), `deveco-ns-test-${process.pid}.json`);
  try {
    updateStateFromRun(DEFAULT_MODEL, { ok: false, error: "New session request rate exceeded" }, {}, tmpNsSt, 1000);
    const nsPauseMs = Number(readState(tmpNsSt).paused[DEFAULT_MODEL]?.untilMs || 0) - 1000;
    check("new_session_rate_exceeded_short_20s_pause", nsPauseMs > 0 && nsPauseMs <= 25000, `pauseMs=${nsPauseMs}`);
  } finally {
    try { fs.unlinkSync(tmpNsSt); } catch {}
  }

  // 6d. --dir passthrough (kills directory="/") + stall/grace/timeout verdict matrix
  const dirArgs = buildDevecoCliArgs({ prompt: "hi", cwd: "/tmp/demo" });
  const dirIdx = dirArgs.indexOf("--dir");
  const dirOk = dirIdx !== -1 && dirArgs[dirIdx + 1] === path.resolve("/tmp/demo");
  const vOk = evaluateDevecoTimer({ elapsedMs: 10000, silentMs: 5000, timeoutSec: 360 }) === "ok";
  const vStall = evaluateDevecoTimer({ elapsedMs: 130000, silentMs: 121000, timeoutSec: 360 }) === "stall";
  const vGrace = evaluateDevecoTimer({ elapsedMs: 400000, silentMs: 10000, timeoutSec: 360, graceUsed: false }) === "grace";
  const vTimeout = evaluateDevecoTimer({ elapsedMs: 500000, silentMs: 60000, timeoutSec: 360, graceUsed: true }) === "timeout";
  check("dir_passthrough_and_stall_grace_timeout_matrix", dirOk && vOk && vStall && vGrace && vTimeout, `dir=${dirOk} ok=${vOk} stall=${vStall} grace=${vGrace} timeout=${vTimeout}`);

  // 6e. dwf_lite workflow self-orchestration widens default stall to 300s; explicit --stall-sec wins
  const stallDwf = resolveEffectiveStallSec({ explicitStallSec: undefined, prompt: "run dwf_lite.mjs plan.dwf.ts" });
  const stallPlain = resolveEffectiveStallSec({ prompt: "fix bug" });
  const stallExplicit = resolveEffectiveStallSec({ explicitStallSec: 90, prompt: "run dwf_lite" });
  check("dwf_lite_widens_default_stall_to_300", stallDwf === 300 && stallPlain === 120 && stallExplicit === 90, `dwf=${stallDwf} plain=${stallPlain} explicit=${stallExplicit}`);

  // 6f. Tool-use preamble followed by no final text MUST fail closed (no false-green truncation)
  const pTrunc = parseDevecoNdjson(ndjson([{ type: "text", part: { text: "I'll inspect files." } }, { type: "tool_use", part: { tool: "read" } }, { type: "step_finish", part: { reason: "tool-calls" } }]));
  const pFull = parseDevecoNdjson(ndjson([{ type: "text", part: { text: "Checking..." } }, { type: "tool_use", part: { tool: "read" } }, { type: "text", part: { text: "Final report." } }, { type: "step_finish", part: { reason: "stop" } }]));
  check("tool_use_without_final_text_fails_closed", !pTrunc.ok && /truncated_after_tool_use/.test(String(pTrunc.error)) && pFull.ok, `truncOk=${pTrunc.ok} fullOk=${pFull.ok}`);

  // 7. CWD-scoped Round-Robin --fork seed pool: even rotation, uses counted per pick, strict cwd isolation, eviction
  //    （这一段连同下面 7a–7e 共用同一个临时池与两个临时目录；全程不碰真实池）
  const tmpPool = path.join(os.tmpdir(), `deveco-seed-pool-st-${process.pid}.json`);
  const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-cwd-a-")), cwdB = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-cwd-b-"));
  const normA = normalizeSeedCwd(cwdA), normB = normalizeSeedCwd(cwdB);
  try {
    for (const id of ["s1", "s2", "s3"]) registerSeed({ id, cwd: cwdA, poolPath: tmpPool, nowMs: 1000 });
    const seq = [1, 2, 3, 4].map(() => pickNextSeed({ cwd: cwdA, poolPath: tmpPool })?.seedId);
    const uses = seedsOf(tmpPool, normA).map((s) => s.uses);
    const other = pickNextSeed({ cwd: cwdB, poolPath: tmpPool });
    evictSeed({ id: "s2", cwd: cwdA, poolPath: tmpPool });
    const afterEvict = [pickNextSeed({ cwd: cwdA, poolPath: tmpPool })?.seedId, pickNextSeed({ cwd: cwdA, poolPath: tmpPool })?.seedId];
    check("seed_pool_round_robin_cwd_isolation_and_evict", seq.join(",") === "s1,s2,s3,s1" && uses.join(",") === "2,1,1" && other === null && afterEvict.join(",") === "s3,s1", `seq=${seq.join(">")} uses=${uses.join(",")} other=${other} afterEvict=${afterEvict.join(">")}`);
    // 6b（7 的补充）. 删掉排在游标前面的种子：游标跟着前移一位，下一次取的仍是原来排在那颗后面的种子（轮转不跳不重）
    ["s1", "s2", "s3"].forEach((id, i) => registerSeed({ id, cwd: cwdB, poolPath: tmpPool, nowMs: 1000 + i }));
    pickNextSeed({ cwd: cwdB, poolPath: tmpPool }); pickNextSeed({ cwd: cwdB, poolPath: tmpPool }); // 取走 s1、s2，下一颗该是 s3
    evictSeed({ id: "s1", cwd: cwdB, poolPath: tmpPool });
    const keepNext = [pickNextSeed({ cwd: cwdB, poolPath: tmpPool })?.seedId, pickNextSeed({ cwd: cwdB, poolPath: tmpPool })?.seedId];
    check("evict_before_cursor_keeps_next_pick", keepNext.join(",") === "s3,s2", `afterEvict=${keepNext.join(">")}`);

    // 7a. --fork 只在 session && fork 同时给出时出现（各缺一个都不许有 --fork）
    const forkYes = buildDevecoCliArgs({ prompt: "hi", session: "ses_1", fork: true });
    const forkOnly = buildDevecoCliArgs({ prompt: "hi", fork: true });
    const sessionOnly = buildDevecoCliArgs({ prompt: "hi", session: "ses_1" });
    const fi = forkYes.indexOf("-s");
    check("fork_args_only_when_session_and_fork", fi !== -1 && forkYes[fi + 1] === "ses_1" && forkYes.includes("--fork") && !forkOnly.includes("--fork") && !forkOnly.includes("-s") && !sessionOnly.includes("--fork") && sessionOnly[sessionOnly.indexOf("-s") + 1] === "ses_1", `yes=[${forkYes.filter((a) => ["-s", "ses_1", "--fork"].includes(a)).join(" ")}] forkOnlyHasFork=${forkOnly.includes("--fork")} sessionOnlyHasFork=${sessionOnly.includes("--fork")}`);

    // 7b. 死种子只认「会话本身不存在」（stdout 的 error 与 stderr 都看；deveco 0.3.1 对 -s <不存在的会话> 的原话是 stderr 一行 "Session not found"）；
    //     一次 fork 尝试之后只有 dead / stalled / hung 动种子
    const deadTrue = ["Session not found", "Session not found: ses_x", "Session ses_x not found", "invalid session id", "no such session", "unknown session ses_x", "Session does not exist", "\x1b[31mSession not found\x1b[39m"].every((e) => isDeadSeedError(e));
    //     "session file / directory / index does not exist"、"PTY session not found" 说的是别的东西，不是种子死了：不许据此驱逐健康种子
    const deadFalse = ["File does not exist: /tmp/x", "The model does not exist", "New session request rate exceeded", "HTTP 500 upstream", "Error: session file does not exist", "The session directory does not exist", "session index not found", "PTY session not found: pty_1", "database is locked"].every((e) => !isDeadSeedError(e));
    const judge = (o) => judgeSeedAttempt({ seedPick: { seedId: "s1" }, ...o });
    const empty = parseDevecoNdjson("");
    const j = {
      ok: judge({ parsed: finishedRun() }),
      deadStdout: judge({ parsed: errorRun("Session ses_x not found") }),
      deadStderr: judge({ parsed: parseDevecoNdjson("", "Error: session ses_x does not exist"), stderr: "Error: session ses_x does not exist" }),
      rate: judge({ parsed: errorRun("New session request rate exceeded.", true) }),
      modelGone: judge({ parsed: errorRun("The model does not exist"), stderr: "The model does not exist" }),
      stalled: judge({ timedOut: true, stalled: true, parsed: empty }),
      hung: judge({ timedOut: true, stalled: true, parsed: finishedRun() }),
      plainTimeout: judge({ timedOut: true, stalled: false, parsed: empty }),
      noSeed: judgeSeedAttempt({ timedOut: true, stalled: true, parsed: empty }),
    };
    check(
      "seed_attempt_judge_touches_seed_only_for_dead_stalled_hung",
      deadTrue && deadFalse && j.ok.why === "ok" && !j.ok.evict && j.deadStdout.why === "dead" && j.deadStdout.fallback && j.deadStderr.why === "dead" && j.deadStderr.fallback && !j.rate.evict && !j.rate.fallback && !j.modelGone.evict && j.stalled.why === "stalled" && j.stalled.fallback && j.hung.why === "hung" && j.hung.evict && !j.hung.fallback && j.plainTimeout.why === "timeout" && !j.plainTimeout.evict && j.noSeed.why === "no_seed",
      `deadTrue=${deadTrue} deadFalse=${deadFalse} stdout=${j.deadStdout.why} stderr=${j.deadStderr.why} rate=${j.rate.why} modelGone=${j.modelGone.why} stalled=${j.stalled.why} hung=${j.hung.why} timeout=${j.plainTimeout.why} noSeed=${j.noSeed.why}`
    );

    // 7c. 除了 --resume / --continue / --no-fork-pool，所有 mode（含 yolo/edit/readonly）默认走 fork 池
    const G = forkPoolEligible;
    check(
      "fork_pool_eligible_all_modes_unless_resume_continue_or_opted_out",
      G({ mode: "readonly" }) && G({ mode: "inspect" }) && G({ mode: "none" }) && G({ mode: "text" }) && G({ mode: "yolo" }) && G({ mode: "edit" }) && G({}) &&
        G({ mode: "edit", forkPool: true }) && !G({ mode: "readonly", noForkPool: true }) && !G({ mode: "readonly", noForkPool: true, forkPool: true }) &&
        !G({ mode: "readonly", resume: "ses_1" }) && !G({ mode: "readonly", continueLatest: true }),
      `readonly=${G({ mode: "readonly" })} yolo=${G({ mode: "yolo" })} edit=${G({ mode: "edit" })} editExplicit=${G({ mode: "edit", forkPool: true })} noPool=${G({ mode: "readonly", noForkPool: true })} resume=${G({ mode: "readonly", resume: "ses_1" })} continue=${G({ mode: "readonly", continueLatest: true })}`
    );

    // 7d. 入池前的干净种子校验（只读查库）：不在库、多轮、带工具调用、目录不符、id 不合法、库查不了，一律拒绝
    const tmpDb = path.join(os.tmpdir(), `deveco-seed-db-${process.pid}.sqlite`), walDb = `${tmpDb}.wal`;
    const sq = (db, sql) => spawnSync("/usr/bin/sqlite3", [db, sql], { encoding: "utf8", timeout: 5000 });
    try {
      sq(tmpDb, "CREATE TABLE session(id text PRIMARY KEY, directory text NOT NULL, parent_id text); CREATE TABLE message(id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL); CREATE TABLE part(id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL);");
      const mk = (sid, dir, users, tools) => sq(tmpDb, `INSERT INTO session VALUES('${sid}','${dir}',NULL);` + Array.from({ length: users + tools }, (_, i) => `INSERT INTO message VALUES('${sid}_m${i}','${sid}','{"role":"${i < users ? "user" : "assistant"}"}'); INSERT INTO part VALUES('${sid}_p${i}','${sid}_m${i}','${sid}','{"type":"${i < users ? "text" : "tool"}"}');`).join(""));
      mk("ses_clean", normA, 1, 0);
      mk("ses_dirty", normA, 3, 0);
      mk("ses_tool", normA, 1, 2);
      mk("ses_otherdir", normB, 1, 0);
      const v = (sid, dir, opts = {}) => verifyCleanSeed(sid, dir, { dbPath: tmpDb, ...opts });
      const vc = v("ses_clean", normA);
      check(
        "clean_seed_verification_fail_closed",
        vc.ok === true && vc.userTurns === 1 && vc.toolParts === 0 && v("ses_dirty", normA).why === "not_one_turn" && v("ses_tool", normA).why === "tool_use" &&
          v("ses_otherdir", normA).why === "cwd_mismatch" && v("ses_missing", normA).why === "session_not_in_db" && v("ses_bad id", normA).why === "bad_session_id" && v("ses_clean", normA, { dbPath: `${tmpDb}.absent` }).why === "db_query_failed",
        `clean=${vc.ok} dirty=${v("ses_dirty", normA).why} tool=${v("ses_tool", normA).why} otherdir=${v("ses_otherdir", normA).why} missing=${v("ses_missing", normA).why} badId=${v("ses_bad id", normA).why} noDb=${v("ses_clean", normA, { dbPath: `${tmpDb}.absent` }).why}`
      );
      //    WAL 库被干净关闭后 -wal/-shm 会被删，只读连接这时开不了库（改前实测 db_query_failed：unable to open database file (14)）：
      //    没有 WAL 可读就走 immutable，干净种子照常认得出；「库打不开」仍是 db_query_failed，与「种子脏」分得开
      sq(walDb, "PRAGMA journal_mode=WAL; CREATE TABLE session(id text PRIMARY KEY, directory text NOT NULL, parent_id text); CREATE TABLE message(id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL); CREATE TABLE part(id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL);" + `INSERT INTO session VALUES('ses_wal','${normA}',NULL); INSERT INTO message VALUES('ses_wal_m','ses_wal','{"role":"user"}'); INSERT INTO part VALUES('ses_wal_p','ses_wal_m','ses_wal','{"type":"text"}');`);
      const withShm = verifyCleanSeed("ses_wal", normA, { dbPath: walDb });
      for (const f of [`${walDb}-wal`, `${walDb}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);
      const noWalFiles = verifyCleanSeed("ses_wal", normA, { dbPath: walDb }), missingNoWal = verifyCleanSeed("ses_missing", normA, { dbPath: walDb });
      check("wal_db_without_shm_or_wal_still_verifiable", withShm.ok === true && noWalFiles.ok === true && noWalFiles.userTurns === 1 && missingNoWal.why === "session_not_in_db" && verifyCleanSeed("ses_wal", normA, { dbPath: `${walDb}.absent` }).why === "db_query_failed", `withShm=${withShm.ok || withShm.why} noWalFiles=${noWalFiles.ok || noWalFiles.why} missing=${missingNoWal.why} noDb=${verifyCleanSeed("ses_wal", normA, { dbPath: `${walDb}.absent` }).why}`);
    } finally {
      for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`, walDb, `${walDb}-wal`, `${walDb}-shm`]) try { fs.unlinkSync(f); } catch {}
    }

    // 7e. 目录锁：owner 进程还活着的锁不抢（等到超时就抛、不进临界区）；owner 已经死掉的锁立刻回收
    const liveLock = path.join(os.tmpdir(), `deveco-lock-live-${process.pid}.lock`), ready = `${liveLock}.ready`;
    const deadLock = path.join(os.tmpdir(), `deveco-lock-dead-${process.pid}.lock`);
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs"; const { withDirLock, nap } = await import(${LOCK_MOD}); withDirLock(${JSON.stringify(liveLock)}, () => { fs.writeFileSync(${JSON.stringify(ready)}, "1"); nap(900); return 0; }, { staleMs: 200, waitMs: 5000 });`], { stdio: "ignore" });
    for (let i = 0; i < 800 && !fs.existsSync(ready); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    let entered = false, lockErr = null;
    const t0 = Date.now();
    try { withDirLock(liveLock, () => { entered = true; }, { staleMs: 200, waitMs: 300 }); } catch (e) { lockErr = String(e.message); }
    const liveBlockedMs = Date.now() - t0;
    await new Promise((done) => { if (holder.exitCode !== null) done(); else holder.on("close", done); }); // 让出事件循环，等它退出并被回收（僵尸进程的 pid 仍算存活）
    //    注意：子进程必须用 spawnSync 起并回收；用 spawn 又在主线程里同步阻塞的话，退出的子进程成了僵尸，kill(pid,0) 仍成功
    const deadExit = spawnSync(process.execPath, ["--input-type=module", "-e", `const { withDirLock } = await import(${LOCK_MOD}); withDirLock(${JSON.stringify(deadLock)}, () => { process.exit(9); }, { staleMs: 5000, waitMs: 5000 });`], { stdio: "ignore", timeout: 8000 }).status;
    let deadGained = false;
    const t1 = Date.now();
    try { withDirLock(deadLock, () => { deadGained = true; }, { staleMs: 5000, waitMs: 5000 }); } catch {}
    const deadRecoveredMs = Date.now() - t1;
    check("lock_live_owner_not_preempted_dead_owner_recovered", fs.existsSync(ready) && !entered && /lock_timeout/.test(String(lockErr)) && liveBlockedMs >= 280 && deadExit === 9 && deadGained && deadRecoveredMs < 1500 && !fs.existsSync(liveLock) && !fs.existsSync(deadLock), `liveEntered=${entered} liveErr=${lockErr ? "lock_timeout" : "none"} liveBlockedMs=${liveBlockedMs} holderExit=${deadExit} deadRecoveredMs=${deadRecoveredMs} leftovers=${fs.existsSync(liveLock) || fs.existsSync(deadLock)}`);
    for (const f of [ready, `${liveLock}.ready`]) try { fs.unlinkSync(f); } catch {}
    //    pid 被复用：owner 令牌里的 pid 还活着（就是本进程）但启动时刻对不上 → 死锁，立刻回收，不再被当成活锁等到超时
    const reusedLock = path.join(os.tmpdir(), `deveco-lock-reused-${process.pid}.lock`);
    fs.mkdirSync(reusedLock);
    fs.writeFileSync(path.join(reusedLock, "owner"), `${process.pid}.${Math.floor(Date.now() / 1000) - 3600}.reused`);
    let reusedGained = false;
    const t2 = Date.now();
    try { withDirLock(reusedLock, () => { reusedGained = true; }, { staleMs: 5000, waitMs: 5000 }); } catch {}
    const reusedMs = Date.now() - t2;
    check("lock_with_reused_pid_is_recovered_not_held_hostage", reusedGained && reusedMs < 1500 && !fs.existsSync(reusedLock), `gained=${reusedGained} ms=${reusedMs} leftover=${fs.existsSync(reusedLock)}`);
  } finally {
    try { fs.rmSync(tmpPool, { recursive: true, force: true }); fs.rmSync(`${tmpPool}.lock`, { recursive: true, force: true }); fs.rmSync(cwdA, { recursive: true, force: true }); fs.rmSync(cwdB, { recursive: true, force: true }); } catch {}
  }

  // 7f. 启动碰撞重试（F8）：用 DEVECO_CLI_BIN 指向临时桩，绝不调真实 CLI；池、状态文件、错峰戳全在临时目录，真实池 / 真实会话库不碰。
  //     默认 mode（yolo）不传 --fork-pool 也走 fork 池（C3 的端到端）。桩每被调用一次就在 <桩>.calls 记一次数。
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-stub-")), stubCwd = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-stub-cwd-")), normStub = normalizeSeedCwd(stubCwd);
  const stubPool = path.join(stubDir, "pool.json"), ctlPath = path.join(SCRIPT_DIR, "deveco_ctl.mjs");
  const stubEnv = { ...process.env, DEVECO_SEED_POOL_PATH: stubPool, DEVECO_CTL_STATE: path.join(stubDir, "state.json"), DEVECO_DATA_DIR: path.join(stubDir, "data") };
  const okOut = (sid = "ses_child") => ndjson([{ type: "text", sessionID: sid, part: { text: "OK" } }, { type: "step_finish", sessionID: sid, part: { reason: "stop", tokens: { total: 1, input: 1, output: 0, cache: { read: 0 } }, cost: 0 } }]) + "\n";
  const writeStub = (name, body) => { const p = path.join(stubDir, name); fs.writeFileSync(p, `#!${process.execPath}\nimport fs from "node:fs";\nconst calls = process.argv[1] + ".calls";\nconst n = fs.existsSync(calls) ? Number(fs.readFileSync(calls, "utf8")) + 1 : 1;\nfs.writeFileSync(calls, String(n));\nfs.writeFileSync(process.argv[1] + ".pid", String(process.pid));\n${body}\n`); fs.chmodSync(p, 0o755); return p; };
  const runCtl = (stub, args = []) => { const r = spawnSync(process.execPath, [ctlPath, "run", "--cwd", stubCwd, "--timeout", "60", "--prompt", "Reply ONLY OK", ...args], { encoding: "utf8", timeout: 60_000, env: { ...stubEnv, DEVECO_CLI_BIN: stub } }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { code: r.status, j, err: r.stderr || "" }; };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pidOf = (f) => { try { return Number(fs.readFileSync(f, "utf8")); } catch { return 0; } };
  const killPid = (pid) => { if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch {} };
  const settle = () => new Promise((r) => setTimeout(r, 200));
  try {
    // a. 桩第 1 次模拟开库被锁（stdout 空、stderr 三行、exit 1），第 2 次成功 → 同一份参数、同一颗种子原样重试一次（uses 只 +1）
    const locked = 'process.stderr.write("Error: Unexpected error\\n\\ndatabase is locked\\n"); process.exit(1);';
    registerSeed({ id: "ses_stub", cwd: stubCwd, poolPath: stubPool });
    const a = runCtl(writeStub("lock-once.mjs", `if (n === 1) { ${locked} }\nprocess.stdout.write(${JSON.stringify(okOut())});`));
    check("startup_db_collision_retried_as_is_same_seed", a.code === 0 && a.j?.ok === true && a.j.attempts === 2 && a.j.startupRetried === 1 && a.j.path === "fork" && a.j.seedId === "ses_stub" && a.j.forked === true && a.j.firstError === "startup_db_locked" && seedsOf(stubPool, normStub)[0]?.uses === 1, `exit=${a.code} ok=${a.j?.ok} attempts=${a.j?.attempts} startupRetried=${a.j?.startupRetried} path=${a.j?.path} seed=${a.j?.seedId} firstError=${a.j?.firstError} uses=${seedsOf(stubPool, normStub)[0]?.uses}`);
    // b. 桩每次都这样失败 → 重试 2 次后放弃：attempts 3、ok false、退出码 1、stderrTail 带 database is locked；成功输出不带 stderrTail（只在失败时给）
    const b = runCtl(writeStub("lock-always.mjs", locked));
    check("startup_db_collision_gives_up_after_two_retries_with_stderr_tail", b.code === 1 && b.j?.ok === false && b.j.attempts === 3 && b.j.startupRetried === 2 && b.j.path === "fork" && /database is locked/.test(b.j.stderrTail || "") && Boolean(b.j.error) && a.j !== null && !("stderrTail" in a.j), `exit=${b.code} ok=${b.j?.ok} attempts=${b.j?.attempts} startupRetried=${b.j?.startupRetried} error=${JSON.stringify(b.j?.error)} stderrTail=${JSON.stringify(b.j?.stderrTail)} successHasTail=${a.j ? "stderrTail" in a.j : "?"}`);
    // c. 桩以别的原因失败（stdout 空、stderr 别的内容、exit 1）→ 不是碰撞，不重试
    const c = runCtl(writeStub("other-failure.mjs", 'process.stderr.write("Error: some other failure\\n"); process.exit(1);'));
    check("other_empty_stdout_failure_is_not_retried", c.code === 1 && c.j?.attempts === 1 && c.j?.startupRetried === 0 && c.j?.ok === false && /some other failure/.test(c.j?.stderrTail || ""), `exit=${c.code} attempts=${c.j?.attempts} startupRetried=${c.j?.startupRetried} stderrTail=${JSON.stringify(c.j?.stderrTail)}`);
    // d. 纯函数：没超时、没成功、stdout 空、stderr 含 database is locked 四条同时成立才是碰撞，各缺一条都返回 false
    const lockedErr = "Error: Unexpected error\n\ndatabase is locked\n", coll = (o) => isStartupDbCollision({ parsed: parseDevecoNdjson("", lockedErr), stdout: "", stderr: lockedErr, ...o });
    const dFalse = [coll({ timedOut: true }), coll({ stdout: "x\n" }), coll({ parsed: finishedRun(), stdout: okOut() }), coll({ stderr: "Error: Unexpected error\n\nSQLITE_BUSY" }), coll({ stderr: "" })];
    check("startup_db_collision_needs_all_four_conditions", coll({}) === true && coll({ stdout: " \n " }) === true && dFalse.every((x) => x === false), `allFour=${coll({})} blankStdout=${coll({ stdout: " \n " })} timedOut=${dFalse[0]} stdout=${dFalse[1]} ok=${dFalse[2]} otherStderr=${dFalse[3]} noStderr=${dFalse[4]}`);
    // stderrTail：去 ANSI、压成一行、取尾 300 字，像密钥的片段打码
    const tail = stderrTail("\x1b[31mError: boom\x1b[39m\n  at x (y.js:1:1)\ntoken=abcdefghijklmnop1234 apiKey: sk-example-redacted-placeholder ses_example_seed_0002 done");
    check("stderr_tail_strips_ansi_masks_secrets", !tail.includes("\x1b") && !tail.includes("\n") && tail.length <= 300 && !/abcdefghijklmnop1234|sk-example-redacted-placeholder|d70eed276ffe01orhE2b0v0pJU/.test(tail) && /Error: boom/.test(tail) && /done$/.test(tail), `tail=${JSON.stringify(tail)}`);
    // 非 fork 这一路：本次写过的会话若在池里，跑完就驱逐（桩把 sessionID 报成一颗在池的种子 = CLI 往池内会话里写了东西）
    registerSeed({ id: "ses_stub2", cwd: stubCwd, poolPath: stubPool });
    const dirtied = runCtl(writeStub("writes-into-pooled.mjs", `process.stdout.write(${JSON.stringify(okOut("ses_stub2"))});`), ["--no-fork-pool"]);
    check("session_written_by_non_fork_run_is_evicted", dirtied.code === 0 && dirtied.j?.ok === true && dirtied.j.path === "new" && dirtied.j.evicted === "ses_stub2" && dirtied.j.evictReason === "dirtied" && seedsOf(stubPool, normStub).map((s) => s.id).join(",") === "ses_stub", `exit=${dirtied.code} path=${dirtied.j?.path} evicted=${dirtied.j?.evicted} why=${dirtied.j?.evictReason} pool=${seedsOf(stubPool, normStub).map((s) => s.id).join(",")}`);
    // --continue 会续写哪个会话：同目录、没有 parent、time_updated 最新（与 deveco 0.3.1 的 run -c 同口径）；查不了如实返回 ok:false
    const cDb = path.join(stubDir, "continue.sqlite"), sq = (db, sql) => spawnSync("/usr/bin/sqlite3", [db, sql], { encoding: "utf8", timeout: 5000 });
    sq(cDb, "CREATE TABLE session(id text PRIMARY KEY, directory text NOT NULL, parent_id text, time_updated integer NOT NULL);" + `INSERT INTO session VALUES('ses_old','${normA}',NULL,1000); INSERT INTO session VALUES('ses_new','${normA}',NULL,3000); INSERT INTO session VALUES('ses_kid','${normA}','ses_new',4000); INSERT INTO session VALUES('ses_other','${normB}',NULL,5000);`);
    const lc = latestContinuedSessionId(normA, { dbPath: cDb }), lcNone = latestContinuedSessionId(stubCwd, { dbPath: cDb }), lcNoDb = latestContinuedSessionId(normA, { dbPath: `${cDb}.absent` });
    check("latest_continued_session_follows_cli_continue_rule", lc.ok === true && lc.id === "ses_new" && lcNone.ok === true && lcNone.id === null && lcNoDb.ok === false && lcNoDb.why === "db_query_failed", `pick=${JSON.stringify(lc)} none=${JSON.stringify(lcNone)} noDb=${JSON.stringify(lcNoDb)}`);

    // 7g. 停不掉的子进程：SIGTERM 后升级 SIGKILL 整棵树（node 包装器被杀时来不及转发，真正的二进制会留下占着管道）；到点仍不落定就强制落定。
    //     改前的 runDevecoAsync 在这里永远不落定（2026-12-20 实测：桩不理 SIGTERM，20 秒后 Promise 仍未返回）。
    const stubborn = writeStub("term-ignorer.mjs", `process.on("SIGTERM", () => {}); process.stdout.write(${JSON.stringify(okOut())}); setInterval(() => {}, 1000);`);
    const tarpit = writeStub("tree-holder.mjs", `import { spawn } from "node:child_process"; process.on("SIGTERM", () => {}); const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" }); fs.writeFileSync(process.argv[1] + ".gcpid", String(gc.pid)); process.stdout.write(${JSON.stringify(okOut())}); setInterval(() => {}, 1000);`);
    const fast = { cwd: stubDir, timeoutSec: 15, stallSec: 1, skipStagger: true, tickMs: 200, killGraceMs: 300, forceResolveMs: 20_000 };
    let gcPid = 0;
    try {
      let t = Date.now();
      const k1 = await runDevecoAsync({ bin: stubborn, argsPrefix: [] }, [], fast); // 答完不退 + 不理 SIGTERM → SIGKILL，回答照收
      const k1Ms = Date.now() - t, k1Pid = pidOf(`${stubborn}.pid`); // 先记下这一次的桩 pid（下面 k3 复用同一个桩文件，会覆盖它）
      await settle();
      t = Date.now();
      const k2 = await runDevecoAsync({ bin: tarpit, argsPrefix: [] }, [], fast); // 孙进程占着管道：整棵树一起杀
      const k2Ms = Date.now() - t, k2Pid = pidOf(`${tarpit}.pid`);
      await settle();
      gcPid = pidOf(`${tarpit}.gcpid`);
      t = Date.now();
      const k3 = await runDevecoAsync({ bin: stubborn, argsPrefix: [] }, [], { ...fast, killGraceMs: 60_000, forceResolveMs: 600 }); // 升级迟迟不来：到点强制落定
      const k3Ms = Date.now() - t, k3Pid = pidOf(`${stubborn}.pid`);
      check(
        "unstoppable_child_sigkilled_whole_tree_then_forced_resolve",
        k1.timedOut && k1.stalled && k1.signal === "SIGKILL" && k1.forced === false && parseDevecoNdjson(k1.stdout).ok === true && k1Pid > 0 && !alive(k1Pid) &&
          k2.timedOut && k2.signal === "SIGKILL" && k2.forced === false && k2Pid > 0 && !alive(k2Pid) && gcPid > 0 && !alive(gcPid) &&
          k3.forced === true && k3.timedOut && k3.exitCode === null && alive(k3Pid) && [k1Ms, k2Ms, k3Ms].every((ms) => ms < 10_000),
        `k1=${JSON.stringify({ timedOut: k1.timedOut, stalled: k1.stalled, signal: k1.signal, forced: k1.forced, answerOk: parseDevecoNdjson(k1.stdout).ok, ms: k1Ms })} k2=${JSON.stringify({ signal: k2.signal, forced: k2.forced, gcPid, ms: k2Ms })} k3=${JSON.stringify({ forced: k3.forced, timedOut: k3.timedOut, exitCode: k3.exitCode, ms: k3Ms })}`
      );
    } finally {
      // 强制落定那一例的桩还活着（升级计时器已随落定清掉），这里负责收拾干净；孙进程若万一没死也一并收拾
      for (const s of [stubborn, tarpit]) killPid(pidOf(`${s}.pid`));
      killPid(gcPid || pidOf(`${tarpit}.gcpid`));
    }
  } finally {
    try { fs.rmSync(stubDir, { recursive: true, force: true }); fs.rmSync(stubCwd, { recursive: true, force: true }); fs.rmSync(`${stubPool}.lock`, { recursive: true, force: true }); } catch {}
  }

  // 8. Standalone isolation & <= 500 lines（量的是 deveco_ctl.mjs 本体，不是这个自检文件）
  const ctlSrc = fs.readFileSync(path.join(SCRIPT_DIR, "deveco_ctl.mjs"), "utf8");
  const lines = ctlSrc.split("\n").length;
  const isolated = !ctlSrc.includes("hmcode_" + "ctl.mjs") && !ctlSrc.includes("workbuddy_" + "ctl.mjs") && !ctlSrc.includes("AXUI" + "Element");
  check("standalone_isolated_and_under_500_lines", isolated && lines <= 500, `lines=${lines} isolated=${isolated}`);

  // 8b. 种子池模块自己的 180 行上限也要有人守
  const poolLines = fs.readFileSync(path.join(SCRIPT_DIR, "deveco_seed_pool.mjs"), "utf8").split("\n").length;
  check("seed_pool_under_180_lines", poolLines <= 180, `lines=${poolLines}`);

  const passed = checks.filter((c) => c.ok).length;
  const ok = passed === checks.length;
  console.log(JSON.stringify({ selfTest: ok ? "PASS" : "FAIL", ok, passed, total: checks.length, checks }, null, 2));
  if (!ok) process.exit(2);
}

const isCli = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })();
if (isCli) runSelfTest();
