/**
 * dispatch_doctor.mjs — Health Diagnostics, Sync-Health (WB/DevEco/hmcode) & Edit-Failover Guard
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DISPATCH_INFLIGHT_PATH, readInflightLeases } from "./dispatch_state.mjs";
import { runUtilizationAudit } from "./dispatch_audit.mjs";
import { scanStuckBackgroundTasks } from "./dispatch_watchdog.mjs";
import { syncProviderConfigsFromSsot } from "./dispatch_ssot.mjs";
import { loadBackendsConfig } from "./dispatch_ctl.mjs";

// Plans toggled off in backends.json map to provider IDs whose resolved_model must NOT be scheduled.
// Public provider/model IDs only — no credentials, no secrets.
const DISABLED_PLAN_PROVIDERS = {
  opencodeGoPlan: ["opencode-provider-1"], // Go 付费套餐 deepseek-v4.1-flash；T1 零额 opencode-responses/subq 不受此限
};

function tryParseJson(str) {
  try {
    return JSON.parse(String(str || "").trim());
  } catch {
    return null;
  }
}

// M34: pure read-only DevEco seed-pool hygiene inspection. A tmp-only pool cannot serve any real cwd
// (pickNextSeed is strictly same-cwd; cross-cwd forks hang DevEco), so surface it as an advisory
// warning in doctor metadata — never as a hard issues[] failure (fresh machines stay clean).
export function inspectDevecoSeedPool(poolPath) {
  const p = poolPath || path.join(os.homedir(), ".local", "share", "deveco", "antigravity-deveco-seeds.json");
  let raw = null, ok = true;
  try {
    if (fs.existsSync(p)) raw = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    ok = false;
  }
  const byCwd = raw && typeof raw === "object" && raw.byCwd && typeof raw.byCwd === "object" ? raw.byCwd : {};
  const isTmpCwd = (cwd) => {
    const s = String(cwd || "");
    return s === "/tmp" || s === "/private/tmp" || s.startsWith("/tmp/") || s.startsWith("/private/tmp/");
  };
  let totalSeeds = 0, totalCwds = 0, realCwds = 0, realSeeds = 0;
  for (const [cwd, bucket] of Object.entries(byCwd)) {
    const seeds = Array.isArray(bucket?.seeds) ? bucket.seeds.filter((s) => s && typeof s.id === "string" && s.id) : [];
    totalCwds += 1;
    totalSeeds += seeds.length;
    if (!isTmpCwd(cwd)) {
      realCwds += 1;
      realSeeds += seeds.length;
    }
  }
  return { ok, totalCwds, realCwds, totalSeeds, realSeeds, warning: realSeeds === 0 ? "no_non_tmp_deveco_seeds" : null };
}

export function classifyInflightLeases(aliveLeases, nowMs = Date.now()) {
  const list = aliveLeases || [];
  const age = (l) => nowMs - Number(l.startedAtMs || 0);
  return {
    running10mTo30m: list.filter((l) => age(l) > 10 * 60_000 && age(l) <= 30 * 60_000),
    stuckOver30m: list.filter((l) => age(l) > 30 * 60_000),
  };
}

export function snapshotWorktreeDirty(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const r = spawnSync("git", ["-C", String(cwd), "status", "--porcelain"], { encoding: "utf8", timeout: 4000 });
  if (r.status !== 0) return null;
  return String(r.stdout || "").trim();
}

export function isEditFailoverUnsafe(mode, preDirty, postDirty) {
  const m = String(mode || "readonly").toLowerCase();
  if (m !== "edit" && m !== "yolo") return false;
  if (preDirty === null || postDirty === null) return false;
  return postDirty !== preDirty;
}

export function runDoctor(cfg, flags) {
  const doFix = Boolean(flags.fix);
  const cleanStaleMin = flags["clean-stale-min"] ? Number(flags["clean-stale-min"]) : 0;
  const nowMs = Date.now();
  const rawLeases = readInflightLeases(DISPATCH_INFLIGHT_PATH, nowMs, { prune: false });
  const aliveLeases = readInflightLeases(DISPATCH_INFLIGHT_PATH, nowMs, { prune: true });
  const { running10mTo30m, stuckOver30m } = classifyInflightLeases(aliveLeases, nowMs);

  let hmPing = null;
  if (cfg.backends.hmcode.enabled) {
    const pr = spawnSync(process.execPath, [cfg.backends.hmcode.script, "ping", ...(doFix ? [] : ["--no-auto-launch"])], {
      encoding: "utf8",
      timeout: 10_000,
    });
    hmPing = tryParseJson(pr.stdout) || { ok: false, error: (pr.stderr || "").slice(0, 200) };
    if (!hmPing.ok && doFix) spawnSync("open", ["-a", "/Applications/hmcode.app"], { timeout: 8000 });
  }

  let dvHealth = null;
  if (cfg.backends.deveco?.enabled) {
    const dr = spawnSync(process.execPath, [cfg.backends.deveco.script, "status"], { encoding: "utf8", timeout: 10_000 });
    const parsed = tryParseJson(dr.stdout);
    dvHealth = parsed ? { ok: Boolean(parsed.ok), paused: Boolean(parsed.paused), model: parsed.defaultModel } : { ok: false };
  }

  const dbPath = path.join(os.homedir(), ".zcode/cli/db/db.sqlite");
  let dwfSummary = null;
  let dwfProbeError = null;
  const cleanedDwfs = [];
  if (fs.existsSync(dbPath)) {
    const py = `
import sqlite3, json, sys, time
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
now = int(time.time()*1000)
running = con.execute("SELECT id, parent_session_id, time_updated FROM dwf_run WHERE status='running' ORDER BY time_updated DESC LIMIT 30").fetchall()
cancelled = con.execute("SELECT COUNT(*) FROM dwf_run WHERE status='cancelled' AND time_updated >= ?", (now - 86400000,)).fetchone()[0]
stuck = [{"runId": r[0], "sessionId": r[1], "silentMin": round((now - (r[2] or now))/60000, 1)} for r in running if 15*60000 < (now - (r[2] or now)) <= 180*60000]
orphans = [{"runId": r[0], "sessionId": r[1], "silentMin": round((now - (r[2] or now))/60000, 1)} for r in running if (now - (r[2] or now)) > 180*60000]
# session directory (read-only, for --fix workspacePath)
sessionDir = {}
for sid, dir in con.execute("SELECT id, directory FROM session").fetchall():
    if sid: sessionDir[sid] = dir or ""
# finished-run orphan nodes: dwf_run already terminal (completed/failed/cancelled) but dwf_node still running.
# Informational only — never inflates runningCount / staleOrphanOver3hCount.
finishedOrphans = []
for (runId,) in con.execute("SELECT DISTINCT n.run_id FROM dwf_node n JOIN dwf_run r ON r.id=n.run_id WHERE r.status IN ('completed','failed','cancelled') AND n.status='running'").fetchall():
    nodeCnt = con.execute("SELECT COUNT(*) FROM dwf_node WHERE run_id=? AND status='running'", (runId,)).fetchone()[0]
    last = con.execute("SELECT MAX(time_updated) FROM dwf_node WHERE run_id=?", (runId,)).fetchone()[0] or now
    finishedOrphans.append({"runId": runId, "runningNodes": nodeCnt, "silentMin": round((now - last)/60000, 1)})
print(json.dumps({"runningCount": len(running), "stuck15mTo3h": stuck, "staleOrphanOver3hCount": len(orphans), "staleOrphans": orphans, "sessionDir": sessionDir, "finishedRunOrphanNodes": finishedOrphans, "cancelledLast24h": cancelled}))
`;
    // Cold-cache scan of dwf_run/dwf_node measured 5.5-8.8s on 2026-12-23 (827 finished runs carrying leftover nodes); the old 5s timer killed the probe.
    const dr = spawnSync("python3", ["-c", py, dbPath], { encoding: "utf8", timeout: 20000 });
    dwfSummary = tryParseJson(dr.stdout);
    if (!dwfSummary) dwfProbeError = `exit ${dr.status}${dr.signal ? `/${dr.signal}` : ""} ${String(dr.stderr || "").trim().slice(0, 200)}`.trim();
    const sessionDir = dwfSummary?.sessionDir || {};
    const toClean = [
      ...(cleanStaleMin > 0 ? (dwfSummary?.stuck15mTo3h || []).filter((s) => s.silentMin >= cleanStaleMin) : []),
      ...(doFix ? (dwfSummary?.staleOrphans || []).filter((s) => s.silentMin >= 180) : []),
    ];
    if (toClean.length && cfg.backends.hmcode.enabled) {
      for (const s of toClean) {
        if (s.sessionId && s.runId) {
          const ws = sessionDir[s.sessionId] || "";
          const cr = spawnSync(process.execPath, [cfg.backends.hmcode.script, "cancel-dwf", s.sessionId, "--run", s.runId, "--workspace", ws], {
            encoding: "utf8",
            timeout: 10_000,
          });
          cleanedDwfs.push({ runId: s.runId, sessionId: s.sessionId, silentMin: s.silentMin, ok: cr.status === 0, workspace: ws, stdout: String(cr.stdout || "").slice(0, 200) });
        }
      }
    }
    if (dwfSummary) {
      const orphans = dwfSummary.staleOrphans || [];
      dwfSummary.staleOrphanRuns = orphans.slice(0, 10).map((s) => ({
        runId: s.runId,
        ageHours: Math.round(((s.silentMin || 0) / 60) * 10) / 10,
        label: s.sessionId ? `session:${s.sessionId}` : `run:${s.runId}`,
      }));
      dwfSummary.finishedRunOrphanNodes = (dwfSummary.finishedRunOrphanNodes || []).slice(0, 10).map((s) => ({
        runId: s.runId,
        ageHours: Math.round(((s.silentMin || 0) / 60) * 10) / 10,
        runningNodes: s.runningNodes,
        label: s.sessionId ? `session:${s.sessionId}` : `run:${s.runId}`,
      }));
      delete dwfSummary.staleOrphans;
      // M32: sessionDir is an internal lookup for --fix workspacePath only — 7098 sessions made doctor's stdout 899KB (~6KB without it).
      delete dwfSummary.sessionDir;
    }
  }

  // Disabled-plan / zombie-frozen DWF detection (0-token, read-only SQLite ?mode=ro, never writes db.sqlite).
  // A running DWF updated within 24h whose actor resolved_model points at a plan switched off in
  // backends.json (e.g. opencodeGoPlan=off -> a0abb28d.../deepseek-v4.1-flash) is a zombie frozen DWF.
  // We only REPORT with a suggested cancel command; never auto-delete (avoid misfiring on live DWFs).
  const disabledProviderIds = Object.entries(DISABLED_PLAN_PROVIDERS)
    .filter(([key]) => String(cfg?.[key] || "").toLowerCase() === "off")
    .flatMap(([, ids]) => ids);
  let disabledPlanDwfs = [];
  if (fs.existsSync(dbPath) && disabledProviderIds.length) {
    const py = `
import sqlite3, json, sys, time
db, disabled = sys.argv[1], json.loads(sys.argv[2])
try:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    now = int(time.time()*1000)
    rows = con.execute(
        "SELECT DISTINCT r.id, r.parent_session_id, r.time_updated, a.resolved_model "
        "FROM dwf_run r JOIN dwf_actor a ON a.run_id=r.id "
        "WHERE r.status='running' AND r.time_updated >= ?",
        (now - 86400000,),
    ).fetchall()
    con.close()
    out = []
    for r in rows:
        model = str(r[3] or "")
        hit = next((p for p in disabled if p in model), None)
        if hit:
            out.append({"runId": r[0], "parent": r[1], "resolvedModel": model,
                        "disabledProvider": hit,
                        "silentMin": round((now - (r[2] or now))/60000, 1)})
    print(json.dumps(out))
except Exception:
    print("[]")
`;
    const dr = spawnSync("python3", ["-c", py, dbPath, JSON.stringify(disabledProviderIds)], { encoding: "utf8", timeout: 5000 });
    const rawRows = tryParseJson(dr.stdout) || [];
    const hmScript = cfg.backends?.hmcode?.script || "dispatch_ctl.mjs hmcode";
    disabledPlanDwfs = rawRows.map((s) => ({ ...s, suggestion: `${hmScript} cancel-dwf ${s.parent} --run ${s.runId}` }));
  }
  const issues = [];
  // M32: a dead read-only DWF probe must be loud — its silent null made doctor report hmcodeDwf:null + issues:[] while 9 real stale DWF runs existed.
  if (dwfProbeError && !/no such table/i.test(dwfProbeError)) issues.push(`[dwf_probe_failed/hmcode] 只读 DWF 探针无输出（${dwfProbeError}），hmcodeDwf 为空：本趟体检看不到僵尸 DWF`);
  if (disabledPlanDwfs.length) {
    issues.push(
      `${disabledPlanDwfs.length} 个运行中 DWF 的 resolved_model 指向已被 opencodeGoPlan=off 停用的套餐模型`
      + `（${disabledProviderIds.join(", ")}），疑似僵尸冻结；请人工核对后按 disabledPlanDwfs[].suggestion 取消，doctor 不会自动删除。`
    );
  }

  // SSOT drift: provider_config.json must be a clean projection of backends.json modelPolicy.
  // --fix auto-repairs; otherwise just report "ssot_provider_config_drift".
  let ssotChecked = false;
  try {
    const ssotCfg = loadBackendsConfig();
    const syncRes = syncProviderConfigsFromSsot(ssotCfg, { checkOnly: true });
    ssotChecked = true;
    if (syncRes.drifted && syncRes.drifted.length) {
      issues.push(`ssot_provider_config_drift: ${syncRes.drifted.map((d) => d.path.split("/").pop()).join(",")} provider_config(s) drifted from backends.json SSOT`);
      if (doFix) {
        const repaired = syncProviderConfigsFromSsot(ssotCfg);
        if (repaired.updated && repaired.updated.length) issues.push(`ssot_provider_config_repaired: ${repaired.updated.join(",")}`);
      }
    }
  } catch {
    ssotChecked = false;
  }

  if (Number(dwfSummary?.staleOrphanOver3hCount) > 0) {
    issues.push(
      `[stale_orphan_dwf/hmcode] ${dwfSummary.staleOrphanOver3hCount} 个超过 3 小时的孤儿 DWF 仍处于 running 状态 — 核查并清理僵尸 run`
    );
  }
  // M32: finished-run orphan nodes (terminal dwf_run + leftover running dwf_node) are noise, not an actionable problem:
  // metadata-only under hmcodeDwf.finishedRunOrphanNodes — never push them into issues[] (do not re-add).

  const stuckInteractiveTasks = scanStuckBackgroundTasks({ nowMs });
  const audit = runUtilizationAudit({ hours: 24 });
  for (const a of (audit.anomalies || []).filter((x) => x.severity === "high")) issues.push(`[${a.code}/${a.channel}] ${a.detail} — ${a.suggestion}`);
  console.log(
    JSON.stringify(
      {
        ok: Boolean(!hmPing || hmPing.ok) && Boolean(!dvHealth || dvHealth.ok) && stuckOver30m.length === 0 && stuckInteractiveTasks.length === 0,
        zeroProbe: true,
        inflight: { alive: aliveLeases.length, prunedDead: rawLeases.length - aliveLeases.length, running10mTo30m, stuckOver30m },
        stuckInteractiveTasks,
        deveco: dvHealth,
        devecoSeedPool: inspectDevecoSeedPool(),
        hmcodeSocket: hmPing ? { ok: hmPing.ok, pid: hmPing.pid } : null,
        hmcodeDwf: dwfSummary,
        disabledPlanDwfs,
        auditAnomalies: audit.anomalies || [],
        issues,
        ...(cleanedDwfs.length ? { cleanedDwfs } : {}),
      },
      null,
      2
    )
  );
}

export function runSyncHealth(cfg, flags) {
  const activeProbe = Boolean(flags.probe);
  const out = { ok: true, mode: activeProbe ? "active_llm_probe" : "zero_token_passive" };
  if (cfg.backends.workbuddy?.enabled) {
    const r = spawnSync(process.execPath, [cfg.backends.workbuddy.script, "status"], { encoding: "utf8", timeout: 15_000 });
    out.workbuddy = tryParseJson(r.stdout) || { ok: false };
  }
  if (cfg.backends.deveco?.enabled) {
    const r = spawnSync(process.execPath, [cfg.backends.deveco.script, "status"], { encoding: "utf8", timeout: 15_000 });
    out.deveco = tryParseJson(r.stdout) || { ok: false };
  }
  if (cfg.backends.hmcode?.enabled) {
    const r = spawnSync(process.execPath, [cfg.backends.hmcode.script, activeProbe ? "sync-preflight" : "pool-status"], {
      encoding: "utf8",
      timeout: activeProbe ? 120_000 : 10_000,
    });
    out.hmcode = tryParseJson(r.stdout) || { ok: false };
  }
  console.log(JSON.stringify(out, null, 2));
}
