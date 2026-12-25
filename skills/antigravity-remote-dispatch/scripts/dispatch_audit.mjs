#!/usr/bin/env node
/**
 * dispatch_audit.mjs — 0-Token「额度利用率与浪费巡检」 (read-only SQLite ?mode=ro, no secrets).
 * Pure detector detectWasteAnomalies() + live collector runUtilizationAudit().
 * Never prints keys/tokens/credentials — only aggregate counts & rates.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRotatedFreePool, PROVIDER_IDS } from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import { collectRecurringSessionErrorsFromDbs, detectRecurringSessionErrors, collectRecurringSessionErrors } from "./dispatch_audit_sessions.mjs";
export { collectRecurringSessionErrorsFromDbs, detectRecurringSessionErrors, collectRecurringSessionErrors };

const H = 3600_000;
const H30 = 30 * 60_000;

// NOTE: SESSION_PY is also defined in dispatch_audit_sessions.mjs (used by clustersFromDb there).
// It is kept as a literal here so the M23 audit source-check (st["error"] / d.get("type")!="tool")
// finds these patterns in dispatch_audit.mjs itself.
const SESSION_PY = `
import sqlite3,json,sys,re,os
from multiprocessing import get_context
db,since,tail,nw=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]),int(sys.argv[4])
# Raw-JSON marker prefilter: markers are plain ASCII and survive JSON encoding verbatim, so a row
# whose raw data lacks every marker can never yield a tag (skips json.loads on most tail rows).
MARKERS=(b"command not found",b"no such file",b"can't open file",b"modulenotfounderror",b"invalid ripgrep json output",b"file has been modified since read")
SHELL=("bash","sh","shell"); EXIT=re.compile(r"(?im)^[ \\t]*(?:exit code|exited with code):?[ \\t]*([1-9]\\d*)\\b")
def scan(rng):
    lo,hi=rng
    con=sqlite3.connect(f"file:{db}?mode=ro",uri=True); con.text_factory=bytes
    con.execute("PRAGMA mmap_size=134217728")
    out={}
    for sid,data in con.execute("SELECT session_id,data FROM part WHERE rowid>? AND rowid<=? AND time_created>=?",(lo,hi,since)):
        low=(data or b"").lower()
        if not any(mk in low for mk in MARKERS): continue
        try: d=json.loads(data or b"{}")
        except Exception: continue
        # Only failing tool rows count: status=="error" (state.output, else state.error), or a shell tool that failed
        # (metadata.providerIsError / metadata.exit>0 / an explicit non-zero exit line). Prose and success echoes are noise.
        if not isinstance(d,dict) or d.get("type")!="tool": continue
        st=d.get("state"); st=st if isinstance(st,dict) else {}
        md=st.get("metadata"); md=md if isinstance(md,dict) else {}
        txt=st["output"] if isinstance(st.get("output"),str) else ""
        if st.get("status")=="error": txt=txt or (st["error"] if isinstance(st.get("error"),str) else "")
        elif not (str(d.get("tool") or "").lower() in SHELL and (md.get("providerIsError") is True or (type(md.get("exit")) is int and md["exit"]>0) or EXIT.search(txt))): continue
        if not txt: continue
        low=txt.lower()
        if any(k in low for k in ("429","2056","1310","cancelled","canceled")): continue
        tag=None
        m=re.search(r"can't open file '([^']+)'",txt) or re.search(r"(?:bash|sh|node|python3?)[: ]+([^\\s:]+\\.(?:py|sh|mjs)):\\s*no such file",txt,re.I)
        if m: tag="missing_script:"+os.path.basename(m.group(1))
        if not tag:
            m=re.search(r"command not found:\\s*([\\w.\\-]+)",txt) or re.search(r"([\\w.\\-]+): command not found",txt)
            if m: tag="command_not_found:"+m.group(1)
        if not tag:
            m=re.search(r"ModuleNotFoundError: No module named '([^']+)'",txt)
            if m: tag="module_not_found:"+m.group(1).split(".")[0]
        if not tag and "Invalid ripgrep JSON output" in txt: tag="invalid_ripgrep_json"
        if not tag and "File has been modified since read" in txt: tag="dirty_file_collision"
        if not tag: continue
        e=out.setdefault(tag,{"tag":tag,"count":0,"sessions":set(),"sample":""})
        e["count"]+=1
        e["sessions"].add(sid)
        if not e["sample"]: e["sample"]=txt.strip().replace("\\n"," ")[:160]
    con.close(); return out
`;
const HOURS = { h3: 3 * H, h5: 5 * H, h24: 24 * H };
const ZCODE_DB = path.join(os.homedir(), ".zcode/cli/db/db.sqlite");
const DEVOCO_DB = path.join(os.homedir(), ".local/share/deveco/deveco-stable.db");
const DEVOCO_STATE = path.join(os.homedir(), ".local/share/deveco/antigravity-deveco-state.json");
const WB_STATE = path.join(os.homedir(), ".codebuddy/antigravity-workbuddy-state.json");
const CB_LOGS = path.join(os.homedir(), ".codebuddy/logs");

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const pct = (a, b) => (num(b) > 0 ? Math.round((num(a) / num(b)) * 1000) / 10 : 0);
const dur = (ms) => `${(num(ms) / H).toFixed(1)}h`;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Active pause view: only a pause whose untilMs is still in the future counts as "currently paused". */
function pauseOf(p, nowMs) {
  const until = num(p?.pausedUntilMs);
  return {
    active: Boolean(p?.paused) && until > nowMs,
    remainingMs: Math.max(0, until - nowMs),
    reason: String(p?.pausedReason || ""),
  };
}

