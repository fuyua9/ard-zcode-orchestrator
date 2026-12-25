/**
 * dispatch_state.mjs — Atomic Lock, PID-Verified In-Flight Leases & Lean Cursor State
 *
 * Single-responsibility state module (<= 200 lines):
 * - NO duplicate circuit-breaker layer: per-pool pause state lives exclusively in
 *   workbuddy_ctl.mjs (~/.codebuddy/antigravity-workbuddy-state.json) and
 *   hmcode_ctl.mjs (~/.hmcode/.zcode/hmcode-pool-scheduler.json).
 * - Protects all state/lease read-modify-write transitions with an atomic mkdir lock
 *   so concurrent Antigravity sessions NEVER race or clobber cursors/leases.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HMCODE_DATA_ROOT } from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";

export const DISPATCH_STATE_PATH =
  process.env.DISPATCH_SCHEDULER_STATE || path.join(HMCODE_DATA_ROOT, "dispatch-scheduler.json");
export const DISPATCH_INFLIGHT_PATH =
  process.env.DISPATCH_INFLIGHT_FILE || path.join(HMCODE_DATA_ROOT, "dispatch-inflight.json");
export const SHARED_ZCODE_DB_PATH = path.join(os.homedir(), ".zcode/cli/db/db.sqlite");

function sleepMsSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // brief bounded spin for short lock contention (<= 25ms)
  }
}

/**
 * Atomic cross-process directory lock with stale-lock auto-reclaim (15s TTL).
 */
