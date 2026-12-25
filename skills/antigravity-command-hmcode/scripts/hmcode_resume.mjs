/**
 * hmcode_resume.mjs — Post-account-switch interrupted-session resumer + proactive account guard (0 LLM tokens)
 *
 * Why: `switch-account` restarts hmcode.app, which cancels every in-flight turn ("Model request was cancelled" /
 * "ZCode Protocol client connection closed"). Without a resume step those sessions stay stalled forever.
 *
 * - collectCandidateSessions(): read-only SQLite (?mode=ro) -> non-subagent sessions touched recently, tail NOT a normal `stop`.
 * - resumeInterrupted(): live snapshot (phase) -> only `completedInterrupted`/`error` get one RESUME_PROMPT via `send` (staggered, deduped 20m).
 * - decideAccountGuard(): pure decision: switch only if current account has NO live Start Plan AND is quota-exhausted AND standby is not.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const RESUME_DEDUP_PATH =
  process.env.HMCODE_RESUME_STATE || path.join(os.homedir(), ".hmcode", ".zcode", "hmcode-resumed.json");
export const RESUME_DEDUP_MS = 20 * 60 * 1000;
export const RESUME_PROMPT =
  "【自动续跑】上一轮因账号切换 / hmcode 重启被中断（Model request was cancelled）。请先用 git status / 查看已有产物确认当前真实进度，" +
  "不要重复已完成的步骤，直接从中断处继续完成原任务；完成后按原要求汇报结果。";

export function readResumeState(p = RESUME_DEDUP_PATH) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")) || {}; } catch { return {}; }
}
export function writeResumeState(st, p = RESUME_DEDUP_PATH) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, p);
  } catch {}
}

export const QUOTA_ERR_RE = /1310|2056|2062|1302|1305|429|quota|exhaust|insufficient|余额|用量|额度|并发|rate.?limit/i;

/** Pure: is a session tail "interrupted by restart" (vs. finished normally)? */
export function isInterruptedTail(tail) {
  if (!Array.isArray(tail) || tail.length === 0) return false;
  if (tail[0].role === "user") return true;
  const lastAssistant = tail.find((m) => m.role === "assistant");
  if (lastAssistant?.finish === "stop") return false;
  if (tail.some((m) => /cancel|connection closed/i.test(m.err || ""))) return true;
  return Boolean(lastAssistant && lastAssistant.finish !== "stop");
}

export function collectCandidateSessions({ dbPath = path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite"), sinceMs, nowMs = Date.now(), limit = 80 } = {}) {
  const out = [];
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true });
    const rows = db
      .prepare("SELECT id, directory, time_updated FROM session WHERE time_updated >= ? AND id NOT LIKE ? AND id NOT LIKE ? ORDER BY time_updated DESC LIMIT ?")
      .all(sinceMs ?? nowMs - 30 * 60 * 1000, "%subagent%", "sess_dwf-%", limit);
    for (const r of rows) {
      const tail = db
        .prepare("SELECT data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 4")
        .all(r.id)
        .map((m) => {
          try {
            const d = JSON.parse(m.data);
            return { role: d.role, finish: d.finish || null, err: String(d.error?.data?.message || d.error?.message || (d.error ? JSON.stringify(d.error) : "")) };
          } catch { return { role: "?", finish: null, err: "" }; }
        });
      if (isInterruptedTail(tail)) out.push({ id: r.id, directory: r.directory, updatedMs: r.time_updated, quotaErr: tail.some((m) => QUOTA_ERR_RE.test(m.err || "")) });
    }
  } catch {} finally { try { db?.close(); } catch {} }
  return out;
}

function runCtl(ctl, args, timeoutMs) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [ctl, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let o = "";
    const t = setTimeout(() => { try { c.kill(); } catch {} }, timeoutMs);
    c.stdout.on("data", (d) => (o += d));
    c.on("close", (code) => { clearTimeout(t); let j = null; try { j = JSON.parse(o); } catch {} resolve({ code, json: j }); });
    c.on("error", () => { clearTimeout(t); resolve({ code: 1, json: null }); });
  });
}

export async function resumeInterrupted({ ctl, sinceMs, dryRun = false, concurrency = 3, staggerMs = 1500, nowMs = Date.now(), ids = null, max = 0, quotaOnly = false, dedupMs = RESUME_DEDUP_MS } = {}) {
  const dedup = readResumeState();
  let cands = collectCandidateSessions({ sinceMs, nowMs });
  if (quotaOnly) cands = cands.filter((c) => c.quotaErr);
  if (Array.isArray(ids) && ids.length) cands = cands.filter((c) => ids.includes(c.id));
  cands = cands.filter((c) => nowMs - Number(dedup[c.id] || 0) >= dedupMs);
  const results = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (i < cands.length) {
        const c = cands[i++];
        if (max > 0 && results.filter((r) => r.action === "resumed" || r.action === "would_resume").length >= max) { results.push({ id: c.id, action: "deferred_batch_limit" }); continue; }
        if (nowMs - Number(dedup[c.id] || 0) < dedupMs) { results.push({ id: c.id, action: "skip_recently_resumed" }); continue; }
        const snap = await runCtl(ctl, ["snapshot", "--session", c.id], 25_000);
        const phase = snap.json?.phase || "?";
        if (!["completedInterrupted", "completedError", "error", "idle"].includes(phase) || (snap.json?.pendingInteractions || []).length > 0) {
          results.push({ id: c.id, action: `skip_phase_${phase}` });
          continue;
        }
        if (dryRun) { results.push({ id: c.id, action: "would_resume", phase }); continue; }
        await new Promise((r) => setTimeout(r, staggerMs));
        const sent = await runCtl(ctl, ["send", c.id, "--prompt", RESUME_PROMPT, "--tier", "core", "--mode", "yolo", "--delivery", "startNow", "--verify-sec", "6"], 60_000);
        const ok = Boolean(sent.json?.ok);
        if (ok) {
          dedup[c.id] = Date.now(); writeResumeState(dedup);
          // Resumed turns often re-issue CreateWorkflow permission cards; `watch` auto-approves them (0-AX) and also does mid-run quota failover. Detached, 10min cap.
          try { spawn(process.execPath, [ctl, "watch", c.id, "--timeout", "600", "--stall-sec", "240"], { detached: true, stdio: "ignore" }).unref(); } catch {}
        }
        results.push({ id: c.id, action: ok ? "resumed" : "send_failed", phase, model: sent.json?.selected?.modelId || null });
      }
    })
  );
  return { candidates: cands.length, resumed: results.filter((r) => r.action === "resumed").length, results };
}