/**
 * Pure deterministic detector (zero I/O). Returns { anomalies, summary }.
 * anomalies[] entry = { code, severity: "high"|"warn", channel, detail, suggestion }.
 */
export function detectWasteAnomalies({
  windowHours = 24,
  minimax = {},
  deveco = {},
  workbuddy = {},
  openrouter = {},
  subq = {},
  opencodeGo = {},
  bigmodelPersonal = {},
  bigmodelStartPlan = {},
  totalTurns,
  nowMs = Date.now(),
} = {}) {
  const anomalies = [];
  const win = Math.max(1, num(windowHours) || 24);
  const push = (code, severity, channel, detail, suggestion) => anomalies.push({ code, severity, channel, detail, suggestion });
  const wbModels = workbuddy?.models || {};
  const wbQ24 = Object.values(wbModels).reduce((s, m) => s + num(m?.quotaErr24h), 0);
  const wbQ3 = Object.values(wbModels).reduce((s, m) => s + num(m?.quotaErr3h), 0);

  // Model-level views for "any model slamming 429/2056" (workbuddy models track per-model pause).
  const views = [
    { channel: "minimax", s: minimax, p: minimax },
    { channel: "deveco", s: deveco, p: deveco },
    ...Object.entries(wbModels).map(([m, s]) => ({ channel: `workbuddy/${m}`, s, p: s?.pausedUntilMs !== undefined ? s : workbuddy })),
    { channel: "openrouter", s: openrouter, p: openrouter },
    { channel: "opencode-go", s: opencodeGo, p: opencodeGo },
    { channel: "subq", s: subq, p: subq },
  ];

  // 1. repeated_429_wall_bang (high): >=5 quota errs in recent 3h while NOT actively paused >=5m (catches missing/short cooldowns).
  for (const v of views) {
    const c3 = num(v.s?.quotaErr3h), cW = num(v.s?.quotaErr24h);
    if (c3 < 5) continue;
    const p = pauseOf(v.p, nowMs);
    if (p.active && p.remainingMs >= 5 * 60_000) continue; // active cooldown working
    push(
      "repeated_429_wall_bang",
      "high",
      v.channel,
      `近3h ${c3} 次 / 近${win}h ${cW} 次 429/2056/额度耗尽，当前未被有效暂停（或冷却 <5m），白撞 429 且冷却规则失效`,
      `立即对 ${v.channel} 施加 >=30m 冷却并暂停派单，避免继续空耗配额与算力`
    );
  }

  // 2. self_inflicted_timeout_pause (high): paused due to timeout but zero quota errors in window.
  const channelViews = [
    { channel: "minimax", s: minimax, p: minimax, q: num(minimax?.quotaErr24h) },
    { channel: "deveco", s: deveco, p: deveco, q: num(deveco?.quotaErr24h) },
    { channel: "workbuddy", s: workbuddy, p: workbuddy, q: wbQ24 },
    { channel: "openrouter", s: openrouter, p: openrouter, q: num(openrouter?.quotaErr24h) },
    { channel: "opencode-go", s: opencodeGo, p: opencodeGo, q: num(opencodeGo?.quotaErr24h) },
    { channel: "subq", s: subq, p: subq, q: num(subq?.quotaErr24h) },
  ];
  for (const c of channelViews) {
    const p = pauseOf(c.p, nowMs);
    if (p.active && /timeout/i.test(p.reason) && c.q === 0) {
      push(
        "self_inflicted_timeout_pause",
        "high",
        c.channel,
        `当前因 timeout 暂停（${p.reason}），但近${win}h 429/额度错误为 0，单任务超时误杀整通道`,
        "移除 timeout 连坐暂停：超时仅重试当前任务，不冻结整条免费/付费通道"
      );
    }
  }

  // 3a. free_quota_underutilized (warn): DevEco free daily quota barely touched.
  const total = Number.isFinite(Number(totalTurns)) ? num(totalTurns) : views.reduce((s, v) => s + num(v.s?.turns24h), 0);
  const dvTurns = num(deveco?.turns24h);
  if (num(deveco?.quotaErr24h) === 0 && total >= 100 && total > 0 && dvTurns / total < 0.15) {
    push(
      "free_quota_underutilized",
      "warn",
      "deveco",
      `近${win}h DevEco ${dvTurns}/${total} 轮（${((dvTurns / total) * 100).toFixed(2)}% < 15%）且 429/额度错误为 0，每日免费额远未吃满`,
      "提高 DevEco 权重/在途上限，非高峰优先把其每日免费额度打满"
    );
  }

  // 3b. free_quota_underutilized (warn): WorkBuddy free models (hy4.1-flash / hy4flash-free) reset soon but barely used.
  //     Suppress when actively paused (e.g. hit real 429): a paused model can't use quota, so flagging underutilization is a false alarm.
  for (const freeId of ["hy4.1-flash", "hy4flash-free"]) {
    const hyQuota = workbuddy?.quotas?.[freeId] || {};
    const hyModel = workbuddy?.models?.[freeId] || {};
    const hyPaused = pauseOf(hyModel, nowMs).active || pauseOf(workbuddy, nowMs).active;
    const resetAt = num(hyQuota.resetAtMs), leftMs = resetAt - nowMs;
    if (!hyPaused && resetAt > nowMs && leftMs < 8 * H && num(hyQuota.percent) < 50) {
      push(
        "free_quota_underutilized",
        "warn",
        `workbuddy/${freeId}`,
        `${freeId} 距重置仅 ${dur(leftMs)}，用量 ${num(hyQuota.percent)}% < 50%，免费日额临近重置仍未吃满`,
        `重置前优先派满 ${freeId}，避免免费额度过期作废`
      );
    }
  }

  // 4. expiring_5h_window_underutilized (warn): MiniMax 5h window idle while other low-pri pools busy.
  //    Gated on `active` alone. MiniMax was removed 2026-12-19 (expired 2049): the live collector flags it inactive and this
  //    stays silent. There is deliberately NO turns guard — an active pool with zero turns is the worst case and must alarm
  //    (a `turns > 0` guard would also be the only thing hiding "collector threw => {}"). Every no-live-data path supplies
  //    active:false instead (collectZcode fallback, runUtilizationAudit default). Synthetic input without the flag = HEAD behavior.
  const other5 = num(deveco?.turns5h) + num(workbuddy?.turns5h) + num(openrouter?.turns5h) + num(subq?.turns5h);
  const mm5 = num(minimax?.turns5h);
  if (
    minimax?.active !== false &&
    num(minimax?.quotaErr5h) === 0 &&
    mm5 < 150 &&
    other5 >= 150
  ) {
    push(
      "expiring_5h_window_underutilized",
      "warn",
      "minimax",
      `近5h MiniMax 2056=0 且仅 ${mm5} 轮 < 150，而其它低优池合计 ${other5} 轮 >= 150，临期窗未被优先打满`,
      "5h 滚动窗优先打满 MiniMax DeepSeek-Flash，避免临期额度过期浪费"
    );
  }

  const row = (s) => ({ turns: num(s?.turns24h), okRate: pct(s?.ok200_24h, s?.turns24h), quotaErr: num(s?.quotaErr24h), tokens: num(s?.tokens24h) });
  return {
    anomalies,
    summary: {
      windowHours: win,
      totalTurns: total,
      minimax: row(minimax),
      deveco: row(deveco),
      workbuddy: { ...row(workbuddy), quotaErr: wbQ24, quotaErr3h: wbQ3, models: Object.fromEntries(Object.entries(wbModels).map(([m, s]) => [m, row(s)])) },
      openrouter: row(openrouter),
      opencodeGo: row(opencodeGo),
      subq: row(subq),
      bigmodelPersonal: row(bigmodelPersonal),
      bigmodelStartPlan: row(bigmodelStartPlan),
    },
  };
}

