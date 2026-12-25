/**
 * deveco_sessiondb.mjs — 只读查 deveco 会话库（~/.local/share/deveco/deveco-stable.db）的几个小工具，从 deveco_ctl.mjs 拆出以守住它的 500 行上限。
 * 一律用系统 sqlite3 以只读方式打开，绝不写库；id 先过白名单正则再拼进 SQL。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEVECO_SESSION_DB = path.join(os.homedir(), ".local", "share", "deveco", "deveco-stable.db");

// WAL 库被干净关闭后 -wal/-shm 会被删，这时只读连接建不了 -shm、开不了库（exit 14）：没有 WAL 可读就用 immutable
// （不锁、不读 WAL，此刻也没有写者）；有 -shm 或非空 -wal 时仍走普通 -readonly，WAL 里的新会话才读得到
function querySessionDb(sql, dbPath, sqlite3) {
  let walBytes = 0;
  try { walBytes = fs.statSync(`${dbPath}-wal`).size; } catch {}
  const noWal = walBytes === 0 && !fs.existsSync(`${dbPath}-shm`);
  return spawnSync(sqlite3, ["-readonly", "-json", noWal ? `file:${encodeURI(dbPath).replace(/[?#]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}?immutable=1` : dbPath, sql], { encoding: "utf8", timeout: 5000 });
}

// 入池前的机器校验：只读查会话库，要求「在库、恰好 1 个 user 轮、0 个工具调用、directory 等于桶键」；查不了一律按不干净处理。
// CLI 刚退出时库里可能还没那一行，所以查不到会等 300ms 再看一次。
export function verifyCleanSeed(seedId, normCwd, { dbPath = DEVECO_SESSION_DB, sqlite3 = "/usr/bin/sqlite3" } = {}) {
  const sid = String(seedId || "").trim();
  if (!/^ses_[A-Za-z0-9]+$/.test(sid)) return { ok: false, why: "bad_session_id" };
  const sql = `SELECT (SELECT directory FROM session WHERE id='${sid}') AS directory, (SELECT COUNT(*) FROM part p JOIN message m ON m.id=p.message_id WHERE p.session_id='${sid}' AND json_extract(m.data,'$.role')='user' AND json_extract(p.data,'$.type')='text') AS user_turns, (SELECT COUNT(*) FROM part WHERE session_id='${sid}' AND json_extract(data,'$.type')='tool') AS tool_parts;`;
  const query = () => querySessionDb(sql, dbPath, sqlite3);
  let r = query();
  if (r.status === 0 && !/"directory":\s*"/.test(String(r.stdout || ""))) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); r = query(); }
  if (r.status !== 0 || r.error) return { ok: false, why: "db_query_failed", detail: String(r.stderr || r.error || "").slice(0, 160) };
  let row = null;
  try { row = JSON.parse(String(r.stdout || "").trim() || "[]")[0] || null; } catch {}
  if (!row || !row.directory) return { ok: false, why: "session_not_in_db" };
  const userTurns = Number(row.user_turns), toolParts = Number(row.tool_parts);
  if (userTurns !== 1) return { ok: false, why: "not_one_turn", userTurns, toolParts, directory: row.directory };
  if (toolParts !== 0) return { ok: false, why: "tool_use", userTurns, toolParts, directory: row.directory };
  if (row.directory !== String(normCwd)) return { ok: false, why: "cwd_mismatch", userTurns, toolParts, directory: row.directory };
  return { ok: true, userTurns, toolParts, directory: row.directory };
}

// --continue（-c）会续写哪个会话：deveco 0.3.1 的 run -c 取会话列表里第一条没有 parent 的，列表按目录过滤、按 time_updated 倒序。
// 只读查同一个口径；查不了返回 ok:false，调用方按「不知道」处理。
export function latestContinuedSessionId(normCwd, { dbPath = DEVECO_SESSION_DB, sqlite3 = "/usr/bin/sqlite3" } = {}) {
  const r = querySessionDb(`SELECT id FROM session WHERE directory='${String(normCwd || "").replace(/'/g, "''")}' AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 1;`, dbPath, sqlite3);
  if (r.status !== 0 || r.error) return { ok: false, why: "db_query_failed", detail: String(r.stderr || r.error || "").slice(0, 160) };
  try { return { ok: true, id: JSON.parse(String(r.stdout || "").trim() || "[]")[0]?.id || null }; } catch { return { ok: false, why: "db_query_failed" }; }
}
