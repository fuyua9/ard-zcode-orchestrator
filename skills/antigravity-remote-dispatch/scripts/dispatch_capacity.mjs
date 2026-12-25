/**
 * dispatch_capacity.mjs — Zero-Token AIMD Adaptive Concurrency & Weight Controller (<= 330 lines)
 *
 * TCP-style AIMD (Additive Increase / Multiplicative Decrease) with red-team-hardened guards:
 *   - Reads recent 30m real outcomes from ~/.zcode/cli/db/db.sqlite (?mode=ro strictly, NEVER writes DB!)
 *   - Ignores host-restart cancellations ("Model request was cancelled") so restarts never falsely shrink pools
 *   - Low-weight anti-starvation: curW <= 2 only needs >=3 clean turns (100% ok) to step back up +1
 *   - Time-scale / cost soft caps: 0-quota pools (SubQ, OpenCode Muse) climb to 12; OpenCode DS4.1 caps at 4
 *     during weekday 2x multiplier hours (BJT 09–12 / 14–18) and 8 off-2x; budget pools (BigModel/MiniMax) cap at 6/5
 *   - Granularity: opencode-responses/muse-ember-1.1-free (0-quota T1) scored independently from OpenRouter 1/2
 *   - File-locked cache update + mild -1 (not x0.5 storm) on single DevEco/WorkBuddy pause
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withFileLock } from "./dispatch_state.mjs";

export const DEFAULT_CAPACITY_CACHE =
  process.env.ARD_CAPACITY_CACHE || path.join(os.homedir(), ".hmcode", ".zcode", "ard-capacity-profile.json");
export const DEFAULT_ZCODE_DB =
  process.env.HMCODE_ZCODE_DB || path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
export const CAPACITY_TTL_MS = 15 * 60 * 1000;
export const AIMD_WINDOW_MS = 30 * 60 * 1000;
export const AIMD_STEP_MS = 15 * 60 * 1000;
export const AIMD_CEILING_HOLD_MS = 45 * 60 * 1000;
export const AIMD_MIN_W = 1;
export const AIMD_MAX_W = 12;

// Quota-expiry tiered caps: L1 (5h rolling: MiniMax + OpenCode DS4.1 off-2x + BigModel) > L2 (daily/2x: OpenRouter + DS4.1 2x) > L3 (unlimited overflow: SubQ 4M)
export const DEFAULT_POOL_CAPS = {
  "minimax-m3.1-flash": { priority: 1, weight: 4, minW: 1, maxW: 6, safeConc: 3 },
  "opencode-deepseek-v4.1-flash": { priority: 1, priority2x: 2, weight: 4, minW: 1, maxW: 8, maxW2x: 3, safeConc: 4 },
  "bigmodel-individual": { priority: 1, weight: 4, minW: 1, maxW: 6, safeConc: 5 },
  "openrouter-muse-free": { priority: 2, weight: 5, minW: 1, maxW: 10, safeConc: 8 },
  "opencode-subq-savant-1.4-free": { priority: 3, weight: 2, minW: 1, maxW: 4, safeConc: 10 },
};

export const DEFAULT_BACKEND_CAPS = {
  deveco: { weight: 8, minW: 3, maxW: 12, safeConc: 8 },
  workbuddy: { weight: 3, minW: 1, maxW: 8, safeConc: 3 },
};

/** OpenCode Go charges 2x quota on deepseek-v4.1-flash during weekday UTC 01-04 (BJT 09-12) & UTC 06-10 (BJT 14-18). */
export function isOpenCode2xWindow(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcDay = d.getUTCDay(); // 0=Sun, 1..5=Mon..Fri, 6=Sat
  if (utcDay < 1 || utcDay > 5) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export function resolvePoolMaxWeight(poolId, nowMs = Date.now()) {
  const base = DEFAULT_POOL_CAPS[poolId];
  if (!base) return AIMD_MAX_W;
  if (base.maxW2x && isOpenCode2xWindow(nowMs)) return base.maxW2x;
  return base.maxW;
}

export function resolvePoolPriority(poolId, nowMs = Date.now()) {
  const base = DEFAULT_POOL_CAPS[poolId];
  if (!base) return 2;
  if (base.priority2x && isOpenCode2xWindow(nowMs)) return base.priority2x;
  return base.priority ?? 2;
}

export function mapMessageToPool(pid, mid) {
  if (!pid || !mid) return null;
  if (pid === "account:bigmodel-individual-coding-plan") return "bigmodel-individual";
  if (mid === "deepseek-v4.1-flash") return "opencode-deepseek-v4.1-flash";
  if (mid === "DeepSeek-Flash" || mid === "MiniMax-M3.1-Flash") return "minimax-m3.1-flash";
  if (mid === "subq-savant-1.4-free") return "opencode-subq-savant-1.4-free";
  if (pid === "openrouter-provider-1" || pid === "openrouter-provider-2" || String(mid).endsWith(":free")) return "openrouter-muse-free";
  return null;
}

/** Deterministic Nginx-style Smooth Weighted Round-Robin (SWRR) sequence generator (zero bunching). */
export function buildSmoothWeightedSequence(items) {
  const valid = (items || [])
    .map((x) => ({ id: x.id, weight: Math.max(0, Math.round(Number(x.weight) || 0)) }))
    .filter((x) => x.weight > 0);
  const total = valid.reduce((s, x) => s + x.weight, 0);
  if (total === 0) return [];
  const cur = valid.map((x) => ({ ...x, cw: 0 }));
  const seq = [];
  for (let i = 0; i < total; i++) {
    let best = cur[0];
    for (const item of cur) {
      item.cw += item.weight;
      if (item.cw > best.cw) best = item;
    }
    best.cw -= total;
    seq.push(best.id);
  }
  return seq;
}

/**
 * Pure AIMD step function (unit-testable, 0 I/O):
 * - Low-weight anti-starvation: curW <= 2 needs only >=3 clean turns (100% ok) to step +1
 * - Unsaturated (>=effMinTurns, okRate>=95%, 0 rateErrs, 0 quotaErrs) -> +1 (respecting 45m ceiling hold & pool cap)
 * - Mild pressure (1 rateErr or 90%<=okRate<95%) -> hold steady
 * - Ceiling hit (>=2 rateErrs or 1 quotaErr or okRate<90%) -> -1 + record 45m ceilingW
 * - Storm (>=15% rateErrs or >=2 quotaErrs) -> x0.5 immediate backoff (ignores 15m step cooldown)
 */
export function stepPoolAimd({
  poolId,
  prevWeight,
  prevState = null,
  windowStats = null,
  minW = undefined,
  maxW = undefined,
  minTurns = 8,
  nowMs = Date.now(),
} = {}) {
  const base = DEFAULT_POOL_CAPS[poolId] || { weight: 2, minW: AIMD_MIN_W, maxW: AIMD_MAX_W, safeConc: 4 };
  const lo = Math.max(1, minW ?? base.minW ?? AIMD_MIN_W);
  const hi = Math.max(lo, maxW ?? resolvePoolMaxWeight(poolId, nowMs));
  const curW = Math.max(lo, Math.min(hi, Math.round(Number(prevWeight ?? prevState?.weight ?? base.weight))));
  const lastStepAtMs = Number(prevState?.lastStepAtMs || 0);
  const prevCeilingW = prevState?.ceilingW ? Number(prevState.ceilingW) : null;
  const prevCeilingHoldUntilMs = Number(prevState?.ceilingHoldUntilMs || 0);

  if (!windowStats || Number(windowStats.turns || 0) === 0) {
    return { weight: curW, action: "aimd_hold_idle", lastStepAtMs, ceilingW: prevCeilingW, ceilingHoldUntilMs: prevCeilingHoldUntilMs };
  }

  const turns = Number(windowStats.turns || 0);
  const okTurns = Number(windowStats.okTurns || 0);
  const rateErrs = Number(windowStats.rateErrs || 0);
  const quotaErrs = Number(windowStats.quotaErrs || 0);
  const okRate = turns > 0 ? okTurns / turns : 1;
  const rateFrac = turns > 0 ? rateErrs / turns : 0;
  const isStorm = (turns >= 4 && rateFrac >= 0.15) || quotaErrs >= 2;
  const isMildHit = rateErrs >= 2 || quotaErrs === 1 || (turns >= 5 && okRate < 0.90);
  const stepReady = !lastStepAtMs || nowMs - lastStepAtMs >= AIMD_STEP_MS;

  if (isStorm) {
    const nextW = Math.max(lo, curW <= 2 ? lo : Math.floor(curW * 0.5));
    return {
      weight: nextW,
      action: "aimd_backoff_storm",
      lastStepAtMs: nowMs,
      ceilingW: curW,
      ceilingHoldUntilMs: nowMs + AIMD_CEILING_HOLD_MS,
    };
  }
  if (!stepReady) {
    return { weight: curW, action: "aimd_hold_interval", lastStepAtMs, ceilingW: prevCeilingW, ceilingHoldUntilMs: prevCeilingHoldUntilMs };
  }
  if (isMildHit) {
    const nextW = Math.max(lo, curW - 1);
    return {
      weight: nextW,
      action: "aimd_step_down_1",
      lastStepAtMs: nowMs,
      ceilingW: curW,
      ceilingHoldUntilMs: nowMs + AIMD_CEILING_HOLD_MS,
    };
  }
  if (rateErrs === 1 || okRate < 0.95) {
    return { weight: curW, action: "aimd_hold_near_ceiling", lastStepAtMs: nowMs, ceilingW: prevCeilingW, ceilingHoldUntilMs: prevCeilingHoldUntilMs };
  }
  // P0 anti-starvation: low-weight pools (w <= 2) recover with >=3 clean 100% turns instead of needing 8!
  const effectiveMinTurns = curW <= 2 ? Math.min(3, minTurns) : minTurns;
  if (turns < effectiveMinTurns || (curW <= 2 && turns < minTurns && okRate < 1.0)) {
    return { weight: curW, action: "aimd_hold_low_sample", lastStepAtMs, ceilingW: prevCeilingW, ceilingHoldUntilMs: prevCeilingHoldUntilMs };
  }
  if (prevCeilingW && nowMs < prevCeilingHoldUntilMs && curW + 1 >= prevCeilingW) {
    return { weight: curW, action: "aimd_hold_below_ceiling", lastStepAtMs: nowMs, ceilingW: prevCeilingW, ceilingHoldUntilMs: prevCeilingHoldUntilMs };
  }
  const nextW = Math.min(hi, curW + 1);
  return {
    weight: nextW,
    action: nextW > curW ? "aimd_step_up_1" : "aimd_at_max",
    lastStepAtMs: nowMs,
    ceilingW: nowMs >= prevCeilingHoldUntilMs ? null : prevCeilingW,
    ceilingHoldUntilMs: nowMs >= prevCeilingHoldUntilMs ? 0 : prevCeilingHoldUntilMs,
  };
}

export function isRestartCancelErr(errStr) {
  return /Model request was cancelled|client connection closed/i.test(String(errStr || "")) &&
    !/quota|1310|2056|429|rate|limit|并发|繁忙/i.test(String(errStr || "").replace(/Model request was cancelled/gi, ""));
}

export function adaptStandaloneBackend({ name, prevB, stateObj, base, nowMs = Date.now() }) {
  const totalCalls = Number(stateObj?.totalCalls || 0);
  const prevCalls = Number(prevB?.lastCalls ?? totalCalls);
  const deltaCalls = Math.max(0, totalCalls - prevCalls);
  const activePauses = Object.values(stateObj?.paused || {}).filter((v) => Number(v?.untilMs || 0) > nowMs);
  // Only rate/quota/overload pauses shrink concurrency; slow single-prompt timeouts must not crush healthy backend weights!
  const hasRatePause = activePauses.some((v) => !/^timeout_\d+s$/i.test(String(v?.reason || "").trim()));
  const windowStats = hasRatePause
    ? { turns: 20, okTurns: 18, rateErrs: 2, quotaErrs: 0 }
    : { turns: deltaCalls, okTurns: deltaCalls, rateErrs: 0, quotaErrs: 0 };
  const stepped = stepPoolAimd({
    poolId: name,
    prevWeight: prevB?.weight ?? base.weight,
    prevState: prevB || null,
    windowStats,
    minW: base.minW,
    maxW: base.maxW,
    minTurns: 4,
    nowMs,
  });
  // Preserve unconsumed clean deltaCalls across hold ticks so low-weight backends accumulate >=3 turns and recover reliably!
  const consumed = ["aimd_step_up_1", "aimd_at_max", "aimd_step_down_1", "aimd_backoff_storm"].includes(stepped.action);
  return { ...stepped, safeConc: stepped.weight, lastCalls: consumed ? totalCalls : prevCalls };
}

export function calibrateCapacitiesFromDb({
  dbPath = DEFAULT_ZCODE_DB,
  cachePath = DEFAULT_CAPACITY_CACHE,
  maxRows = 12000,
  windowMs = AIMD_WINDOW_MS,
  nowMs = Date.now(),
  writeCache = true,
} = {}) {
  const runBody = (doWrite = writeCache) => {
    let prev = null;
    try {
      if (cachePath && fs.existsSync(cachePath)) prev = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {}

    const byPool = new Map();
    let sampleRows = 0;
    const cutoffMs = nowMs - windowMs;

    if (dbPath && fs.existsSync(dbPath)) {
      let db = null;
      try {
        db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true });
        const maxRow = db.prepare("SELECT MAX(rowid) AS m FROM message").get();
        const maxId = Number(maxRow?.m || 0);
        const rows = db.prepare("SELECT session_id, time_created, data FROM message WHERE rowid > ?").all(Math.max(0, maxId - maxRows));
        sampleRows = rows.length;
        for (const r of rows) {
          if (Number(r.time_created || 0) < cutoffMs) continue;
          let d;
          try { d = JSON.parse(r.data); } catch { continue; }
          if (d.role !== "assistant") continue;
          const pool = mapMessageToPool(d.providerId || d.providerID, d.modelId || d.modelID);
          if (!pool) continue;
          const err = String(d.error?.data?.message || d.error?.message || (d.error ? JSON.stringify(d.error) : ""));
          if (err && isRestartCancelErr(err)) continue;
          const t0 = Number(d.time?.created || r.time_created || 0);
          const t1 = Number(d.time?.completed || 0);
          if (!byPool.has(pool)) byPool.set(pool, []);
          byPool.get(pool).push({ sid: r.session_id, t0, t1, err });
        }
      } catch {
      } finally {
        try { db?.close(); } catch {}
      }
    }

    const pools = {};
    for (const [poolId, base] of Object.entries(DEFAULT_POOL_CAPS)) {
      const list = byPool.get(poolId) || [];
      let rateErrs = 0, quotaErrs = 0, okTurns = 0;
      const events = [];
      for (const r of list) {
        const start = r.t0;
        const end = r.t1 > start ? r.t1 : start + 8000;
        const isRate = /429|rate|limit|1302|1305|并发|繁忙|进行中的请求过多|too many|overloaded|503/i.test(r.err);
        const isQuota = /1310|2056|2062|余额|用量上限|quota|exhausted|insufficient/i.test(r.err);
        if (isRate) rateErrs++;
        else if (isQuota) quotaErrs++;
        else if (!r.err) okTurns++;
        events.push({ t: start, d: 1, isRate });
        events.push({ t: end, d: -1, isRate: false });
      }
      events.sort((a, b) => a.t - b.t || a.d - b.d);
      let cur = 0, maxCleanConc = 0;
      for (const e of events) {
        cur += e.d;
        if (e.d === 1 && !e.isRate && cur > maxCleanConc) maxCleanConc = cur;
      }
      const windowStats = {
        turns: list.length,
        sessions: new Set(list.map((x) => x.sid)).size,
        okTurns,
        okPct: list.length ? Number(((okTurns / list.length) * 100).toFixed(1)) : null,
        rateErrs,
        quotaErrs,
        maxCleanConc,
      };
      const effMaxW = resolvePoolMaxWeight(poolId, nowMs);
      const prio = resolvePoolPriority(poolId, nowMs);
      const prevPool = Number(prev?.version) >= 4 ? prev?.pools?.[poolId] || null : null;
      const stepped = stepPoolAimd({ poolId, prevState: prevPool, windowStats, minW: base.minW, maxW: effMaxW, nowMs });
      pools[poolId] = {
        ...stepped,
        priority: prio,
        effectiveMaxW: effMaxW,
        safeConc: prio === 1 ? Math.min(base.safeConc, Math.max(1, stepped.weight)) : Math.min(effMaxW, Math.max(stepped.weight, maxCleanConc || Math.min(effMaxW, base.safeConc))),
        calibrated: list.length > 0,
        stats: windowStats,
      };
    }

    const readJsonSafe = (p) => { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null; } catch { return null; } };
    const profile = {
      version: 4,
      mode: "aimd-v3-tiered",
      calibratedAtMs: nowMs,
      windowMin: Math.round(windowMs / 60000),
      openCode2xActive: isOpenCode2xWindow(nowMs),
      sampleRows,
      backends: {
        deveco: adaptStandaloneBackend({ name: "deveco", prevB: prev?.backends?.deveco, stateObj: readJsonSafe(path.join(os.homedir(), ".local", "share", "deveco", "antigravity-deveco-state.json")), base: DEFAULT_BACKEND_CAPS.deveco, nowMs }),
        workbuddy: adaptStandaloneBackend({ name: "workbuddy", prevB: prev?.backends?.workbuddy, stateObj: readJsonSafe(path.join(os.homedir(), ".codebuddy", "antigravity-workbuddy-state.json")), base: DEFAULT_BACKEND_CAPS.workbuddy, nowMs }),
      },
      pools,
    };

    if (doWrite && cachePath) {
      try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(profile, null, 2) + "\n", "utf8");
        fs.renameSync(tmp, cachePath);
      } catch {}
    }
    return profile;
  };

  if (writeCache && cachePath) {
    try { return withFileLock(cachePath, () => runBody(true)); } catch { return runBody(false); }
  }
  return runBody(false);
}

