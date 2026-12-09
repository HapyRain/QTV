<div align="center">
  <img src="web/public/icons/icon-192.png" width="88" height="88" alt="QTV Logo" />
  <h1>QTV</h1>
  <p>一枚贯穿始终的放映机，一套完全跑在本机的跨平台影视与直播播放器。</p>
  <p>
    <img src="https://img.shields.io/badge/Version-2.0.0-4285F4" alt="Version 2.0.0" />
    <img src="https://img.shields.io/badge/Android-8.0%2B-3DDC84?logo=android&logoColor=white" alt="Android 8.0+" />
    <img src="https://img.shields.io/badge/iOS-15.0%2B-000000?logo=apple&logoColor=white" alt="iOS 15.0+" />
    <img src="https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=windows&logoColor=white" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/License-AGPL--3.0-blue" alt="License AGPL-3.0" />
  </p>
  <p>
    <a href="https://github.com/HapyRain/QTV/actions/workflows/build-mobile.yml"><img src="https://github.com/HapyRain/QTV/actions/workflows/build-mobile.yml/badge.svg" alt="Build" /></a>
    <a href="https://github.com/HapyRain/QTV/releases"><img src="https://img.shields.io/github/v/release/HapyRain/QTV?display_name=tag" alt="Release" /></a>
  </p>
  <img src="docs/social-preview.png" alt="QTV 2.0" />
</div>

## QTV 是什么

QTV 是一款不依赖远程服务端的影视点播与电视直播客户端。

Android、iOS 和 Windows 共用同一套 Next.js 前端，跨域请求、片源聚合、直播代理和离线落盘全部收在各端自带的本地 API 引擎里。装好就能用，不建库，不登录，也不需要自己搭后端。

到了 2.0，我们把传统软件里层层叠叠的导航栏、返回键和工具条拆掉了，只留下一枚叫 **Q** 的「放映机」，让它陪你从首页一直走到正在播放的画面里。

## 实机预览

### Windows 桌面端

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop/01-home-obsidian.jpg" alt="桌面端待机首页（液态曜石）" />
      <br /><sub>液态曜石 · 居中 Q 与待机棱镜蝶</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop/02-projection-optical.jpg" alt="桌面端顶边投幕（光刻影院）" />
      <br /><sub>光刻影院 · 顶边 Q 投幕与热门片单</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop/03-compass-gemini.jpg" alt="桌面端四向拖拽罗盘（星晖白昼）" />
      <br /><sub>星晖白昼 · 拖拉 Q 唤出四向空间罗盘</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop/04-live-precision.jpg" alt="桌面端直播工作台（精密仪光）" />
      <br /><sub>精密仪光 · 电视直播导播工作台</sub>
    </td>
  </tr>
</table>

### 移动端（Android / iOS）

<table>
  <tr>
    <td align="center" width="20%">
      <img src="docs/screenshots/mobile/01-search-gemini.jpg" alt="移动端搜片投幕（星晖白昼）" />
      <br /><sub>星晖白昼<br />底部投幕搜片</sub>
    </td>
    <td align="center" width="20%">
      <img src="docs/screenshots/mobile/02-home-obsidian.jpg" alt="移动端首页（液态曜石）" />
      <br /><sub>液态曜石<br />待机棱镜蝶</sub>
    </td>
    <td align="center" width="20%">
      <img src="docs/screenshots/mobile/03-home-precision.jpg" alt="移动端首页（精密仪光）" />
      <br /><sub>精密仪光<br />网格光脉首页</sub>
    </td>
    <td align="center" width="20%">
      <img src="docs/screenshots/mobile/04-wheel-optical.jpg" alt="移动端按住四向轮盘（光刻影院）" />
      <br /><sub>光刻影院<br />按住展开轮盘</sub>
    </td>
    <td align="center" width="20%">
      <img src="docs/screenshots/mobile/05-settings-optical.jpg" alt="移动端主题与设置（光刻影院）" />
      <br /><sub>光刻影院<br />主题与片库设置</sub>
    </td>
  </tr>
</table>

## 2.0 的样子

### 一枚贯穿始终的 Q 放映机

