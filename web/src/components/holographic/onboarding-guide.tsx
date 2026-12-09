'use client';

import { useEffect, useState } from 'react';
import { Icon } from '@/components/icon';
import { QEmblem } from './q-emblem';
import { ThemeSelector } from './theme-selector';
import { useTheme } from '@/components/theme';
import { useToast } from '@/components/toast';
import { useAppStore } from '@/lib/store';
import { syncSourceSubscription } from '@/lib/subscription-sync';
import { cn } from '@/lib/utils';

const ONBOARD_KEY = 'qtv-v2-onboarded';

export function hasCompletedOnboarding(): boolean {
  try {
    return Boolean(localStorage.getItem(ONBOARD_KEY));
  } catch {
    return true;
  }
}

export function markOnboardingDone(): void {
  try {
    localStorage.setItem(ONBOARD_KEY, '1');
  } catch {
    /* ignore */
  }
}

/**
 * QTV v2.0.0 全端首次进入交互式引导（桌面端与移动端共用）：
 * 1. 添加片源（一键粘贴订阅链接）
 * 2. 现场体验四套主题
 * 3. 三步开看速览（无技术黑话、结果导向）
 */
export function OnboardingGuide({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { visualTheme } = useTheme();
  const { toast } = useToast();
  const [step, setStep] = useState(0);
  const [subUrl, setSubUrl] = useState('');
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        markOnboardingDone();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const finish = () => {
    markOnboardingDone();
    onClose();
  };

  const handleImport = async () => {
    const trimmed = subUrl.trim();
    if (!trimmed) {
      setStep(1);
      return;
    }
    setSyncing(true);
    try {
      const store = useAppStore.getState();
      store.addSubscription(trimmed, '默认订阅');
      const res = await syncSourceSubscription(trimmed);
      if (res.vodCount + res.liveCount > 0) {
        toast(`已导入 ${res.vodCount} 个点播源与 ${res.liveCount} 个直播源`, 'success');
        setStep(1);
      } else {
        toast('未导入任何片源，请检查订阅链接后重试', 'warning');
      }
    } catch {
      toast('导入失败，请稍后在设置里再试', 'warning');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center p-4 bg-black/55 backdrop-blur-md animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="欢迎使用 QTV"
    >
      <div className="qtv-drawer-panel qtv-panel-enter relative w-full max-w-lg p-6 space-y-5">
        <button
          type="button"
          onClick={finish}
          aria-label="跳过引导"
          className="pressable absolute right-4 top-4 p-1.5 rounded-full bg-chip/70 text-muted hover:text-content"
        >
          <Icon name="close" className="w-4 h-4" />
        </button>

        {/* 步骤指示条 */}
        <div className="flex items-center gap-2">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className={cn(
                'h-1.5 rounded-full transition-all duration-300',
                i === step ? 'w-8 bg-accent' : i < step ? 'w-4 bg-accent/50' : 'w-4 bg-chip'
              )}
            />
          ))}
        </div>

        {step === 0 && (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <QEmblem theme={visualTheme} size={46} uid="onboard" />
              <div>
                <h2 className="text-lg font-black text-content">欢迎来到 QTV</h2>
                <p className="text-xs text-muted">第一步：粘贴片源订阅链接，马上开启私人影院</p>
              </div>
            </div>
            <input
              type="url"
              value={subUrl}
              onChange={(e) => setSubUrl(e.target.value)}
              placeholder="粘贴片源订阅链接（也可以先跳过，稍后再添加）"
              className="w-full rounded-2xl border border-line/80 bg-chip/60 px-4 py-3 text-sm text-content placeholder:text-faint focus:border-accent focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              <button type="button" onClick={() => setStep(1)} className="btn-ghost btn-sm">
                稍后再说
              </button>
              <button type="button" disabled={syncing} onClick={handleImport} className="btn-primary !px-5 !py-2.5 text-xs">
                {syncing ? '正在导入…' : subUrl.trim() ? '一键导入并继续' : '下一步'}
              </button>
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-black text-content">挑选你喜欢的氛围</h2>
              <p className="text-xs text-muted mt-0.5">四套风格实时生效，以后随时可以在设置里切换</p>
            </div>
            <ThemeSelector compact />
            <div className="flex items-center justify-between gap-2 pt-1">
              <button type="button" onClick={() => setStep(0)} className="btn-ghost btn-sm">
                上一步
              </button>
              <button type="button" onClick={() => setStep(2)} className="btn-primary !px-5 !py-2.5 text-xs">
                下一步
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-black text-content">一切就绪，轻松开看</h2>
              <p className="text-xs text-muted mt-0.5">三个小技巧，让每次观影都更顺手</p>
            </div>
            <div className="space-y-2.5 text-xs">
              <div className="rounded-2xl bg-chip/60 px-4 py-3 flex items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                  <Icon name="search" className="w-4 h-4" />
                </span>
                <div>
                  <div className="font-bold text-content">搜片自动挑最快高清线路</div>
                  <div className="text-faint mt-0.5">不用手动翻资源站，点中想看的片子直接选集开播</div>
                </div>
              </div>
              <div className="rounded-2xl bg-chip/60 px-4 py-3 flex items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                  <Icon name="sparkles" className="w-4 h-4" />
                </span>
                <div>
                  <div className="font-bold text-content">用 Q 放映机贯穿每一页</div>
                  <div className="text-faint mt-0.5">电脑端下拉回首页、左拉回上一页；手机端按住底部的 Q 即可唤出轮盘切页</div>
                </div>
              </div>
              <div className="rounded-2xl bg-chip/60 px-4 py-3 flex items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                  <Icon name="tv" className="w-4 h-4" />
                </span>
                <div>
                  <div className="font-bold text-content">多端体验一致</div>
                  <div className="text-faint mt-0.5">所有片源、收藏与观看进度都保存在本机，打开即看</div>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <button type="button" onClick={() => setStep(1)} className="btn-ghost btn-sm">
                上一步
              </button>
              <button type="button" onClick={finish} className="btn-primary !px-6 !py-2.5 text-xs">
                开始体验 QTV
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