export function withFileLock(targetFile, fn, { timeoutMs = 4000, staleMs = 15000 } = {}) {
  const lockDir = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  const ownerToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  const ownerFile = path.join(lockDir, "owner");

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, ownerToken, "utf8");
      acquired = true;
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {}
      sleepMsSync(15 + Math.floor(Math.random() * 20));
    }
  }

  if (!acquired) {
    throw new Error(`LOCK_TIMEOUT: failed to acquire ${lockDir} within ${timeoutMs}ms`);
  }

  try {
    return fn();
  } finally {
    try {
      if (fs.existsSync(ownerFile) && fs.readFileSync(ownerFile, "utf8").trim() === ownerToken) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

// ============================================================================
// Lean Cursor State (NO duplicate circuits — single source in backends!)
// ============================================================================

export function readDispatchState(statePath = DISPATCH_STATE_PATH) {
  const def = { peakTicketCursor: 0, offPeakLightCursor: 0, dispatchCounts: {}, lastAutoAccountSwitchMs: 0, lastAccountGuardMs: 0, updatedAt: 0 };
  try {
    if (!fs.existsSync(statePath)) return def;
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      peakTicketCursor: Number.isInteger(raw.peakTicketCursor) && raw.peakTicketCursor >= 0 ? raw.peakTicketCursor : 0,
      offPeakLightCursor:
        Number.isInteger(raw.offPeakLightCursor) && raw.offPeakLightCursor >= 0 ? raw.offPeakLightCursor : 0,
      dispatchCounts: raw.dispatchCounts && typeof raw.dispatchCounts === "object" ? raw.dispatchCounts : {},
      lastAutoAccountSwitchMs: Number(raw.lastAutoAccountSwitchMs || 0),
      lastAccountGuardMs: Number(raw.lastAccountGuardMs || 0),
      updatedAt: Number(raw.updatedAt || 0),
    };
  } catch {
    return def;
  }
}

export function advanceDispatchStateLocked({ isPeak, tier, backend, totalPeakTickets = 2, totalOffPeakLight = 3 }, statePath = DISPATCH_STATE_PATH) {
  return withFileLock(statePath, () => {
    const st = readDispatchState(statePath);
    if (backend) st.dispatchCounts[backend] = Number(st.dispatchCounts[backend] || 0) + 1;
    if (Number(totalPeakTickets) > 1) {
      const mod = Math.max(1, Number(totalPeakTickets) || 1);
      st.peakTicketCursor = (st.peakTicketCursor + 1) % mod;
    }
    if (Number(totalOffPeakLight) > 1) {
      const mod = Math.max(1, Number(totalOffPeakLight) || 1);
      st.offPeakLightCursor = (st.offPeakLightCursor + 1) % mod;
    }
    st.updatedAt = Date.now();
    writeJsonAtomic(statePath, st);
    return st;
  });
}

// ============================================================================
// PID-Verified Live In-Flight Lease Registry (Atomic Lock Protected)
// ============================================================================

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

export function readInflightLeases(inflightPath = DISPATCH_INFLIGHT_PATH, nowMs = Date.now(), { prune = true } = {}) {
  const maxAgeMs = 2 * 3600 * 1000;
  const readRaw = () => {
    try {
      if (!fs.existsSync(inflightPath)) return [];
      const raw = JSON.parse(fs.readFileSync(inflightPath, "utf8"));
      return Array.isArray(raw.leases) ? raw.leases : [];
    } catch {
      return [];
    }
  };
  const filterAlive = (arr, refMs) => arr.filter((l) => l && isPidAlive(l.pid) && refMs - Number(l.startedAtMs || 0) < maxAgeMs);
  const leases = readRaw();
  if (!prune) return leases;
  const alive = filterAlive(leases, nowMs);
  if (alive.length !== leases.length) {
    return withFileLock(inflightPath, () => {
      // Re-read inside lock to eliminate TOCTOU clobbering of concurrently acquired leases
      const latest = readRaw();
      const freshAlive = filterAlive(latest, nowMs);
      if (freshAlive.length !== latest.length) {
        writeJsonAtomic(inflightPath, { leases: freshAlive, updatedAt: Date.now() });
      }
      return freshAlive;
    });
  }
  return alive;
}

/**
 * Zero-probe read-only count of active (non-stale <= 3h) hmcode/ZCode DWFs in shared SQLite.
 * Prevents async hmcode dispatches from appearing as inflight=0 immediately after submit.
 */
export function readActiveHmcodeDwfCount(dbPath = SHARED_ZCODE_DB_PATH, nowMs = Date.now(), maxAgeMs = 3 * 3600 * 1000) {
  if (!dbPath || !fs.existsSync(dbPath)) return 0;
  const cutoffMs = nowMs - maxAgeMs;
  const py = "import sqlite3,sys; con=sqlite3.connect(f'file:{sys.argv[1]}?mode=ro',uri=True,timeout=1.5); print(con.execute(\"SELECT COUNT(*) FROM dwf_run WHERE status='running' AND COALESCE(time_updated,0)>=?\",(int(sys.argv[2]),)).fetchone()[0])";
  try {
    const r = spawnSync("python3", ["-c", py, dbPath, String(cutoffMs)], { encoding: "utf8", timeout: 2000 });
    if (r.status === 0) {
      const n = Number(String(r.stdout || "").trim());
      return Number.isFinite(n) && n >= 0 ? n : 0;
    }
  } catch {}
  return 0;
}

export function tryReserveGuardTick({ intervalMs = 10 * 60 * 1000, statePath = DISPATCH_STATE_PATH, nowMs = Date.now() } = {}) {
  try {
    return withFileLock(statePath, () => {
      const st = readDispatchState(statePath);
      if (nowMs - Number(st.lastAccountGuardMs || 0) < intervalMs) return false;
      st.lastAccountGuardMs = nowMs;
      writeJsonAtomic(statePath, { ...st, updatedAt: nowMs });
      return true;
    });
  } catch {
    return false;
  }
}

export function tryReserveAutoAccountSwitch({ cooldownMs = 30 * 60 * 1000, statePath = DISPATCH_STATE_PATH, nowMs = Date.now() } = {}) {
  try {
    return withFileLock(statePath, () => {
      const st = readDispatchState(statePath);
      if (nowMs - Number(st.lastAutoAccountSwitchMs || 0) < cooldownMs) return false;
      st.lastAutoAccountSwitchMs = nowMs;
      writeJsonAtomic(statePath, { ...st, updatedAt: nowMs });
      return true;
    });
  } catch {
    return false;
  }
}

export function acquireInflightLease({ backend, cwd = "", inflightPath = DISPATCH_INFLIGHT_PATH } = {}) {
  const leaseId = `lease-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  withFileLock(inflightPath, () => {
    const nowMs = Date.now();
    const maxAgeMs = 2 * 3600 * 1000;
    let leases = [];
    try {
      if (fs.existsSync(inflightPath)) {
        const raw = JSON.parse(fs.readFileSync(inflightPath, "utf8"));
        if (Array.isArray(raw.leases)) {
          leases = raw.leases.filter((l) => l && isPidAlive(l.pid) && nowMs - Number(l.startedAtMs || 0) < maxAgeMs);
        }
      }
    } catch {}
    leases.push({ leaseId, pid: process.pid, backend, cwd, startedAtMs: nowMs });
    writeJsonAtomic(inflightPath, { leases, updatedAt: nowMs });
  });
  return leaseId;
}

export function releaseInflightLease(leaseId, inflightPath = DISPATCH_INFLIGHT_PATH) {
  if (!leaseId) return;
  withFileLock(inflightPath, () => {
    let leases = [];
    try {
      if (fs.existsSync(inflightPath)) {
        const raw = JSON.parse(fs.readFileSync(inflightPath, "utf8"));
        if (Array.isArray(raw.leases)) leases = raw.leases;
      }
    } catch {}
    const next = leases.filter((l) => l && l.leaseId !== leaseId);
    writeJsonAtomic(inflightPath, { leases: next, updatedAt: Date.now() });
  });
}

export function countInflightByBackend(leases) {
  const counts = { workbuddy: 0, deveco: 0, hmcode: 0 };
  for (const l of Array.isArray(leases) ? leases : []) {
    if (l?.backend) counts[l.backend] = (counts[l.backend] || 0) + 1;
  }
  return counts;
}
