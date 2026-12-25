import { pathToFileURL } from "node:url";
import os from "node:os";
// Lite WorkflowDriver: actor sessions, typed/untyped asks (repair/nudge/cancel), progress emit.
import fs from 'node:fs';
import path from 'node:path';
const DWF_ROOT = process.env.ZCODE_DWF_ROOT || path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages');
const { WorkflowError } = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow', 'dist', 'index.js')).href);
import { ConcurrencyLimiter, DEFAULT_MAX_CONC } from './dwf_guard.mjs';
import { runBackendTurn, extractJsonForSchema } from './dwf_backends.mjs';
import { executeWorldRead, publishArtifact } from './dwf_world.mjs';

const MAX_REPAIR_ROUNDS = 3;
const MAX_NUDGE_ROUNDS = 3;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const refKey = (ref) => (ref && ref.siteId !== undefined ? `${ref.siteId}@${ref.ordinal}` : '?');
const errorText = (err) => (err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err));
const truncate = (text, max) => {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max})`;
};
const safeJson = (value, max = 400) => {
  let t;
  try { t = JSON.stringify(value); } catch { t = String(value); }
  return truncate(t === undefined ? String(value) : t, max);
};
function createPending() {
  let resolveFn;
  let settled = false;
  const promise = new Promise((resolve) => { resolveFn = resolve; });
  return { promise, resolve(value) { if (settled) return; settled = true; resolveFn(value); } };
}
function schemaText(schema) {
  try { return JSON.stringify(schema, null, 2) ?? String(schema); } catch { return String(schema); }
}
function buildBasePrompt(persona, message) {
  const parts = [];
  const system = persona && typeof persona.system === 'string' ? persona.system.trim() : '';
  if (system) parts.push(system);
  parts.push(String(message?.instructions ?? ''));
  if (message?.typed && message?.schema !== undefined) {
    parts.push('OUTPUT CONTRACT: Respond with ONLY a single JSON value (no markdown fences, no prose, no explanations) that conforms to this JSON Schema:\nJSON_SCHEMA: ' + schemaText(message.schema));
  }
  return parts.filter((s) => s.length > 0).join('\n\n');
}
function buildRepairPrompt(basePrompt, lastText, violations, schema) {
  return [basePrompt, 'Your previous response was rejected because it did not satisfy the required JSON schema.', 'PREVIOUS_RESPONSE:\n' + truncate(String(lastText ?? ''), 16000), 'VIOLATIONS:\n' + safeJson(violations ?? [], 8000), 'REQUIRED_JSON_SCHEMA:\n' + (schema === undefined ? '{}' : schemaText(schema)), 'Return ONLY the corrected raw JSON value (no markdown fences, no prose).'].join('\n\n');
}
function buildNudgePrompt(basePrompt, schema) {
  return [basePrompt, 'You must return ONLY a raw JSON value matching the required schema, with no markdown fences and no explanation.', 'REQUIRED_JSON_SCHEMA:\n' + (schema === undefined ? '{}' : schemaText(schema))].join('\n\n');
}
function describeFailure(result) {
  if (!result) return 'no result';
  const parts = [];
  if (result.error !== undefined && result.error !== null) parts.push(typeof result.error === 'string' ? result.error : safeJson(result.error, 500));
  if (result.reason !== undefined && result.reason !== null && result.reason !== result.error) parts.push(`reason=${String(result.reason)}`);
  return parts.length > 0 ? parts.join(' ') : 'backend returned ok=false';
}

// ---------------------------------------------------------------------------
// progress formatting
// ---------------------------------------------------------------------------
function formatEvent(event) {
  if (!event || typeof event !== 'object') return '';
  switch (event.type) {
    case 'run-started': return `run-started run=${event.runId} caps=${safeJson(event.caps, 120)}`;
    case 'phase-entered': return `phase-entered ${event.name}#${event.ordinal}`;
    case 'node-dispatched': return `node-dispatched ${refKey(event.instance)}${event.kind ? ` kind=${event.kind}` : ''}`;
    case 'node-settled': {
      const cached = event.cached ? ' cached' : '';
      const err = event.error ? ` error=${event.error.code}: ${truncate(event.error.message, 160)}` : '';
      return `node-settled ${refKey(event.instance)} outcome=${event.outcome}${cached}${err}`;
    }
    case 'node-repairing': return `node-repairing ${refKey(event.instance)} attempt=${event.attempt} violations=${(event.violations ?? []).length}`;
    case 'node-nudged': return `node-nudged ${refKey(event.instance)}`;
    case 'report': return `report ${refKey(event.instance)} ${safeJson(event.item, 300)}`;
    case 'artifact-published': {
      const a = event.artifact ?? {};
      return `artifact-published ${refKey(event.instance)} ${a.id} v${a.version} bytes=${a.bytes ?? 0}`;
    }
    case 'artifact-failed': {
      const e = event.error ?? {};
      return `artifact-failed ${refKey(event.instance)} ${event.id} ${e.code ?? 'error'}: ${truncate(e.message, 160)}`;
    }
    case 'run-settled': {
      const stop = event.stopReason ? ` stopReason=${event.stopReason}` : '';
      const err = event.error ? ` error=${event.error.code}: ${truncate(event.error.message, 200)}` : '';
      return `run-settled status=${event.status}${stop}${err}`;
    }
    case 'log': return `log ${String(event.message ?? '')}`;
    default: return '';
  }
}

