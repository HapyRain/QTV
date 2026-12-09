import { api } from '@/lib/client-api';
import { probePlaybackSpeed, type PlaybackSpeedResult } from '@/lib/playback-speed';
import { qualityKey, qualityLabel } from '@/lib/quality';
import { isSourceDisabled, resolveSource, useAppStore } from '@/lib/store';
import type { SearchResultItem, SourceConfig, VideoDetail } from '@/lib/types';

export interface FinalistRoute {
  item: SearchResultItem;
  source: SourceConfig;
  detail?: VideoDetail;
  speed?: PlaybackSpeedResult;
  qualityText?: string;
  height?: number;
  score: number;
  status: 'pending' | 'ready' | 'winner' | 'failed';
}

export interface BackupRouteEntry {
  sourceKey: string;
  sourceName: string;
  vodId: string;
  sourceUrl?: string;
  detail?: string;
  qualityText?: string;
}

const BACKUP_STORAGE_KEY = 'qtv-watch-backup-routes';

/** 将决赛圈排好序的备用线路写入 sessionStorage，供播放页主线卡死时无感热切 */
export function saveWatchBackupRoutes(title: string, routes: BackupRouteEntry[]): void {
  try {
    sessionStorage.setItem(BACKUP_STORAGE_KEY, JSON.stringify({ title, routes, at: Date.now() }));
  } catch {
    /* ignore */
  }
}