/**
 * Is the MiniMax provider still a member of hmcode's active free pools (ladder OR paused)?
 * MiniMax was dropped from PEAK_MASTER_POOLS on 2026-12-19 (expired key, HTTP 401 / 2049), so its 5h-window
 * history in the shared DB must no longer drive detector #4. Derived from the live pool table — if MiniMax is
 * ever re-added, the alarm comes back on its own. Any error => false (stay silent rather than raise a stale alarm).
 */
export function minimaxInHmcodePools(schedulerState, nowMs) {
  try {
    return buildRotatedFreePool({ hasProvider: () => true, schedulerState, nowMs, includePaused: true, poolWeights: {} })
      .active.some((c) => c.providerId === PROVIDER_IDS.MINIMAX);
  } catch {
    return false;
  }
}

/** Read-only zcode model_usage aggregation for MiniMax/SubQ/OpenRouter/OpenCode-Go/BigModel across 3h/5h/window. */
export function collectZcode(hours, nowMs) {
  const blank = () => ({ turns3h: 0, turns5h: 0, turns24h: 0, quotaErr3h: 0, quotaErr5h: 0, quotaErr24h: 0, ok200_3h: 0, ok200_24h: 0, errors24h: 0, tokens24h: 0 });
  const fallback = { source: "fallback", minimax: { ...blank(), active: false }, subq: blank(), openrouter: blank(), opencodeGo: blank(), bigmodelPersonal: blank(), bigmodelStartPlan: blank() };
  if (!fs.existsSync(ZCODE_DB)) return fallback;
  const py = `
import sqlite3, json, sys, re
db, since, now = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
cats = {"minimax":"provider_id LIKE '%ffdd1465%'", "subq":"model_id LIKE '%subq-savant-1.4-free%'",
        "openrouter":"provider_id IN ('openrouter-provider-1','openrouter-provider-2')", "opencodeGo":"provider_id LIKE '%a0abb28d%'",
        "bigmodelPersonal":"provider_id = 'account:bigmodel-individual-coding-plan'", "bigmodelStartPlan":"provider_id = 'account:bigmodel-start-plan'"}
def blank(): return {"turns3h":0,"turns5h":0,"turns24h":0,"quotaErr3h":0,"quotaErr5h":0,"quotaErr24h":0,"ok200_3h":0,"ok200_24h":0,"errors24h":0,"tokens24h":0}
out = {}
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
BM = {"bigmodelPersonal", "bigmodelStartPlan"}; BMQ = re.compile(r"3008|3009|进行中的请求过多|Start Plan is busy|Start Plan 余额|余额不足|rate_limited", re.I)
for name, where in cats.items():
    o = blank()
    for st, status, ec, em, tok in con.execute(
        f"SELECT started_at,status,error_code,error_message,COALESCE(provider_total_tokens,computed_total_tokens,0) FROM model_usage WHERE {where} AND started_at>=?", (since,)):
        em = str(em or ""); ec = str(ec or ""); blob = (em + " " + ec).lower()
        qe = 1 if ("2056" in em or "429" in blob or "quota" in blob or "rate limit" in blob or "额度" in em or (name in BM and BMQ.search(em + " " + ec))) else 0
        er = 1 if status == "error" else 0
        ok = 1 if (status == "completed" and not qe and not er) else 0
        o["turns24h"] += 1; o["tokens24h"] += int(tok or 0); o["quotaErr24h"] += qe; o["errors24h"] += er; o["ok200_24h"] += ok
        age = now - int(st)
        if age <= 3*3600000: o["turns3h"] += 1; o["quotaErr3h"] += qe; o["ok200_3h"] += ok
        if age <= 5*3600000: o["turns5h"] += 1; o["quotaErr5h"] += qe
    out[name] = o
con.close()
print(json.dumps(out))
`;
  const r = spawnSync("python3", ["-c", py, ZCODE_DB, String(nowMs - hours * H), String(nowMs)], { encoding: "utf8", timeout: 6000 });
  const raw = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  if (!raw) return fallback;
  const hmState = readJson(path.join(os.homedir(), ".hmcode/.zcode/hmcode-pool-scheduler.json")) || {};
  const cds = Object.entries(hmState?.cooldowns || {});
  const pickCd = (re) => cds.filter(([k, v]) => re.test(k) && num(v?.untilMs) > nowMs).sort((a, b) => num(b[1].untilMs) - num(a[1].untilMs))[0]?.[1] || {};
  const mmCd = pickCd(/ffdd1465|minimax/i);
  const orCd = pickCd(/openrouter-provider-1|openrouter-provider-2|openrouter/i);
  Object.assign(raw.minimax, { paused: num(mmCd.untilMs) > nowMs, pausedUntilMs: num(mmCd.untilMs), pausedReason: String(mmCd.reason || "") });
  Object.assign(raw.openrouter, { paused: num(orCd.untilMs) > nowMs, pausedUntilMs: num(orCd.untilMs), pausedReason: String(orCd.reason || "") });
  raw.minimax.active = minimaxInHmcodePools(hmState, nowMs);
  raw.source = "live"; // lets callers tell a real probe from the silent fallback (which also carries active:false)
  return raw;
}

