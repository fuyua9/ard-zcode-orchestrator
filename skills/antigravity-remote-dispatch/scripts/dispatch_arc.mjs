import { pathToFileURL } from "node:url";
/**
 * dispatch_arc.mjs — ARD <-> ARC Headless AI Overflow Bridge (<= 150 lines)
 *
 * Bridges antigravity-remote-dispatch (ARD) to antigravity-remote-computer (ARC):
 *   - Zero-probe local lease inspection across AI-eligible ARC nodes (remote-win-1 -> worker-node-2 -> remote-win-0)
 *   - Frankfurt (protected-vps) & low-RAM worker-node-0/worker-node-1 are NEVER eligible
 *   - Edit/yolo mode on ARC auto-generates a safe `--pull-patch` path if omitted so remote edits
 *     are never lost when ephemeral dirs are cleaned up and NEVER blindly overwrite Mac worktrees
 */

import os from "node:os";
import path from "node:path";
const { LEASES_PATH, readLiveLeases, REMOTE_NODES } = await import(pathToFileURL(path.join(os.homedir(), '.agents', 'skills', 'antigravity-remote-computer', 'scripts', 'remote_nodes.mjs')).href);

export const ARC_AI_SCRIPT = path.join(os.homedir(), '.agents', 'skills', 'antigravity-remote-computer', 'scripts', 'remote_ai_setup.mjs');
export const ARC_AI_HOSTS = ["worker-node-2", "remote-win-1"];
export const ARC_DEFAULT_MODEL = "opencode-responses/subq-savant-1.4-free";
export const DEFAULT_MAC_OVERFLOW_THRESHOLD = 6;
const READONLY_MODES = new Set(["readonly", "inspect", "plan", "none", "text"]);

export function probeArcAiCapacity({ leasesPath = LEASES_PATH, nowMs = Date.now(), liveLeases = null } = {}) {
  const leases = Array.isArray(liveLeases) ? liveLeases : readLiveLeases(leasesPath, nowMs);
  const counts = {};
  for (const l of leases) {
    if (l?.host) counts[l.host] = (counts[l.host] || 0) + 1;
  }
  const hosts = [];
  let freeSlots = 0;
  for (const name of ARC_AI_HOSTS) {
    const node = REMOTE_NODES[name];
    if (!node) continue;
    const active = counts[name] || 0;
    const free = Math.max(0, node.maxConc - active);
    freeSlots += free;
    hosts.push({ name, os: node.os, active, maxConc: node.maxConc, free, util: active / node.maxConc });
  }
  const available = hosts.filter((h) => h.free > 0).sort((a, b) => a.util - b.util || ARC_AI_HOSTS.indexOf(a.name) - ARC_AI_HOSTS.indexOf(b.name));
  return { available: available.length > 0, bestHost: available[0]?.name || null, freeSlots, hosts };
}

export function evaluateArcOverflow({
  allowArc = false,
  explicitBackend = null,
  sessionId = null,
  requireDwf = false,
  macInflightTotal = 0,
  macLoadThreshold = DEFAULT_MAC_OVERFLOW_THRESHOLD,
  arcCapacity = null,
  localPlanCount = 1,
} = {}) {
  if ((sessionId && /^sess_/i.test(String(sessionId))) || requireDwf) {
    return { eligible: false, mode: "blocked", reason: "arc_incompatible_with_session_or_dwf" };
  }
  if (String(explicitBackend || "").toLowerCase() === "arc") {
    return { eligible: true, mode: "explicit", reason: "explicit_backend_arc", bestHost: arcCapacity?.bestHost || "auto" };
  }
  if (!allowArc) {
    return { eligible: false, mode: "disabled", reason: "allow_arc_not_set" };
  }
  if (!arcCapacity?.available) {
    return { eligible: false, mode: "full", reason: "arc_all_hosts_at_capacity" };
  }
  if (localPlanCount === 0 || macInflightTotal >= macLoadThreshold) {
    return { eligible: true, mode: "primary", reason: "arc_mac_load_overflow", bestHost: arcCapacity.bestHost };
  }
  return { eligible: true, mode: "failover_tail", reason: "arc_failover_tail", bestHost: arcCapacity.bestHost };
}

