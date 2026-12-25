import { pathToFileURL } from "node:url";
import os from "node:os";
// JSONL 持久化的 journal store：继承引擎的 InMemoryJournalStore，
// 每次变更先走父类，再把一次变更以单行 JSON 追加到 journalPath。
import fs from 'node:fs';
import path from 'node:path';
const DWF_ROOT = process.env.ZCODE_DWF_ROOT || path.join(os.homedir(), 'code', 'hmcode', 'apps', 'zcode-cli', 'packages');
const { InMemoryJournalStore } = await import(pathToFileURL(path.join(DWF_ROOT, 'dynamic-workflow', 'dist', 'index.js')).href);

export class JsonlJournalStore extends InMemoryJournalStore {
  constructor(journalPath) {
    super();
    this.filePath = journalPath;
    const dir = path.dirname(journalPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(journalPath)) {
      this.#replay(fs.readFileSync(journalPath, 'utf8'));
    }
  }

  #replay(text) {
    if (text.length === 0) return;
    const endsWithNewline = text.endsWith('\n');
    const lines = text.split('\n');
    // 去掉末尾换行产生的空串，保留中间的原始行位置。
    if (endsWithNewline) lines.pop();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === '') continue;
      const isLast = i === lines.length - 1;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        // 仅允许忽略文件末尾的不完整坏行（崩溃半行）。
        if (!isLast) throw new Error(`journal: malformed JSONL at line ${i + 1}: ${err.message}`);
        // 把残行从磁盘上截掉，否则下一次追加会拼在残行后面形成非法 JSONL 行。
        const prefix = text.slice(0, text.lastIndexOf('\n') + 1);
        fs.truncateSync(this.filePath, Buffer.byteLength(prefix, 'utf8'));
        break;
      }
      this.#applyEntry(entry, i + 1);
      if (isLast && !endsWithNewline) {
        // 合法但缺结尾换行的末行：补一个换行，保证下一条追加独占一行。
        fs.appendFileSync(this.filePath, '\n', 'utf8');
      }
    }
  }

  #applyEntry(entry, lineNo) {
    switch (entry && entry.type) {
      case 'run':
        super.createRun(entry.record);
        break;
      case 'run-status':
        super.updateRunStatus(entry.runId, entry.status, entry.settlement);
        break;
      case 'run-usage':
        super.updateRunUsage(entry.runId, entry.spentTokens);
        break;
      case 'run-caps':
        super.updateRunCaps(entry.runId, entry.caps);
        break;
      case 'run-script':
        super.updateRunScript(entry.runId, entry.scriptText, entry.scriptHash);
        break;
      case 'actor':
        super.putActor(entry.record);
        break;
      case 'node':
        super.putNode(entry.record);
        break;
      case 'event': {
        super.appendEvent(entry.runId, entry.stored.event);
        // InMemoryJournalStore.appendEvent 总会用当前时刻重建 timeCreated；重放时还原落盘值。
        const list = this.events.get(entry.runId);
        const last = list && list[list.length - 1];
        if (last) {
          if (typeof entry.stored.timeCreated === 'number') last.timeCreated = entry.stored.timeCreated;
          if (typeof entry.stored.sequence === 'number') last.sequence = entry.stored.sequence;
        }
        break;
      }
      default:
        throw new Error(`journal: unknown entry type at line ${lineNo}: ${JSON.stringify(entry && entry.type)}`);
    }
  }

  #appendEntry(entry) {
    const line = JSON.stringify(entry);
    if (line.includes('\n') || line.includes('\r')) {
      throw new Error('journal: serialized entry contains raw newline');
    }
    fs.appendFileSync(this.filePath, `${line}\n`, 'utf8');
  }

  createRun(record) {
    super.createRun(record);
    this.#appendEntry({ type: 'run', record });
  }

  updateRunStatus(runId, status, settlement) {
    super.updateRunStatus(runId, status, settlement);
    this.#appendEntry({ type: 'run-status', runId, status, settlement });
  }

  updateRunUsage(runId, spentTokens) {
    super.updateRunUsage(runId, spentTokens);
    this.#appendEntry({ type: 'run-usage', runId, spentTokens });
  }

  updateRunCaps(runId, caps) {
    super.updateRunCaps(runId, caps);
    this.#appendEntry({ type: 'run-caps', runId, caps });
  }

  updateRunScript(runId, scriptText, scriptHash) {
    super.updateRunScript(runId, scriptText, scriptHash);
    this.#appendEntry({ type: 'run-script', runId, scriptText, scriptHash });
  }

  putActor(record) {
    super.putActor(record);
    this.#appendEntry({ type: 'actor', record });
  }

  putNode(record) {
    super.putNode(record);
    this.#appendEntry({ type: 'node', record });
  }

  appendEvent(runId, event) {
    const stored = super.appendEvent(runId, event);
    this.#appendEntry({ type: 'event', runId, stored });
    return stored;
  }

  /** 本 store 里已有 runId 的列表（父类 runs Map 的 keys）。 */
  runIds() {
    return [...this.runs.keys()];
  }
}

// ---------------------------------------------------------------------------
// --retry-failed 的 journal 压缩（纯函数，不碰文件系统）
// ---------------------------------------------------------------------------

// 引擎的 run 终态词汇（dynamic-workflow 的 RunStatus）：completed 是成功终态，
// errored / stopped 是失败终态。重试时不能把失败终态再放回去。
const FAILED_TERMINAL_RUN_STATUSES = new Set(['errored', 'stopped']);

// 引擎的节点落库状态词汇（NodeRecordStatus）只有 running / completed / failed。
// 已结算的失败就是 failed；running 是「崩溃在执行中」，resume 会重新派发，completed 永不丢。
function isSettledFailedNode(entry) {
  return entry.type === 'node'
    && entry.record !== null
    && typeof entry.record === 'object'
    && entry.record.status === 'failed';
}

function shouldDropForRetry(entry) {
  if (entry === null || typeof entry !== 'object') return false;
  if (isSettledFailedNode(entry)) return true;
  return entry.type === 'run-status' && FAILED_TERMINAL_RUN_STATUSES.has(entry.status);
}

/**
 * 把 journal 文本压成可重试的干净 JSONL：丢掉已结算失败的节点行与失败终态的 run 状态行，
 * 其余原样保留。坏行的容忍规则与 #replay 一致：只忽略文件末尾的不完整半行，中间坏行照样抛错。
 * 返回每行一个 JSON 对象、以换行结尾的文本（没有保留下来的行时返回空串）。
 */
export function compactJournalForRetry(text) {
  const src = String(text ?? '');
  if (src.length === 0) return '';
  const lines = src.split('\n');
  // 去掉末尾换行产生的空串，保留中间的原始行位置（与 #replay 相同）。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (err) {
      // 仅允许忽略文件末尾的不完整坏行（崩溃半行）。
      const isLastNonEmpty = lines.slice(i + 1).every((l) => l === '');
      if (isLastNonEmpty) break;
      throw new Error(`journal: malformed JSONL at line ${i + 1}: ${err.message}`);
    }
    if (shouldDropForRetry(entry)) continue;
    kept.push(entry);
  }
  if (kept.length === 0) return '';
  return `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}
