'use client';

import { useEffect } from 'react';
import { useDesktopMode } from '@/lib/desktop';

/**
 * 桌面壳运行时：
 * - 把 `qtv-desktop` 标记挂到 <html>（由 useDesktopMode 完成）；
 * - 在客户端确认桌面/移动形态并完成首帧渲染后，移除启动期的 `qtv-preload`
 *   （由 layout 内联脚本在首帧前加上的隐藏遮罩，避免先闪一下移动端布局/浅色窗体）。
 */
export function DesktopRuntime() {
  const mode = useDesktopMode();

  useEffect(() => {
    if (mode === 'pending') return;
    let raf = 0;
    raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        document.documentElement.classList.remove('qtv-preload');
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [mode]);

  return null;
}
