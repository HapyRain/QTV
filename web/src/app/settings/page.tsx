'use client';

import Link from 'next/link';
import { Header } from '@/components/header';
import { DesktopPage, useDesktopOnly } from '@/components/desktop/page';
import { ConfigIoPanel, ImagePanel, PlaybackPanel } from '@/components/source-manager';
import { ThemeSelector } from '@/components/holographic/theme-selector';
import { VISUAL_THEMES, useTheme } from '@/components/theme';
import { useAuth } from '@/components/auth';

export default function SettingsPage() {
  const desktop = useDesktopOnly();
  const { visualTheme } = useTheme();
  const { version } = useAuth();
  if (!desktop) return <div className="min-h-screen bg-page" />;

  const activeMeta = VISUAL_THEMES.find((t) => t.id === visualTheme) ?? VISUAL_THEMES[0];

  return (
    <>
      <DesktopPage
        kicker="PREFERENCES"
        title="设置"
        description="所有设置仅保存在本机，四套全息主题即时生效。"
      >
        <section className="desk-card desk-section">
          <h2>全息主题</h2>
          <p>当前：{activeMeta.name} · {activeMeta.desc}</p>
          <div className="pt-3">
            <ThemeSelector />
          </div>
        </section>

        <section className="desk-card desk-section">
          <h2>播放</h2>
          <p>这些选项对正在播放的视频立即生效。</p>
          <PlaybackPanel />
        </section>

        <section className="desk-card desk-section">
          <h2>海报与图片</h2>
          <p>海报加载失败或加载慢时，可以换一种取图方式。</p>
          <ImagePanel />
        </section>

        <section className="desk-card desk-section">
          <h2>备份与恢复</h2>
          <p>配置只保存在本机，换机前建议导出一次。</p>
          <ConfigIoPanel />
        </section>

        <section className="desk-card desk-section">
          <h2>关于</h2>
          <div className="desk-field">
            <div>
              <b>QTV</b>
              <span>版本 {version ?? '2.0.0'} · HapyRain · AGPL-3.0</span>
            </div>
            <Link href="/about" className="desk-btn">查看说明</Link>
          </div>
        </section>
      </DesktopPage>
      <Header />
    </>
  );
}
