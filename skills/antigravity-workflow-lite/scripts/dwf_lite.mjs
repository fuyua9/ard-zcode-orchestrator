#!/usr/bin/env node
import os from "node:os";
// antigravity-workflow-lite: app-free CLI runner for dynamic workflow scripts.
// Uses only Node builtins plus the prebuilt DWF / RT packages (absolute paths).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from "node:url";
const DWF_ROOT = process.env.ZCODE_DWF_ROOT || path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages');
const DWF = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow', 'dist', 'index.js')).href);
const { runWorkflowScript } = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow-runtime', 'dist', 'index.js')).href);
import { assertDepthAllowed, DEFAULT_MAX_CONC as GUARD_MAX_CONC } from './dwf_guard.mjs';
import { JsonlJournalStore, compactJournalForRetry } from './dwf_journal.mjs';
import { createLiteDriver } from './dwf_driver.mjs';
import * as backends from './dwf_backends.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const BACKENDS = new Set(['auto', 'deveco', 'workbuddy', 'hmcode', 'mock']);
const TIERS = new Set(['light', 'core']);
const MODES = new Set(['readonly', 'edit']);
const VALUE_FLAGS = new Set([
  '--cwd', '--backend', '--tier', '--mode', '--timeout',
  '--resume', '--journal', '--args', '--out',
]);
// 布尔开关：出现即为 true，不吃下一个参数。
const BOOLEAN_FLAGS = new Set(['--retry-failed']);

const USAGE = `usage:
  dwf_lite.mjs run <script.dwf.ts> [--cwd <dir>] [--backend auto|deveco|workbuddy|hmcode|mock]
                   [--tier light|core] [--mode readonly|edit] [--timeout <sec>]
                   [--resume <journal.jsonl> [--retry-failed]] [--journal <path>]
                   [--args <json>] [--out <result.json>]
  dwf_lite.mjs self-test
  --retry-failed (only with --resume): compact the journal so failed legs re-run
                   while completed nodes stay cached`;

function usageError(message) {
  const err = new Error(message);
  err.code = 'CliError';
  err.exitCode = 2;
  return err;
}

function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    let key = tok;
    let value;
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      key = tok.slice(0, eq);
      value = tok.slice(eq + 1);
    }
    if (BOOLEAN_FLAGS.has(key)) {
      if (value !== undefined) throw usageError(`${key} is a boolean flag and takes no value`);
      opts[key.slice(2)] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      throw usageError(`unknown option: ${key}`);
    }
    if (value === undefined) {
      if (i + 1 >= argv.length) throw usageError(`missing value for ${key}`);
      value = argv[i + 1];
      i += 1;
    }
    opts[key.slice(2)] = value;
  }
  return { positionals, opts };
}

function failJson(payload) {
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  return 1;
}

function parseTimeout(raw) {
  if (raw === undefined) return 900;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw usageError(`invalid --timeout: ${raw}`);
  return n;
}

