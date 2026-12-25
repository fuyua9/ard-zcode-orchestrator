#!/usr/bin/env node
/**
 * dispatch_audit_sessions.mjs — Cross-session recurring-error extraction for dispatch_audit.mjs.
 *
 * Extracted out of dispatch_audit.mjs so that file stays under the 500-line gate after the M28
 * audit-observability additions (hiddenServerErrorsOnCompleted / cancelledBreakdown).
 * Zero-token, read-only: tails the zcode/deveco `part` tables (?mode=ro) and clusters the 5
 * dark-pit tags (missing_script, command_not_found, module_not_found, invalid_ripgrep_json,
 * dirty_file_collision), strictly excluding 429/2056/1310/cancelled.
 */

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

const SESSION_TAIL = 40000;
const SESSION_WORKERS = Math.min(8, (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) || 4);
const SESSION_PY = `
import sqlite3,json,sys,re,os
from multiprocessing import get_context
db,since,tail,nw=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]),int(sys.argv[4])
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
con=sqlite3.connect(f"file:{db}?mode=ro",uri=True)
mx=con.execute("SELECT MAX(rowid) FROM part").fetchone()[0] or 0
con.close()
start=max(-1,mx-tail) if tail>0 else -1
bounds=[start+(mx-start)*i//nw for i in range(nw+1)]
parts=None
if nw>1:
    try:
        with get_context("fork").Pool(nw) as pool: parts=pool.map(scan,[(bounds[i],bounds[i+1]) for i in range(nw)])
    except Exception: parts=None
if parts is None: parts=[scan((start,mx))]
merged={}
for p in parts:
    for tag,v in p.items():
        e=merged.setdefault(tag,{"tag":tag,"count":0,"sessions":set(),"sample":""})
        e["count"]+=v["count"]; e["sessions"]|=v["sessions"]
        if not e["sample"]: e["sample"]=v["sample"]
print(json.dumps([{"tag":v["tag"],"count":v["count"],"sessions":len(v["sessions"]),"sample":v["sample"]} for v in merged.values()]))
`;

function clustersFromDb(db, sinceMs, tail) {
  if (!fs.existsSync(db)) return [];
  const r = spawnSync("python3", ["-c", SESSION_PY, db, String(sinceMs), String(tail), String(SESSION_WORKERS)], { encoding: "utf8", timeout: 15000 });
  if (r.error || r.status !== 0) throw new Error(`session scan failed (${path.basename(db)}): ${String(r.error?.message || r.stderr || "").trim().slice(-160)}`);
  const a = JSON.parse(r.stdout);
  if (!Array.isArray(a)) throw new Error(`session scan returned non-array (${path.basename(db)})`);
  return a;
}

/** Read-only tail-scan of the given [[dbPath, tail], ...] ledgers; merges per-tag clusters across them. */
export function collectRecurringSessionErrorsFromDbs(dbTailPairs, hours = 24, nowMs = Date.now()) {
  const sinceMs = nowMs - Math.max(1, num(hours) || 24) * 3600_000;
  const merged = new Map();
  for (const [db, tail] of dbTailPairs) {
    for (const c of clustersFromDb(db, sinceMs, tail)) {
      const tag = String(c?.tag || "");
      if (!tag) continue;
      const e = merged.get(tag);
      if (e) {
        e.count += num(c.count);
        e.sessions += num(c.sessions);
        if (!e.sample) e.sample = String(c.sample || "");
      } else {
        merged.set(tag, { tag, count: num(c.count), sessions: num(c.sessions), sample: String(c.sample || "") });
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 40);
}

/** Pure deterministic detector: turns raw per-tag clusters into recurring-session warnings. */
export function detectRecurringSessionErrors(clusters, { warnSessions = 3, highSessions = 10 } = {}) {
  const warn = Math.max(1, num(warnSessions));
  const high = Math.max(warn, num(highSessions));
  const suggestionFor = (tag) => {
    const [kind, name = ""] = String(tag).split(":");
    if (kind === "missing_script") return `脚本 ${name} 已被删除/瘦身丢失，恢复该脚本或改派可用替代，避免每会话重复撞 No such file`;
    if (kind === "command_not_found") return `系统命令 ${name} 缺失（可能被裁剪或 PATH 不含），改用内置/可移植实现或补装 ${name}`;
    if (kind === "module_not_found") return `Python 模块 ${name} 未装，改用该仓库 .venv/bin/python 运行（${name}=example-kit/example_data 时必须用 .venv/bin/python，裸 python3 找不到），不要裸 python3 直接跑`;
    if (tag === "invalid_ripgrep_json") return `内置 ripgrep 输出损坏，改用 bash grep/rg 降级路径`;
    if (tag === "dirty_file_collision") return `文件在读取后被修改，先重读再编辑并缩小并发写入窗口`;
    return `跨会话高频重复错误 ${tag}，定位根因一次性修复，勿逐会话硬撞`;
  };
  const out = [];
  for (const c of Array.isArray(clusters) ? clusters : []) {
    const tag = String(c?.tag || "");
    const sessions = num(c?.sessions), count = num(c?.count);
    if (!tag || sessions < warn) continue;
    const sample = String(c?.sample || "").replace(/\s+/g, " ").slice(0, 120);
    out.push({
      code: "recurring_session_error",
      severity: sessions >= high ? "high" : "warn",
      channel: "sessions",
      tag,
      count,
      sessions,
      detail: `${sessions} 个会话跨会话重复报错 ${count} 次: ${tag}${sample ? ` | 例: ${sample}` : ""}`,
      suggestion: suggestionFor(tag),
    });
  }
  return out.sort((a, b) => b.sessions - a.sessions);
}

/** 0-Token read-only collector: tail-scan zcode + deveco part tables, cluster 5 cross-session traps. */
export function collectRecurringSessionErrors(hours = 24, nowMs = Date.now()) {
  const ZCODE_DB = path.join(os.homedir(), ".zcode/cli/db/db.sqlite");
  const DEVOCO_DB = path.join(os.homedir(), ".local/share/deveco/deveco-stable.db");
  return collectRecurringSessionErrorsFromDbs([[ZCODE_DB, SESSION_TAIL], [DEVOCO_DB, 0]], hours, nowMs);
}
