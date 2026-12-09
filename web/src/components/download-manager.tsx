'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { useDesktopShell } from '@/lib/desktop';
import { db, type DownloadTaskEntry } from '@/lib/db';
import {
  PauseResumeController,
  clearDownloadChunks,
  runDownloadJob,
  supportsChunkCache,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import { loadDownloadSettings, saveDownloadSettings } from '@/lib/download-settings';
import {
  UserCancelledError,
  detectSavingCapability,
  nativeSaveBridge,
  nativeSaveTarget,
  nativeSaveBusy,
  pickSaveTarget,
  type SaveTarget,
} from '@/lib/download-saver';
import { Switch } from './settings-shared';

const MAX_CONCURRENT_DOWNLOADS = 3;

/**
 * 原生桥（Android/iOS/Windows 壳）只有一个活动文件句柄，并发必须为 1：
 * 否则后启动的任务会在 saveBegin 时删掉前一集正在写的文件，并把两集分片
 * 交错写进同一个句柄，最终产出损坏的 MP4。
 */
const maxConcurrentDownloads = (): number =>
  nativeSaveBridge() ? 1 : MAX_CONCURRENT_DOWNLOADS;
const PROGRESS_PERSIST_INTERVAL_MS = 1000;
const ADD_TASK_EVENT = 'libretv:add-download';
const SHOW_MANAGER_EVENT = 'libretv:show-download-manager';
export const DOWNLOADS_UPDATED_EVENT = 'libretv:downloads-updated';

export interface AddDownloadPayload {
  url: string;
  title: string;
  format?: 'TS' | 'MP4';
  /** 用于回到播放页时命中离线播放 */
  episodeKey?: string;
  sourceKey?: string;
  vodId?: string;
  episodeIndex?: number;
}

interface RunningHandle {
  abort: AbortController;
  pause: PauseResumeController;
}

const filenameOf = (entry: { title: string; format?: string }) =>
  `${entry.title}.${(entry.format ?? 'MP4').toLowerCase()}`;

/** 路径只用于展示：Windows 反斜杠、Android content://、iOS 绝对路径都要能取到末段 */
const filenameFromPath = (p: string): string => p.split(/[\\\\/]/).filter(Boolean).pop() || p;

/** 已完成任务的两个动作：播放已保存文件 / 打开下载目录（能力由平台桥决定） */
function openCachedFile(path: string): boolean {
  const bridge = nativeSaveBridge();
  if (!bridge?.openSavedFile) return false;
  try {
    return Boolean(bridge.openSavedFile(path));
  } catch {
    return false;
  }
}

function openDownloadsFolder(): boolean {
  const bridge = nativeSaveBridge();
  if (!bridge?.openDownloadFolder) return false;
  try {
    return Boolean(bridge.openDownloadFolder());
  } catch {
    return false;
  }
}

const pendingTargets = new Map<string, SaveTarget>();

const expiredTarget = (): SaveTarget => ({
  kind: 'memory',
  write: async () => {
    throw new Error('保存位置已失效，请点击「继续」重新选择');
  },
  close: async () => {},
  abort: async () => {},
});

export function DownloadManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [tasks, setTasks] = useState<DownloadTaskEntry[]>([]);
  const [capability, setCapability] = useState<'native' | 'fs-access' | 'memory'>('native');
  const [chunkCache, setChunkCache] = useState(true);
  const [proxy, setProxy] = useState(false);
  const running = useRef(new Map<string, RunningHandle>());
  /**
   * 已暂停但仍持有 worker 的任务：不进 running（否则原生壳并发上限为 1 时，
   * 暂停的任务会永久占着名额，后面 waiting 的任务再也起不来）。
   */
  const suspended = useRef(new Map<string, RunningHandle>());
  /**
   * 已点「继续」但当时没有并发名额、排队等唤醒的任务 id。
   * 它们仍是 suspended（worker 挂在 waitForResume 上），但要和「用户主动暂停」
   * 区分开：否则在途分片的 onProgress 会把状态写回 paused，scheduleNext 见到
   * paused 就不再调度，任务永远起不来。
   */
  const resumeQueued = useRef(new Set<string>());

  const refresh = useCallback(() => {
    void db.downloads.orderBy('createdAt').reverse().toArray().then(setTasks);
  }, []);

  const updateEntry = useCallback(async (id: string, patch: Partial<DownloadTaskEntry>) => {
    await db.downloads.update(id, { ...patch, updatedAt: Date.now() });
    refresh();
  }, [refresh]);

  useEffect(() => {
    setProxy(loadDownloadSettings().proxy);
  }, []);

  const startTask = useCallback(
    async (entry: DownloadTaskEntry) => {
      if (running.current.has(entry.id)) return;
      const abort = new AbortController();
      const pause = new PauseResumeController();
      running.current.set(entry.id, { abort, pause });
      await updateEntry(entry.id, { status: 'downloading' });

      let lastPersistAt = 0;
      const onProgress = (p: DownloadProgress) => {
        // 已暂停的任务仍可能有在途分片回调：不能把状态改回 downloading。
        // 「已点继续、排队等名额」的任务不是用户暂停，要显示 waiting 而不是 paused，
        // 否则它会被写成 paused 而永远不再被调度。
        const held = suspended.current.has(entry.id);
        const queued = resumeQueued.current.has(entry.id);
        const status = held
          ? queued
            ? 'waiting'
            : 'paused'
          : p.status === 'done'
            ? 'completed'
            : p.status === 'error'
              ? 'error'
              : 'downloading';
        setTasks((prev) => prev.map((t) => (t.id === entry.id ? { ...t, finished: p.current, total: p.total, status } : t)));
        const now = Date.now();
        if (p.status === 'downloading' && now - lastPersistAt < PROGRESS_PERSIST_INTERVAL_MS) return;
        lastPersistAt = now;
        void db.downloads.update(entry.id, { finished: p.current, total: p.total, status, updatedAt: now });
      };

      const pending = pendingTargets.get(entry.id);
      pendingTargets.delete(entry.id);
      const target = pending ?? (nativeSaveBridge() ? nativeSaveTarget(filenameOf(entry)) : expiredTarget());

      const job = runDownloadJob({
        taskId: entry.id,
        url: entry.url,
        title: entry.title,
        format: entry.format,
        signal: abort.signal,
        pause,
        proxy,
        onProgress,
        target,
      });

      void job
        .then(async () => {
          // 用户取消时 runDownloadJob 会正常 resolve（分片循环里直接 return），
          // 不判 abort 会先弹「已取消」再弹「下载完成」。
          if (abort.signal.aborted) return;
          // 原生桥只在这时才知道文件落在哪：记进库，离线播放与「打开」入口都靠它
          const savedPath = target.getSavedPath?.() ?? undefined;
          await updateEntry(entry.id, { status: 'completed', filePath: savedPath });
          void clearDownloadChunks(entry.id);
          toast(`《${entry.title}》下载完成`, 'success');
        })
        .catch(async (err: Error) => {
          if (abort.signal.aborted) return;
          if (err instanceof UserCancelledError) {
            await db.downloads.delete(entry.id);
            refresh();
            toast(`《${entry.title}》已取消下载`, 'info');
            return;
          }
          await updateEntry(entry.id, { status: 'error' });
          toast(`《${entry.title}》下载失败：${err.message}`, 'error');
        })
        .finally(() => {
          running.current.delete(entry.id);
          suspended.current.delete(entry.id);
          resumeQueued.current.delete(entry.id);
          scheduleNext();
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toast, updateEntry, proxy]
  );

  const scheduleNext = useCallback(() => {
    void (async () => {
      const limit = maxConcurrentDownloads();
      const all = await db.downloads.orderBy('createdAt').toArray();
      // 先唤醒「已点继续但当时没有名额」的暂停任务：它们仍是 suspended
      // （worker 挂在 waitIfPaused 上），必须优先占用空出来的名额，
      // 否则会被当成 waiting 重新起一个重复任务。
      for (const t of all) {
        if (running.current.size >= limit) break;
        if (!suspended.current.has(t.id)) continue;
        // 仅唤醒「已点继续」的排队任务；真正被用户暂停的（不在 resumeQueued）不动
        if (t.status !== 'waiting' && !resumeQueued.current.has(t.id)) continue;
        const handle = suspended.current.get(t.id);
        if (!handle) continue;
        resumeQueued.current.delete(t.id);
        suspended.current.delete(t.id);
        running.current.set(t.id, handle);
        handle.pause.resume();
        await updateEntry(t.id, { status: 'downloading' });
      }
      const runningCount = running.current.size;
      if (runningCount >= limit) return;
      // 原生桥只有一个保存槽位：若某个已暂停任务仍占着它（流式直写到 native target，
      // 尚未 close），此时起新任务会在 saveBegin 处报「另一个保存任务正在进行」。
      // 先等占用者完成/取消/恢复，它结束时会在 finally 里再次 scheduleNext。
      if (nativeSaveBridge() && nativeSaveBusy()) return;
      const waiting = all.filter(
        (t) => t.status === 'waiting' && !running.current.has(t.id) && !suspended.current.has(t.id)
      );
      for (const t of waiting.slice(0, limit - runningCount)) {
        void startTask(t);
      }
    })();
  }, [startTask, updateEntry]);

  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddDownloadPayload>).detail;
      if (!detail?.url || !detail?.title) return;
      void (async () => {
        const format = detail.format ?? 'MP4';
        const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const entry: DownloadTaskEntry = {
          id,
          url: detail.url,
          title: detail.title,
          format,
          status: 'waiting',
          finished: 0,
          total: 0,
          errorNum: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          episodeKey: detail.episodeKey,
          sourceKey: detail.sourceKey,
          vodId: detail.vodId,
          episodeIndex: detail.episodeIndex,
        };
        let target: SaveTarget;
        try {
          target = await pickSaveTarget(`${detail.title}.${format.toLowerCase()}`);
        } catch (err) {
          if (err instanceof UserCancelledError) {
            toast('已取消下载', 'info');
            return;
          }
          toast(`无法开始下载：${(err as Error).message || '未知错误'}`, 'error');
          return;
        }
        pendingTargets.set(id, target);
        await db.downloads.put(entry);
        refresh();
        scheduleNext();
        toast(`《${detail.title}》已加入离线缓存队列`, 'success');
      })();
    };

    window.addEventListener(ADD_TASK_EVENT, onAdd);
    return () => {
      window.removeEventListener(ADD_TASK_EVENT, onAdd);
    };
  }, [refresh, scheduleNext, toast]);

  // 队列引擎必须**无条件**初始化：桌面端把缓存中心换成 /cache 整页后抽屉 isOpen 恒为 false，
  // 之前挂在 isOpen 分支里，导致桌面端刷新后内存 tasks 恒为空（「暂停/继续/删除」全部无响应），
  // 上次异常退出残留的 downloading 任务也永远卡死、不会被重新调度。
  useEffect(() => {
    void (async () => {
      // 本次进程里没有任何任务在跑：库里标记 downloading 的都是上次崩溃/关窗留下的僵尸
      const all = await db.downloads.toArray();
      for (const t of all) {
        if (t.status === 'downloading' && !running.current.has(t.id)) {
          await db.downloads.update(t.id, { status: 'paused', updatedAt: Date.now() });
        }
      }
      setCapability(detectSavingCapability());
      setChunkCache(supportsChunkCache());
      setProxy(loadDownloadSettings().proxy);
      refresh();
      scheduleNext();
    })();
  }, [refresh, scheduleNext]);

  const onToggleProxy = (next: boolean) => {
    setProxy(saveDownloadSettings({ proxy: next }).proxy);
    toast(
      next ? '已开启下载加速，新任务会更快' : '已关闭下载加速',
      'info'
    );
  };

  async function onPauseResumeHandler(entry: DownloadTaskEntry) {
    const handle = running.current.get(entry.id);
    if (handle && entry.status === 'downloading') {
      handle.pause.pause();
      // 移出 running 才能把并发名额让给排队任务；worker 仍挂在 waitIfPaused 上，
      // 继续时从这里取回句柄直接唤醒。
      running.current.delete(entry.id);
      suspended.current.set(entry.id, handle);
      await updateEntry(entry.id, { status: 'paused' });
      // 让出一个名额后立刻调度后面排队的任务
      scheduleNext();
      return;
    }
    const pausedHandle = suspended.current.get(entry.id);
    if (pausedHandle) {
      // 暂停中的任务（或已点继续、仍在排队）都持有 worker：只需唤醒，绝不新建
      // SaveTarget。否则重复点「继续」会落入下面的新建分支，旧句柄泄漏、两个
      // worker 同时写同一个原生槽位。
      if (running.current.size >= maxConcurrentDownloads()) {
        // 没有名额：标记排队等 scheduleNext 唤醒（不要留成 paused，否则永不调度）
        resumeQueued.current.add(entry.id);
        await updateEntry(entry.id, { status: 'waiting' });
        return;
      }
      resumeQueued.current.delete(entry.id);
      suspended.current.delete(entry.id);
      running.current.set(entry.id, pausedHandle);
      pausedHandle.pause.resume();
      await updateEntry(entry.id, { status: 'downloading' });
      return;
    }
    if (entry.status === 'paused' || entry.status === 'waiting' || entry.status === 'error') {
      if (!nativeSaveBridge()) {
        try {
          pendingTargets.set(entry.id, await pickSaveTarget(filenameOf(entry)));
        } catch (err) {
          if (err instanceof UserCancelledError) toast('已取消', 'info');
          else toast(`无法恢复下载：${(err as Error).message || '未知错误'}`, 'error');
          return;
        }
      }
      if (running.current.has(entry.id)) return;
      await updateEntry(entry.id, { status: 'waiting' });
      scheduleNext();
      return;
    }
    void handle;
  };

  async function onCancelHandler(entry: DownloadTaskEntry) {
    running.current.get(entry.id)?.abort.abort();
    running.current.delete(entry.id);
    // 暂停中的任务不在 running 里：同样要释放信号并清掉挂起的 worker
    const pausedHandle = suspended.current.get(entry.id);
    pausedHandle?.abort.abort();
    pausedHandle?.pause.resume();
    suspended.current.delete(entry.id);
    resumeQueued.current.delete(entry.id);
    await clearDownloadChunks(entry.id);
    await db.downloads.delete(entry.id);
    refresh();
    toast(
      entry.status === 'completed' || entry.status === 'error'
        ? `《${entry.title}》已移除记录`
        : `《${entry.title}》已取消下载`,
      'info'
    );
  };

  // 整页缓存中心通过这几个事件操作队列：队列引擎只保留一份（GlobalDownloadManager），
  // 页面不自己再起一套调度，避免同一任务被下载两次。
  useEffect(() => {
    // 内存 tasks 可能还没同步（桌面端 /cache 页刚打开时尤其明显）：查不到就回落到数据库，
    // 否则按钮点了没反应。
    const findEntry = async (id: string) =>
      tasks.find((t) => t.id === id) ?? (await db.downloads.get(id));
    const onPauseResume = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      void findEntry(id).then((entry) => {
        if (entry) void onPauseResumeHandler(entry);
      });
    };
    const onCancel = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      void findEntry(id).then((entry) => {
        if (entry) void onCancelHandler(entry);
      });
    };
    window.addEventListener('qtv:download-pause-resume', onPauseResume);
    window.addEventListener('qtv:download-cancel', onCancel);
    return () => {
      window.removeEventListener('qtv:download-pause-resume', onPauseResume);
      window.removeEventListener('qtv:download-cancel', onCancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks]);

  const statusLabel: Record<DownloadTaskEntry['status'], string> = {
    waiting: '排队中',
    downloading: '正在缓存',
    paused: '已暂停',
    completed: '已完成',
    error: '下载中断',
  };

  return (
    <Drawer open={isOpen} onClose={onClose} title="离线缓存中心" width="max-w-lg">
      <div className="space-y-3">
        <div className="card p-3.5 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-content">下载加速</p>
            <p className="text-xs text-faint mt-0.5 leading-relaxed">
              网络不稳或下载很慢时开启，会换更稳的线路重试（仅对新任务生效）。
            </p>
          </div>
          <Switch checked={proxy} onChange={onToggleProxy} label="下载加速" />
        </div>
        <div className="flex items-center justify-between text-[11px] text-faint px-1 tabular-nums">
          <span>
            存储模式：
            {capability === 'native'
              ? '直接保存到系统下载目录'
              : capability === 'fs-access'
                ? '本地文件直写'
                : '本机聚合导出'}
            {chunkCache ? ' · 支持断点续传' : ''}
          </span>
          <span>
            并发 {Math.min(running.current.size, maxConcurrentDownloads())}/{maxConcurrentDownloads()}
          </span>
        </div>
        {tasks.length === 0 && (
          <div className="py-12 text-center text-sm text-faint">
            暂无离线缓存任务，在播放页轻点「缓存」即可边看边存。
          </div>
        )}
        {tasks.map((t) => {
          const pct = t.total > 0 ? Math.min(100, Math.round((t.finished / t.total) * 100)) : 0;
          const savedPath = t.status === 'completed' ? t.filePath : undefined;
          return (
            <div key={t.id} className="card p-3.5 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-content truncate">{t.title}</p>
                  <p className="text-xs text-faint tabular-nums mt-0.5">
                    {t.format.toUpperCase()} · {statusLabel[t.status]}
                    {t.status === 'downloading' && t.total > 0 ? ` · ${t.finished}/${t.total} (${pct}%)` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {t.status === 'downloading' && (
                    <button
                      type="button"
                      className="px-2.5 py-1 rounded-lg bg-chip hover:bg-hover text-xs text-content transition-colors"
                      onClick={() => void onPauseResumeHandler(t)}
                    >
                      暂停
                    </button>
                  )}
                  {(t.status === 'paused' || t.status === 'waiting' || t.status === 'error') && (
                    <button
                      type="button"
                      className="px-2.5 py-1 rounded-lg bg-accent/15 text-accent text-xs font-medium transition-colors"
                      onClick={() => void onPauseResumeHandler(t)}
                    >
                      继续
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="删除下载任务"
                    className="p-1.5 rounded-lg bg-chip hover:bg-hover text-muted hover:text-danger transition-colors"
                    onClick={() => void onCancelHandler(t)}
                  >
                    <Icon name="close" className="w-4 h-4" />
                  </button>
                </div>
              </div>
              {(t.status === 'downloading' || t.status === 'paused' || t.status === 'completed') && t.total > 0 && (
                <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all duration-300"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}
              {savedPath && (
                <div className="flex items-center gap-2 pt-0.5">
                  <p className="flex-1 min-w-0 text-[11px] text-faint truncate" title={savedPath}>
                    已保存：{filenameFromPath(savedPath)}
                  </p>
                  <button
                    type="button"
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-accent/15 text-accent text-xs font-medium"
                    onClick={() => {
                      if (!openCachedFile(savedPath)) {
                        toast('无法直接打开，请在系统文件管理里查看', 'info');
                      }
                    }}
                  >
                    播放
                  </button>
                  <button
                    type="button"
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-chip hover:bg-hover text-xs text-content"
                    onClick={() => {
                      if (!openDownloadsFolder()) {
                        toast('请在系统文件管理里查看已下载文件', 'info');
                      }
                    }}
                  >
                    打开位置
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Drawer>
  );
}

export function enqueueDownload(payload: AddDownloadPayload): void {
  window.dispatchEvent(new CustomEvent(ADD_TASK_EVENT, { detail: payload }));
}

export function requestShowDownloadManager(): void {
  // 桌面端已改成 /cache 整页，但这里**不能**用 window.location.assign：
  // 整页硬刷新会卸载当前页面，掐断正在跑的下载流，任务在库里永久卡在 downloading。
  // 改成发事件，由 Header 用 router.push 软路由过去。
  window.dispatchEvent(new CustomEvent(SHOW_MANAGER_EVENT));
}

/** 整页缓存中心操作队列：队列引擎只有 GlobalDownloadManager 一份，页面只发事件 */
export function pauseResumeDownloadTask(id: string): void {
  window.dispatchEvent(new CustomEvent('qtv:download-pause-resume', { detail: id }));
}

export function cancelDownloadTask(id: string): void {
  window.dispatchEvent(new CustomEvent('qtv:download-cancel', { detail: id }));
}

export function GlobalDownloadManager() {
  const [open, setOpen] = useState(false);
  const desktop = useDesktopShell();
  const router = useRouter();
  useEffect(() => {
    // 桌面端走 /cache 整页（软路由，保留页面内的下载调度），移动端仍是抽屉
    const onShow = () => {
      if (desktop) router.push('/cache');
      else setOpen(true);
    };
    window.addEventListener(SHOW_MANAGER_EVENT, onShow);
    return () => window.removeEventListener(SHOW_MANAGER_EVENT, onShow);
  }, [desktop, router]);
  return <DownloadManager isOpen={desktop ? false : open} onClose={() => setOpen(false)} />;
}
