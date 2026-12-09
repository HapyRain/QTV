/**
 * 桌面端「竞速完成 → 吸入放映机 → 校准归位 → 开光放映」跨页衔接令牌。
 * 仅用于同标签页极短窗口（5 秒内）衔接动画，读后即焚，不影响刷新/直链进入播放页。
 */

const HANDOFF_KEY = 'qtv:cinema-launch-handoff';
const HANDOFF_TTL_MS = 5000;

export interface CinemaLaunchHandoff {
  at: number;
  title?: string;
}

export function markCinemaLaunchHandoff(title?: string): void {
  if (typeof window === 'undefined') return;
  try {
    const payload: CinemaLaunchHandoff = { at: Date.now(), title };
    sessionStorage.setItem(HANDOFF_KEY, JSON.stringify(payload));
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 读取并立即消费衔接令牌；超时或不存在返回 null */
export function consumeCinemaLaunchHandoff(): CinemaLaunchHandoff | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(HANDOFF_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(HANDOFF_KEY);
    const parsed = JSON.parse(raw) as Partial<CinemaLaunchHandoff>;
    if (typeof parsed.at !== 'number' || Date.now() - parsed.at > HANDOFF_TTL_MS) {
      return null;
    }
    return { at: parsed.at, title: parsed.title };
  } catch {
    return null;
  }
}