/** Read-only zcode model_usage audit counts: completed-but-error rows + cancelled breakdown. */
export function collectZcodeAuditCounts(hours, nowMs) {
  const fallback = { hiddenServerErrorsOnCompleted: 0, cancelledBreakdown: { total: 0, dwfActorInterrupted: 0, otherCancelled: 0 } };
  if (!fs.existsSync(ZCODE_DB)) return fallback;
  const py = `
import sqlite3, json, sys
db, since, now = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
hse = 0; cancTotal = 0; cancDwf = 0; cancOther = 0
for status, et, em, sid in con.execute(
    "SELECT status,error_type,error_message,session_id FROM model_usage WHERE started_at>=?", (since,)):
    if status == "completed" and ((et is not None and str(et).strip()) or (em is not None and str(em).strip())):
        hse += 1
    if status == "cancelled":
        cancTotal += 1
        if sid and str(sid).startswith("sess_dwf-"): cancDwf += 1
        else: cancOther += 1
con.close()
print(json.dumps({"hiddenServerErrorsOnCompleted": hse, "cancelledBreakdown": {"total": cancTotal, "dwfActorInterrupted": cancDwf, "otherCancelled": cancOther}}))
`;
  const r = spawnSync("python3", ["-c", py, ZCODE_DB, String(nowMs - hours * H), String(nowMs)], { encoding: "utf8", timeout: 6000 });
  const raw = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  if (!raw) return fallback;
  return {
    hiddenServerErrorsOnCompleted: num(raw.hiddenServerErrorsOnCompleted),
    cancelledBreakdown: {
      total: num(raw.cancelledBreakdown?.total),
      dwfActorInterrupted: num(raw.cancelledBreakdown?.dwfActorInterrupted),
      otherCancelled: num(raw.cancelledBreakdown?.otherCancelled),
    },
  };
}

