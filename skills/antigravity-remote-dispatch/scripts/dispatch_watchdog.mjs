#!/usr/bin/env node
/**
 * dispatch_watchdog.mjs — Zero-LLM-Token Interactive-Prompt & Stuck-Task Watchdog (<= 190 lines)
 *
 * Solves "background command hung on interactive CLI prompt for hours" WITHOUT burning LLM tokens
 * or interrupting any Antigravity conversation:
 *   1. Pure detector `detectInteractivePromptTail(text)` (used both in `dispatch_ctl.mjs` child-process
 *      fast-kill AND in passive log scanning).
 *   2. `scanStuckBackgroundTasks()` scans `~/.gemini/antigravity/brain/<conv>/.system_generated/tasks/task-*.log`
 *      modified within 24h, checks `mtime` silence >= 90s + interactive prompt tail, and verifies against
 *      `transcript.jsonl` tail that the task has NOT finished/been killed (zero false positives on old logs).
 *   3. Invoked passively every 2m inside the existing 0-token `hmcode_ctl.mjs guardian` loop: writes
 *      `~/.hmcode/.zcode/ard-stuck-watchdog.json` and emits at most ONE macOS desktop notification per
 *      stuck `(convId, taskId)` (deduplicated, 0 LLM tokens, 0 chat spam).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { withFileLock } from "./dispatch_state.mjs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BRAIN_DIR = path.join(os.homedir(), ".gemini", "antigravity", "brain");
export const WATCHDOG_STATE_PATH =
  process.env.ARD_WATCHDOG_STATE || path.join(os.homedir(), ".hmcode", ".zcode", "ard-stuck-watchdog.json");

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const PROMPT_PATTERNS = [
  /\?\s+[^\n]{3,200}[›>]\s*$/,
  /\(\s*[Yy]\s*\/\s*[Nn]\s*\)\s*$/,
  /\[\s*[Yy]\s*\/\s*[Nn]\s*\]\s*$/,
  /(?:enter|input|type)\s+[^\n]{0,60}(?:password|passphrase|token|key|code|name|subdomain)[^\n]{0,20}:\s*$/i,
  /(?:are you sure|continue|proceed|overwrite)\??\s*(?:\([yYnN/]+\)|\[[yYnN/]+\])?\s*[:›>]\s*$/i,
  /press any key to continue[^\n]*$/i,
];

function stripAnsi(s) {
  return String(s || "").replace(ANSI_RE, "").replace(/\r/g, "\n");
}

function readTailUtf8(filePath, maxBytes = 4096) {
  const st = fs.statSync(filePath);
  if (st.size === 0) return "";
  const len = Math.min(st.size, maxBytes);
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(len);
  try {
    fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

/** Pure detector: returns matched prompt line preview (redacted) or null. */
export function detectInteractivePromptTail(rawText) {
  const clean = stripAnsi(rawText);
  const trimmed = clean.replace(/[ \t\n]+$/, "");
  if (!trimmed) return null;
  const lastLine = trimmed.split("\n").pop()?.trim() || "";
  if (!lastLine || lastLine.length > 400) return null;
  for (const re of PROMPT_PATTERNS) {
    if (re.test(lastLine)) {
      return lastLine.replace(/(sk-|ghp_|Bearer\s+)[A-Za-z0-9._-]{8,}/gi, "$1[REDACTED]").slice(0, 140);
    }
  }
  return null;
}

function isTaskFinishedInTranscript(convDir, convId, taskId) {
  const txPath = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(txPath)) return false;
  try {
    const tail = readTailUtf8(txPath, 131_072);
    const fullId = `${convId}/${taskId}`;
    if (tail.includes(`Task id "${fullId}" finished`) || tail.includes(`Task id \\"${fullId}\\" finished`)) return true;
    if (tail.includes(`Task "${fullId}" killed`) || tail.includes(`Task \\"${fullId}\\" killed`)) return true;
    // If taskId doesn't even appear in recent transcript, treat as historical/not active
    if (!tail.includes(taskId)) return true;
    return false;
  } catch {
    return false;
  }
}

