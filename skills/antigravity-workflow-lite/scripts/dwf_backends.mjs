// Backend turn runner for the lite workflow skill.
// Depends only on Node built-ins and ./dwf_guard.mjs (depth env helper).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnvWithNextDepth } from './dwf_guard.mjs';

export const CONTROLLERS = {
  deveco: path.join(os.homedir(), '.agents', 'skills', 'antigravity-command-deveco', 'scripts', 'deveco_ctl.mjs'),
  workbuddy: path.join(os.homedir(), '.agents', 'skills', 'antigravity-command-workbuddy', 'scripts', 'workbuddy_ctl.mjs'),
  auto: path.join(os.homedir(), '.agents', 'skills', 'antigravity-remote-dispatch', 'scripts', 'dispatch_ctl.mjs'),
  hmcode: path.join(os.homedir(), '.agents', 'skills', 'antigravity-remote-dispatch', 'scripts', 'dispatch_ctl.mjs'),
};

// ---------------------------------------------------------------------------
// Mock backend state (module-level, deterministic)
// ---------------------------------------------------------------------------
const mockCalls = [];
const mockSessionTurns = new Map();
let mockSessionSeq = 0;

export function getMockCalls() {
  return mockCalls;
}

export function resetMockState() {
  mockCalls.length = 0;
  mockSessionTurns.clear();
  mockSessionSeq = 0;
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

// Extract a balanced JSON object/array starting at `start` (text[start] is { or [).
// Handles strings and escapes. Returns substring or null when unbalanced.
function extractBalancedJson(text, start) {
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  const stack = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const top = stack.pop();
      if ((ch === '}' && top !== '{') || (ch === ']' && top !== '[')) return null;
      if (stack.length === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function findJsonStart(text) {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{' || ch === '[') return i;
  }
  return -1;
}

// Find the last 'MOCK_JSON:' marker, extract balanced JSON; else 'MOCK_TEXT:'.
function extractMockReply(prompt, turn) {
  const jsonMarker = 'MOCK_JSON:';
  const jsonAt = prompt.lastIndexOf(jsonMarker);
  if (jsonAt >= 0) {
    const after = prompt.slice(jsonAt + jsonMarker.length);
    const start = findJsonStart(after);
    if (start >= 0) {
      const segment = extractBalancedJson(after, start);
      if (segment != null) {
        try {
          return JSON.stringify(JSON.parse(segment));
        } catch {
          // fall through to MOCK_TEXT / default
        }
      }
    }
  }
  const textMarker = 'MOCK_TEXT:';
  const textAt = prompt.indexOf(textMarker);
  if (textAt >= 0) {
    const rest = prompt.slice(textAt + textMarker.length);
    const nl = rest.search(/[\r\n]/);
    return (nl < 0 ? rest : rest.slice(0, nl)).trim();
  }
  return `mock reply turn ${turn}`;
}

function runMockTurn({ prompt, sessionId }) {
  const resumed = Boolean(sessionId);
  const sid = resumed ? String(sessionId) : `mock-sess-${(mockSessionSeq += 1)}`;
  const turn = (mockSessionTurns.get(sid) || 0) + 1;
  mockSessionTurns.set(sid, turn);
  mockCalls.push({ backend: 'mock', prompt, sessionId: sid, resumed, turn });
  const text = extractMockReply(String(prompt ?? ''), turn);
  return {
    ok: true,
    text,
    sessionId: sid,
    backend: 'mock',
    model: 'mock/deterministic',
    error: null,
  };
}

// ---------------------------------------------------------------------------
// Controller invocation
// ---------------------------------------------------------------------------
export function buildBackendArgs({ backend, tier, mode, cwd, timeoutSec, promptFile, sessionId, outFile }) {
  const promptArgs = ['--prompt-file', promptFile];
  const resumeArgs = sessionId ? ['--resume', String(sessionId)] : [];
  const sessionArgs = sessionId ? ['--session', String(sessionId)] : [];
  const common = ['--tier', tier, '--mode', mode, '--cwd', cwd, '--timeout', String(timeoutSec)];
  switch (backend) {
    case 'deveco':
      return [CONTROLLERS.deveco, 'run', '--mode', mode, '--cwd', cwd, '--timeout', String(timeoutSec), ...promptArgs, '--out', outFile, ...resumeArgs];
    case 'workbuddy':
      return [CONTROLLERS.workbuddy, 'run', ...common, ...promptArgs, '--out', outFile, ...resumeArgs];
    case 'auto':
      return [CONTROLLERS.auto, 'run', ...common, '--no-glm-orchestrator', '--out', outFile, ...promptArgs, ...sessionArgs];
    case 'hmcode':
      return [CONTROLLERS.hmcode, 'run', ...common, '--out', outFile, '--backend', 'hmcode', ...promptArgs, ...sessionArgs];
    default:
      return null;
  }
}

// DevEco spawns are serialized with a minimum gap so a Promise.all of parallel
// DevEco agents does not launch them in the same millisecond.
const DEVECO_STAGGER_MS = 2500;
let devecoLaunchChain = Promise.resolve();
let devecoLastSpawnAt = 0;

function reserveDevecoSlot() {
  const slot = devecoLaunchChain.then(async () => {
    const waitMs = devecoLastSpawnAt + DEVECO_STAGGER_MS - Date.now();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    devecoLastSpawnAt = Date.now();
  });
  devecoLaunchChain = slot.catch(() => {});
  return slot;
}

const TRANSIENT_ERROR_RE = /EPIPE|broken pipe|rate.?exceeded|empty.?stdout/i;

function parseControllerStdout(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { value: null, error: 'empty stdout' };
  try {
    return { value: JSON.parse(trimmed), error: null };
  } catch (first) {
    const a = trimmed.indexOf('{');
    const b = trimmed.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return { value: JSON.parse(trimmed.slice(a, b + 1)), error: null };
      } catch (second) {
        return { value: null, error: second.message };
      }
    }
    return { value: null, error: first.message };
  }
}

function runControllerAttempt({ backend, args, workDir, env, signal, timeoutSec, outFile, startedAt }) {
  return new Promise((resolve) => {
      let settled = false;
      let child = null;
      let timer = null;
      let stdout = '';
      let stderr = '';
      let onAbort = null;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve({ ...payload, backend, durationMs: Date.now() - startedAt });
      };

      const killChild = () => {
        if (!child || child.killed) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const hard = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 2000);
        if (typeof hard.unref === 'function') hard.unref();
      };

      const failAborted = () =>
        finish({
          ok: false,
          text: '',
          sessionId: null,
          model: null,
          error: 'ABORTED',
          reason: 'ABORTED',
          raw: null,
        });

      if (signal) {
        if (signal.aborted) {
          failAborted();
          return;
        }
        onAbort = () => {
          killChild();
          failAborted();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        child = spawn(process.execPath, args, {
          cwd: workDir,
          env: childEnvWithNextDepth(env),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          text: '',
          sessionId: null,
          model: null,
          error: err && err.message ? err.message : String(err),
          reason: 'SPAWN_ERROR',
          raw: null,
        });
        return;
      }

      if (child.stdout) child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      if (child.stderr) child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

      timer = setTimeout(() => {
        killChild();
        finish({
          ok: false,
          text: '',
          sessionId: null,
          model: null,
          error: 'TIMEOUT',
          reason: 'TIMEOUT',
          raw: null,
        });
      }, Math.max(0, Number(timeoutSec) || 0) * 1000);

      child.on('error', (err) => {
        finish({
          ok: false,
          text: '',
          sessionId: null,
          model: null,
          error: err && err.message ? err.message : String(err),
          reason: 'SPAWN_ERROR',
          raw: null,
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        let outText = '';
        if (outFile) {
          try {
            outText = fs.readFileSync(outFile, 'utf8');
          } catch {
            outText = '';
          }
        }
        const { value: parsed, error: parseError } = parseControllerStdout(stdout);
        const outPreferred = outText.length > 0 ? outText : null;
        const text =
          outPreferred ??
          parsed?.result ??
          parsed?.replyPreview ??
          parsed?.preview ??
          parsed?.payload?.replyPreview ??
          parsed?.payload?.result ??
          outText ??
          '';
        const sid = parsed?.sessionId ?? null;
        const model = parsed?.model ?? null;
        const ok = Boolean(parsed?.ok) && code === 0;
        let error = null;
        let reason;
        if (parsed) {
          error = parsed.error ?? parsed.reason ?? null;
          reason = parsed.reason ?? parsed.routingReason ?? undefined;
        } else {
          reason = 'PARSE_ERROR';
          error = `PARSE_ERROR: ${parseError || 'unparseable stdout'}${stderr ? `; stderr: ${stderr.slice(0, 300)}` : ''}`;
        }
        const usage = parsed?.usage ?? parsed?.payload?.usage ?? parsed?.rawPayload?.usage ?? parsed?.watchResult?.usage;
        const result = { ok, text, sessionId: sid, model, error };
        if (reason !== undefined && reason !== null) result.reason = reason;
        if (usage !== undefined && usage !== null) result.usage = usage;
        result.raw = parsed ?? null;
        finish(result);
      });
  });
}

export async function runBackendTurn({
  backend,
  tier = 'light',
  mode = 'readonly',
  cwd,
  timeoutSec = 900,
  prompt,
  sessionId = null,
  env = process.env,
  signal = null,
} = {}) {
  if (backend === 'mock') return runMockTurn({ prompt, sessionId });
  if (!CONTROLLERS[backend]) {
    return {
      ok: false,
      text: '',
      sessionId: null,
      backend,
      model: null,
      error: `Unknown backend: ${backend}`,
      reason: 'UNKNOWN_BACKEND',
    };
  }

  const startedAt = Date.now();
  const workDir = cwd || process.cwd();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-backend-'));
  const promptFile = path.join(tempDir, 'prompt.txt');
  const outFile = path.join(tempDir, 'out.txt');
  fs.writeFileSync(promptFile, String(prompt ?? ''), 'utf8');

  const args = buildBackendArgs({
    backend,
    tier,
    mode,
    cwd: workDir,
    timeoutSec,
    promptFile,
    sessionId,
    outFile,
  });

  try {
    const maxAttempts = backend === 'deveco' ? 2 : 1;
    let result;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (backend === 'deveco' && !(signal && signal.aborted)) await reserveDevecoSlot();
      fs.writeFileSync(outFile, '', 'utf8');
      result = await runControllerAttempt({ backend, args, workDir, env, signal, timeoutSec, outFile, startedAt });
      const transient =
        !result.ok &&
        result.reason !== 'ABORTED' &&
        result.reason !== 'TIMEOUT' &&
        TRANSIENT_ERROR_RE.test(String(result.error ?? ''));
      if (!transient || attempt === maxAttempts) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    return result;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

// ---------------------------------------------------------------------------
// Extraction for typed DWF asks
// ---------------------------------------------------------------------------
function schemaMatches(value, schema) {
  if (schema === null || schema === undefined || typeof schema !== 'object') return true;
  const t = schema.type;
  if (t === undefined) return true;
  const types = Array.isArray(t) ? t : [t];
  return types.some((kind) => {
    if (kind === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    if (kind === 'array') return Array.isArray(value);
    if (kind === 'string') return typeof value === 'string';
    if (kind === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (kind === 'integer') return Number.isInteger(value);
    if (kind === 'boolean') return typeof value === 'boolean';
    if (kind === 'null') return value === null;
    return true;
  });
}

function tryParseJson(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

export function extractJsonForSchema(rawText, schema) {
  const raw = String(rawText ?? '');
  const trimmed = raw.trim();
  try {
    if (schema == null || typeof schema === 'string') return trimmed;
    if (typeof schema === 'object' && schema.type === 'string') {
      const direct = tryParseJson(trimmed);
      if (direct.ok && typeof direct.value === 'string') return direct.value;
      const stringFenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
      let stringMatch;
      while ((stringMatch = stringFenceRe.exec(raw)) !== null) {
        const inner = stringMatch[1].trim();
        if (!inner) continue;
        const fenced = tryParseJson(inner);
        if (fenced.ok && typeof fenced.value === 'string') return fenced.value;
      }
      return trimmed;
    }
    const candidates = [];
    const add = (text) => {
      const parsed = tryParseJson(text);
      if (parsed.ok) candidates.push(parsed.value);
      return parsed.ok;
    };
    if (add(trimmed) && schemaMatches(candidates[candidates.length - 1], schema)) {
      return candidates[candidates.length - 1];
    }
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let match;
    while ((match = fenceRe.exec(raw)) !== null) {
      const inner = match[1].trim();
      if (!inner) continue;
      if (add(inner)) {
        const value = candidates[candidates.length - 1];
        if (schemaMatches(value, schema)) return value;
      }
    }
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== '{' && ch !== '[') continue;
      const segment = extractBalancedJson(raw, i);
      if (segment == null) continue;
      if (add(segment)) {
        const value = candidates[candidates.length - 1];
        if (schemaMatches(value, schema)) return value;
      }
    }
    if (candidates.length > 0) return candidates[0];
  } catch {
    // never throw
  }
  return trimmed;
}