/** Pure decision for the proactive guard (unit-testable, 0 network). */
export function decideAccountGuard({ startPlanCount = 0, currentExhausted = false, standbyExhausted = null, standbyName = null, lastSwitchMs = 0, nowMs = Date.now(), cooldownMs = 30 * 60 * 1000 } = {}) {
  if (startPlanCount > 0) return { switch: false, reason: "start_plan_still_active" };
  if (!currentExhausted) return { switch: false, reason: "current_account_has_quota" };
  if (!standbyName) return { switch: false, reason: "no_standby_profile" };
  if (standbyExhausted === true) return { switch: false, reason: "standby_also_exhausted" };
  if (nowMs - lastSwitchMs < cooldownMs) return { switch: false, reason: "switch_cooldown_30m" };
  return { switch: true, reason: "current_exhausted_standby_has_quota", to: standbyName };
}

export function quotaExhaustedFromProbe(stdout) {
  try {
    const limits = JSON.parse(String(stdout || ""))?.quota?.limits;
    if (!Array.isArray(limits) || limits.length === 0) return null;
    return limits.some((l) => Number(l.usedPercent || 0) >= 100 || Number(l.remaining ?? 1) <= 0);
  } catch { return null; }
}

/**
 * sweepPending — approve stalled permission / CreateWorkflow cards across main sessions (0 LLM tokens).
 * Pre-filters via SQLite `part` tail (`type='tool'` & `status IN ('pending','running')`) excluding `sess_dwf-%` / `%subagent%`,
 * so active DWF child sessions NEVER push older waiting main sessions out of LIMIT!
 * Only `kind: "permission"` (and `ExitPlanMode` in yolo) are approved; AskUserQuestion cards are returned in `needHuman`.
 */
export async function sweepPending({ ctl, sinceMs, dryRun = false, fastOnly = false, concurrency = 4, dbPath = path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite"), limit = 25 } = {}) {
  const ids = new Set();
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true });
    const maxPart = Number(db.prepare("SELECT MAX(rowid) AS m FROM part").get()?.m || 0);
    const partRows = db
      .prepare(
        `SELECT DISTINCT session_id FROM part
         WHERE rowid > ? AND time_updated >= ?
           AND session_id NOT LIKE 'sess_dwf-%' AND session_id NOT LIKE '%subagent%'
           AND json_extract(data, '$.type') = 'tool'
           AND json_extract(data, '$.state.status') IN ('pending', 'running')
         LIMIT ?`
      )
      .all(Math.max(0, maxPart - 40000), sinceMs, limit);
    for (const r of partRows) ids.add(r.session_id);
    const recentMain = db
      .prepare(
        `SELECT id FROM session
         WHERE time_updated >= ? AND id NOT LIKE 'sess_dwf-%' AND id NOT LIKE '%subagent%'
         ORDER BY time_updated DESC LIMIT ?`
      )
      .all(Date.now() - (fastOnly ? 10 : 120) * 60 * 1000, fastOnly ? 6 : 15);
    for (const r of recentMain) ids.add(r.id);
  } catch {} finally { try { db?.close(); } catch {} }
  const rows = [...ids].map((id) => ({ id }));
  const approved = [], needHuman = [], failed = [];
  let i = 0, scanned = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < rows.length) {
      const r = rows[i++];
      const snap = await runCtl(ctl, ["snapshot", r.id], 15_000);
      scanned++;
      for (const p of snap.json?.pendingInteractions || []) {
        const iid = p.id || p.interactionId;
        if (p.kind === "permission" && iid) {
          if (dryRun) { approved.push({ id: r.id, tool: p.toolName, dry: true }); continue; }
          // No --scope: approve's own order is fullAccess > session > once in yolo; plan mode is capped at session by approve itself.
          const a = await runCtl(ctl, ["approve", r.id, "--interaction", iid], 30_000);
          (a.json?.ok ? approved : failed).push({ id: r.id, tool: p.toolName });
        } else if (p.kind === "userInput" && p.toolName === "ExitPlanMode" && snap.json?.mode !== "plan" && iid) {
          if (dryRun) { approved.push({ id: r.id, tool: "ExitPlanMode", dry: true }); continue; }
          const a = await runCtl(ctl, ["answer", r.id, "--interaction", iid, "--action", "accept"], 30_000);
          (a.json?.ok ? approved : failed).push({ id: r.id, tool: "ExitPlanMode" });
        } else {
          needHuman.push({ id: r.id, kind: p.kind, tool: p.toolName });
        }
      }
    }
  }));
  return { scanned, approved, needHuman, failed };
}
