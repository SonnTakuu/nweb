// 对上游的全站限速（排队、并发、相邻两次的最小间隔、排队超时）和熔断（06-定位.md §4.3）。都在进程内存里，重启清零。

export class GateError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason; // busy（队满）| queue_timeout（排队超时）
  }
}

// createGate：run(fn) 排队拿到名额后才调用 fn。
//   concurrency     同时最多几个
//   minIntervalMs   相邻两次开始之间至少隔多久（每秒 N 次 = 1000 / N）
//   maxQueue        最多排几个，满了直接 GateError('busy')
//   queueTimeoutMs  排队最多等多久，超了 GateError('queue_timeout')
export function createGate({ concurrency = 1, minIntervalMs = 0, maxQueue = 16, queueTimeoutMs = 5000, now = () => Date.now() } = {}) {
  const queue = [];
  let active = 0;
  let lastStart = -Infinity;
  let timer = null;

  function pump() {
    while (active < concurrency && queue.length) {
      const wait = lastStart + minIntervalMs - now();
      if (wait > 0) {
        if (!timer) timer = setTimeout(() => { timer = null; pump(); }, wait);
        return;
      }
      const w = queue.shift();
      clearTimeout(w.timeout);
      active++;
      lastStart = now();
      w.start();
    }
  }

  function run(fn) {
    if (queue.length >= maxQueue) return Promise.reject(new GateError('busy'));
    return new Promise((resolve, reject) => {
      const w = {
        start: () => {
          Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; pump(); });
        },
      };
      w.timeout = setTimeout(() => {
        const i = queue.indexOf(w);
        if (i !== -1) { queue.splice(i, 1); reject(new GateError('queue_timeout')); }
      }, queueTimeoutMs);
      queue.push(w);
      pump();
    });
  }

  return { run, stats: () => ({ active, queued: queue.length }) };
}

// createBreaker：上游连续失败 threshold 次后暂停 openMs；收到 429 之类时可以立即打开（trip(ms)）。
// 暂停结束后放行请求；下一次再失败立即重新打开（失败计数只在成功时清零），成功则关闭。
export function createBreaker({ threshold = 3, openMs = 60_000, now = () => Date.now() } = {}) {
  let failures = 0;
  let openUntil = 0;
  return {
    allow: () => now() >= openUntil,
    success() { failures = 0; openUntil = 0; },
    failure() {
      failures++;
      if (failures >= threshold) openUntil = now() + openMs;
    },
    trip(ms = openMs) { failures = Math.max(failures, threshold); openUntil = now() + ms; },
    state: () => ({ open: now() < openUntil, failures, retryInMs: Math.max(0, openUntil - now()) }),
  };
}