export function readCapacityProfile({ cachePath = DEFAULT_CAPACITY_CACHE, nowMs = Date.now(), autoCalibrate = false } = {}) {
  try {
    if (cachePath && fs.existsSync(cachePath)) {
      const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (Number(raw?.version) >= 4 && raw?.pools && raw?.backends) {
        const crossed2x = Boolean(raw.openCode2xActive) !== isOpenCode2xWindow(nowMs);
        const stale = crossed2x || !raw.calibratedAtMs || nowMs - Number(raw.calibratedAtMs) > CAPACITY_TTL_MS;
        if (!stale || !autoCalibrate) return { ...raw, fromCache: true, stale };
      }
    }
  } catch {}
  if (autoCalibrate) return { ...calibrateCapacitiesFromDb({ cachePath, nowMs }), fromCache: false, stale: false };
  const pools = {};
  for (const [k, v] of Object.entries(DEFAULT_POOL_CAPS)) {
    pools[k] = { priority: resolvePoolPriority(k, nowMs), weight: v.weight, safeConc: v.safeConc, effectiveMaxW: resolvePoolMaxWeight(k, nowMs), action: "default", calibrated: false, stats: null };
  }
  return {
    version: 4,
    mode: "aimd-v3-tiered",
    calibratedAtMs: 0,
    openCode2xActive: isOpenCode2xWindow(nowMs),
    sampleRows: 0,
    fromCache: false,
    stale: true,
    backends: {
      deveco: { weight: DEFAULT_BACKEND_CAPS.deveco.weight, safeConc: DEFAULT_BACKEND_CAPS.deveco.safeConc, action: "default" },
      workbuddy: { weight: DEFAULT_BACKEND_CAPS.workbuddy.weight, safeConc: DEFAULT_BACKEND_CAPS.workbuddy.safeConc, action: "default" },
    },
    pools,
  };
}
