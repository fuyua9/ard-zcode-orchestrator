#!/usr/bin/env node
/**
 * Runner helper for Path 1: hmcode DWF -> DevEco + WorkBuddy parallel delegation.
 *
 * Commands:
 *   verify-template
 *   build-prompt --cwd <dir> --out-dir <dir> --leg-deveco <text> --leg-workbuddy <text>
 *                [--timeout <sec>] [--out <prompt.md>]
 *   launch [same flags as build-prompt] [--dry-run]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(SCRIPT_DIR, "..");
const TEMPLATE_PATH = path.join(SKILL_DIR, "templates", "dwf-delegate-deveco-workbuddy.dwf.ts");
const HMCODE_CTL = path.join(SCRIPT_DIR, "hmcode_ctl.mjs");
const DWF_INDEX =
  path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages', 'dynamic-workflow', 'dist', 'index.js');
const DEVECO_CTL =
  path.join(os.homedir(), '.agents', 'skills', 'antigravity-command-deveco', 'scripts', 'deveco_ctl.mjs');
const WORKBUDDY_CTL =
  path.join(os.homedir(), '.agents', 'skills', 'antigravity-command-workbuddy', 'scripts', 'workbuddy_ctl.mjs');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (key === "dry-run" || next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function die(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function verifyTemplate() {
  if (!fs.existsSync(TEMPLATE_PATH)) die(`template missing: ${TEMPLATE_PATH}`, 1);
  if (!fs.existsSync(DWF_INDEX)) die(`dynamic-workflow dist missing: ${DWF_INDEX}`, 1);
  const dwf = await import(pathToFileURL(DWF_INDEX).href);
  const source = fs.readFileSync(TEMPLATE_PATH, "utf8");

  const compiled = dwf.compileWorkflowScript(source);
  const diagnostics = [...compiled.diagnostics];
  let ok = compiled.ok;
  let worldRunCommands = [];
  let phases = [];

  if (compiled.ok) {
    try {
      const analyzed = dwf.analyzeWorkflowScript(source);
      for (const diag of analyzed.diagnostics || []) diagnostics.push(diag);
      ok = ok && analyzed.ok && diagnostics.length === 0;
      const workflow = dwf.createWorkflowProgram(source);
      const table = dwf.collectSites(workflow);
      worldRunCommands = dwf.collectWorldRunCommands(workflow, table).commands;
      phases = table.phases.map((p) => p.name).filter((name) => typeof name === "string");
    } catch (err) {
      diagnostics.push({
        code: 0,
        line: 1,
        column: 1,
        message: err instanceof Error ? err.message : String(err),
      });
      ok = false;
    }
  }

  console.log(JSON.stringify({ ok, diagnostics, worldRunCommands, phases }, null, 2));
  process.exit(ok && diagnostics.length === 0 ? 0 : 1);
}

function requireFlags(flags, names) {
  for (const name of names) {
    if (typeof flags[name] !== "string" || !flags[name].trim()) {
      die(
        `missing --${name}. Usage: dwf_delegate_runner.mjs build-prompt --cwd <dir> --out-dir <dir> ` +
          `--leg-deveco <text> --leg-workbuddy <text> [--timeout <sec>] [--out <prompt.md>]`,
      );
    }
  }
}

function buildPrompt(flags) {
  requireFlags(flags, ["cwd", "out-dir", "leg-deveco", "leg-workbuddy"]);
  const cwd = path.resolve(String(flags.cwd));
  const outDir = String(flags["out-dir"]);
  const legDeveco = String(flags["leg-deveco"]);
  const legWorkbuddy = String(flags["leg-workbuddy"]);
  const timeoutRaw = flags.timeout === undefined ? 600 : Number(flags.timeout);
  const timeoutSec = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.floor(timeoutRaw) : 600;

  const runArgs = {
    cwd,
    outDir,
    promptA: legDeveco,
    promptB: legWorkbuddy,
    timeoutSec,
  };

  return [
    "/workflow 只用 Dynamic Workflow 并行委派两条腿，禁止让任何 hmcode 子代理/worker 模型做业务工作（0 worker token 消耗）。",
    "",
    "目标与任务：",
    `- cwd: ${cwd}`,
    `- outDir: ${outDir}`,
    `- timeoutSec: ${timeoutSec}`,
    `- DevEco 腿 (promptA): ${legDeveco}`,
    `- WorkBuddy 腿 (promptB): ${legWorkbuddy}`,
    "",
    "执行要求：",
    `1. 读取模板 ${TEMPLATE_PATH}，在其基础上生成并提交一个 .dwf.ts 脚本（可原样复制到工作区临时路径）。`,
    "2. 脚本必须读取 args（cwd/outDir/promptA/promptB/timeoutSec）并使用下面的运行参数：",
    "```json",
    JSON.stringify(runArgs, null, 2),
    "```",
    "3. 脚本固定写法（不得改动语义）：",
    '   - phase("并行委派 DevEco 与 WorkBuddy") 后立即使用 Promise.all；',
    `   - 两个并行调用均为 world.run("node", [..., "run", ...], { timeoutMs: (timeoutSec + 120) * 1000, output: { tail: 16_384 } })；`,
    `   - DevEco 腿调用 ${DEVECO_CTL} run，WorkBuddy 腿调用 ${WORKBUDDY_CTL} run；`,
    `   - 两条命令显式传 --prompt <对应任务> --mode yolo --cwd ${cwd} --out <outDir>/deveco-reply.md|workbuddy-reply.md --timeout ${timeoutSec}（WorkBuddy 另加 --tier light）；`,
    "   - 以 exitCode 作为正常返回值判断成败，不得假设非零退出会抛异常；",
    "   - 用 files.read 读回两个 --out 文件，解析 world.run stdout 的 JSON 摘要，并用 report(...) 输出结构化结果。",
    "4. 用 dynamic-workflows 的 CreateWorkflow / 运行机制直接创建并执行该 .dwf.ts（不要改写为 agent.ask 子代理循环）。",
    "5. 等待运行结束，汇总 report 中两条腿的 exitCode/ok/model/outChars/readError 与 replyPreview。",
  ].join("\n");
}

function cmdBuildPrompt(flags) {
  const prompt = buildPrompt(flags);
  if (typeof flags.out === "string" && flags.out.trim()) {
    const outPath = path.resolve(String(flags.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${prompt}\n`, "utf8");
    console.log(JSON.stringify({ ok: true, out: outPath, chars: prompt.length }, null, 2));
    return;
  }
  console.log(prompt);
}

function cmdLaunch(flags) {
  const prompt = buildPrompt(flags);
  const cwd = path.resolve(String(flags.cwd));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dwf-delegate-"));
  const promptFile = path.join(tmpDir, "prompt.md");
  fs.writeFileSync(promptFile, `${prompt}\n`, "utf8");
  const args = [
    HMCODE_CTL,
    "create",
    "--workspace",
    cwd,
    "--tier",
    "light",
    "--prompt-file",
    promptFile,
  ];
  const dryRun = Boolean(flags["dry-run"]);
  try {
    if (dryRun) {
      console.log(
        JSON.stringify(
          { ok: true, dryRun: true, command: ["node", ...args], workspace: cwd, promptFile },
          null,
          2,
        ),
      );
      return;
    }
    const res = spawnSync(process.execPath, args, { stdio: "inherit" });
    if (res.error) die(`hmcode_ctl create failed to start: ${res.error.message}`, 1);
    process.exitCode = typeof res.status === "number" ? res.status : 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const [, , command, ...rest] = process.argv;
const flags = parseFlags(rest);

if (command === "verify-template") {
  await verifyTemplate();
} else if (command === "build-prompt") {
  cmdBuildPrompt(flags);
} else if (command === "launch") {
  cmdLaunch(flags);
} else {
  die(
    "Usage: dwf_delegate_runner.mjs <verify-template|build-prompt|launch> ...\n" +
      "  build-prompt --cwd <dir> --out-dir <dir> --leg-deveco <text> --leg-workbuddy <text> [--timeout <sec>] [--out <prompt.md>]\n" +
      "  launch [build-prompt flags] [--dry-run]",
  );
}
