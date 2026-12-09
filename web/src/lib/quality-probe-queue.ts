import { qualityKey } from './quality';
import type { QualityProbeItem, QualityProbeResult } from './types';

/**
 * 客户端画质探测队列（v2.0 边界修复版）：
 * - 修复看门狗超时时未调用 controller.abort() 导致后台 fetch 连接泄漏；
 * - 修复重复入队已在飞（in-flight）的键时新调用方 onStart 永不触发且钩子滞留的问题。
 */

export interface ProbeQueueDeps {
  run: (
    items: QualityProbeItem[],
    onResult: (result: QualityProbeResult) => void,
    signal: AbortSignal
  ) => Promise<void>;
  concurrency?: number;
  batchSize?: number;
  coalesceMs?: number;
  timeoutMs?: number;
}

export interface ProbeQueue {
  push(items: QualityProbeItem[], onStart?: () => void): Promise<Record<string, QualityProbeResult>>;
  cancel(keys: string[]): void;
}

const cancelled = (item: QualityProbeItem): QualityProbeResult => ({
  sourceKey: item.source.key,
  vodId: item.id,
  error: '探测已取消',
});

export function createProbeQueue(deps: ProbeQueueDeps): ProbeQueue {
  const concurrency = Math.max(1, deps.concurrency ?? 2);
  const batchSize = Math.max(1, deps.batchSize ?? 8);
  const coalesceMs = Math.max(0, deps.coalesceMs ?? 50);
  const timeoutMs = Math.max(1_000, deps.timeoutMs ?? 60_000);

  const pending = new Map<string, QualityProbeItem>();
  const known = new Map<string, QualityProbeItem>();
  const inFlight = new Set<string>();
  const waiters = new Map<string, Array<(result: QualityProbeResult) => void>>();
  const startHooks = new Map<string, Array<() => void>>();
  /** key → 当前批次令牌：取消后重新入队时，旧批次的迟到结果不得结算新批次的等待者 */
  const batchTokens = new Map<string, number>();
  let tokenSeq = 0;

  let active = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const controllers = new Set<AbortController>();

  const settle = (key: string, result: QualityProbeResult, token?: number) => {
    // 旧批次（已被取消 / 已被新批次接管）的迟到结果直接丢弃
    if (token !== undefined && batchTokens.get(key) !== token) return;
    batchTokens.delete(key);
    known.delete(key);
    inFlight.delete(key);
    startHooks.delete(key);
    const list = waiters.get(key);
    if (!list) return;
    waiters.delete(key);
    for (const resolve of list) resolve(result);
  };

  const dispatch = () => {
    timer = null;
    while (active < concurrency && pending.size > 0) {
      const entries = [...pending.entries()].slice(0, batchSize);
      const tokens = new Map<string, number>();
      for (const [key] of entries) {
        pending.delete(key);
        inFlight.add(key);
        const token = ++tokenSeq;
        batchTokens.set(key, token);
        tokens.set(key, token);
      }
      const items = entries.map(([, item]) => item);
      const keys = entries.map(([key]) => key);

      const hooks = new Set<() => void>();
      for (const key of keys) {
        const list = startHooks.get(key);
        if (!list) continue;
        startHooks.delete(key);
        for (const hook of list) hooks.add(hook);
      }
      for (const hook of hooks) hook();

      const controller = new AbortController();
      controllers.add(controller);
      active += 1;
      void (async () => {
        const answered = new Set<string>();
        try {
          const runPromise = deps.run(
            items,
            (result) => {
              const k = qualityKey(result.sourceKey, result.vodId);
              answered.add(k);
              settle(k, result, tokens.get(k));
            },
            controller.signal
          );
          runPromise.catch(() => {});
          let watchdog: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              runPromise,
              new Promise<never>((_, reject) => {
                watchdog = setTimeout(() => {
                  // 超时时立即中止底层 fetch，防止挂起连接占用浏览器并发槽位
                  controller.abort();
                  reject(new Error('探测超时'));
                }, timeoutMs);
              }),
            ]);
          } finally {
            if (watchdog !== null) clearTimeout(watchdog);
          }
          for (const [index, key] of keys.entries()) {
            if (answered.has(key)) continue;
            settle(key, { ...cancelled(items[index]) }, tokens.get(key));
          }
        } catch (err) {
          const message = err instanceof Error && err.message === '探测超时' ? '探测超时' : '探测失败';
          for (const [index, key] of keys.entries()) {
            if (answered.has(key)) continue;
            settle(
              key,
              {
                sourceKey: items[index].source.key,
                vodId: items[index].id,
                error: message,
              },
              tokens.get(key)
            );
          }
        } finally {
          controllers.delete(controller);
          active -= 1;
          if (pending.size > 0) schedule();
        }
      })();
    }
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(dispatch, coalesceMs);
  };

  const waitFor = (key: string): Promise<QualityProbeResult> =>
    new Promise((resolve) => {
      const list = waiters.get(key);
      if (list) list.push(resolve);
      else waiters.set(key, [resolve]);
    });

  return {
    push(items, onStart) {
      const unique = new Map<string, QualityProbeItem>();
      for (const item of items) {
        const key = qualityKey(item.source.key, item.id);
        if (!unique.has(key)) unique.set(key, item);
      }

      const waits: Array<Promise<QualityProbeResult>> = [];
      let hasStartHook = false;
      for (const [key, item] of unique) {
        waits.push(waitFor(key));
        if (inFlight.has(key)) continue;
        if (onStart) {
          const hooks = startHooks.get(key);
          if (hooks) hooks.push(onStart);
          else startHooks.set(key, [onStart]);
          hasStartHook = true;
        }
        if (pending.has(key) || known.has(key)) continue;
        pending.set(key, item);
        known.set(key, item);
      }
      // 本次入队的键全部已在飞、不会再触发批次开始回调时，立刻通知调用方进入「探测中」。
      // 只要挂上了批次回调就交给 dispatch 统一触发，避免同一 push 的 onStart 被调用两次。
      if (onStart && unique.size > 0 && !hasStartHook) {
        onStart();
      }
      if (pending.size > 0) schedule();

      return Promise.all(waits).then((results) => {
        const out: Record<string, QualityProbeResult> = {};
        for (const result of results) out[qualityKey(result.sourceKey, result.vodId)] = result;
        return out;
      });
    },

    cancel(keys) {
      for (const key of keys) {
        const item = known.get(key);
        pending.delete(key);
        startHooks.delete(key);
        if (!item) continue;
        settle(key, cancelled(item));
      }
    },
  };
}
