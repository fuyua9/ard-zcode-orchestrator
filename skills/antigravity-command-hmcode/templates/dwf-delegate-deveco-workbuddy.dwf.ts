/**
 * Path 1: hmcode Dynamic Workflow -> Huawei DevEco + WorkBuddy parallel delegation.
 *
 * Zero hmcode worker model tokens: every leg runs through world.run("node", ...)
 * hitting deveco_ctl.mjs / workbuddy_ctl.mjs, which manage their own backends.
 *
 * Run arguments (all optional, read from args):
 *   cwd        target workspace for both legs (default: ".")
 *   outDir     directory for --out reply capture, ideally inside the workspace so
 *              files.read can read it back (default: ".dwf-delegate-out")
 *   promptA    DevEco leg prompt (default: workspace risk summary)
 *   promptB    WorkBuddy leg prompt (default: workspace risk summary)
 *   timeoutSec per-leg timeout passed to both ctls (default: 600)
 */

interface LegSummary {
  exitCode: number;
  ok: boolean;
  reason: string | null;
  error: string | null;
  model: string | null;
  sessionId: string | null;
  outFile: string;
  outChars: number;
  readError: string | null;
  replyPreview: string | null;
}

const DEVECO_CTL =
  "$HOME/.agents/skills/antigravity-command-deveco/scripts/deveco_ctl.mjs";
const WORKBUDDY_CTL =
  "$HOME/.agents/skills/antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs";

const rawCwd = args.cwd;
const rawOutDir = args.outDir;
const rawPromptA = args.promptA;
const rawPromptB = args.promptB;
const rawTimeoutSec = args.timeoutSec;

const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd : ".";
const outDirInput =
  typeof rawOutDir === "string" && rawOutDir.trim() ? rawOutDir : ".dwf-delegate-out";
const promptA =
  typeof rawPromptA === "string" && rawPromptA.trim()
    ? rawPromptA
    : "请检查当前工作区并在回复中总结关键风险。";
const promptB =
  typeof rawPromptB === "string" && rawPromptB.trim()
    ? rawPromptB
    : "请检查当前工作区并在回复中总结关键风险。";

const parsedTimeout =
  typeof rawTimeoutSec === "number" ? rawTimeoutSec : Number(rawTimeoutSec);
const timeoutSec =
  Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.max(1, Math.floor(parsedTimeout))
    : 600;

// Avoid the 300s default nested world.run timeout: ctl timeout budget + 120s slack.
const timeoutMs = (timeoutSec + 120) * 1000;

const outDir =
  outDirInput.length > 1 ? outDirInput.replace(/\/+$/, "") : outDirInput;
const devecoOut = `${outDir}/deveco-reply.md`;
const workbuddyOut = `${outDir}/workbuddy-reply.md`;

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function summarizeLeg(
  exitCode: number,
  stdoutJson: Record<string, unknown> | null,
  outFile: string,
  fileText: string,
  readError: string | null,
  stderr: string,
): LegSummary {
  const jsonOk = stdoutJson !== null && stdoutJson.ok === true;
  return {
    exitCode,
    ok: exitCode === 0 && jsonOk,
    reason: stdoutJson ? asText(stdoutJson.reason) : null,
    error: stdoutJson ? asText(stdoutJson.error) : null,
    model: stdoutJson ? asText(stdoutJson.model) : null,
    sessionId: stdoutJson ? asText(stdoutJson.sessionId) : null,
    outFile,
    outChars: fileText.length,
    readError,
    replyPreview: fileText ? fileText.slice(0, 280) : stderr.slice(-280),
  };
}

log(`并行委派开始：cwd=${cwd} outDir=${outDir} timeoutSec=${timeoutSec}`);

phase("并行委派 DevEco 与 WorkBuddy");
const devecoArgs = [
  DEVECO_CTL,
  "run",
  "--prompt",
  promptA,
  "--mode",
  "yolo",
  "--cwd",
  cwd,
  "--out",
  devecoOut,
  "--timeout",
  String(timeoutSec),
];
const workbuddyArgs = [
  WORKBUDDY_CTL,
  "run",
  "--prompt",
  promptB,
  "--mode",
  "yolo",
  "--cwd",
  cwd,
  "--out",
  workbuddyOut,
  "--timeout",
  String(timeoutSec),
  "--tier",
  "light",
];

// Exit codes are normal returned values (nonzero resolves, it does not throw).
const [devecoRes, workbuddyRes] = await Promise.all([
  world.run("node", devecoArgs, { timeoutMs, output: { tail: 16_384 } }),
  world.run("node", workbuddyArgs, { timeoutMs, output: { tail: 16_384 } }),
]);
const devecoExit = devecoRes.exitCode;
const workbuddyExit = workbuddyRes.exitCode;

// files.read is workspace-relative and confined to the workspace; keep outDir inside it.
let devecoText = "";
let devecoReadError: string | null = null;
try {
  devecoText = await files.read(devecoOut);
} catch (err) {
  devecoReadError = err instanceof Error ? err.message : String(err);
}

let workbuddyText = "";
let workbuddyReadError: string | null = null;
try {
  workbuddyText = await files.read(workbuddyOut);
} catch (err) {
  workbuddyReadError = err instanceof Error ? err.message : String(err);
}

// stdout is the ctl JSON receipt (bounded tail may trim huge replies; --out holds full text).
const devecoJson = parseObject(devecoRes.stdout);
const workbuddyJson = parseObject(workbuddyRes.stdout);

const deveco = summarizeLeg(
  devecoExit,
  devecoJson,
  devecoOut,
  devecoText,
  devecoReadError,
  devecoRes.stderr,
);
const workbuddy = summarizeLeg(
  workbuddyExit,
  workbuddyJson,
  workbuddyOut,
  workbuddyText,
  workbuddyReadError,
  workbuddyRes.stderr,
);

report({
  workflow: "dwf-delegate-deveco-workbuddy",
  cwd,
  outDir,
  timeoutSec,
  timeoutMs,
  allOk: deveco.ok && workbuddy.ok,
  deveco,
  workbuddy,
});
