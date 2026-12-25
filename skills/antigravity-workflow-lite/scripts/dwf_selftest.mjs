#!/usr/bin/env node
// Offline self-test suite for antigravity-workflow-lite.
// No real model calls: mock backend + temp workspaces under os.tmpdir().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from "node:url";
const DWF_ROOT = process.env.ZCODE_DWF_ROOT || path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages');
const DWF = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow', 'dist', 'index.js')).href);
const { runWorkflowScript } = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow-runtime', 'dist', 'index.js')).href);
import { assertDepthAllowed, childEnvWithNextDepth } from './dwf_guard.mjs';
import { JsonlJournalStore, compactJournalForRetry } from './dwf_journal.mjs';
import { createLiteDriver } from './dwf_driver.mjs';
import { buildBackendArgs, getMockCalls, resetMockState } from './dwf_backends.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const LITE_CLI = path.join(SELF_DIR, 'dwf_lite.mjs');
const MAX_LINES = 500;
const REQUIRED_SCRIPTS = [
  'dwf_backends.mjs', 'dwf_driver.mjs', 'dwf_guard.mjs', 'dwf_journal.mjs',
  'dwf_lite.mjs', 'dwf_selftest.mjs', 'dwf_world.mjs',
];

// ---------------------------------------------------------------------------
// reusable helpers
// ---------------------------------------------------------------------------
export const validate = (schema, value) => DWF.validate(schema, value);

export function prepareScript(scriptText) {
  const workflow = DWF.createWorkflowProgram(scriptText);
  const table = DWF.collectSites(workflow);
  const schemas = DWF.synthesizeAskSchemas(workflow, table);
  const compiled = DWF.compileWorkflowScript(scriptText);
  const worldRunCommands = DWF.collectWorldRunCommands(workflow, table);
  const analysis = DWF.analyzeWorkflowScript(scriptText);
  const diagnostics = {
    typecheck: compiled.diagnostics ?? [],
    schema: schemas.diagnostics ?? [],
    worldRun: worldRunCommands.diagnostics ?? [],
    analysis: analysis?.diagnostics ?? [],
  };
  if (!compiled.ok || !analysis?.ok || diagnostics.typecheck.length || diagnostics.schema.length
    || diagnostics.worldRun.length || diagnostics.analysis.length) {
    throw new Error(`compile failed: ${JSON.stringify(diagnostics)}`);
  }
  const askSpecs = DWF.buildAskSpecs(table, schemas.schemas);
  let sitePhases;
  try {
    if (analysis.core) {
      const phases = DWF.collectSitePhases(analysis.core);
      if (phases !== undefined) sitePhases = phases;
    }
  } catch {
    // sitePhases is optional; engine falls back to dynamic phase stamps.
  }
  return { askSpecs, sitePhases, worldRunCommands, compiled, table, schemas };
}