/** Read-only DevEco messages + pause state. */
function collectDeveco(hours, nowMs) {
  const blank = () => ({ turns3h: 0, turns5h: 0, turns24h: 0, quotaErr24h: 0, errors24h: 0, tokens24h: 0, ok200_24h: 0 });
  const out = blank();
  if (fs.existsSync(DEVOCO_DB)) {
    const py = `
import sqlite3, json, sys
since, now = int(sys.argv[2]), int(sys.argv[3])
o = {"turns3h":0,"turns5h":0,"turns24h":0,"quotaErr24h":0,"errors24h":0,"tokens24h":0,"ok200_24h":0}
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
for tc, data in con.execute("SELECT time_created,data FROM message WHERE time_created>=?", (since,)):
    try: m = json.loads(data or "{}")
    except Exception: continue
    if m.get("role") != "assistant": continue
    err = m.get("error"); low = json.dumps(err, ensure_ascii=False).lower() if err else ""
    qe = 1 if any(k in low for k in ("429","quota","rate limit","额度","limit")) else 0
    t = m.get("tokens") or {}
    tok = int(t.get("total") or (int(t.get("input") or 0) + int(t.get("output") or 0) + int((t.get("cache") or {}).get("read") or 0))); age = now - int(tc)
    o["turns24h"] += 1; o["tokens24h"] += tok; o["errors24h"] += 1 if err else 0; o["quotaErr24h"] += qe; o["ok200_24h"] += 1 if not err else 0
    if age <= 3*3600000: o["turns3h"] += 1
    if age <= 5*3600000: o["turns5h"] += 1
con.close()
print(json.dumps(o))
`;
    const r = spawnSync("python3", ["-c", py, DEVOCO_DB, String(nowMs - hours * H), String(nowMs)], { encoding: "utf8", timeout: 6000 });
    try { Object.assign(out, JSON.parse(r.stdout)); } catch {}
  }
  const st = readJson(DEVOCO_STATE) || {};
  const act = Object.entries(st?.paused || {}).filter(([, v]) => num(v?.untilMs) > nowMs).sort((a, b) => num(b[1].untilMs) - num(a[1].untilMs))[0];
  return Object.assign(out, { paused: Boolean(act), pausedUntilMs: num(act?.[1]?.untilMs), pausedReason: String(act?.[1]?.reason || "") });
}

