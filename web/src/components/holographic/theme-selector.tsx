'use client';

import { VISUAL_THEMES, useTheme, type VisualTheme } from '@/components/theme';
import { cn } from '@/lib/utils';

/**
 * 四套原创主题可视化选择器（Windows 设置页与移动端设置抽屉共用）
 */
export function ThemeSelector({ compact = false }: { compact?: boolean }) {
  const { visualTheme, setVisualTheme } = useTheme();

  return (
    <div className={cn('grid gap-2.5', compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4')}>
      {VISUAL_THEMES.map((item) => {
        const active = visualTheme === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => setVisualTheme(item.id as VisualTheme)}
            className={cn(
              'pressable text-left rounded-2xl border p-3 transition-all',
              active
                ? 'border-accent bg-accent/12 ring-1 ring-accent/40 shadow-sm'
                : 'border-line/70 bg-chip/55 hover:border-line hover:bg-hover/60'
            )}
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-1">
                {item.swatches.map((hex, i) => (
                  <span
                    key={i}
                    className="w-3.5 h-3.5 rounded-full ring-1 ring-black/15"
                    style={{ background: hex }}
                  />
                ))}
              </div>
              {active && (
                <span className="text-[10px] font-bold text-accent">已启用</span>
              )}
            </div>
            <div className="text-xs font-bold text-content">{item.name}</div>
            <div className="text-[10px] text-faint mt-0.5 leading-snug line-clamp-2">{item.desc}</div>
          </button>
        );
      })}
    </div>
  );
}
