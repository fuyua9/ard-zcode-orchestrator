import { pathToFileURL } from "node:url";
import os from "node:os";
// World-read primitives (run/glob/read/grep/git-*) and artifact publishing for dwf_driver.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const {
  WorkflowError, WORLD_READ_CAPS, ARTIFACT_CAPS, ARTIFACT_ID_PATTERN,
} = await import(pathToFileURL(path.join(process.env.ZCODE_DWF_ROOT || path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages'), 'dynamic-workflow', 'dist', 'index.js')).href);

const MAX_STREAM_BYTES = WORLD_READ_CAPS.runStdoutMaxBytes;
const DEFAULT_RUN_TIMEOUT_MS = WORLD_READ_CAPS.runDefaultTimeoutMs;
const GLOB_CAP = WORLD_READ_CAPS.globMaxFiles;
const GREP_CAP = WORLD_READ_CAPS.grepMaxMatches;
const GREP_MAX_BYTES = WORLD_READ_CAPS.grepMaxSerializedBytes;
const DIFF_MAX_BYTES = WORLD_READ_CAPS.gitDiffMaxBytes;
const READ_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_LOG_COUNT = WORLD_READ_CAPS.gitLogDefaultCount;
const LOG_MAX_COUNT = WORLD_READ_CAPS.gitLogMaxCount;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const EXTENSION_CONTENT_TYPES = {
  csv: 'text/csv', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', gif: 'image/gif',
  htm: 'text/html', html: 'text/html', jpeg: 'image/jpeg', jpg: 'image/jpeg', json: 'application/json',
  markdown: 'text/markdown', md: 'text/markdown', pdf: 'application/pdf', png: 'image/png',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', svg: 'image/svg+xml',
  txt: 'text/plain', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const CONTENT_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
const GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;

const driverError = (message, cause) => new WorkflowError('DriverError', message, cause === undefined ? undefined : { cause });
const capError = (message) => new WorkflowError('WorldReadCapExceeded', message);
const tooLargeError = (message) => new WorkflowError('ArtifactTooLarge', message);
const outsideError = (message) => new WorkflowError('ArtifactPathOutsideWorkspace', message);
const missingError = (message, cause) => new WorkflowError('ArtifactSourceMissing', message, cause === undefined ? undefined : { cause });
const errorText = (err) => (err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err));
const truncate = (text, max) => {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max})`;
};
const toPosix = (p) => String(p).split(path.sep).join('/');
const isInside = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const ensureInside = (root, rootReal, abs) => {
  if (!isInside(root, abs)) return false;
  try { return isInside(rootReal, fs.realpathSync(abs)); } catch { return true; }
};

function makeStreamSink(mode, tailBytes, maxBytes, onExceed) {
  if (mode === 'discard') return { push() { return true; }, text() { return ''; } };
  const chunks = [];
  let kept = 0;
  let total = 0;
  return {
    push(buf) {
      total += buf.length;
      if (mode === 'full') {
        if (total > maxBytes) { onExceed(); return false; }
        chunks.push(buf); kept += buf.length; return true;
      }
      if (tailBytes <= 0) return true;
      chunks.push(buf); kept += buf.length;
      while (chunks.length > 0 && kept - chunks[0].length >= tailBytes) { kept -= chunks[0].length; chunks.shift(); }
      if (kept > tailBytes && chunks.length > 0) { chunks[0] = chunks[0].subarray(kept - tailBytes); kept = tailBytes; }
      if (chunks.length > 64) { const merged = Buffer.concat(chunks, kept); chunks.length = 0; chunks.push(merged); kept = merged.length; }
      return true;
    },
    text() { return kept === 0 ? '' : Buffer.concat(chunks, kept).toString('utf8'); },
  };
}

function runProcess(cmd, argv, { cwd, timeoutMs = DEFAULT_RUN_TIMEOUT_MS, output = 'full', tailBytes = 0, maxBytes = MAX_STREAM_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let child = null;
    const killChild = () => {
      if (!child) return;
      try { child.kill('SIGTERM'); } catch {}
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
      if (typeof hard.unref === 'function') hard.unref();
    };
    const finish = (fn, value) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(value); };
    const rejectWith = (err) => { killChild(); finish(reject, err); };
    try { child = spawn(cmd, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { reject(new Error(`${cmd}: failed to spawn: ${errorText(err)}`)); return; }
    const onExceed = (name) => {
      const err = new Error(`${name} exceeded ${maxBytes} bytes cap`);
      err.code = 'DWF_OUTPUT_CAP'; err.stream = name; err.maxBytes = maxBytes; rejectWith(err);
    };
    const outSink = makeStreamSink(output, tailBytes, maxBytes, () => onExceed('stdout'));
    const errSink = makeStreamSink(output, tailBytes, maxBytes, () => onExceed('stderr'));
    const wire = (stream, sink) => {
      if (!stream) return;
      stream.on('data', (chunk) => { if (!settled) sink.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      stream.on('error', () => {});
    };
    wire(child.stdout, outSink);
    wire(child.stderr, errSink);
    timer = setTimeout(() => { const err = new Error(`${cmd}: timed out after ${timeoutMs}ms`); err.code = 'DWF_TIMEOUT'; rejectWith(err); }, timeoutMs);
    child.on('error', (err) => finish(reject, new Error(`${cmd}: spawn error: ${errorText(err)}`)));
    child.on('close', (code, signal) => {
      if (settled) return;
      finish(resolve, { exitCode: code === null ? (signal ? 128 : -1) : code, stdout: outSink.text(), stderr: errSink.text() });
    });
  });
}

async function worldRun(cwd, args) {
  const [cmd, rawArgv = [], opts = {}] = args;
  if (typeof cmd !== 'string' || cmd.length === 0) throw driverError('world.run: command must be a non-empty string');
  if (!Array.isArray(rawArgv)) throw driverError('world.run: args must be an array');
  const argv = rawArgv.map((a) => {
    if (typeof a === 'string') return a;
    if (typeof a === 'number' || typeof a === 'boolean') return String(a);
    throw driverError('world.run: every argument must be a string');
  });
  if (opts !== null && opts !== undefined && (typeof opts !== 'object' || Array.isArray(opts))) throw driverError('world.run: opts must be an object');
  const o = opts ?? {};
  const timeoutMs = o.timeoutMs === undefined ? DEFAULT_RUN_TIMEOUT_MS : Number(o.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw driverError('world.run: timeoutMs must be a positive number');
  const output = o.output === undefined ? 'full' : o.output;
  let mode = 'full';
  let tailBytes = 0;
  if (output === 'full' || output === 'discard') mode = output;
  else if (output && typeof output === 'object' && output.tail !== undefined) {
    const n = Number(output.tail);
    if (!Number.isInteger(n) || n < 0 || n > MAX_STREAM_BYTES) throw driverError(`world.run: output.tail must be an integer between 0 and ${MAX_STREAM_BYTES}`);
    mode = 'tail'; tailBytes = n;
  } else throw driverError('world.run: opts.output must be "full", "discard" or { tail: n }');
  try {
    return await runProcess(cmd, argv, { cwd, timeoutMs, output: mode, tailBytes, maxBytes: MAX_STREAM_BYTES });
  } catch (err) {
    if (err && err.code === 'DWF_TIMEOUT') {
      throw driverError(`world.run '${cmd}' timed out after ${timeoutMs}ms. Raise opts.timeoutMs or narrow the work.`);
    }
    if (err && err.code === 'DWF_OUTPUT_CAP') {
      const cap = err.maxBytes ?? MAX_STREAM_BYTES;
      const stream = err.stream ?? 'output';
      throw capError(`world.run '${cmd}': ${stream} is over the ${cap}-byte cap. Pass opts.output: { tail: n } to keep the last n bytes, or "discard" if only the exit code matters.`);
    }
    throw driverError(`world.run '${cmd}' did not run to completion: ${errorText(err)}`, err);
  }
}

async function worldGlob(ctx, args) {
  const [pattern] = args;
  if (typeof pattern !== 'string' || pattern.length === 0) throw driverError('files.glob: pattern must be a non-empty string');
  if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw driverError(`files.glob: pattern must stay inside the workspace: ${pattern}`);
  let raw;
  try { raw = fs.globSync(pattern, { cwd: ctx.cwd }); } catch (err) { throw driverError(`files.glob: ${errorText(err)}`); }
  const files = [];
  for (const entry of raw ?? []) {
    const rel = toPosix(String(entry));
    const abs = path.resolve(ctx.cwd, rel);
    if (!ensureInside(ctx.cwd, ctx.rootReal, abs)) continue;
    try { if (fs.statSync(abs).isFile()) files.push(rel); } catch {}
  }
  files.sort();
  if (files.length > GLOB_CAP) throw capError(`files.glob: over ${GLOB_CAP} files match (the cap). Narrow the pattern.`);
  return files;
}

async function worldReadFile(ctx, args) {
  const [relPath] = args;
  if (typeof relPath !== 'string' || relPath.length === 0) throw driverError('files.read: path must be a non-empty string');
  if (path.isAbsolute(relPath)) throw driverError(`files.read: path must be workspace-relative: ${relPath}`);
  const abs = path.resolve(ctx.cwd, relPath);
  if (!ensureInside(ctx.cwd, ctx.rootReal, abs)) throw driverError(`files.read: path escapes workspace: ${relPath}`);
  let st;
  try { st = fs.statSync(abs); } catch (err) { throw driverError(`files.read: cannot stat ${relPath}: ${errorText(err)}`); }
  if (!st.isFile()) throw driverError(`files.read: not a file: ${relPath}`);
  if (st.size > READ_MAX_BYTES) throw capError(`files.read: file exceeds ${READ_MAX_BYTES} byte cap: ${relPath}`);
  return fs.readFileSync(abs, 'utf8');
}

function walkFiles(cwd) {
  const out = [];
  const stack = ['.'];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir === '.' ? cwd : path.resolve(cwd, relDir);
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const rel = relDir === '.' ? ent.name : `${relDir}/${ent.name}`;
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) stack.push(rel); }
      else if (ent.isFile()) out.push(rel);
    }
  }
  out.sort();
  return out;
}

async function worldGrep(ctx, args) {
  const [pattern, glob] = args;
  if (typeof pattern !== 'string') throw driverError('files.grep: pattern must be a string');
  let rx;
  try { rx = new RegExp(pattern); } catch (err) { throw driverError(`files.grep: invalid pattern: ${errorText(err)}`); }
  let candidates;
  if (glob !== undefined && glob !== null) {
    if (typeof glob !== 'string' || glob.length === 0) throw driverError('files.grep: glob must be a non-empty string');
    if (path.isAbsolute(glob) || glob.split(/[\\/]/).includes('..')) throw driverError(`files.grep: glob must stay inside the workspace: ${glob}`);
    let raw;
    try { raw = fs.globSync(glob, { cwd: ctx.cwd }); } catch (err) { throw driverError(`files.grep: bad glob: ${errorText(err)}`); }
    candidates = [];
    for (const entry of raw ?? []) {
      const rel = toPosix(String(entry));
      if (rel.split('/').some((seg) => SKIP_DIRS.has(seg))) continue;
      const abs = path.resolve(ctx.cwd, rel);
      if (!ensureInside(ctx.cwd, ctx.rootReal, abs)) continue;
      try { if (fs.statSync(abs).isFile()) candidates.push(rel); } catch {}
    }
    candidates.sort();
  } else {
    candidates = walkFiles(ctx.cwd);
  }
  const out = [];
  let approx = 2;
  for (const rel of candidates) {
    const abs = path.resolve(ctx.cwd, rel);
    let text;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > READ_MAX_BYTES) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch { continue; }
    if (text.includes('\u0000')) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!rx.test(line)) continue;
      const entry = { path: rel, line: i + 1, text: line };
      out.push(entry);
      approx += Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
      if (out.length > GREP_CAP) throw capError(`files.grep: over ${GREP_CAP} matches (the cap). Narrow the pattern or add a glob.`);
      if (approx > GREP_MAX_BYTES) throw capError(`files.grep: result exceeds the ${GREP_MAX_BYTES}-byte cap. Narrow the pattern or add a glob.`);
    }
  }
  return out;
}

async function runGit(cwd, argv, capBytes = MAX_STREAM_BYTES, op = 'git') {
  let res;
  try { res = await runProcess('git', argv, { cwd, timeoutMs: DEFAULT_RUN_TIMEOUT_MS, output: 'full', maxBytes: capBytes }); } catch (err) {
    if (err && err.code === 'DWF_OUTPUT_CAP') {
      const cap = err.maxBytes ?? capBytes;
      const hint = op === 'git.diff' ? '; pass a path to narrow the diff' : '';
      throw capError(`${op}: output exceeds the ${cap}-byte cap${hint}`);
    }
    if (err && err.code === 'DWF_TIMEOUT') throw driverError(`${op} timed out after ${DEFAULT_RUN_TIMEOUT_MS}ms.`);
    throw driverError(`${op} failed: ${errorText(err)}`, err);
  }
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw driverError(`git ${argv.join(' ')} failed (exit ${res.exitCode}): ${truncate(detail, 1000)}`);
  }
  return res.stdout;
}

function validateGitRef(op, value) {
  if (value.length === 0) throw driverError(`world-read ${op}: base must not be empty. Pass a ref such as "main" or omit it.`);
  if (value.startsWith('-')) throw driverError(`world-read ${op}: base '${value}' starts with '-', which git would read as an option, not a ref. Pass a plain ref.`);
  if (value.includes('..')) throw driverError(`world-read ${op}: base '${value}' is a '..' range; only a single ref is accepted. Pass one ref.`);
  if (!GIT_REF_PATTERN.test(value)) throw driverError(`world-read ${op}: base '${value}' is not a valid ref.`);
  return value;
}
function looksAbsolute(value) {
  return value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:[\\/]?/.test(value);
}
function validateGitPath(op, value) {
  if (value.length === 0) throw driverError(`world-read ${op}: path must not be empty. Pass a workspace-relative path or omit it.`);
  if (value.startsWith('-')) throw driverError(`world-read ${op}: path '${value}' starts with '-', which git could read as an option. Pass a path that does not start with '-'.`);
  if (looksAbsolute(value)) throw driverError(`world-read ${op}: path '${value}' is absolute; only workspace-relative paths are accepted.`);
  const normalized = value.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) throw driverError(`world-read ${op}: path '${value}' contains a '..' segment and would leave the workspace.`);
  return normalized;
}
async function gitWorkspacePrefix(ctx, op) {
  const out = await runGit(ctx.cwd, ['rev-parse', '--show-prefix'], MAX_STREAM_BYTES, op);
  return out.replace(/\r?\n$/, '');
}
function stripWorkspacePrefix(prefix, p) {
  if (prefix.length === 0) return p;
  if (p.startsWith(prefix)) return p.slice(prefix.length);
  throw driverError(`git reported path '${p}' outside the workspace prefix '${prefix}'.`);
}
const nulSegments = (text) => String(text).split('\u0000').filter((seg) => seg.length > 0);
const sortedUnique = (arr) => [...new Set(arr)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
function fieldTail(line, index) {
  let at = 0;
  for (let i = 0; i < index; i += 1) {
    const next = line.indexOf(' ', at);
    if (next === -1) return '';
    at = next + 1;
  }
  return line.slice(at);
}

async function gitStatus(ctx) {
  const prefix = await gitWorkspacePrefix(ctx, 'git-status');
  const out = await runGit(ctx.cwd, ['status', '--porcelain=v2', '-z', '--branch', '--', '.'], MAX_STREAM_BYTES, 'git-status');
  const staged = [];
  const unstaged = [];
  const untracked = [];
  let branch;
  const segments = nulSegments(out);
  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index];
    if (seg.startsWith('# branch.head ')) {
      const head = seg.slice('# branch.head '.length);
      if (head !== '(detached)') branch = head;
      continue;
    }
    if (seg.startsWith('#')) continue;
    const kind = seg[0];
    if (kind === '1' || kind === '2') {
      const xy = seg.split(' ')[1] ?? '..';
      const file = fieldTail(seg, kind === '1' ? 8 : 9);
      if (kind === '2') index += 1;
      if (file.length === 0) continue;
      const rel = stripWorkspacePrefix(prefix, file);
      if (xy[0] && xy[0] !== '.') staged.push(rel);
      if (xy[1] && xy[1] !== '.') unstaged.push(rel);
    } else if (kind === 'u') {
      const file = fieldTail(seg, 10);
      if (file.length > 0) unstaged.push(stripWorkspacePrefix(prefix, file));
    } else if (kind === '?') {
      const file = fieldTail(seg, 1);
      if (file.length > 0) untracked.push(stripWorkspacePrefix(prefix, file));
    }
  }
  const clean = staged.length === 0 && unstaged.length === 0 && untracked.length === 0;
  return {
    ...(branch === undefined ? {} : { branch }), clean,
    staged: sortedUnique(staged), unstaged: sortedUnique(unstaged), untracked: sortedUnique(untracked),
  };
}

async function gitChangedFiles(ctx, args) {
  const [baseArg] = args;
  const base = baseArg === undefined || baseArg === null || baseArg === '' ? null : String(baseArg);
  const op = 'git-changed-files';
  const ref = base === null ? 'HEAD' : validateGitRef(op, base);
  const prefix = await gitWorkspacePrefix(ctx, op);
  const paths = [];
  const diffOut = await runGit(ctx.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', ref, '--', '.'], MAX_STREAM_BYTES, op);
  paths.push(...nulSegments(diffOut).map((p) => stripWorkspacePrefix(prefix, p)));
  if (base === null) {
    const untrackedOut = await runGit(ctx.cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name', '--', '.'], MAX_STREAM_BYTES, op);
    paths.push(...nulSegments(untrackedOut).map((p) => stripWorkspacePrefix(prefix, p)));
  }
  return sortedUnique(paths);
}

async function gitDiff(ctx, args) {
  const [baseArg, pathArg] = args;
  const base = baseArg === undefined || baseArg === null || baseArg === '' ? 'HEAD' : String(baseArg);
  const ref = validateGitRef('git-diff', base);
  const pathspec = pathArg === undefined || pathArg === null || pathArg === ''
    ? '.'
    : validateGitPath('git-diff', String(pathArg));
  return runGit(ctx.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--relative', ref, '--', pathspec], DIFF_MAX_BYTES, 'git.diff');
}

async function gitLog(ctx, args) {
  const [rawCount] = args;
  let count = DEFAULT_LOG_COUNT;
  if (rawCount !== undefined && rawCount !== null && rawCount !== '') {
    count = Number(rawCount);
    if (!Number.isInteger(count) || count < 1) throw driverError(`world-read git.log: argument 'count' must be an integer >= 1, got ${String(rawCount)}.`);
    if (count > LOG_MAX_COUNT) throw driverError(`world-read git.log: argument 'count'=${count} is over the cap of ${LOG_MAX_COUNT}; pass at most ${LOG_MAX_COUNT}.`);
  }
  const out = await runGit(ctx.cwd, ['log', `-n${count}`, '--pretty=format:%H%x00%s%x00%an%x00%aI'], MAX_STREAM_BYTES, 'git-log');
  const entries = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\u0000');
    if (parts.length < 4) continue;
    entries.push({ hash: parts[0], subject: parts[1], author: parts[2], date: parts[3] });
  }
  return entries;
}

export async function executeWorldRead(ctx, op, args) {
  const argv = Array.isArray(args) ? args : [];
  switch (op) {
    case 'run': return worldRun(ctx.cwd, argv);
    case 'glob': return worldGlob(ctx, argv);
    case 'read': return worldReadFile(ctx, argv);
    case 'grep': return worldGrep(ctx, argv);
    case 'git-status': return gitStatus(ctx);
    case 'git-changed-files': return gitChangedFiles(ctx, argv);
    case 'git-diff': return gitDiff(ctx, argv);
    case 'git-log': return gitLog(ctx, argv);
    default: throw driverError(`executeWorldRead: unknown op "${String(op)}"`);
  }
}

function optionalArtifactText(op, name, value, max) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw driverError(`artifact.${op}: opts.${name} must be a string, got ${typeof value}.`);
  if (value.length > max) throw tooLargeError(`artifact.${op}: opts.${name} is ${value.length} characters, over the cap of ${max}. Shorten it.`);
  return value;
}
function optionalContentType(op, value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw driverError(`artifact.${op}: opts.contentType must be a string, got ${typeof value}.`);
  if (!CONTENT_TYPE_PATTERN.test(value)) throw driverError(`artifact.${op}: opts.contentType '${value}' is not a bare MIME type such as 'application/pdf'. Drop any parameters ('; charset=...').`);
  return value;
}
function fileExtension(filePath) {
  const name = path.basename(filePath);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]+$/.test(ext) ? ext : undefined;
}

export async function publishArtifact(ctx, request) {
  if (!request || typeof request !== 'object') throw driverError('artifact: request must be an object');
  const op = request.op;
  if (op !== 'file' && op !== 'markdown') throw driverError(`artifact: unsupported op "${String(op)}"`);
  if (typeof request.id !== 'string' || request.id.length === 0) throw driverError('artifact: id must be a non-empty string');
  if (request.id.length > ARTIFACT_CAPS.maxIdLength || !ARTIFACT_ID_PATTERN.test(request.id)) {
    throw driverError(`artifact.${op}: id '${request.id}' is not a valid artifact id. Use at most ${ARTIFACT_CAPS.maxIdLength} characters from [A-Za-z0-9_.-].`);
  }
  if (!Number.isInteger(request.version) || request.version < 1) throw driverError('artifact: version must be a positive integer');
  if (typeof request.runId !== 'string' || request.runId.length === 0) throw driverError('artifact: runId must be a non-empty string');
  const rawOpts = request.opts;
  if (rawOpts !== undefined && (typeof rawOpts !== 'object' || rawOpts === null || Array.isArray(rawOpts))) {
    throw driverError(`artifact.${op}: opts must be an options object, got ${rawOpts === null ? 'null' : Array.isArray(rawOpts) ? 'array' : typeof rawOpts}.`);
  }
  const bag = rawOpts ?? {};
  const title = optionalArtifactText(op, 'title', bag.title, ARTIFACT_CAPS.maxTitleLength);
  const description = optionalArtifactText(op, 'description', bag.description, ARTIFACT_CAPS.maxDescriptionLength);
  const overrideContentType = op === 'file' ? optionalContentType(op, bag.contentType) : undefined;

  let bytes;
  let contentType;
  let sourcePath;
  let destExt;
  if (op === 'markdown') {
    if (typeof request.content !== 'string') throw driverError(`artifact.markdown: content must be a string, got ${typeof request.content}.`);
    const buf = Buffer.from(request.content, 'utf8');
    if (buf.length > ARTIFACT_CAPS.maxMarkdownBytes) {
      throw tooLargeError(`artifact.markdown: content is ${buf.length} bytes, over the cap of ${ARTIFACT_CAPS.maxMarkdownBytes} bytes. Shorten it, or write the long content to a workspace file and publish it with artifact.file.`);
    }
    bytes = buf;
    contentType = 'text/markdown';
    destExt = '.md';
  } else {
    if (typeof request.path !== 'string' || request.path.length === 0) throw driverError('artifact.file: path must be a non-empty string.');
    const given = request.path;
    const resolved = path.resolve(ctx.cwd, given);
    if (!isInside(ctx.cwd, resolved)) throw outsideError(`artifact.file: path '${given}' resolves outside the workspace. Only files inside the workspace can be published.`);
    let real;
    try { real = fs.realpathSync(resolved); } catch (err) { throw missingError(`artifact.file: '${given}' does not exist or is not a regular file.`, err); }
    if (!isInside(ctx.rootReal, real)) {
      throw outsideError(`artifact.file: path '${given}' resolves outside the workspace (symlinks are judged by their real path). Only files inside the workspace can be published.`);
    }
    let st;
    try { st = fs.statSync(real); } catch (err) { throw missingError(`artifact.file: '${given}' does not exist or is not a regular file.`, err); }
    if (!st.isFile()) throw missingError(`artifact.file: '${given}' does not exist or is not a regular file.`);
    if (st.size > ARTIFACT_CAPS.maxFileBytes) {
      throw tooLargeError(`artifact.file: '${given}' is over the cap of ${ARTIFACT_CAPS.maxFileBytes} bytes. Publish a smaller artifact.`);
    }
    let buf;
    try { buf = fs.readFileSync(real); } catch (err) { throw driverError(`artifact.file: failed to read '${given}': ${errorText(err)}`, err); }
    if (buf.length > ARTIFACT_CAPS.maxFileBytes) {
      throw tooLargeError(`artifact.file: '${given}' is over the cap of ${ARTIFACT_CAPS.maxFileBytes} bytes. Publish a smaller artifact.`);
    }
    const ext = fileExtension(real);
    bytes = buf;
    contentType = overrideContentType ?? (ext === undefined ? undefined : EXTENSION_CONTENT_TYPES[ext]) ?? 'application/octet-stream';
    sourcePath = toPosix(path.relative(ctx.cwd, resolved));
    destExt = ext === undefined ? '' : `.${ext}`;
  }

  const runDir = ctx.journal && ctx.journal.filePath ? path.dirname(ctx.journal.filePath) : path.join(ctx.cwd, '.zcode', 'workflow-runs');
  const artifactDir = path.join(runDir, 'artifacts');
  const dest = path.join(artifactDir, `${request.id}-v${request.version}${destExt}`);
  try {
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(dest, bytes);
  } catch (err) {
    throw driverError(`artifact.${op}: writing "${request.id}" v${request.version} failed: ${errorText(err)}`, err);
  }
  return {
    id: request.id, kind: op, version: request.version,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    contentType, bytes: bytes.length,
    uri: `zcode-artifact://lite/${request.runId}/${request.id}/${request.version}`,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    publishedAt: Date.now(),
  };
}
