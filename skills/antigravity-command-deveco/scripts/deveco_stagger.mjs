/**
 * deveco_stagger.mjs — tiny cross-process launch-stagger helper (kept separate to keep deveco_ctl.mjs <= 500 lines).
 * Serializes concurrent `deveco` spawns so multiple deveco_ctl.mjs processes never launch in the same second (which
 * triggers "New session request rate exceeded"). The stamp is only ever written while holding the owner-token lock from
 * deveco_lock.mjs (stale recovery lives there — no bare-rm race between two "it looks stale" judges); a caller that
 * cannot get the lock does NOT touch the stamp and instead waits one full interval.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withDirLock } from "./deveco_lock.mjs";

export const DEVECO_GLOBAL_STAGGER_MS = 4000;

export function acquireLaunchStagger({ dataDir = process.env.DEVECO_DATA_DIR, staggerMs = DEVECO_GLOBAL_STAGGER_MS } = {}) {
  let base;
  try { base = path.join(dataDir || path.join(os.homedir(), ".local", "share", "deveco")); fs.mkdirSync(base, { recursive: true }); }
  catch { base = os.tmpdir(); }
  const stampFile = path.join(base, "deveco-launch-stamp");
  const lockDir = `${stampFile}.lock`;
  const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };
  // 临界区（持锁才算数）：读上次启动时刻 → 补足间隔 → 写新的启动时刻。持锁最长一个间隔，陈旧阈值留出余量。
  let locked = true, waitMs = staggerMs;
  try {
    waitMs = withDirLock(lockDir, () => {
      let last = 0;
      try { last = Number(fs.readFileSync(stampFile, "utf8")) || 0; } catch {}
      const need = last > 0 ? Math.max(0, staggerMs - (Date.now() - last)) : 0;
      if (need > 0) busy(need);
      try { fs.writeFileSync(stampFile, String(Date.now()), "utf8"); } catch {}
      return need;
    }, { staleMs: staggerMs + 1500, waitMs: staggerMs + 2000 });
  } catch { locked = false; } // 没拿到锁：不碰 stamp，保守等满一个间隔再启动
  if (!locked) busy(staggerMs);
  return waitMs;
}
