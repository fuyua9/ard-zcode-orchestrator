/**
 * deveco_seed_pool.mjs — CWD-scoped Round-Robin --fork seed pool for Huawei DevEco Code (<= 180 lines).
 *
 * Live-verified constraints:
 * - Same-cwd `deveco run --dir <cwd> -s <seed_from_same_cwd> --fork` skips the "create session" step, but is STILL bound by
 *   the account-level sliding-window limit (F3: of 4 parallel forks, 2 were rejected when other tasks had just created
 *   sessions). This pool does NOT guarantee zero "New session request rate exceeded" — callers keep the launch stagger
 *   and the 6s retry as the backstop.
 * - Cross-cwd `-s <seed_from_other_cwd>` HANGS deveco (answers, then never exits). Seeds are therefore STRICTLY keyed by
 *   normalized realpath(cwd); pickNextSeed NEVER returns a seed from another cwd.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withDirLock } from "./deveco_lock.mjs";

export const MAX_SEEDS_PER_CWD = 8;
const POOL_VERSION = 1;
// 陈旧锁 20s 回收；等锁 30s 必须大于它，否则第一个等待者刚清掉陈旧锁就先撞 lock_timeout
const LOCK_OPTS = { staleMs: 20_000, waitMs: 30_000 };

export function resolveSeedPoolPath(poolPath) {
  return poolPath || process.env.DEVECO_SEED_POOL_PATH || path.join(os.homedir(), ".local", "share", "deveco", "antigravity-deveco-seeds.json");
}

export function normalizeSeedCwd(cwd) {
  try { return fs.realpathSync(cwd); } catch { return path.resolve(String(cwd || ".")); }
}

function emptyPool() {
  return { version: POOL_VERSION, maxSeedsPerCwd: MAX_SEEDS_PER_CWD, byCwd: {} };
}

function normalizePool(raw) {
  const st = emptyPool();
  if (!raw || typeof raw !== "object") return st;
  st.version = POOL_VERSION;
  st.maxSeedsPerCwd = Math.max(1, Math.floor(Math.min(Number(raw.maxSeedsPerCwd) > 0 ? Number(raw.maxSeedsPerCwd) : MAX_SEEDS_PER_CWD, MAX_SEEDS_PER_CWD))); // 上限是硬的：状态文件写多大都不认
  if (raw.byCwd && typeof raw.byCwd === "object") {
    for (const [cwd, bucket] of Object.entries(raw.byCwd)) {
      if (!bucket || typeof bucket !== "object") continue;
      const seeds = Array.isArray(bucket.seeds) ? bucket.seeds.filter((s) => s && typeof s.id === "string" && s.id) : [];
      st.byCwd[cwd] = {
        cursor: Math.max(0, Math.floor(Number(bucket.cursor) || 0)),
        lastCreatedAtMs: Number(bucket.lastCreatedAtMs) || 0,
        seeds: seeds.map((s) => ({ id: s.id, createdAtMs: Number(s.createdAtMs) || 0, uses: Math.max(0, Number(s.uses) || 0) })),
      };
      trimBucket(st.byCwd[cwd], st.maxSeedsPerCwd); // 手工或旧版本写进来的超限桶，读到时就压回上限
    }
  }
  return st;
}

// 桶里只留最新的 cap 颗（满了挤掉最旧的一颗）。不重排（重排会让游标指到别的种子）；被挤掉或被删的那颗排在游标前面时游标跟着前移一位，轮转不跳不重
function trimBucket(bucket, cap) {
  while (bucket.seeds.length > cap) {
    let old = 0;
    bucket.seeds.forEach((s, i) => { if ((Number(s.createdAtMs) || 0) < (Number(bucket.seeds[old].createdAtMs) || 0)) old = i; });
    bucket.seeds.splice(old, 1);
    if (old < bucket.cursor) bucket.cursor -= 1;
  }
}

// 池文件读不出来（多半是 JSON 写坏了）：原文件改名留档成 <p>.corrupt.<ts>.<pid>，再按空池继续，并向 stderr 告警——
// 绝不静默把原有种子覆盖掉。
function quarantinePoolFile(p, e) {
  let kept = false;
  try { fs.renameSync(p, `${p}.corrupt.${Date.now()}.${process.pid}`); kept = true; } catch {}
  process.stderr.write(`[deveco_seed_pool] 池文件读取失败（${String(e?.message || e).slice(0, 120)}）：${kept ? "原文件已改名留档" : "原文件未能留档"}，本次按空池处理 ${p}\n`);
}

export function readSeedPool(poolPath) {
  const p = resolveSeedPoolPath(poolPath);
  try {
    if (!fs.existsSync(p)) return emptyPool();
    return normalizePool(JSON.parse(fs.readFileSync(p, "utf8")));
  } catch (e) {
    quarantinePoolFile(p, e);
    return emptyPool();
  }
}

export function writeSeedPool(st, poolPath) {
  const p = resolveSeedPoolPath(poolPath), tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  try { fs.writeFileSync(tmp, JSON.stringify(normalizePool(st), null, 2) + "\n", "utf8"); fs.renameSync(tmp, p); }
  finally { try { fs.unlinkSync(tmp); } catch {} } // rename 成功后 tmp 已不在；失败则别把它留在池目录里
}

// 锁名按 realpath 归一：池文件在就 realpath(文件)（它自己是软链时解析到真身），不在就 realpath(父目录) + 文件名。
// 这样同一个池的软链写法/真实路径写法共用同一把锁，不会各拿各的锁而丢更新。注意 /var 与 /private/var 本就是同一目录。
function canonicalPoolPath(p) {
  try { return fs.realpathSync(p); } catch {}
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return path.resolve(p); }
}

function withPoolLock(poolPath, fn) {
  return withDirLock(`${canonicalPoolPath(resolveSeedPoolPath(poolPath))}.lock`, fn, LOCK_OPTS);
}

export function pickNextSeed({ cwd, poolPath } = {}) {
  const normCwd = normalizeSeedCwd(cwd);
  return withPoolLock(poolPath, () => {
    const st = readSeedPool(poolPath);
    const bucket = st.byCwd[normCwd];
    if (!bucket || bucket.seeds.length === 0) return null;
    const total = bucket.seeds.length;
    const index = ((bucket.cursor % total) + total) % total;
    const picked = bucket.seeds[index];
    bucket.cursor = (index + 1) % total;
    picked.uses = Number(picked.uses || 0) + 1;
    writeSeedPool(st, poolPath);
    return { seedId: picked.id, cwd: normCwd, index, total };
  });
}

export function registerSeed({ id, cwd, poolPath, nowMs = Date.now() } = {}) {
  const seedId = String(id || "").trim();
  if (!seedId) return { ok: false, added: false, error: "missing_seed_id" };
  const normCwd = normalizeSeedCwd(cwd);
  return withPoolLock(poolPath, () => {
    const st = readSeedPool(poolPath);
    const bucket = st.byCwd[normCwd] || (st.byCwd[normCwd] = { cursor: 0, lastCreatedAtMs: 0, seeds: [] });
    if (!bucket.seeds.some((s) => s.id === seedId)) {
      bucket.seeds.push({ id: seedId, createdAtMs: Number(nowMs) || Date.now(), uses: 0 });
      trimBucket(bucket, Math.min(Number(st.maxSeedsPerCwd) > 0 ? Number(st.maxSeedsPerCwd) : MAX_SEEDS_PER_CWD, MAX_SEEDS_PER_CWD));
    }
    bucket.lastCreatedAtMs = Number(nowMs) || Date.now();
    bucket.cursor = bucket.seeds.length ? ((bucket.cursor % bucket.seeds.length) + bucket.seeds.length) % bucket.seeds.length : 0;
    writeSeedPool(st, poolPath);
    return { ok: true, seedId, cwd: normCwd, total: bucket.seeds.length };
  });
}

export function evictSeed({ id, cwd = null, poolPath } = {}) {
  const seedId = String(id || "").trim();
  if (!seedId) return { ok: false, removed: 0 };
  const targets = cwd === null || cwd === undefined ? null : normalizeSeedCwd(cwd);
  return withPoolLock(poolPath, () => {
    const st = readSeedPool(poolPath);
    let removed = 0;
    for (const key of Object.keys(st.byCwd)) {
      if (targets !== null && key !== targets) continue;
      const bucket = st.byCwd[key];
      const idx = bucket.seeds.findIndex((s) => s.id === seedId);
      if (idx < 0) continue;
      bucket.seeds.splice(idx, 1);
      removed += 1;
      if (idx < bucket.cursor) bucket.cursor -= 1; // 下一次取用的仍是原来排在那颗后面的种子
      bucket.cursor = bucket.seeds.length ? bucket.cursor % bucket.seeds.length : 0;
    }
    if (removed > 0) writeSeedPool(st, poolPath);
    return { ok: true, removed, seedId };
  });
}

// 只认「会话本身不存在」的错误。deveco 0.3.1 对 -s <不存在的会话> 的原话是 stderr 一行 "Session not found" 后 exit 1（stdout 全空）。
// 这里要求 session（后面可带 id：session id ses_x / session ses_x / "Session not found: ses_x"）直接跟着 not found / does not exist，
// 或 invalid / no such / unknown session。"PTY session not found"（终端会话）、"session file|directory|index does not exist"
// （中间隔了别的词）、裸的 does not exist（File does not exist / The model does not exist）、限流、5xx 都不算，免得把健康种子当死的驱逐。
// 先去掉 ANSI 颜色码再匹配：带色输出里 session 前面紧贴着 "…m"。
export function isDeadSeedError(err) {
  return /(?<![\w-])(?<!pty\s)session(?:\s+id)?(?:\s+["'`]?[\w-]*[0-9_][\w-]*["'`]?)?\s*(?:not found|does not exist)\b|invalid session|no such session|unknown session/i.test(String(err || "").replace(/\x1b\[[0-9;]*m/g, ""));
}