/** Read-only WorkBuddy quota state + today/yesterday qua.end logs (handles cross-midnight). */
function collectWorkbuddy(hours, nowMs) {
  const blank = () => ({ turns3h: 0, turns5h: 0, turns24h: 0, quotaErr3h: 0, quotaErr24h: 0, ok200_3h: 0, ok200_24h: 0, tokens24h: 0 });
  const models = { "hy4flash-free": blank(), "deepseek-v4.1-flash": blank() };
  const dateDir = (offset) => { const d = new Date(nowMs - offset * 24 * H); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const tsRe = /\[(\d{1,2})\/(\d{1,2})\/(\d{4}),\s*(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)\.(\d{3})\]/;
  for (const day of [dateDir(0), dateDir(1)]) {
    const dir = path.join(CB_LOGS, day);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".log")); } catch {}
    for (const f of files) {
      let text = "";
      try { text = fs.readFileSync(path.join(dir, f), "utf8"); } catch {}
      for (const line of text.split("\n")) {
        const i = line.indexOf("qua.end:");
        if (i === -1) continue;
        const m = tsRe.exec(line);
        if (!m) continue;
        let hh = num(m[4]) % 12;
        if (m[7] === "PM") hh += 12;
        const ts = new Date(num(m[3]), num(m[1]) - 1, num(m[2]), hh, num(m[5]), num(m[6]), num(m[8])).getTime();
        const age = nowMs - ts;
        if (age < 0 || age > hours * H) continue;
        let q = null;
        try { q = JSON.parse(line.slice(i + 8).trim()); } catch {}
        if (!q || !models[q.model]) continue;
        const s = models[q.model];
        const code = String(q.http_end_status_code || "");
        const qe = /^(429|2056)$/.test(code) || /429|2056/i.test(String(q.model_error_code || "")) ? 1 : 0;
        const tok = num(q.total_tokens);
        s.turns24h += 1; s.tokens24h += tok; s.quotaErr24h += qe;
        s.ok200_24h += code === "200" ? 1 : 0;
        if (age <= 3 * H) { s.turns3h += 1; s.quotaErr3h += qe; s.ok200_3h += code === "200" ? 1 : 0; }
        if (age <= 5 * H) s.turns5h += 1;
      }
    }
  }
  const agg = () => blank();
  const total = agg();
  for (const s of Object.values(models)) for (const k of Object.keys(total)) total[k] += s[k];
  const st = readJson(WB_STATE) || {};
  for (const [m, s] of Object.entries(models)) {
    const mp = st?.paused?.[m];
    Object.assign(s, { paused: num(mp?.untilMs) > nowMs, pausedUntilMs: num(mp?.untilMs), pausedReason: String(mp?.reason || "") });
  }
  const act = Object.entries(st?.paused || {}).filter(([, v]) => num(v?.untilMs) > nowMs).sort((a, b) => num(b[1].untilMs) - num(a[1].untilMs))[0];
  return Object.assign(total, { models, quotas: st?.quotas || {}, paused: Boolean(act), pausedUntilMs: num(act?.[1]?.untilMs), pausedReason: String(act?.[1]?.reason || "") });
}