export function loadWatchBackupRoutes(title: string): BackupRouteEntry[] {
  try {
    const raw = sessionStorage.getItem(BACKUP_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { title?: string; routes?: BackupRouteEntry[]; at?: number };
    if (!parsed.routes || Date.now() - (parsed.at ?? 0) > 60 * 60_000) return [];
    if (title && parsed.title && parsed.title !== title) return [];
    return parsed.routes;
  } catch {
    return [];
  }
}

function heightScore(h?: number): number {
  if (!h) return 12;
  if (h >= 2160) return 42;
  if (h >= 1440) return 36;
  if (h >= 1080) return 30;
  if (h >= 720) return 20;
  return 10;
}

function speedScore(sp?: PlaybackSpeedResult): number {
  if (!sp) return 0;
  if (sp.verdict === 'smooth') return 55;
  if (sp.verdict === 'ok') return 35;
  // 宁可流畅 720P，也绝不选卡顿的 1080P：慢速线路重罚，避免压过高清低码率源
  if (sp.verdict === 'slow') return -40;
  return 0;
}

/**
 * 决赛圈三层自动择优引擎：
 * 1. 初筛：结合历史画质与健康分挑出 Top 4 候选；
 * 2. 并发拉详情 + 真测速（兼容 M3U8 与直链 MP4）：率先拿到详情立即回调展示简介与选集；
 * 3. 早停锁定：出现 >=1080P 且 smooth 线路立刻胜出，否则按综合分拍板并输出有序备用队列。
 */
export async function runFinalistSelection(
  items: SearchResultItem[],
  opts: {
    signal?: AbortSignal;
    onFirstDetail?: (detail: VideoDetail, route: FinalistRoute) => void;
    onUpdate?: (routes: FinalistRoute[]) => void;
    onWinner?: (winner: FinalistRoute, ordered: FinalistRoute[]) => void;
  } = {}
): Promise<{ winner: FinalistRoute | null; ordered: FinalistRoute[] }> {
  const store = useAppStore.getState();
  const resolved: FinalistRoute[] = [];

  for (const item of items) {
    if (isSourceDisabled(store, item.sourceKey)) continue;
    const source = resolveSource(store, item.sourceKey, { url: item.sourceUrl, name: item.sourceName });
    if (!source) continue;
    const qEntry = store.qualityMap[qualityKey(item.sourceKey, item.vodId)];
    const h = qEntry?.height;
    resolved.push({
      item,
      source,
      height: h,
      qualityText: qualityLabel(h),
      score: heightScore(h),
      status: 'pending',
    });
  }

  if (resolved.length === 0) {
    return { winner: null, ordered: [] };
  }

  // 初筛排序：已知高画质优先，取 Top 4 进决赛圈并发竞速
  resolved.sort((a, b) => b.score - a.score);
  const finalists = resolved.slice(0, 4);
  const rest = resolved.slice(4);
  opts.onUpdate?.([...finalists, ...rest]);

  let firstDetailSent = false;
  let winnerLocked = false;
  const raceCtrl = new AbortController();
  const onAbort = () => raceCtrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) raceCtrl.abort();
  const isCancelled = () => Boolean(opts.signal?.aborted) || raceCtrl.signal.aborted;

  const probeOne = async (route: FinalistRoute) => {
    try {
      const detail = await api.detail(route.item.vodId, route.source, raceCtrl.signal);
      // 用户已返回选片/换了一部：迟到的详情与测速结果不能再覆盖新状态
      if (isCancelled()) return;
      if (!detail.episodes?.length) {
        route.status = 'failed';
        opts.onUpdate?.([...finalists, ...rest]);
        return;
      }
      route.detail = detail;
      route.status = 'ready';
      if (!firstDetailSent) {
        firstDetailSent = true;
        opts.onFirstDetail?.(detail, route);
      }

      const speed = await probePlaybackSpeed(detail.episodes[0], {
        signal: raceCtrl.signal,
        timeoutMs: 5_500,
      });
      if (isCancelled()) return;
      route.speed = speed;
      if (!route.height && speed.requiredKbps) {
        if (speed.requiredKbps >= 10_000) route.height = 2160;
        else if (speed.requiredKbps >= 4_500) route.height = 1080;
        else if (speed.requiredKbps >= 2_400) route.height = 720;
        route.qualityText = qualityLabel(route.height);
      }

      const latencyBonus = speed.ms ? Math.max(0, 15 - Math.floor(speed.ms / 60)) : 0;
      const epBonus = Math.min(detail.episodes.length, 40) * 0.25;
      route.score = heightScore(route.height) + speedScore(speed) + latencyBonus + epBonus + (speed.verdict === 'unknown' ? 8 : 0);

      // 早停锁定：出现 >=1080P 且实测流畅的线路立即胜出
      if (!winnerLocked && speed.verdict === 'smooth' && (route.height ?? 0) >= 1080) {
        winnerLocked = true;
        route.status = 'winner';
        const ordered = [...finalists, ...rest].sort((a, b) => b.score - a.score);
        opts.onUpdate?.(ordered);
        opts.onWinner?.(route, ordered);
        // 给其余线路留极短缓冲即可取消慢探测
        setTimeout(() => raceCtrl.abort(), 350);
        return;
      }
      opts.onUpdate?.([...finalists, ...rest]);
    } catch {
      if (isCancelled()) return;
      if (!route.detail) route.status = 'failed';
      opts.onUpdate?.([...finalists, ...rest]);
    }
  };

  await Promise.allSettled(finalists.map(probeOne));

  // 首轮 4 条全部失败时补测下一批，避免仅因 Top4 失效就判定无片可看
  if (!winnerLocked && !opts.signal?.aborted && !finalists.some((r) => r.detail) && rest.length > 0) {
    await Promise.allSettled(rest.slice(0, 4).map(probeOne));
  }
  opts.signal?.removeEventListener('abort', onAbort);

  const ordered = [...finalists, ...rest].sort((a, b) => {
    const aOk = a.status === 'winner' ? 2 : a.detail ? 1 : 0;
    const bOk = b.status === 'winner' ? 2 : b.detail ? 1 : 0;
    if (aOk !== bOk) return bOk - aOk;
    return b.score - a.score;
  });

  // 用户主动离开：不要再回调 winner 覆盖新页面状态
  if (opts.signal?.aborted) return { winner: null, ordered };

  const winner = ordered.find((r) => r.status === 'winner') ?? ordered.find((r) => Boolean(r.detail)) ?? null;
  if (winner && !winnerLocked) {
    winner.status = 'winner';
    opts.onUpdate?.(ordered);
    opts.onWinner?.(winner, ordered);
  }
  return { winner, ordered };
}