- **Windows 桌面端**：启动时窗口透出桌面，Q 落在画面中央，像一盏刚点亮的放映头。开始搜片后，它升到顶边，向下铺开一束柔和的光幕；进入播放页，左上角不再挂着突兀的返回按钮，Q 自己把光收暗，退到画面之外，只有你伸手拉它时才重新亮起——**往下拉回首页，往左拉回上一页**。
- **Android / iOS 移动端**：把同样的思路翻过来交给拇指。Q 落在底部中央，向上投出画面；**按住 Q** 就会在指尖扇形展开四向轮盘（**设置 · 推荐 · 首页 · 返回**），不用在一堆底部标签之间来回够。
- **开播衔接与线路竞速**：搜片时多源并发流式返回，自动筛选可用线路与清晰度；点下「开始播放」时不再生硬黑屏跳转，页面被收进 Q 放映机里完成一次过渡，同时提前拉起视频流，弱网下的等待会温和很多。

### 四套可以随时切换的主题

在设置里可以即时切换，每一套都有自己的材质、Q 造型与首页待机微光。待机点缀只在首页安静下来后缓缓出现，一旦开始搜片或切换页面，它们会立刻退场，不打扰正事。

| 主题 | 气质 | Q 标识 | 待机微光 |
| :--- | :--- | :--- | :--- |
| **星晖白昼**（默认） | 浅色白瓷棱镜玻璃，清亮克制 | 白瓷环与四角星芒 | 彩虹棱镜光泡与细星轨 |
| **光刻影院** | 暗房胶片黑金，低反差暖光 | 徕卡式光圈刻度环 | 偶尔划过夜空的细长流星 |
| **液态曜石** | 深邃玻璃折射，青紫微光 | 轨道星环棱镜 | 会停落在 Q 边缘的 2.5D 棱镜蝶 |
| **精密仪光** | 硬件仪器面板与 40px 校准网格 | 六边形信号橙方核 | 沿网格地缝缓流的暖橙光脉 |

### 看不见的地方同样认真

- **三端一致的本地引擎**
  - **Android**：Kotlin + WebView，通过 `shouldInterceptRequest` 与 OkHttp 本地承接 `/api/*`，支持 MediaStore 流式下载与本地离线播放。
  - **iOS**：Swift + WKWebView，内置 `127.0.0.1` 本地回环服务，保住固定的 Origin 与 IndexedDB 缓存，并接入 AVPlayer 播放 HLS。
  - **Windows**：Electron 透明无边框窗口 + 本地 Node HTTP 服务，支持窗口置顶、迷你窗、托盘常驻与本地 MP4 缓存回放。
- **播放与缓存链路**
  - HLS 断点续传基于 `cache.keys()` 集合扫描，AES 密钥单次导入复用；视频预取改用前缀和与二分查找计算窗口；客户端拖动进度条断开连接时，本地代理会立刻中止上游请求，不拖死后续分片。
  - 三端去广告逻辑统一采用保守策略：保留 `#EXT-X-KEY` 与 `#EXT-X-MAP`，遇到无显式 `IV` 的 AES-128 加密流自动跳过裁剪，避免破坏解密。
- **直播、EPG 与内网边界**
  - 支持 M3U / M3U8 直播订阅、并发测活与 XMLTV（含 gzip）节目单；当前与下档节目检索使用二分查找。
  - 代理接口默认拦截所有私有与保留网段。若你在家里自建了局域网 IPTV（如 `192.168.x.x` 或 `udpxy`），可在客户端设置中手动打开**「允许内网直播源」**——该开关只放行直播相关接口的局域网段，点播代理 `/api/proxy`、本机回环与链路本地元数据地址仍保持严格隔离。

## 平台与获取