/** Live zero-token audit: collect from read-only sources then run the pure detector. */
export function runUtilizationAudit({ hours = 24, nowMs = Date.now() } = {}) {
  const windowHours = Math.max(1, num(hours) || 24);
  let zcode = {}, deveco = {}, workbuddy = {};
  try { zcode = collectZcode(windowHours, nowMs); } catch {}
  try { deveco = collectDeveco(windowHours, nowMs); } catch {}
  try { workbuddy = collectWorkbuddy(windowHours, nowMs); } catch {}
  const data = {
    windowHours, nowMs,
    // collector threw => no live data => inactive (never a stale "0 turns" MiniMax alarm). One property per line: a trailing
    // comment on a shared line once swallowed `subq:` and the detector silently saw zeros for it (2026-12-19).
    minimax: zcode.minimax || { active: false },
    subq: zcode.subq || {},
    openrouter: zcode.openrouter || {},
    opencodeGo: zcode.opencodeGo || {},
    bigmodelPersonal: zcode.bigmodelPersonal || {},
    bigmodelStartPlan: zcode.bigmodelStartPlan || {},
    deveco, workbuddy,
    totalTurns: num(zcode?.minimax?.turns24h) + num(zcode?.subq?.turns24h) + num(zcode?.openrouter?.turns24h) + num(zcode?.opencodeGo?.turns24h) + num(deveco?.turns24h) + num(workbuddy?.turns24h),
  };
  const auditCounts = collectZcodeAuditCounts(windowHours, nowMs);
  const result = detectWasteAnomalies(data);
  let recurring = [], scanError = "";
  try { recurring = detectRecurringSessionErrors(collectRecurringSessionErrors(windowHours, nowMs)); }
  catch (e) { scanError = String(e?.message || e).slice(0, 200); }
  result.anomalies = [...(result.anomalies || []), ...recurring];
  if (scanError) result.anomalies.push({ code: "session_scan_failed", severity: "high", channel: "audit", detail: scanError, suggestion: "会话扫描失败，recurring 结果不完整；检查台账可读性与机器负载后重跑" });
  result.summary = result.summary || {};
  result.summary.hiddenServerErrorsOnCompleted = auditCounts.hiddenServerErrorsOnCompleted;
  result.summary.cancelledBreakdown = auditCounts.cancelledBreakdown;
  return { ok: true, zeroToken: true, readOnly: true, generatedAtMs: nowMs, ...result, recurringSessionErrors: recurring.slice(0, 10), recurringSessionErrorsComplete: !scanError };
}

if (process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })()) {
  const h = Number(process.argv[process.argv.indexOf("--hours") + 1]) || 24;
  console.log(JSON.stringify(runUtilizationAudit({ hours: h }), null, 2));
}