export function scanStuckBackgroundTasks({
  brainDir = DEFAULT_BRAIN_DIR,
  nowMs = Date.now(),
  promptStaleSec = 90,
  maxAgeHours = 24,
} = {}) {
  const stuck = [];
  if (!brainDir || !fs.existsSync(brainDir)) return stuck;
  let convs = [];
  try {
    convs = fs.readdirSync(brainDir);
  } catch {
    return stuck;
  }
  const minMtimeMs = nowMs - maxAgeHours * 3600 * 1000;

  for (const convId of convs) {
    if (!/^[0-9a-f-]{16,}$/i.test(convId)) continue;
    const convDir = path.join(brainDir, convId);
    const tasksDir = path.join(convDir, ".system_generated", "tasks");
    if (!fs.existsSync(tasksDir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(tasksDir).filter((f) => /^task-\d+\.log$/.test(f));
    } catch {
      continue;
    }
    for (const f of files) {
      const fullPath = path.join(tasksDir, f);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (st.mtimeMs < minMtimeMs) continue;
      const silentSec = Math.round((nowMs - st.mtimeMs) / 1000);
      if (silentSec < promptStaleSec) continue;
      let tail = "";
      try {
        tail = readTailUtf8(fullPath, 4096);
      } catch {
        continue;
      }
      const promptLine = detectInteractivePromptTail(tail);
      if (!promptLine) continue;
      const taskId = f.replace(/\.log$/, "");
      if (isTaskFinishedInTranscript(convDir, convId, taskId)) continue;
      stuck.push({
        key: `${convId}/${taskId}`,
        convId,
        taskId,
        silentSec,
        silentMin: Number((silentSec / 60).toFixed(1)),
        promptLine,
        logPath: fullPath,
      });
    }
  }
  return stuck.sort((a, b) => b.silentSec - a.silentSec);
}

function sendMacNotification(title, body) {
  if (process.platform !== "darwin") return false;
  const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 140);
  const script = `display notification "${esc(body)}" with title "${esc(title)}"`;
  const r = spawnSync("osascript", ["-e", script], { encoding: "utf8", timeout: 4000 });
  return r.status === 0;
}

export function runWatchdogTick({
  brainDir = DEFAULT_BRAIN_DIR,
  statePath = WATCHDOG_STATE_PATH,
  nowMs = Date.now(),
  notify = false,
  promptStaleSec = 90,
} = {}) {
  let prev = { notified: {} };
  try {
    if (fs.existsSync(statePath)) prev = JSON.parse(fs.readFileSync(statePath, "utf8")) || { notified: {} };
  } catch {}
  const prevNotified = prev?.notified && typeof prev.notified === "object" ? prev.notified : {};
  const items = scanStuckBackgroundTasks({ brainDir, nowMs, promptStaleSec });
  const activeKeys = new Set(items.map((x) => x.key));

  // Keep only still-active keys in dedup map so resolved tasks clear cleanly
  const nextNotified = {};
  for (const [k, ts] of Object.entries(prevNotified)) {
    if (activeKeys.has(k)) nextNotified[k] = ts;
  }

  const newlyNotified = [];
  for (const it of items) {
    if (!nextNotified[it.key]) {
      if (notify) {
        sendMacNotification(
          `ARD 后台任务卡交互提示 (${it.silentMin}m)`,
          `${it.convId.slice(0, 8)}/${it.taskId}: ${it.promptLine.slice(0, 80)}`
        );
      }
      nextNotified[it.key] = nowMs;
      newlyNotified.push(it.key);
    }
  }

  const out = { ok: true, zeroToken: true, checkedAtMs: nowMs, stuckCount: items.length, newlyNotified, items, notified: nextNotified };
  try {
    withFileLock(statePath, () => {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp.${process.pid}.${nowMs}`;
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, statePath);
    });
  } catch {}
  return out;
}

const isCli = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(decodeURIComponent(new URL(import.meta.url).pathname)); } catch { return path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname)); } })();
if (isCli) {
  const notify = process.argv.includes("--notify");
  const res = runWatchdogTick({ notify });
  console.log(JSON.stringify({ ok: res.ok, zeroToken: true, stuckCount: res.stuckCount, newlyNotified: res.newlyNotified, items: res.items }, null, 2));
}
