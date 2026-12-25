/**
 * deveco_lock.mjs — 跨进程 mkdir 目录锁，专给「读-改-写」用（种子池、启动错峰共用）。
 * 持有者用独占创建（wx）在锁目录里写 owner 令牌 "<pid>.<进程启动时刻>.<rand>"。陈旧回收只认两种：无 owner 且 mtime 超过 staleMs
 * （mkdir 与写 owner 之间崩溃/被暂停），或 owner 的 pid 已不存在 / pid 还在但启动时刻对不上（持有者崩溃后 pid 被别的进程复用）。
 * owner 进程还活着（SIGSTOP、机器休眠、负载高）一律不回收：慢持有者不会被抢，等待者最多等到 waitMs 抛 lock_timeout。回收靠 rename 到唯一名，只有 rename 成功
 * 的那一个继续，改名后复核、搬走的若已是别人的活锁就原样放回。写 owner 失败（ENOENT 被回收者搬走 / EEXIST 已有别人的
 * owner）不算拿到锁，回到等待循环，绝不进临界区。释放前核对令牌，慢持有者不会摘掉别人的锁。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const LOCK_STALE_MS = 10000, LOCK_WAIT_MS = 15000;
const OWNER = "owner";
// 进程启动时刻（epoch 秒，用 ps 的 etime 反推；持有者与检查者取的是同一个量，机器休眠也不会算歪）。写进 owner 令牌，pid 被复用时对不上
const procStartSec = (pid) => {
  const out = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).stdout || "";
  const m = out.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/); // ps etime：[[dd-]hh:]mm:ss
  return m ? Math.floor(Date.now() / 1000) - Number(m[1] || 0) * 86400 - Number(m[2] || 0) * 3600 - Number(m[3]) * 60 - Number(m[4]) : null;
};
let selfStart;
const newToken = () => {
  selfStart ??= procStartSec(process.pid) || 0; // 取不到（ps 不可用）就退回不带指纹的旧格式
  return selfStart ? `${process.pid}.${selfStart}.${Math.random().toString(36).slice(2)}` : `${process.pid}.${Math.random().toString(36).slice(2)}`;
};
// 同步小睡（阻塞主线程，不空转）
export const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.ceil(Number(ms) || 0)));
const lockAge = (dir, nowMs) => { try { return nowMs - fs.statSync(dir).mtimeMs; } catch { return -1; } };

// 是不是活锁：owner 进程还活着（令牌 "<pid>.<startSec>.<rand>" 的 pid 仍存在或无权探测，且启动时刻对得上）→ 是，无论多陈旧；
// 没有 owner 文件、或令牌不完整（写一半时崩溃）→ 新鲜才算（mkdir 与写 owner 之间有个极短窗口）。
// pid 还在但启动时刻对不上 = 这个 pid 已被别的进程复用（持有者崩溃后 pid 绕回一圈），按死锁回收，不会把整池堵到那个进程退出；ps 至多每秒问一次。
// 注意：没被父进程回收的僵尸进程，pid 仍探测得到，会被当成活锁——最多等到 waitMs 抛 lock_timeout（降级方向），不会抢进临界区。
let fpMemo = { tag: "", at: 0, reused: false };
function isLiveLock(dir, staleMs, nowMs = Date.now()) {
  let tok = null;
  try { tok = fs.readFileSync(path.join(dir, OWNER), "utf8"); } catch { tok = null; }
  const [pidStr, startStr] = String(tok).split("."), pid = Number(pidStr);
  if (!Number.isInteger(pid) || pid <= 0) return lockAge(dir, nowMs) <= staleMs;
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch (e) { alive = e?.code === "EPERM"; }
  if (!alive) return false;
  const start = Number(startStr); // 不带指纹的旧格式令牌只看 pid
  if (!(start > 1_600_000_000)) return true;
  if (fpMemo.tag !== `${dir} ${tok}` || nowMs - fpMemo.at > 1000) {
    const cur = procStartSec(pid);
    fpMemo = { tag: `${dir} ${tok}`, at: nowMs, reused: cur !== null && Math.abs(cur - start) > 5 };
  }
  return !fpMemo.reused;
}

// 回收陈旧锁：活锁不碰（慢持有者不会被抢）；owner 进程已死的锁立刻回收，不必等它陈旧。
// 只有 rename 成功的那一个继续；改名后复核——检查与改名之间若被换成别人的活锁，原样放回、自己回到等待循环；
// 放回失败（原位已被占）时留下 junk，绝不删别人的锁。
export function breakStaleLock(lockDir, staleMs = LOCK_STALE_MS, nowMs = Date.now()) {
  if (lockAge(lockDir, nowMs) < 0 || isLiveLock(lockDir, staleMs, nowMs)) return false;
  const junk = `${lockDir}.stale.${process.pid}.${nowMs}`;
  try { fs.renameSync(lockDir, junk); } catch { return false; }
  if (isLiveLock(junk, staleMs, nowMs)) { try { fs.renameSync(junk, lockDir); } catch {} return false; }
  try { fs.rmSync(junk, { recursive: true, force: true }); } catch {}
  return true;
}

// 释放：只有锁目录里还是自己的令牌才删（锁已被陈旧回收、目录是别人的时不动）
function releaseLock(lockDir, tok) {
  let owner = null;
  try { owner = fs.readFileSync(path.join(lockDir, OWNER), "utf8"); } catch { return; }
  if (owner !== tok) return;
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
}

// 在锁内执行 fn 并返回其结果；等锁超过 waitMs 抛 lock_timeout。
export function withDirLock(lockDir, fn, { staleMs = LOCK_STALE_MS, waitMs = LOCK_WAIT_MS } = {}) {
  try { fs.mkdirSync(path.dirname(lockDir), { recursive: true }); } catch {}
  const tok = newToken(), deadline = Date.now() + waitMs;
  for (;;) {
    let created = false;
    try { fs.mkdirSync(lockDir); created = true; } catch (e) { if (e?.code !== "EEXIST") throw e; }
    if (created) {
      // mkdir 成功 ≠ 拿到锁：目录在写 owner 前被回收者搬走（ENOENT）或已换成带 owner 的别人的锁（EEXIST）都不算，回到等待
      try { fs.writeFileSync(path.join(lockDir, OWNER), tok, { flag: "wx" }); break; }
      catch (e) {
        if (e?.code !== "ENOENT" && e?.code !== "EEXIST") { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} throw e; }
      }
    }
    breakStaleLock(lockDir, staleMs);
    if (Date.now() >= deadline) throw new Error(`lock_timeout:${lockDir}`);
    nap(5);
  }
  try { return fn(); } finally { releaseLock(lockDir, tok); }
}