前往 [Releases](https://github.com/HapyRain/QTV/releases) 或 [Actions](https://github.com/HapyRain/QTV/actions/workflows/build-mobile.yml) 获取构建产物：

| 平台 | 当前状态 | 系统要求 | 安装形态 |
| :--- | :--- | :--- | :--- |
| **Android** | 已支持 | Android 8.0 (API 26)+ | `QTV-2.0.0-Android.apk` 直接安装 |
| **Windows** | 已支持 | Windows 10 / 11 (x64) | `QTV-2.0.0-Windows-x64.exe`（安装包）/ `QTV-2.0.0-Windows-Portable-x64.exe`（便携版） |
| **iOS / iPadOS** | 源码已对齐 | iOS 15.0+ | 需使用 Xcode 自行签名构建 |
| **macOS / Linux** | 规划中 | — | 暂未发布 |

> **关于 iOS**：仓库不提供预编译 `.ipa` 或签名分发包。iOS 工程已与 Android / Windows 同步至 2.0.0，可在 macOS 上打开 `ios/QTV.xcodeproj` 配置个人证书后直接真机编译安装。

## 首次使用

QTV 不内置任何影视资源。安装打开后：

1. 点击首页左下角片源状态入口（或进入**设置 → 片源管理**）。
2. 粘贴聚合订阅链接（支持 QTV 源列表与 TVBox JSON），或手动添加 CMS 点播源、M3U 直播源与 XMLTV 节目单地址。
3. 所有片源、收藏、观看记录与片头片尾标记都只保存在本机，支持整机配置导出与恢复。

## 从源码构建

### 环境要求

- **前端资源**：Node.js 20+
- **Android**：JDK 17、Android SDK (API 36)
- **Windows**：Windows 10/11、PowerShell 7 (`pwsh`)、Node.js 20+
- **iOS**：macOS 15+、Xcode 16+

### 1. 导出三端共用前端

```powershell
cd web
npm ci
npm run lint
npm run typecheck
npm test

cd ..
node scripts/build-web.mjs
```

导出脚本会自动将静态产物同步至 `app/src/main/assets/www`、`ios/QTV/Resources/www` 与 `windows/www`。

### 2. 构建各平台客户端

**Android**

```powershell
./gradlew :app:testDebugUnitTest :app:assembleDebug
```

**Windows**

```powershell
cd windows
npm ci
npm test
npx electron-builder --win --x64
```

也可以直接运行一键打包脚本（含前端导出）：

```powershell
pwsh -NoProfile -File scripts/build-windows.ps1
```

**iOS**

```bash
cd ios
xcodebuild -project QTV.xcodeproj -scheme QTV -configuration Release \
  -sdk iphoneos -derivedDataPath build \
  CODE_SIGN_IDENTITY="" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO clean build
```

## 仓库结构

```text
.
├─ app/                        Android 工程（Kotlin + WebView + 本地 API）
├─ ios/                        iOS 工程（Swift + WKWebView + 本地回环服务）
├─ windows/                    Windows 桌面端（Electron 透明壳 + Node 本地服务）
│  ├─ main.mjs                   窗口生命周期、托盘、置顶/迷你窗与下载桥
│  ├─ preload.cjs                受限 contextBridge（QTVDesktop / QTV）
│  ├─ local-api-server.mjs       本地回环代理、缓存、去广告与 SSRF 边界
│  └─ local-api-server.test.mjs  本地 API 契约与安全边界测试
├─ web/                        三端共用前端（Next.js + React + TypeScript）
│  ├─ src/app/                   页面路由与主题光学样式（holographic.css）
│  ├─ src/components/            Q 放映机、桌面与移动工作台、播放器壳
│  └─ src/lib/                   线路竞速、HLS 缓存下载、预取与 XMLTV 解析
├─ scripts/                    前端导出、Windows 打包与本地冒烟脚本
└─ docs/                       封面图、实机截图与 v2.0.0 发布说明
```

## 兼容性说明

- 覆盖安装可直接继承旧版本的片源配置、订阅链接、观看历史与本地缓存目录。
- 包名与标识符：Android / iOS 为 `org.qtv.app`，Windows 为 `org.qtv.desktop`。
- 配置导入向下兼容 `LibreTV-Settings` 备份与 `LibreTV-SourceList` 订阅；原生桥保留 `window.QTV` 与 `window.LJJTV` 兼容别名。

## 致谢与免责声明

- 前端基础衍生自 [LibreTV](https://github.com/LibreSpark/LibreTV)，遵循 [AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html) 开源协议。
- 播放与运行时依赖 [ArtPlayer](https://artplayer.org/)、[hls.js](https://github.com/video-dev/hls.js)、[Next.js](https://nextjs.org/) 与 [Electron](https://www.electronjs.org/)。
- **免责声明**：QTV 仅作为本地播放器与公开网络接口检索工具，不制作、不存储、不分发任何音视频内容。所有数据均来源于用户自行配置的第三方站点，相关版权与合规责任由使用者自行承担。
