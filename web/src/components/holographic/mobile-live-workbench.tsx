'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { api } from '@/lib/client-api';
import { copyToClipboard } from '@/lib/clipboard';
import { requestShowSettings } from '@/components/header';
import { LiveChannelList, type LiveChannelItem } from '@/components/live-channel-list';
import { LiveEpgPanel } from '@/components/live-epg-panel';
import { Spinner } from '@/components/states';
import { allLiveSources, useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import { SmartImage } from '@/components/smart-image';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';

const LivePlayer = dynamic(() => import('@/components/live-player').then((m) => m.LivePlayer), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" />
    </div>
  ),
});

/**
 * 移动端全息投影内嵌电视直播工作台：
 * 直接运行在五槽 Q 底座全息投影画布内，选台与切源不会跳出全息底栏。
 */
export function MobileLiveWorkbench() {
  const { toast } = useToast();
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);
  const liveEnvSources = useAppStore((s) => s.liveEnvSources);
  const liveSubscriptions = useAppStore((s) => s.liveSubscriptions);
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const volumeBoost = useAppStore((s) => s.volumeBoost);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const [currentChannel, setCurrentChannel] = useState<LiveChannelItem | undefined>(undefined);
  const [panelMode, setPanelMode] = useState<'channels' | 'epg'>('channels');
  const [logoFailed, setLogoFailed] = useState(false);

  const filteredRef = useRef<LiveChannelItem[]>([]);
  const currentChannelRef = useRef<LiveChannelItem | undefined>(undefined);
  const lastChannelRef = useRef<LiveChannelItem | null>(null);

  const sources = useMemo(() => {
    const selected = new Set(liveSelectedUrls);
    return allLiveSources({ liveEnvSources, liveSubscriptions }).filter((s) => selected.has(s.url));
  }, [liveSelectedUrls, liveEnvSources, liveSubscriptions]);

  const playlistQueries = useQueries({
    queries: sources.map((source) => ({
      queryKey: ['livePlaylist', source.url],
      queryFn: () => api.livePlaylist(source.url),
      enabled: sources.length > 0,
      staleTime: 10 * 60_000,
    })),
  });

  const loadedSources = playlistQueries.filter((q) => q.data).length;
  const failedCount = playlistQueries.filter((q) => q.isError).length;
  const isLoading = sources.length > 0 && playlistQueries.some((q) => q.isLoading);
  const playlistSignature = playlistQueries.map((q) => q.dataUpdatedAt).join('|');

  const { channels, groups } = useMemo(() => {
    const list: LiveChannelItem[] = [];
    const seen = new Set<string>();
    playlistQueries.forEach((q, i) => {
      if (!q.data) return;
      const source = sources[i];
      if (!source) return;
      for (const c of q.data.channels) {
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        list.push({ ...c, epg: source.epg, sourceUrl: source.url });
      }
    });
    const groupList = [...new Set(list.map((c) => c.group).filter((g): g is string => Boolean(g)))].sort(
      (a, b) => a.localeCompare(b, 'zh')
    );
    return { channels: list, groups: groupList };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playlistSignature, sources]);

  useEffect(() => {
    setLogoFailed(false);
  }, [currentChannel?.url]);

  useEffect(() => {
    currentChannelRef.current = currentChannel;
  }, [currentChannel]);

  const selectChannel = useCallback((c: LiveChannelItem) => {
    const cur = currentChannelRef.current;
    if (cur && cur.url !== c.url) lastChannelRef.current = cur;
    setCurrentChannel(c);
    useAppStore.getState().addLiveRecent({
      url: c.url,
      name: c.name,
      logo: c.logo,
      group: c.group,
      tvgId: c.tvgId,
      epg: c.epg,
      sourceUrl: c.sourceUrl,
    });
  }, []);

  const handleFilteredChange = useCallback((list: LiveChannelItem[]) => {
    filteredRef.current = list;
  }, []);

  const switchChannelByOffset = useCallback(
    (delta: 1 | -1) => {
      const list = filteredRef.current;
      if (list.length === 0) return;
      const nowUrl = currentChannelRef.current?.url || '';
      const idx = list.findIndex((c) => c.url === nowUrl);
      const next =
        idx === -1 ? (delta === 1 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
      selectChannel(list[next]);
    },
    [selectChannel]
  );

  const goPrevChannel = useCallback(() => switchChannelByOffset(-1), [switchChannelByOffset]);
  const goNextChannel = useCallback(() => switchChannelByOffset(1), [switchChannelByOffset]);

  const backToPrevChannel = useCallback(() => {
    const prev = lastChannelRef.current;
    if (!prev) return;
    lastChannelRef.current = null;
    selectChannel(prev);
  }, [selectChannel]);

  const currentUrl = currentChannel?.url || '';
  const logo = currentChannel?.logo;
  const isFavorite = currentChannel ? liveFavorites.includes(currentChannel.url) : false;

  return (
    <section aria-label="电视直播" className="space-y-3">
      {/* 16:9 悬浮影院播放器卡片 */}
      <div className="rounded-2xl overflow-hidden border border-line/70 bg-card/85 shadow-card backdrop-blur-xl">
        <div className="relative aspect-video w-full bg-black overflow-hidden">
          {currentUrl ? (
            <LivePlayer
              url={currentUrl}
              title={currentChannel?.name || '电视直播'}
              onPrevChannel={goPrevChannel}
              onNextChannel={goNextChannel}
              volumeBoost={volumeBoost}
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center gap-2.5 px-5 text-center qtv-live-idle">
              <div className="flex items-center gap-2 rounded-full bg-white/10 px-3 py-1">
                <span className="live-dot" />
                <span className="text-[11px] font-semibold text-white/90 tracking-wider">LIVE 电视中心</span>
              </div>
              <p className="text-white/70 text-xs leading-relaxed max-w-xs">
                {sources.length === 0
                  ? liveEnvSources.length + liveSubscriptions.length > 0
                    ? '当前直播源未勾选启用，请先开启'
                    : '尚未配置直播源，添加后即可观看卫视频道'
                  : isLoading
                    ? `正在同步频道列表... ${loadedSources}/${sources.length} 个源`
                    : `已就绪 ${channels.length} 个频道，点按下方列表即刻开播`}
              </p>
              {sources.length === 0 && (
                <button
                  type="button"
                  onClick={() => requestShowSettings('sources')}
                  className="btn-primary btn-sm"
                >
                  <Icon name="plus" className="w-3.5 h-3.5" />
                  配置直播源
                </button>
              )}
            </div>
          )}
        </div>

        {/* 紧凑控制条 */}
        <div className="px-3 py-2 flex items-center justify-between gap-2 bg-surface-raised/90 border-t border-line/60">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="w-7 h-7 shrink-0 rounded-lg bg-chip flex items-center justify-center overflow-hidden">
              {logo && !logoFailed ? (
                <SmartImage
                  url={logo}
                  mode={imageProxyMode}
                  customProxy={customImageProxy}
                  alt=""
                  className="w-full h-full object-contain"
                  onExhausted={() => setLogoFailed(true)}
                />
              ) : (
                <Icon name="tv" className="w-3.5 h-3.5 text-accent" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {currentChannel && <span className="live-dot shrink-0" />}
                <div className="text-xs font-bold text-content truncate">
                  {currentChannel ? currentChannel.name : '请选择下方频道'}
                </div>
              </div>
              <div className="text-[10px] text-faint truncate">
                {currentChannel?.group || (channels.length > 0 ? `共 ${channels.length} 个频道在线` : '待加载频道')}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {currentChannel && (
              <>
                <button
                  type="button"
                  onClick={backToPrevChannel}
                  aria-label="回看上一频道"
                  className={cn(
                    'pressable rounded-lg p-1.5',
                    lastChannelRef.current ? 'text-muted bg-chip/70' : 'text-faint/35'
                  )}
                >
                  <Icon name="undo" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={goPrevChannel}
                  aria-label="上一台"
                  className="pressable rounded-lg p-1.5 bg-chip/70 text-muted"
                >
                  <Icon name="chevronLeft" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={goNextChannel}
                  aria-label="下一台"
                  className="pressable rounded-lg p-1.5 bg-chip/70 text-muted"
                >
                  <Icon name="chevronRight" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => useAppStore.getState().toggleLiveFavorite(currentChannel.url)}
                  aria-label={isFavorite ? '取消收藏' : '收藏频道'}
                  className={cn('pressable rounded-lg p-1.5 bg-chip/70', isFavorite ? 'text-warning' : 'text-muted')}
                >
                  <Icon name="star" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyToClipboard(currentChannel.url);
                    if (ok) toast('直播流地址已复制', 'success');
                  }}
                  aria-label="复制流地址"
                  className="pressable rounded-lg p-1.5 bg-chip/70 text-muted"
                >
                  <Icon name="copy" className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setPanelMode((m) => (m === 'channels' ? 'epg' : 'channels'))}
              className={cn(
                'pressable rounded-lg px-2.5 py-1.5 text-[11px] font-semibold',
                panelMode === 'epg' ? 'bg-accent text-on-accent' : 'bg-chip text-muted'
              )}
            >
              {panelMode === 'epg' ? '选台' : '节目单'}
            </button>
          </div>
        </div>
      </div>

      {/* 频道列表 / EPG 面板：没有任何直播源时整块收起，只留上方配置入口 */}
      {sources.length > 0 && (
      <div className="rounded-2xl border border-line/70 bg-card/82 backdrop-blur-xl overflow-hidden flex flex-col min-h-[340px] max-h-[52dvh]">
        {panelMode === 'epg' && currentChannel ? (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-content">{currentChannel.name} · 节目单</h3>
              <button
                type="button"
                onClick={() => setPanelMode('channels')}
                className="text-xs font-medium text-accent"
              >
                返回频道列表
              </button>
            </div>
            <LiveEpgPanel epgUrl={currentChannel.epg} tvgId={currentChannel.tvgId} />
          </div>
        ) : isLoading && channels.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 py-12">
            <Spinner size="lg" />
            <span className="text-xs text-faint">正在加载频道列表...</span>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col">
            <LiveChannelList
              channels={channels}
              groups={groups}
              currentUrl={currentUrl}
              onSelect={selectChannel}
              onFilteredChange={handleFilteredChange}
            />
            {failedCount > 0 && (
              <div className="text-[11px] text-faint px-3 py-2 border-t border-line/60 flex items-center justify-between shrink-0">
                <span>{failedCount} 个源拉取失败 · 已启用 {sources.length} 个直播源</span>
                <button
                  type="button"
                  onClick={() => requestShowSettings('sources')}
                  className="text-accent font-medium"
                >
                  管理直播源
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      )}
    </section>
  );
}