// ---------------------------------------------------------------------------
// driver
// ---------------------------------------------------------------------------
class LiteDriver {
  constructor({ cwd = process.cwd(), backend = 'auto', tier = 'light', mode = 'readonly', timeoutSec = 900, journal, askExecutor = null, maxConc = null, onEvent = null } = {}) {
    if (!journal || typeof journal !== 'object') throw new Error('createLiteDriver: journal is required');
    this.journal = journal;
    this.cwd = path.resolve(cwd || process.cwd());
    try { this.rootReal = fs.realpathSync(this.cwd); } catch { this.rootReal = this.cwd; }
    this.backend = backend;
    this.tier = tier;
    this.mode = mode;
    this.timeoutSec = timeoutSec;
    this.askExecutor = askExecutor;
    this.onEvent = onEvent;
    this.limiter = new ConcurrencyLimiter(maxConc ?? DEFAULT_MAX_CONC[backend] ?? 3);
    this.sink = undefined;
    this.sessions = new Map();
    this.instances = new Map();
    this.worldCtx = { cwd: this.cwd, rootReal: this.rootReal, journal: this.journal };
  }
  attach(sink) { this.sink = sink; }
  createActorSession(actor, persona, _seed) {
    const actorKey = refKey(actor);
    const id = `session:${actorKey}`;
    let rec = this.sessions.get(id);
    if (!rec) { rec = { id, actorKey, persona: persona ?? {}, backendSessionId: null }; this.sessions.set(id, rec); }
    else if (persona) rec.persona = persona;
    return Promise.resolve({ id });
  }
  startAsk(session, instance, message) {
    const sink = this.sink;
    if (!sink) throw new Error('LiteDriver: report sink not attached; call attach(sink) first');
    const instKey = refKey(instance);
    let sessionRecord = session && session.id !== undefined ? this.sessions.get(session.id) : undefined;
    if (!sessionRecord) {
      sessionRecord = { id: session?.id ?? `session:${instKey}`, actorKey: instKey, persona: {}, backendSessionId: null };
      this.sessions.set(sessionRecord.id, sessionRecord);
    }
    const inst = {
      instKey, sessionRecord, instance,
      message: message ?? { instructions: '', typed: false },
      cancelled: false, abortController: new AbortController(), pending: null,
    };
    this.instances.set(instKey, inst);
    this._runAsk(inst, sink).catch((err) => {
      if (inst.cancelled) return;
      try { sink.askFailed(instance, new WorkflowError('DriverError', `ask failed: ${errorText(err)}`)); } catch {}
    });
  }
  respondToSubmit(instance, verdict) {
    const inst = this.instances.get(refKey(instance));
    if (!inst || !inst.pending) return;
    const pending = inst.pending;
    inst.pending = null;
    pending.resolve(verdict);
  }
  cancelAsk(instance) {
    const inst = this.instances.get(refKey(instance));
    if (!inst) return;
    inst.cancelled = true;
    try { inst.abortController.abort(); } catch {}
    const pending = inst.pending;
    inst.pending = null;
    if (pending) pending.resolve({ kind: 'cancel' });
  }
  dispose() {
    for (const inst of this.instances.values()) {
      inst.cancelled = true;
      try { inst.abortController.abort(); } catch {}
      const pending = inst.pending;
      inst.pending = null;
      if (pending) { try { pending.resolve({ kind: 'cancel' }); } catch {} }
    }
    this.instances.clear();
    this.sessions.clear();
  }
  emit(event) {
    try {
      const line = formatEvent(event);
      if (line) { try { process.stderr.write(`[dwf] ${line}\n`); } catch {} }
    } catch {}
    try { if (typeof this.onEvent === 'function') this.onEvent(event); } catch {}
  }
  executeWorldRead(op, args) {
    return executeWorldRead(this.worldCtx, op, args);
  }
  async executeArtifactPublish(request) {
    return publishArtifact(this.worldCtx, request);
  }
  async _callBackend(inst, prompt) {
    const exec = this.askExecutor ?? runBackendTurn;
    const sessionId = inst.sessionRecord.backendSessionId ?? null;
    const signal = inst.abortController.signal;
    return this.limiter.run(async () => {
      if (inst.cancelled) return { ok: false, error: 'cancelled' };
      try {
        return await exec({ backend: this.backend, tier: this.tier, mode: this.mode, cwd: this.cwd, timeoutSec: this.timeoutSec, prompt, sessionId, signal });
      } catch (err) {
        if (inst.cancelled) return { ok: false, error: 'cancelled' };
        throw err;
      }
    });
  }
  async _runAsk(inst, sink) {
    try { await this._askLoop(inst, sink); }
    finally { if (this.instances.get(inst.instKey) === inst) this.instances.delete(inst.instKey); }
  }
  async _askLoop(inst, sink) {
    const { instance, message } = inst;
    const basePrompt = buildBasePrompt(inst.sessionRecord.persona ?? {}, message);
    let prompt = basePrompt;
    let repairs = 0;
    let nudges = 0;
    for (;;) {
      if (inst.cancelled) return;
      const result = await this._callBackend(inst, prompt);
      if (inst.cancelled) return;
      if (result && result.sessionId && !inst.sessionRecord.backendSessionId) inst.sessionRecord.backendSessionId = String(result.sessionId);
      if (!result || !result.ok) {
        sink.askFailed(instance, new WorkflowError('DriverError', `backend turn failed: ${describeFailure(result)}`));
        return;
      }
      if (result.usage !== undefined && result.usage !== null) {
        const usage = result.usage;
        const tokens = Number(usage.totalTokens ?? usage.outputTokens ?? 0) || 0;
        try { sink.askStats(instance, { tokens, toolCalls: 0, turns: 1 }); } catch {}
      }
      const text = String(result.text ?? '');
      if (!message.typed) { sink.askTurnEnded(instance, text); return; }
      const value = extractJsonForSchema(text, message.schema);
      const pending = createPending();
      inst.pending = pending;
      sink.askSubmitAttempted(instance, value);
      const verdict = await pending.promise;
      if (inst.pending === pending) inst.pending = null;
      if (inst.cancelled || !verdict || verdict.kind === 'cancel') return;
      if (verdict.kind === 'accept') return;
      if (verdict.kind === 'reject') {
        if (repairs >= MAX_REPAIR_ROUNDS) {
          sink.askFailed(instance, new WorkflowError('ValidationFailed', 'submit_result failed schema validation repeatedly and the repair budget is exhausted.', { violations: verdict.violations }));
          return;
        }
        repairs += 1;
        prompt = buildRepairPrompt(basePrompt, text, verdict.violations, message.schema);
        continue;
      }
      if (verdict.kind === 'nudge') {
        if (nudges >= MAX_NUDGE_ROUNDS) {
          sink.askFailed(instance, new WorkflowError('ResultNotSubmitted', 'The typed ask ended without a submit_result call, so there is no result.', { finalText: text }));
          return;
        }
        nudges += 1;
        prompt = buildNudgePrompt(basePrompt, message.schema);
        continue;
      }
      return;
    }
  }
}

export function createLiteDriver(options = {}) {
  return new LiteDriver(options);
}