export async function runInProc(scriptText, {
  cwd, journalPath, runId, backend = 'mock', args = {}, timeoutSec = 30,
} = {}) {
  const prepared = prepareScript(scriptText);
  const store = new JsonlJournalStore(journalPath);
  const driver = createLiteDriver({
    cwd, backend, tier: 'light', mode: 'readonly', timeoutSec, journal: store, maxConc: 4,
  });
  const settlement = await runWorkflowScript({
    scriptText,
    scriptHash: DWF.fnv1a(scriptText),
    cwd,
    runId,
    name: `${runId}.dwf.ts`,
    caps: { maxConcurrency: 4 },
    askSpecs: prepared.askSpecs,
    ...(prepared.sitePhases === undefined ? {} : { sitePhases: prepared.sitePhases }),
    worldRunCommands: new Set(prepared.worldRunCommands.commands),
    validate,
    args,
    timeoutMs: 60000,
    makeDriver: (sink) => {
      driver.attach(sink);
      return driver;
    },
  });
  return { settlement, store, prepared, driver };
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30000 });
  if (res.error) throw new Error(`git ${args.join(' ')} spawn error: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function parseSummaryLine(stdout) {
  const lines = String(stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  assert.ok(lines.length > 0, 'CLI printed no summary line');
  return JSON.parse(lines[lines.length - 1]);
}

function countLines(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

// ---------------------------------------------------------------------------
// gates
// ---------------------------------------------------------------------------
async function gate1(tmp) {
  const script = [
    'interface Hello { greeting: string; count: number; }',
    'phase("hello");',
    'log("hello from selftest");',
    'report({ note: "intermediate", n: 1 });',
    'const res = await world.run("node", ["-e", "process.stdout.write(\'hello\')"]);',
    'const out: Hello = { greeting: res.stdout, count: res.exitCode };',
    'return out;',
  ].join('\n');
  const cwd = path.join(tmp, 'gate1');
  fs.mkdirSync(cwd, { recursive: true });
  const { settlement } = await runInProc(script, {
    cwd, journalPath: path.join(tmp, 'gate1.jsonl'), runId: 'gate1',
  });
  assert.equal(settlement.status, 'completed', `expected completed, got ${settlement.status}`);
  assert.deepEqual(settlement.artifact, { greeting: 'hello', count: 0 });
}

async function gate2(tmp) {
  const script = [
    'phase("parallel");',
    'const [bad, good] = await Promise.all([',
    '  world.run("node", ["-e", "process.exit(3)"]),',
    '  world.run("node", ["-e", "process.stdout.write(\'ok-out\')"]),',
    ']);',
    'return { badCode: bad.exitCode, goodCode: good.exitCode, goodOut: good.stdout };',
  ].join('\n');
  const cwd = path.join(tmp, 'gate2');
  fs.mkdirSync(cwd, { recursive: true });
  const { settlement } = await runInProc(script, {
    cwd, journalPath: path.join(tmp, 'gate2.jsonl'), runId: 'gate2',
  });
  assert.equal(settlement.status, 'completed', `expected completed, got ${settlement.status}`);
  assert.equal(settlement.artifact.badCode, 3, 'nonzero world.run exitCode must be returned as a value');
  assert.equal(settlement.artifact.goodCode, 0);
  assert.equal(settlement.artifact.goodOut, 'ok-out');
}

async function gate3(tmp) {
  const repo = path.join(tmp, 'gate3');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 2;\n');
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'selftest@example.test']);
  runGit(repo, ['config', 'user.name', 'selftest']);
  runGit(repo, ['add', '-A']);
  runGit(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  fs.appendFileSync(path.join(repo, 'src', 'a.ts'), 'export const modified = true;\n');

  const script = [
    'phase("workspace");',
    'const paths = await files.glob("src/*.ts");',
    'const text = await files.read("src/a.ts");',
    'const status = await git.status();',
    'return { paths, text, status };',
  ].join('\n');
  const { settlement } = await runInProc(script, {
    cwd: repo, journalPath: path.join(tmp, 'gate3.jsonl'), runId: 'gate3',
  });
  assert.equal(settlement.status, 'completed', `expected completed, got ${settlement.status}`);
  const { paths, text, status } = settlement.artifact;
  assert.deepEqual(paths, ['src/a.ts', 'src/b.ts']);
  assert.ok(text.includes('export const a = 1;') && text.includes('export const modified = true;'));
  assert.equal(typeof status.branch, 'string');
  assert.ok(status.branch.length > 0, 'branch must be present');
  assert.equal(status.clean, false);
  assert.ok(status.unstaged.includes('src/a.ts'), `unstaged missing src/a.ts: ${JSON.stringify(status)}`);
  assert.ok(Array.isArray(status.staged) && Array.isArray(status.untracked));
}

async function gate4(tmp) {
  resetMockState();
  const script = [
    'interface FirstReply { a: number; label: string; }',
    'interface SecondReply { ok: boolean; items: string[]; }',
    'phase("asks");',
    'const worker = agent("mockWorker", "Deterministic mock worker.");',
    'const first = await worker.ask<FirstReply>(`first turn MOCK_JSON: {"a": 7, "label": "alpha"}`);',
    'const second = await worker.ask<SecondReply>(`second turn MOCK_JSON: {"ok": true, "items": ["x", "y"]}`);',
    'return { first, second };',
  ].join('\n');
  const cwd = path.join(tmp, 'gate4');
  fs.mkdirSync(cwd, { recursive: true });
  const { settlement } = await runInProc(script, {
    cwd, journalPath: path.join(tmp, 'gate4.jsonl'), runId: 'gate4', backend: 'mock',
  });
  assert.equal(settlement.status, 'completed', `expected completed, got ${settlement.status} ${JSON.stringify(settlement.error)}`);
  assert.deepEqual(settlement.artifact, {
    first: { a: 7, label: 'alpha' },
    second: { ok: true, items: ['x', 'y'] },
  });
  const calls = getMockCalls();
  assert.equal(calls.length, 2, `expected exactly 2 mock calls, got ${calls.length}`);
  assert.equal(calls[0].resumed, false);
  assert.equal(calls[1].resumed, true, 'second ask on same actor must resume its backend session');
  assert.equal(calls[1].sessionId, calls[0].sessionId, 'both asks must share one sessionId');
}

async function gate5a(tmp) {
  const journalPath = path.join(tmp, 'gate5a.jsonl');
  const cwd = path.join(tmp, 'gate5a');
  fs.mkdirSync(cwd, { recursive: true });
  const script = [
    'phase("journal");',
    'const res = await world.run("node", ["-e", "process.stdout.write(\'journaled\')"]);',
    'return { out: res.stdout };',
  ].join('\n');
  const { settlement } = await runInProc(script, { cwd, journalPath, runId: 'gate5a' });
  assert.equal(settlement.status, 'completed', `expected completed, got ${settlement.status}`);
  assert.deepEqual(settlement.artifact, { out: 'journaled' });
  assert.ok(fs.existsSync(journalPath), 'journal file must exist');
  const rawLines = fs.readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.length > 0);
  assert.ok(rawLines.length > 0, 'journal must not be empty');
  for (let i = 0; i < rawLines.length; i += 1) {
    try {
      JSON.parse(rawLines[i]);
    } catch (err) {
      throw new Error(`journal line ${i + 1} is not valid JSON: ${err.message}`);
    }
  }
  const replayed = new JsonlJournalStore(journalPath);
  const ids = replayed.runIds();
  assert.equal(ids.length, 1, `expected 1 run in journal, got ${ids.length}`);
  const run = replayed.getRun(ids[0]);
  assert.ok(run, 'replayed run record must exist');
  assert.equal(run.status, 'completed', `replayed status=${run.status}`);
  const nodes = replayed.listNodes(ids[0], { kinds: 'all', withResult: true });
  assert.ok(nodes.length >= 1, 'replayed journal must contain nodes');
  assert.ok(nodes.some((n) => n.kind === 'world-run' && n.status === 'completed'),
    'replayed journal must contain completed world-run node');
}

async function gate5b(tmp) {
  const cwd = path.join(tmp, 'gate5b');
  fs.mkdirSync(cwd, { recursive: true });
  const marker = path.join(tmp, 'gate5b-marker.txt');
  const journalPath = path.join(tmp, 'gate5b.jsonl');
  const scriptFile = path.join(tmp, 'gate5b.dwf.ts');
  const code = 'require("fs").appendFileSync(process.argv[1], "x")';
  const script = [
    `const marker = ${JSON.stringify(marker)};`,
    'phase("marker");',
    `const res = await world.run("node", ["-e", ${JSON.stringify(code)}, marker]);`,
    'return { exitCode: res.exitCode, marker };',
  ].join('\n');
  fs.writeFileSync(scriptFile, `${script}\n`);

  const first = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd, '--journal', journalPath,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(first.error, undefined, `first CLI spawn error: ${first.error?.message}`);
  assert.equal(first.status, 0, `first CLI exit ${first.status}: ${first.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
  const summary1 = parseSummaryLine(first.stdout);
  assert.equal(summary1.ok, true);
  assert.equal(summary1.status, 'completed');

  const second = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd, '--resume', journalPath,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(second.error, undefined, `resume CLI spawn error: ${second.error?.message}`);
  assert.equal(second.status, 0, `resume CLI exit ${second.status}: ${second.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x',
    'completed world-run must be skipped on --resume (marker must stay "x")');
  const summary2 = parseSummaryLine(second.stdout);
  assert.equal(summary2.ok, true);
  assert.equal(summary2.status, 'completed');
}

async function gate5(tmp) {
  try {
    await gate5a(tmp);
  } catch (err) {
    throw new Error(`5a: ${err && err.message ? err.message : String(err)}`);
  }
  try {
    await gate5b(tmp);
  } catch (err) {
    throw new Error(`5b: ${err && err.message ? err.message : String(err)}`);
  }
}

async function gate6() {
  let thrown = null;
  try {
    assertDepthAllowed({ DWF_DEPTH: '2' });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'assertDepthAllowed({ DWF_DEPTH: "2" }) must throw');
  const detail = `${thrown.code ?? ''} ${thrown.message ?? ''}`;
  assert.ok(detail.includes('DWF_RECURSION_DEPTH_EXCEEDED'), `wrong error detail: ${detail}`);
  assertDepthAllowed({});
  assertDepthAllowed({ DWF_DEPTH: '1' });
  assert.equal(childEnvWithNextDepth({ DWF_DEPTH: '1' }).DWF_DEPTH, '2');

  const res = spawnSync(process.execPath, [LITE_CLI, '--help'], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, DWF_DEPTH: '2' },
  });
  assert.equal(res.error, undefined, `depth CLI spawn error: ${res.error?.message}`);
  assert.notEqual(res.status, 0, 'dwf_lite with DWF_DEPTH=2 must exit non-zero');
  assert.ok(`${res.stderr}\n${res.stdout}`.includes('DWF_RECURSION_DEPTH_EXCEEDED'),
    `CLI output missing recursion code: ${res.stderr}`);
}

async function gate7() {
  const present = fs.readdirSync(SELF_DIR).filter((f) => f.startsWith('dwf_') && f.endsWith('.mjs')).sort();
  for (const req of REQUIRED_SCRIPTS) {
    assert.ok(present.includes(req), `missing required script: ${req}`);
  }
  const counts = [];
  for (const file of present) {
    const n = countLines(path.join(SELF_DIR, file));
    assert.ok(n <= MAX_LINES, `${file} has ${n} lines (> ${MAX_LINES})`);
    counts.push(`${file}=${n}`);
  }
  return counts.join(' ');
}

async function gate8(tmp) {
  // A script that calls report(...) and returns a value must surface that value
  // in the CLI summary's `report` field (not null).
  const cwd = path.join(tmp, 'gate8');
  fs.mkdirSync(cwd, { recursive: true });
  const scriptFile = path.join(tmp, 'gate8.dwf.ts');
  const script = [
    'report({ note: "intermediate" });',
    'const res = await world.run("node", ["-e", "process.stdout.write(\'rep\')"]);',
    'return { out: res.stdout };',
  ].join('\n');
  fs.writeFileSync(scriptFile, `${script}\n`);
  const res = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd,
    '--journal', path.join(tmp, 'gate8.jsonl'),
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(res.error, undefined, `CLI spawn error: ${res.error?.message}`);
  assert.equal(res.status, 0, `CLI exit ${res.status}: ${res.stderr}`);
  const summary = parseSummaryLine(res.stdout);
  assert.equal(summary.ok, true);
  assert.notEqual(summary.report, null, 'summary.report must be non-null when the script returns a value');
  assert.deepEqual(summary.report, { out: 'rep' }, `summary.report=${JSON.stringify(summary.report)}`);
}

async function gate9(tmp) {
  // buildBackendArgs must hand every controller a written prompt file and an out file.
  const dir = path.join(tmp, 'gate9');
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, 'prompt.txt');
  const outFile = path.join(dir, 'out.txt');
  fs.writeFileSync(promptFile, 'prompt-body', 'utf8');
  for (const backend of ['deveco', 'workbuddy', 'auto', 'hmcode']) {
    const args = buildBackendArgs({
      backend, tier: 'light', mode: 'readonly', cwd: dir, timeoutSec: 30,
      promptFile, sessionId: 'sess-1', outFile,
    });
    assert.ok(Array.isArray(args), `${backend}: buildBackendArgs must return argv, got ${args}`);
    const p = args.indexOf('--prompt-file');
    assert.ok(p >= 0, `${backend}: missing --prompt-file in ${JSON.stringify(args)}`);
    assert.equal(args[p + 1], promptFile, `${backend}: --prompt-file must name ${promptFile}`);
    assert.equal(fs.readFileSync(args[p + 1], 'utf8'), 'prompt-body', `${backend}: named prompt file was not written`);
    const o = args.indexOf('--out');
    assert.ok(o >= 0, `${backend}: missing --out in ${JSON.stringify(args)}`);
    assert.equal(args[o + 1], outFile, `${backend}: --out must name ${outFile}`);
    const sessionFlag = backend === 'deveco' || backend === 'workbuddy' ? '--resume' : '--session';
    assert.ok(args.includes(sessionFlag), `${backend}: expected ${sessionFlag} with a sessionId`);
  }
}

async function gate10(tmp) {
  // --retry-failed: the pure compactor drops settled failures but keeps settled ok nodes.
  const okNode = { type: 'node', record: { runId: 'r1', siteId: 'world-read#1', ordinal: 1, kind: 'world-run', inputHash: 'h1', input: {}, status: 'completed', result: { exitCode: 0 } } };
  const badNode = { type: 'node', record: { runId: 'r1', siteId: 'world-read#1', ordinal: 2, kind: 'world-run', inputHash: 'h2', input: {}, status: 'failed' } };
  const okRun = { type: 'run-status', runId: 'r1', status: 'completed', settlement: {} };
  const badRun = { type: 'run-status', runId: 'r1', status: 'errored', settlement: {} };
  const text = [okRun, okNode, badNode, badRun].map((e) => JSON.stringify(e)).join('\n') + '\n';
  const out = compactJournalForRetry(text);
  assert.ok(out.endsWith('\n'), 'compacted journal must end with a newline');
  const kept = out.split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l));
  assert.equal(kept.length, 2, `expected 2 kept entries, got ${kept.length}: ${out}`);
  assert.ok(kept.some((e) => e.type === 'node' && e.record.status === 'completed'), 'ok node must be kept');
  assert.ok(!kept.some((e) => e.type === 'node' && e.record.status === 'failed'), 'failed node must be dropped');
  assert.ok(!kept.some((e) => e.type === 'run-status' && e.status === 'errored'), 'errored run-status must be dropped');

  // CLI: an ok leg with a side effect stays cached across --resume --retry-failed.
  const cwd = path.join(tmp, 'gate10');
  fs.mkdirSync(cwd, { recursive: true });
  const marker = path.join(tmp, 'gate10-marker.txt');
  const journalPath = path.join(tmp, 'gate10.jsonl');
  const scriptFile = path.join(tmp, 'gate10.dwf.ts');
  const code = 'require("fs").appendFileSync(process.argv[1], "x")';
  const script = [
    `const marker = ${JSON.stringify(marker)};`,
    `const res = await world.run("node", ["-e", ${JSON.stringify(code)}, marker]);`,
    'return { exitCode: res.exitCode };',
  ].join('\n');
  fs.writeFileSync(scriptFile, `${script}\n`);

  const first = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd, '--journal', journalPath,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(first.status, 0, `first CLI exit ${first.status}: ${first.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x');

  // Inject a settled failed node so --retry-failed has something to drop.
  const lines = fs.readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.length > 0);
  const okEntry = lines.map((l) => JSON.parse(l)).find((e) => e.type === 'node' && e.record.status === 'completed');
  assert.ok(okEntry, 'first run must journal a completed node');
  const failedEntry = { type: 'node', record: { ...okEntry.record, ordinal: okEntry.record.ordinal + 100, status: 'failed' } };
  lines.push(JSON.stringify(failedEntry));
  fs.writeFileSync(journalPath, `${lines.join('\n')}\n`);

  const second = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd, '--resume', journalPath, '--retry-failed',
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(second.status, 0, `resume CLI exit ${second.status}: ${second.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x',
    'ok leg must stay cached under --retry-failed (marker must stay "x")');
  const after = fs.readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l));
  assert.ok(!after.some((e) => e.type === 'node' && e.record.status === 'failed'),
    'failed node record must be compacted out of the journal');
  const summary = parseSummaryLine(second.stdout);
  assert.equal(summary.ok, true);

  // --retry-failed without --resume is a usage error.
  const bare = spawnSync(process.execPath, [
    LITE_CLI, 'run', scriptFile, '--backend', 'mock', '--cwd', cwd, '--retry-failed',
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(bare.status, 2, `--retry-failed without --resume must exit 2, got ${bare.status}`);
}

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-selftest-'));
  const gates = [
    ['gate1', () => gate1(tmp)],
    ['gate2', () => gate2(tmp)],
    ['gate3', () => gate3(tmp)],
    ['gate4', () => gate4(tmp)],
    ['gate5', () => gate5(tmp)],
    ['gate6', () => gate6()],
    ['gate7', () => gate7()],
    ['gate8', () => gate8(tmp)],
    ['gate9', () => gate9(tmp)],
    ['gate10', () => gate10(tmp)],
  ];
  let failed = 0;
  try {
    for (const [name, fn] of gates) {
      try {
        const detail = await fn();
        process.stdout.write(`PASS ${name}${detail ? ` ${detail}` : ''}\n`);
      } catch (err) {
        failed += 1;
        const msg = err && err.message ? err.message : String(err);
        process.stdout.write(`FAIL ${name} ${msg}\n`);
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  process.stdout.write(`FAIL selftest ${err && err.message ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
