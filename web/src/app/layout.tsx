import type { Metadata, Viewport } from 'next';
import './globals.css';
import './desktop.css';
import './holographic.css';
import { Providers } from '@/components/providers';
import { DesktopRuntime } from '@/components/desktop/desktop-runtime';

export const metadata: Metadata = {
  title: {
    default: 'QTV - 私人影视与直播聚合影院',
    template: '%s - QTV',
  },
  description:
    'QTV 是一个跨平台影视与电视直播聚合播放器：全息交互界面、多源聚合搜索、直播频道、离线缓存，全部在本机播放，无需注册。',
  applicationName: 'QTV',
  appleWebApp: {
    capable: true,
    title: 'QTV',
    statusBarStyle: 'black-translucent',
  },
  formatDetection: {
    telephone: false,
    date: false,
    address: false,
    email: false,
    url: false,
  },
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '48x48' },
      { url: '/icons/icon-96.png', sizes: '96x96', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  // 与首屏默认（星晖白昼 --c-page #f5f3ee 的近似值）一致即可。
  // 注意：桌面壳是真透明窗，页面首帧的底色会直接露出来，所以窗口显示时机
  // 由主进程等 notifyBootFrame 控制（见 windows/main.mjs），这里只影响浏览器。
  themeColor: '#f4f7ff',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" data-qtv-theme="gemini" suppressHydrationWarning>
      <head>
        {/* 首屏前同步四主题与亮暗类，默认采用「星晖白昼」浅色主题，零闪烁。
            桌面形态判定必须与 desktop.ts 的 isDesktopShell() 一致：不能只看
            window.QTVDesktop——preload 注入可能晚于首帧脚本，实测首帧时它为
            undefined，导致 qtv-booting/透明规则都没挂上，启动会闪一块浅色底板。
            因此补上 Electron UA 兜底。 */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var d=document.documentElement;var v=localStorage.getItem('qtv-visual-theme')||'gemini';if(v!=='gemini'&&v!=='optical'&&v!=='liquid'&&v!=='precision')v='gemini';d.setAttribute('data-qtv-theme',v);d.classList.toggle('dark',v!=='gemini');var desk=(window.QTVDesktop&&window.QTVDesktop.isDesktop)||/Electron/i.test(navigator.userAgent||'');if(desk){d.classList.add('qtv-desktop');d.classList.add('qtv-preload');if(location.pathname==='/'&&!/[?&]s=/.test(location.search)){d.classList.add('qtv-booting');}setTimeout(function(){d.classList.remove('qtv-preload');d.classList.remove('qtv-booting');},6000);}}catch(e){}})()",
          }}
        />
      </head>
      <body>
        <Providers>
          {children}
          <DesktopRuntime />
        </Providers>
      </body>
    </html>
  );
}