export function buildArcRunArgs({
  promptFile = null,
  promptText = "",
  cwd = null,
  dataPath = null,
  mode = "yolo",
  pullPatch = null,
  outFile = null,
  timeoutSec = 300,
  arcHost = "auto",
  arcModel = null,
  arcOs = null,
} = {}) {
  const normMode = String(mode || "yolo").trim().toLowerCase();
  const isRo = READONLY_MODES.has(normMode);
  const args = ["run", "--host", String(arcHost || "auto"), "--mode", normMode, "--timeout", String(timeoutSec || 300)];
  if (arcModel) args.push("--model", String(arcModel));
  if (arcOs) args.push("--os", String(arcOs));
  if (promptFile) args.push("--prompt-file", String(promptFile));
  else args.push("--prompt", String(promptText));
  if (cwd) args.push("--cwd", String(cwd));
  if (dataPath) args.push("--data", String(dataPath));
  if (outFile) args.push("--out", String(outFile));

  let patchFile = null;
  if (!isRo && cwd) {
    patchFile = pullPatch ? String(pullPatch) : path.join(os.tmpdir(), `ard-arc-${Date.now()}-${process.pid}.patch`);
    args.push("--pull-patch", patchFile);
  }
  return { args, patchFile };
}

function tryParseJsonLoose(str) {
  const txt = String(str || "").trim();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch {}
  const idx = txt.lastIndexOf("\n{");
  if (idx >= 0) {
    try { return JSON.parse(txt.slice(idx + 1)); } catch {}
  }
  return null;
}

export async function executeArcStep({ runNodeAsync, flags, promptText, step, verbose, attempts, formatRunOutput, i, planReason }) {
  const arcHost = flags["arc-host"] ? String(flags["arc-host"]) : step?.host || "auto";
  const arcModel = flags["arc-model"] ? String(flags["arc-model"]) : ARC_DEFAULT_MODEL;
  const timeoutSec = Number(flags.timeout || 300);
  const { args, patchFile } = buildArcRunArgs({
    promptFile: flags["prompt-file"] ? String(flags["prompt-file"]) : null,
    promptText,
    cwd: flags.cwd ? String(flags.cwd) : null,
    dataPath: flags.data ? String(flags.data) : null,
    mode: String(flags.mode || "yolo"),
    pullPatch: flags["pull-patch"] ? String(flags["pull-patch"]) : null,
    outFile: flags.out ? String(flags.out) : null,
    timeoutSec,
    arcHost,
    arcModel,
    arcOs: flags["arc-os"] ? String(flags["arc-os"]) : null,
  });

  const r = await runNodeAsync(ARC_AI_SCRIPT, args, { timeoutSec: timeoutSec + 90 });
  const parsed = tryParseJsonLoose(r.stdout);
  const ok = r.exitCode === 0 && Boolean(parsed?.ok);
  const errReason = parsed?.reason || parsed?.error || (r.timedOut ? "arc_timeout" : `exit_${r.exitCode}`);
  attempts.push({ backend: "arc", host: parsed?.host || arcHost, exitCode: r.exitCode, ok, reason: ok ? null : errReason });

  const out = formatRunOutput({
    ok,
    backend: "arc",
    reason: ok ? (i > 0 ? "failover_to_arc" : planReason) : errReason,
    model: arcModel,
    sessionId: parsed?.host ? `arc:${parsed.host}` : `arc:${arcHost}`,
    durationMs: parsed?.durationMs,
    outFile: parsed?.outFile || (flags.out && ok ? String(flags.out) : undefined),
    preview: parsed?.stdoutPreview || (ok ? "" : String(r.stderr || r.stdout || "").trim()),
    verbose,
    attempts,
    rawPayload: parsed,
  });
  if (parsed?.host) out.host = parsed.host;
  if (patchFile || parsed?.patchFile) out.patchFile = parsed?.patchFile || patchFile;
  if (parsed?.patchCheckOk !== undefined) out.patchCheckOk = parsed.patchCheckOk;

  const canFailover = !ok && (r.exitCode === 6 || r.timedOut || /CAPACITY|TIMEOUT|SSH|CONNECTION|429|QUOTA|502|503|504/i.test(`${errReason} ${r.stderr}`));
  return { ok, exitCode: r.exitCode || 1, output: out, canFailover };
}
