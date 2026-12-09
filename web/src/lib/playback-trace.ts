/**
 * 播放时序诊断（仅 `?diag=1` 或设置 diag 开关时生效）。
 *
 * 目的：定位「首帧已渲染但播放头 ~9 秒后才推进」到底卡在哪一段。
 * 把每个关键节点按相对启动的时间戳打印到 console 与页面标题，
 * 用户截个图就能看出 9 秒花在「等 canplay」「等 playing」还是「play() 被挂起」。
 *
 * 生产零影响：未开启时所有函数立即返回，不留监听器、不建定时器。
 */

const QUERY_KEY = 'diag';

export function isDiagEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (new URLSearchParams(window.location.search).get(QUERY_KEY) === '1') return true;
    if (window.localStorage.getItem('qtv:diag') === '1') return true;
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return false;
}

type Mark = { t: number; label: string; extra?: Record<string, unknown> };

/** 一次播放会话的时序记录：reset() 开始新的一轮（起播 / seek / 换集） */
export class PlaybackTrace {
  private startedAt = 0;
  private marks: Mark[] = [];
  private titleBase = '';
  private enabled = false;

  constructor() {
    this.enabled = isDiagEnabled();
    if (this.enabled) {
      try {
        this.titleBase = document.title;
      } catch {
        this.titleBase = 'QTV';
      }
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** 开始一次新会话；后续 mark 的时间都相对这里 */
  reset(reason: string): void {
    if (!this.enabled) return;
    this.startedAt = performance.now();
    this.marks = [{ t: 0, label: `START(${reason})` }];
    this.flush(`START(${reason})`);
  }

  mark(label: string, extra?: Record<string, unknown>): void {
    if (!this.enabled || !this.startedAt) return;
    const t = Math.round(performance.now() - this.startedAt);
    this.marks.push({ t, label, extra });
    this.flush(`+${t}ms ${label}`);
  }

  /** 每一步都打 console，并把最后一步写进页面标题（截图即可看到卡在哪一步） */
  private flush(tail: string): void {
    const extra = this.marks.at(-1)?.extra;
    console.log(`[QTV-TRACE] ${tail}`, extra ?? '');
    try {
      // 标题只保留最后一帧，避免过长；同时给桌面壳一个可读取的全局量
      document.title = `[${tail}] ${this.titleBase}`;
      (window as unknown as { __qtvTraceStep?: string }).__qtvTraceStep = tail;
    } catch {
      /* 忽略 */
    }
  }

  /** 完整时序（含相对间隔），用于定位后一次性复制 */
  dump(): string {
    if (!this.enabled) return '';
    const lines = this.marks.map((m, i) => {
      const gap = i > 0 ? ` (+${m.t - this.marks[i - 1].t}ms)` : '';
      return `+${m.t}ms${gap}  ${m.label}${m.extra ? ' ' + JSON.stringify(m.extra) : ''}`;
    });
    return lines.join('\n');
  }
}

/** 全局单例：player-shell 内多次 rebuild 共用一份记录 */
export const playbackTrace = typeof window === 'undefined' ? null : new PlaybackTrace();

// ?diag=1 时把 dump 暴露到控制台，方便一次性复制完整时序
if (typeof window !== 'undefined' && playbackTrace?.isEnabled) {
  (window as unknown as { __qtvTrace?: () => string }).__qtvTrace = () => {
    const text = playbackTrace.dump();
    console.log(text);
    return text;
  };
}

/**
 * 定期采样 <video> 的真实状态并打印。
 *
 * 「首帧已出、readyState=4、缓冲充足，但 currentTime 死锁」这类问题，
 * 关键是要区分是**音频时钟没起**还是**视频解码/合成出帧失败**：
 *   - webkitAudioDecodedByteCount 为 0  → 音频管道没启动（音频设备/MFT 慢）
 *   - webkitDecodedFrameCount 不增长   → 视频解码或合成器卡住
 * 因此这里同时采集解码计数与音轨信息。
 * 仅在 ?diag=1 时启动；返回停止函数。
 */
export function sampleVideoState(
  video: HTMLVideoElement | null | undefined,
  label = 'sample',
  intervalMs = 500,
  durationMs = 30_000
): () => void {
  if (typeof window === 'undefined' || !video || !playbackTrace?.isEnabled) return () => {};
  const started = performance.now();
  let lastFrameCount = -1;
  const timer = window.setInterval(() => {
    const elapsed = Math.round(performance.now() - started);
    let buffered = '';
    try {
      const ranges: string[] = [];
      for (let i = 0; i < video.buffered.length; i++) {
        ranges.push(`${video.buffered.start(i).toFixed(1)}-${video.buffered.end(i).toFixed(1)}`);
      }
      buffered = ranges.join(',');
    } catch {
      buffered = 'err';
    }
    // Chromium 私有计数：判定音频/视频管道哪一侧没动
    const v = video as HTMLVideoElement & {
      webkitAudioDecodedByteCount?: number;
      webkitVideoDecodedByteCount?: number;
      webkitDecodedFrameCount?: number;
      webkitDroppedFrameCount?: number;
      audioTracks?: { length: number };
    };
    let frameDelta = 0;
    try {
      const fc = v.webkitDecodedFrameCount ?? -1;
      frameDelta = lastFrameCount >= 0 && fc >= 0 ? fc - lastFrameCount : 0;
      lastFrameCount = fc;
    } catch {
      /* 忽略 */
    }
    console.log(
      `[QTV-TRACE] ${label} +${elapsed}ms`,
      JSON.stringify({
        t: Number(video.currentTime.toFixed(2)),
        paused: video.paused,
        ready: video.readyState,
        seeking: video.seeking,
        rate: video.playbackRate,
        vol: Number(video.volume.toFixed(2)),
        muted: video.muted,
        vis: typeof document !== 'undefined' ? document.visibilityState : '?',
        audioBytes: v.webkitAudioDecodedByteCount ?? null,
        videoBytes: v.webkitVideoDecodedByteCount ?? null,
        frames: v.webkitDecodedFrameCount ?? null,
        frameDelta,
        dropped: v.webkitDroppedFrameCount ?? null,
        audioTracks: v.audioTracks?.length ?? null,
        buffered,
      })
    );
    if (elapsed >= durationMs) {
      window.clearInterval(timer);
    }
  }, intervalMs);
  return () => window.clearInterval(timer);
}