function parseJsonObject(raw) {
  if (raw === undefined) return {};
  let value;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw usageError(`--args is not valid JSON: ${err.message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw usageError('--args must be a JSON object');
  }
  return value;
}

function resolveConfig(opts) {
  const cwd = opts.cwd === undefined ? process.cwd() : path.resolve(opts.cwd);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw usageError(`--cwd is not a directory: ${cwd}`);
  }
  const backend = opts.backend ?? 'auto';
  if (!BACKENDS.has(backend)) throw usageError(`invalid --backend: ${backend}`);
  const tier = opts.tier ?? 'light';
  if (!TIERS.has(tier)) throw usageError(`invalid --tier: ${tier}`);
  const mode = opts.mode ?? 'readonly';
  if (!MODES.has(mode)) throw usageError(`invalid --mode: ${mode}`);
  const timeoutSec = parseTimeout(opts.timeout);
  const args = parseJsonObject(opts.args);
  return { cwd, backend, tier, mode, timeoutSec, args };
}

function prepareScript(scriptPath, scriptText) {
  const workflow = DWF.createWorkflowProgram(scriptText);
  const table = DWF.collectSites(workflow);
  const schemas = DWF.synthesizeAskSchemas(workflow, table);
  const compiled = DWF.compileWorkflowScript(scriptText);
  const worldRunCommands = DWF.collectWorldRunCommands(workflow, table);
  // 生产 CreateWorkflow 以 analysis.ok 为门（诊断码 9001/9004/9005/9007 等），不能只看 typecheck。
  const analysis = DWF.analyzeWorkflowScript(scriptText);
  const diagnostics = {
    typecheck: compiled.diagnostics ?? [],
    schema: schemas.diagnostics ?? [],
    worldRun: worldRunCommands.diagnostics ?? [],
    analysis: analysis?.diagnostics ?? [],
  };
  if (!compiled.ok || !analysis?.ok || diagnostics.typecheck.length || diagnostics.schema.length
    || diagnostics.worldRun.length || diagnostics.analysis.length) {
    return {
      error: {
        ok: false,
        error: {
          code: 'CompileDiagnostics',
          message: `workflow script failed compile checks: ${path.basename(scriptPath)}`,
          diagnostics,
        },
      },
    };
  }
  const askSpecs = DWF.buildAskSpecs(table, schemas.schemas);
  let sitePhases;
  try {
    if (analysis.core) {
      const phases = DWF.collectSitePhases(analysis.core);
      if (phases !== undefined) sitePhases = phases;
    }
  } catch {
    // sitePhases is optional: absent table falls back to dynamic phase stamps.
  }
  return { askSpecs, sitePhases, worldRunCommands };
}

function buildErrorPayload(settlement) {
  const base = settlement.error;
  let out;
  if (base !== undefined && base !== null) {
    out = typeof base.toJSON === 'function'
      ? base.toJSON()
      : { code: base.code ?? 'DriverError', message: base.message ?? String(base) };
  } else if (settlement.status === 'stopped') {
    out = { code: 'Interrupted', message: `run stopped: ${settlement.reason}` };
  } else {
    out = { code: 'DriverError', message: 'run errored without error details' };
  }
  if (settlement.status === 'stopped') out = { ...out, reason: settlement.reason };
  return out;
}

async function commandRun(argv) {
  const { positionals, opts } = parseArgs(argv);
  if (opts['retry-failed'] && opts.resume === undefined) {
    process.stderr.write(`--retry-failed is only valid together with --resume <journal.jsonl>\n${USAGE}\n`);
    return 2;
  }
  const scriptPath = positionals[0];
  if (scriptPath === undefined) {
    process.stderr.write(`missing <script.dwf.ts>\n${USAGE}\n`);
    return 2;
  }
  const scriptAbs = path.resolve(scriptPath);
  const scriptText = fs.readFileSync(scriptAbs, 'utf8');
  const cfg = resolveConfig(opts);
  const { cwd, backend, tier, mode, timeoutSec, args } = cfg;

  const prepared = prepareScript(scriptAbs, scriptText);
  if (prepared.error !== undefined) return failJson(prepared.error);
  const { askSpecs, sitePhases, worldRunCommands } = prepared;

  let runId;
  let journalPath;
  let resumedRecord;
  if (opts.resume !== undefined) {
    journalPath = path.resolve(opts.resume);
    if (!fs.existsSync(journalPath)) {
      throw new Error(`--resume journal not found: ${journalPath}`);
    }
    if (opts['retry-failed']) {
      // 先压缩再重放：失败节点行与失败终态行不能回到 store，否则失败的那条腿会被当成
      // 已记录而短路；completed 行原样保留，续跑时继续命中缓存。
      const original = fs.readFileSync(journalPath, 'utf8');
      const compacted = compactJournalForRetry(original);
      const tmpPath = `${journalPath}.retry-${process.pid}-${Date.now()}.tmp`;
      const mode = fs.statSync(journalPath).mode & 0o777;
      try {
        fs.writeFileSync(tmpPath, compacted, 'utf8');
        fs.chmodSync(tmpPath, mode);
        fs.renameSync(tmpPath, journalPath);
      } finally {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      }
    }
    const resumedStore = new JsonlJournalStore(journalPath);
    const ids = resumedStore.runIds();
    if (ids.length === 0) throw new Error(`--resume journal has no runs: ${journalPath}`);
    runId = ids[0];
    resumedRecord = resumedStore.getRun(runId);
  } else {
    runId = `dwf-lite-${Date.now().toString(36)}-${process.pid}`;
    journalPath = opts.journal !== undefined
      ? path.resolve(opts.journal)
      : path.join(cwd, '.zcode', 'workflow-runs', `${runId}.jsonl`);
  }
  const store = new JsonlJournalStore(journalPath);

  const maxConcs = backends.DEFAULT_MAX_CONC ?? GUARD_MAX_CONC;
  const computedConc = maxConcs[backend] ?? 3;
  // resume 重放 journal 记录的 cwd/args/caps，永不接受本次 CLI 传入的新值。
  const effectiveCwd = resumedRecord === undefined ? cwd : (resumedRecord.cwd ?? cwd);
  const effectiveArgs = resumedRecord === undefined ? args : (resumedRecord.args ?? {});
  const caps = resumedRecord === undefined
    ? { maxConcurrency: computedConc }
    : (resumedRecord.caps ?? { maxConcurrency: computedConc });
  const maxConc = Number.isInteger(caps.maxConcurrency) ? caps.maxConcurrency : computedConc;
  const driver = createLiteDriver({
    cwd: effectiveCwd, backend, tier, mode, timeoutSec, journal: store, maxConc,
  });

  const startedAt = Date.now();
  const settlement = await runWorkflowScript({
    scriptText,
    scriptHash: DWF.fnv1a(scriptText),
    cwd: effectiveCwd,
    runId,
    name: path.basename(scriptAbs),
    caps,
    askSpecs,
    ...(sitePhases === undefined ? {} : { sitePhases }),
    worldRunCommands: new Set(worldRunCommands.commands),
    validate: (schema, value) => DWF.validate(schema, value),
    args: effectiveArgs,
    makeDriver: (sink) => {
      driver.attach(sink);
      return driver;
    },
  });
  const durationMs = Date.now() - startedAt;

  const ok = settlement.status === 'completed';
  // report 就是脚本返回值；返回 null/undefined 时保持 null，不回填最后一条 report 项。
  const report = ok ? settlement.artifact ?? null : null;
  const error = ok ? null : buildErrorPayload(settlement);

  const phases = [];
  try {
    const events = store.listEvents(runId, {
      types: ['phase-entered'],
      reportItems: { limit: 0 },
    });
    for (const stored of events) {
      const name = stored.event?.name;
      if (typeof name === 'string' && name.length > 0 && !phases.includes(name)) {
        phases.push(name);
      }
    }
  } catch {
    // journal projection is best-effort; it never changes the run verdict.
  }
  let actors = [];
  try {
    actors = store.listActors(runId, { withPersona: false })
      .map((a) => a.name ?? `${a.siteId}@${a.ordinal}`);
  } catch {
    actors = [];
  }
  let nodesCount = 0;
  try {
    nodesCount = store.listNodes(runId, { kinds: 'all', withResult: false }).length;
  } catch {
    nodesCount = 0;
  }

  const summary = {
    ok,
    status: settlement.status,
    runId,
    backend,
    durationMs,
    journalPath,
    report,
    phases,
    actors,
    nodesCount,
    error,
  };
  const line = `${JSON.stringify(summary)}\n`;
  if (opts.out !== undefined) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, line, 'utf8');
  }
  process.stdout.write(line);
  return ok ? 0 : 1;
}

function commandSelfTest() {
  const selftest = path.join(SELF_DIR, 'dwf_selftest.mjs');
  if (!fs.existsSync(selftest)) {
    process.stderr.write(`self-test runner not found: ${selftest}\n`);
    return 2;
  }
  const res = spawnSync(process.execPath, [selftest], { stdio: 'inherit' });
  if (res.error) {
    process.stderr.write(`self-test spawn failed: ${res.error.message}\n`);
    return 1;
  }
  return res.status ?? 1;
}

async function main() {
  // First thing at startup: recursion depth guard (DWF_DEPTH, max 2).
  assertDepthAllowed();
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === 'self-test') return commandSelfTest();
  if (command === 'run') return commandRun(argv.slice(1));
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  process.stderr.write(`unknown command: ${command ?? '(none)'}\n${USAGE}\n`);
  return 2;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    const message = err && err.message ? err.message : String(err);
    const isDepth = (err && err.code === 'DWF_RECURSION_DEPTH_EXCEEDED')
      || message.includes('DWF_RECURSION_DEPTH_EXCEEDED');
    if (isDepth) {
      process.stderr.write(`dwf_lite: ${message}\n`);
    } else {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        error: { code: (err && err.code) || 'CliError', message },
      })}\n`);
    }
    process.exitCode = err && err.exitCode === 2 ? 2 : 1;
  },
);
