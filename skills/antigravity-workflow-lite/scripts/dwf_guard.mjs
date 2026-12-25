// 递归深度守卫 + 进程内并发限流器。仅用 Node 内建模块。
// 深度通过环境变量 DWF_DEPTH 在父子进程间传递。

function readDepth(env) {
  const raw = env == null ? undefined : env.DWF_DEPTH;
  const parsed = raw === undefined || raw === null || raw === '' ? 0 : Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 断言当前递归深度仍在允许范围内。
 * @param {Record<string, string | undefined>} [env]
 * @param {number} [maxDepth]
 */
export function assertDepthAllowed(env = process['env'], maxDepth = 2) {
  const depth = readDepth(env);
  if (depth >= maxDepth) {
    const err = new Error(
      `DWF_RECURSION_DEPTH_EXCEEDED: depth=${depth} maxDepth=${maxDepth}`
    );
    err.code = 'DWF_RECURSION_DEPTH_EXCEEDED';
    err.depth = depth;
    err.maxDepth = maxDepth;
    throw err;
  }
}

/**
 * 返回浅拷贝的新 env，其 DWF_DEPTH 为当前深度 + 1。
 * @param {Record<string, string | undefined>} [env]
 */
export function childEnvWithNextDepth(env = process['env']) {
  const base = env == null ? {} : env;
  const next = { ...base };
  next.DWF_DEPTH = String(readDepth(base) + 1);
  return next;
}

/**
 * 先进先出的计数信号量。release 幂等；释放的槽位直接移交队首等待者。
 */
export class ConcurrencyLimiter {
  #maxConc;
  #active = 0;
  #waiters = [];
  #held = new Set();

  constructor(maxConc = 1) {
    const n = Math.floor(Number(maxConc));
    this.#maxConc = Number.isFinite(n) && n >= 1 ? n : 1;
  }

  get active() {
    return this.#active;
  }

  get pending() {
    return this.#waiters.length;
  }

  #makeRelease() {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#held.delete(release);
      const next = this.#waiters.shift();
      if (next !== undefined) {
        // 槽位直接移交，active 不变。
        next(this.#makeRelease());
      } else {
        this.#active -= 1;
      }
    };
    this.#held.add(release);
    return release;
  }

  /**
   * 获取一个槽位，返回幂等的 release 函数。
   * @returns {Promise<() => void>}
   */
  acquire() {
    if (this.#active < this.#maxConc) {
      this.#active += 1;
      return Promise.resolve(this.#makeRelease());
    }
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  /** 释放任意一个已持有的槽位（无槽位时为空操作）。 */
  release() {
    const first = this.#held.values().next();
    if (first.done) return;
    first.value();
  }

  /** 获取槽位后执行 fn，finally 中释放。 */
  async run(fn) {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const DEFAULT_MAX_CONC = {
  auto: 3,
  deveco: 3,
  workbuddy: 2,
  hmcode: 3,
  mock: 4,
};
