/**
 * QTV for Windows - Native Electron Main Process
 * Features:
 * - Frameless Windows 11 Mica/Acrylic Window with custom caption controls
 * - Embedded 127.0.0.1 LocalApi HTTP server (zero external backend required)
 * - Always-on-Top Pin & 16:9 Floating Mini-Player Mode
 * - Native Chunked Stream-to-Disk MP4 Downloader (saves directly to Videos\QTV)
 * - System Tray & Window Bounds Persistence
 */

import { app, BrowserWindow, dialog, ipcMain, screen, shell, Tray, Menu, nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLocalServer } from './local-api-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Hardware video decoding & smooth compositing flags for Windows
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,HardwareMediaKeyHandling');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
// 播放器窗口不能被 Chromium 判成“被遮挡/后台”而降频：透明窗和托盘隐藏最容易触发
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let mainWindow = null;
let tray = null;
let serverPort = 18689;
let isMiniMode = false;
let normalBounds = { width: 1440, height: 900 };
// 只有托盘「退出」/app.quit() 才真正退出，关窗默认只是隐藏到托盘
let isQuitting = false;
/**
 * 是否处于系统全屏。必须自己维护而不是每次读 isFullScreen()：
 * Electron 在 resize 回调触发时，isFullScreen() 可能还没更新为 true，
 * 会让进入全屏那次 resize 把屏幕尺寸当成"正常窗口尺寸"记下来。
 */
let inFullscreenFlag = false;
let stateSaveTimer = null;
const activeDownloads = new Map();

// Windows 通知/任务栏身份：不设置时安装在 NSIS 里的应用与便携版会显示成两个不同应用
try { app.setAppUserModelId('org.qtv.desktop'); } catch { /* ignore */ }

/** 退出/渲染进程崩溃时释放未完成的下载句柄并删除半截文件 */
function abortAllDownloads() {
  for (const item of activeDownloads.values()) {
    try { fs.closeSync(item.fd); } catch { /* 已关闭 */ }
    try { fs.unlinkSync(item.targetPath); } catch { /* ignore */ }
  }
  activeDownloads.clear();
}

function getStateFilePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(getStateFilePath(), 'utf-8');
    const parsed = JSON.parse(raw);
    // 自愈：旧版本曾把全屏/中间态尺寸写进状态文件，表现为 960x560（正好是
    // minWidth/minHeight）贴在左上角。这种值明显不是用户的真实选择，直接丢弃，
    // 改用默认尺寸并居中，避免用户被"卡在小窗口"里出不来。
    const looksLikeMinSize =
      parsed.width <= 970 && parsed.height <= 570 && !parsed.isMaximized;
    if (looksLikeMinSize) return { width: 1440, height: 900, isMaximized: false };
    if (parsed.width >= 1024 && parsed.height >= 640) {
      try {
        // 上次的显示器可能已经拔掉：窗口落在屏幕外时丢弃坐标，让系统重新居中
        const areas = screen.getAllDisplays().map((d) => d.workArea);
        const visible = areas.some(
          (a) =>
            parsed.x + parsed.width > a.x + 80 &&
            parsed.x < a.x + a.width - 80 &&
            parsed.y + 40 > a.y &&
            parsed.y < a.y + a.height - 40
        );
        if (!visible) {
          delete parsed.x;
          delete parsed.y;
        }
        const primary = screen.getPrimaryDisplay().workArea;
        parsed.width = Math.min(parsed.width, primary.width);
        parsed.height = Math.min(parsed.height, primary.height);
      } catch {
        /* 显示器信息不可用时用原值 */
      }
      return parsed;
    }
  } catch {
    /* ignore */
  }
  return { width: 1440, height: 900, isMaximized: false };
}

function saveWindowState(reason = '') {
  if (stateSaveTimer) {
    clearTimeout(stateSaveTimer);
    stateSaveTimer = null;
  }
  if (!mainWindow || isMiniMode) return;
  try {
    const isMaximized = mainWindow.isMaximized();
    // 全屏/最大化/最小化时都不能取 getBounds()：全屏下它是屏幕尺寸，最小化下是
    // 还原前的临时坐标，写进文件后下次启动就会变成"小窗口贴在左上角"。
    // 这几种状态一律保存最后一次正常的 normalBounds。
    // 注意用 window 上的自维护全屏标志（__qtvInFullscreen），isFullScreen()
    // 在 resize 同拍可能还没更新。
    const fsNow = mainWindow.isFullScreen() || inFullscreenFlag;
    const transient = isMaximized || mainWindow.isMinimized() || fsNow;
    const bounds = transient ? normalBounds : mainWindow.getBounds();
    // 防御：几何明显异常（过小/负坐标）时不覆盖已有状态，避免把坏值固化下来
    if (!bounds || bounds.width < 400 || bounds.height < 300) return;
    globalThis.__qtvGeoLog?.(
      `saveWindowState(${reason}) transient=${transient} normal=${JSON.stringify(normalBounds)}`
    );
    fs.writeFileSync(
      getStateFilePath(),
      JSON.stringify({ ...bounds, isMaximized }),
      'utf-8'
    );
  } catch {
    /* ignore */
  }
}

function scheduleWindowStateSave() {
  if (stateSaveTimer) clearTimeout(stateSaveTimer);
  // 拖动/缩放会连发高频 resize，落盘防抖 300ms
  stateSaveTimer = setTimeout(() => {
    stateSaveTimer = null;
    saveWindowState();
  }, 300);
}

function getDefaultDownloadDir() {
  const videosDir = app.getPath('videos') || path.join(os.homedir(), 'Videos');
  const qtvDir = path.join(videosDir, 'QTV');
  fs.mkdirSync(qtvDir, { recursive: true });
  return qtvDir;
}

/** shell.openPath 是异步的（返回错误串），同步回包前只能先做存在性校验 */
function revealPath(target) {
  shell
    .openPath(target)
    .then((err) => {
      if (err) console.error('[QTV] 打开失败:', target, err);
    })
    .catch((err) => console.error('[QTV] 打开失败:', target, err?.message || err));
}

/** 打开下载目录；失败返回空串 */
function openDownloadDir() {
  try {
    const dir = getDefaultDownloadDir();
    revealPath(dir);
    return dir;
  } catch (err) {
    console.error('[QTV] 打开缓存目录失败:', err?.message || err);
    return '';
  }
}

/** 同名文件不覆盖：追加 (1)、(2)…，避免下载第二集时把已存在的那一集冲掉 */
function uniqueTargetPath(dir, filename) {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  for (let i = 1; fs.existsSync(candidate); i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
  }
  return candidate;
}

/** 只允许打开下载目录内的文件：渲染层传来的路径不可信，出界一律拒绝 */
function openDownloadedFile(target) {
  try {
    const dir = getDefaultDownloadDir();
    const norm = (p) => path.resolve(p).toLowerCase();
    const file = norm(String(target || ''));
    if (!file.startsWith(norm(dir) + path.sep)) return false;
    if (!fs.statSync(file).isFile()) return false;
    revealPath(file);
    return true;
  } catch (err) {
    console.error('[QTV] 打开缓存文件失败:', target, err?.message || err);
    return false;
  }
}

function serverPortFile() {
  return path.join(app.getPath('userData'), 'server-port.json');
}

/** 复用上次端口：localStorage / IndexedDB / CacheStorage 都按 origin（含端口）隔离，
 *  端口每次随机变化会让片源、历史、主题和「已看过引导」全部凭空消失。 */
function readSavedServerPort() {
  try {
    const saved = JSON.parse(fs.readFileSync(serverPortFile(), 'utf8'));
    return Number.isInteger(saved?.port) && saved.port > 0 && saved.port < 65536 ? saved.port : null;
  } catch {
    return null;
  }
}

function saveServerPort(port) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(serverPortFile(), JSON.stringify({ port }));
  } catch {
    /* ignore */
  }
}

async function startEmbeddedServer() {
  const server = createLocalServer({
    version: app.getVersion(),
    wwwDir: fs.existsSync(path.join(__dirname, 'www', 'index.html'))
      ? path.join(__dirname, 'www')
      : path.resolve(__dirname, '..', 'app', 'src', 'main', 'assets', 'www'),
    // /api/local-file 只允许读这个目录，和下载落盘目录必须是同一个
    downloadDir: getDefaultDownloadDir(),
  });

  const tryListen = (port) =>
    new Promise((resolve) => {
      const onError = () => {
        server.removeListener('listening', onListening);
        resolve(null);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : null);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  const candidates = [...new Set([readSavedServerPort(), 18689].filter(Boolean))];
  let port = null;
  for (const candidate of candidates) {
    port = await tryListen(candidate);
    if (port) break;
  }
  // 首选端口都被占用时才退回随机端口（此时 origin 会变，尽量不走到这里）
  if (!port) port = await tryListen(0);
  if (!port) throw new Error('本地服务端口绑定失败');

  server.on('error', (err) => {
    console.error('[QTV] 本地服务错误:', err?.message || err);
  });

  serverPort = port;
  saveServerPort(port);
  return port;
}

function createWindow(port) {
  const state = loadWindowState();
  normalBounds = { width: state.width, height: state.height, x: state.x, y: state.y };

  const iconPath = path.join(__dirname, 'assets', 'icon.ico');

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 560,
    frame: false,
    titleBarStyle: 'hidden',
    // 启动时「只看到一个 Q 浮在桌面上」需要窗口真正透明：
    // 页面在 qtv-booting 阶段把 html/body 背景清空（见 holographic.css），
    // 窗口 alpha=0 的地方就直接透出桌面。
    //
    // 之前的写法 `transparent:false + backgroundColor:'#00000000'` 不行：
    // Electron 的 backgroundColor 不认 8 位带 alpha 的写法时会回退成白色，
    // 于是启动时整窗是一块浅色底板（就是截图里的样子）。
    //
    // QTV_OPAQUE=1 可强制回退为不透明窗（万一某些显卡驱动下透明窗影响播放性能）：
    // 那种情况用 Mica 材质 + 纯色兜底。
    ...(process.env.QTV_OPAQUE === '1'
      ? { backgroundMaterial: 'mica', transparent: false, backgroundColor: '#0b101a' }
      : { transparent: true, backgroundColor: '#00000000' }),
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      webSecurity: true,
      // 后台/失焦时也不要冻结播放器时钟与预取
      backgroundThrottling: false,
    },
  });

  // 最大化必须在窗口真正显示之后再调用：Windows Electron 对隐藏窗口执行
  // .maximize() 会直接把窗口显示出来，从而绕过下面 show:false + qtv:boot-frame
  // 的「先只显示 Q」启动流程（上次最大化退出的用户会看到闪屏）。
  // 见 showOnce()。

  // 窗口几何诊断：QTV_DIAG=1 时把每次 bounds 变化与触发源写入文件。
  // 「播放页返回首页窗口变小并跑到左上角」这类问题需要看到是谁改的几何。
  const diagGeo = process.env.QTV_DIAG === '1';
  if (diagGeo) {
    const geoFile = path.join(app.getPath('userData'), 'window-geometry.log');
    const geoLog = (src) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const b = mainWindow.getBounds();
      const line =
        `${new Date().toISOString()} [${src}] x=${b.x} y=${b.y} ${b.width}x${b.height}` +
        ` max=${mainWindow.isMaximized()} fs=${mainWindow.isFullScreen()} min=${mainWindow.isMinimized()}\n`;
      try {
        fs.appendFileSync(geoFile, line);
      } catch {
        /* ignore */
      }
    };
    mainWindow.on('resize', () => geoLog('event:resize'));
    mainWindow.on('move', () => geoLog('event:move'));
    mainWindow.on('maximize', () => geoLog('event:maximize'));
    mainWindow.on('unmaximize', () => geoLog('event:unmaximize'));
    mainWindow.on('enter-full-screen', () => geoLog('event:enter-fullscreen'));
    mainWindow.on('leave-full-screen', () => geoLog('event:leave-fullscreen'));
    globalThis.__qtvGeoLog = geoLog;
    geoLog('window:created');
  }

  // 启动时机：页面在首帧会短暂显示 HTML 默认底色（浅色主题的 --c-page），
  // 真透明窗下这表现为「先闪一块浅色底板再出现 Q」。因此不在 ready-to-show 立刻显示，
  // 而是等页面渲染出启动动画（收到 qtv:boot-frame 或超时兜底）再 show()。
  let shown = false;
  const showOnce = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
    // 上次是最大化退出：显示之后再最大化，避免隐藏窗口 maximize 抢跑显示流程
    if (state.isMaximized) mainWindow.maximize();
  };
  mainWindow.once('ready-to-show', () => {
    // 兜底：页面异常/脚本被拦时 1.2s 后仍要显示，不能让用户看不到窗口
    setTimeout(showOnce, 1200);
  });
  ipcMain.on('qtv:boot-frame', showOnce);

  // F12 / Ctrl+Shift+I 打开 DevTools：正式包里也保留，出问题时用户可自行抓日志。
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    const isF12 = input.key === 'F12';
    const isInspect = input.control && input.shift && input.key.toLowerCase() === 'i';
    if (isF12 || isInspect) {
      mainWindow?.webContents.toggleDevTools();
    }
  });

  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: true,
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
    });
  });

  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: false,
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
    });
  });

  mainWindow.on('enter-full-screen', () => {
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: mainWindow.isMaximized(),
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
      isFullscreen: true,
    });
  });

  mainWindow.on('leave-full-screen', () => {
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: mainWindow.isMaximized(),
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
      isFullscreen: false,
    });
  });

  // 全屏标志必须自己维护（见模块顶部 inFullscreenFlag 的说明）：
  // Electron 在 resize 事件触发时，isFullScreen() 可能还没有更新为 true
  // （实测：进入全屏的 resize 里它仍是 false），导致本次 resize 把全屏尺寸
  // 写进 normalBounds，退出全屏后窗口就变成"屏幕大小/跑偏"。
  mainWindow.on('enter-full-screen', () => {
    inFullscreenFlag = true;
  });
  mainWindow.on('leave-full-screen', () => {
    inFullscreenFlag = false;
  });

  mainWindow.on('resize', () => {
    // 只在「正常窗口」状态下更新 normalBounds。
    // 必须同时排除全屏（用自维护标志，见上）：播放器开关网页全屏会走
    // setFullScreen，引发的 resize 若被记成 normalBounds，就会把全屏尺寸
    // 固化成"还原尺寸"，之后退出全屏或重启就表现为窗口变大/跑偏。
    if (
      !mainWindow.isMaximized() &&
      !mainWindow.isMinimized() &&
      !inFullscreenFlag &&
      !isMiniMode
    ) {
      const b = mainWindow.getBounds();
      // 额外防御：与屏幕工作区等宽等高的尺寸几乎一定是全屏/最大化中间态
      const wa = screen.getDisplayMatching(b).workArea;
      const looksFullscreen = b.width >= wa.width - 2 && b.height >= wa.height - 2;
      if (b.width >= 400 && b.height >= 300 && !looksFullscreen) {
        normalBounds = b;
        scheduleWindowStateSave();
      }
    }
  });

  // 拖动窗口也要更新 normalBounds / 落盘：否则「拖动位置 → 最大化 → 退出」
  // 会把拖动前的旧坐标写回，重启后窗口回到旧位置。
  mainWindow.on('move', () => {
    if (
      !mainWindow.isMaximized() &&
      !mainWindow.isMinimized() &&
      !inFullscreenFlag &&
      !isMiniMode
    ) {
      const b = mainWindow.getBounds();
      // 与 resize 同样的防御：全屏/最大化过渡态可能与工作区等大，不能记成还原尺寸
      const wa = screen.getDisplayMatching(b).workArea;
      const looksFullscreen = b.width >= wa.width - 2 && b.height >= wa.height - 2;
      if (b.width >= 400 && b.height >= 300 && !looksFullscreen) {
        normalBounds = b;
        scheduleWindowStateSave();
      }
    }
  });

  mainWindow.on('close', (event) => {
    saveWindowState();
    // 关窗 = 收进托盘；只有 before-quit 置位后（托盘退出/app.quit）才真正销毁
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 渲染进程崩溃/强杀时，下载句柄与半截文件不能留到下次启动
  mainWindow.webContents.on('render-process-gone', () => abortAllDownloads());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // 只信任本地服务这一个源，其余跳转一律拦下（外链已由 setWindowOpenHandler 交给系统浏览器）
  const allowedOrigin = `http://127.0.0.1:${port}`;
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      /* 非法 URL 按站外处理 */
    }
    if (origin !== allowedOrigin) event.preventDefault();
  });

  // 摄像头/麦克风/通知/剪贴板等一概不需要，默认拒绝
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });

  // 诊断模式：`QTV_DIAG=1` 启动或带 `--diag` 参数时，自动开 DevTools，
  // 并把 diag 标记写进 localStorage（换页/跳转后依然生效），
  // 播放器会把每个播放/seek 节点的时序打到 console（见 web/src/lib/playback-trace.ts）。
  const diagMode =
    process.env.QTV_DIAG === '1' || process.argv.includes('--diag');
  const startUrl = `http://127.0.0.1:${port}/`;
  if (diagMode) {
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow?.webContents
        .executeJavaScript(`localStorage.setItem('qtv:diag','1'); location.reload();`)
        .catch(() => {});
      mainWindow?.webContents.openDevTools({ mode: 'detach' });
    });
  } else {
    // 正常启动时清掉诊断开关：上次跑过 --diag / QTV_DIAG=1 会把它写进
    // localStorage，永久残留会让每次启动都开着播放追踪（篡改标题、每 500ms
    // 采样、刷控制台）。
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow?.webContents
        .executeJavaScript(`try{localStorage.removeItem('qtv:diag')}catch(e){}`)
        .catch(() => {});
    });
  }
  mainWindow.loadURL(startUrl);
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setupTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  if (!fs.existsSync(iconPath)) return;
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.setToolTip('QTV');
  const menu = Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: showMainWindow,
    },
    {
      label: '打开离线缓存目录',
      click: () => {
        shell.openPath(getDefaultDownloadDir());
      },
    },
    { type: 'separator' },
    {
      label: '退出 QTV',
      click: () => {
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showMainWindow);
}

function registerIpcHandlers() {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return false;
    globalThis.__qtvGeoLog?.('ipc:maximize BEFORE');
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      globalThis.__qtvGeoLog?.('ipc:maximize -> unmaximize AFTER');
      return false;
    } else {
      mainWindow.maximize();
      globalThis.__qtvGeoLog?.('ipc:maximize -> maximize AFTER');
      return true;
    }
  });

  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });

  ipcMain.handle('window:toggle-pin', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next, 'floating');
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: mainWindow.isMaximized(),
      isAlwaysOnTop: next,
      isMiniMode,
    });
    return next;
  });

  // v2.0 暂不上线迷你悬浮窗：入口已在前端隐藏，这里保留 IPC 名称但拒绝切换，
  // 防止旧渲染进程/残留页面绕过入口进入未收敛的布局。后续版本删除此早退并恢复下面实现。
  ipcMain.handle('window:toggle-mini', () => false);
  /*
  ipcMain.handle('window:toggle-mini', () => {
    if (!mainWindow) return false;
    isMiniMode = !isMiniMode;
    if (isMiniMode) {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      normalBounds = mainWindow.getBounds();
      mainWindow.setMinimumSize(420, 250);
      mainWindow.setBounds({ width: 520, height: 310 });
      mainWindow.setAlwaysOnTop(true, 'floating');
    } else {
      mainWindow.setMinimumSize(1040, 660);
      mainWindow.setBounds(normalBounds);
      mainWindow.setAlwaysOnTop(false);
    }
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: mainWindow.isMaximized(),
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
    });
    return isMiniMode;
  });
  */

  ipcMain.handle('window:set-fullscreen', (_event, flag) => {
    if (!mainWindow) return false;
    const want = Boolean(flag);
    // 幂等：重复设置同一状态在无边框透明窗上会触发一次多余的 bounds 重算，
    // 表现为窗口尺寸/位置被改（切台、返回首页时尤其明显）。
    // 用自维护标志判断而不是 isFullScreen()——后者在调用后可能还没更新。
    if (inFullscreenFlag === want) return want;
    // 只在进入全屏前提前置位；退出态不要在这里提前清零——退出过渡期间会触发
    // resize/move，若标志已 false 就会把全屏/过渡坐标误写进 normalBounds。
    // 退出清零交给 leave-full-screen 回调。
    if (want) inFullscreenFlag = true;
    globalThis.__qtvGeoLog?.(`ipc:set-fullscreen(${want}) BEFORE`);
    mainWindow.setFullScreen(want);
    globalThis.__qtvGeoLog?.(`ipc:set-fullscreen(${want}) AFTER`);
    return mainWindow.isFullScreen();
  });

  ipcMain.handle('window:get-state', () => {
    if (!mainWindow) {
      return { isMaximized: false, isAlwaysOnTop: false, isMiniMode: false, platform: 'windows', version: '2.0.0' };
    }
    return {
      isMaximized: mainWindow.isMaximized(),
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
      isMiniMode,
      isFullscreen: mainWindow.isFullScreen(),
      platform: 'windows',
      version: app.getVersion() || '2.0.0',
      downloadDir: getDefaultDownloadDir(),
    };
  });

  ipcMain.handle('download:open-folder', () => openDownloadDir());

  // preload 的 window.QTV 用 sendSync，和上面的 invoke 版共用同一频道：两个通道机制互不影响
  ipcMain.on('download:open-folder', (event) => {
    event.returnValue = openDownloadDir() !== '';
  });

  ipcMain.on('download:open-file', (event, target) => {
    event.returnValue = openDownloadedFile(target);
  });

  // Chunked stream-to-disk download bridge compatible with window.QTV
  // 用 fd + 同步写入而不是 createWriteStream：renderer 走 sendSync，拿回 true 就代表
  // 这块已经进了内核页缓存；换成流的话 write() 只是入队，finish 立刻回 ok 会让
  // renderer 打开一个还没刷盘的文件。
  ipcMain.on('download:begin', (event, { filename }) => {
    try {
      const dir = getDefaultDownloadDir();
      const safeName = String(filename || `QTV_${Date.now()}.mp4`).replace(/[<>:"/\\|?*]+/g, '_');
      const targetPath = uniqueTargetPath(dir, safeName);
      const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const fd = fs.openSync(targetPath, 'w');
      activeDownloads.set(id, { fd, targetPath, error: '' });
      event.returnValue = id;
    } catch (err) {
      console.error('[QTV] 创建下载文件失败:', filename, err?.message || err);
      event.returnValue = '';
    }
  });

  ipcMain.on('download:write', (event, { id, base64Chunk }) => {
    const item = activeDownloads.get(id);
    if (!item || item.error) {
      event.returnValue = false;
      return;
    }
    try {
      fs.writeSync(item.fd, Buffer.from(base64Chunk, 'base64'));
      event.returnValue = true;
    } catch (err) {
      // 记下来：磁盘满不会让后续 write 抛出有意义的错，finish 必须知道这一段没写进去
      item.error = err?.message || String(err);
      console.error('[QTV] 写下载分片失败:', item.targetPath, item.error);
      event.returnValue = false;
    }
  });

  ipcMain.on('download:finish', (event, { id }) => {
    // 回 { ok, path }：前端要拿落盘路径做「播放 / 打开文件夹」入口，只回 true/false 等于没存
    const item = activeDownloads.get(id);
    if (!item) {
      event.returnValue = { ok: false, path: '' };
      return;
    }
    activeDownloads.delete(id);
    if (item.error) {
      // 写失败留下的半截文件不能留在下载目录里，否则用户会看到一个「能打开但放不完」的片子
      try {
        fs.closeSync(item.fd);
      } catch {
        /* 已关闭 */
      }
      try {
        fs.unlinkSync(item.targetPath);
      } catch {
        /* ignore */
      }
      event.returnValue = { ok: false, path: '' };
      return;
    }
    try {
      // fsync 之后再回包：否则用户点「打开」时读到的可能是停留在页缓存里的残缺文件
      fs.fsyncSync(item.fd);
      fs.closeSync(item.fd);
      event.returnValue = { ok: true, path: item.targetPath };
    } catch (err) {
      console.error('[QTV] 收尾下载文件失败:', item.targetPath, err?.message || err);
      try {
        fs.closeSync(item.fd);
      } catch {
        /* 已关闭 */
      }
      event.returnValue = { ok: false, path: '' };
    }
  });

  ipcMain.on('download:abort', (event, { id }) => {
    const item = activeDownloads.get(id);
    if (item) {
      activeDownloads.delete(id);
      try {
        fs.closeSync(item.fd);
      } catch {
        /* 已关闭 */
      }
      try {
        fs.unlinkSync(item.targetPath);
      } catch {
        /* ignore */
      }
    }
    event.returnValue = true;
  });
}

// 单实例：第二个进程直接退出，避免两份窗口抢同一个 window-state 和本地端口
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);

  // 托盘「退出」/app.quit() 会先走 before-quit，close 处理器靠这个标志放行销毁
  app.on('before-quit', () => {
    isQuitting = true;
    abortAllDownloads();
  });

  app.whenReady().then(async () => {
    registerIpcHandlers();
    const port = await startEmbeddedServer();
    createWindow(port);
    setupTray();
  }).catch((err) => {
    // 所有候选端口都绑定失败时不能让进程带着单实例锁挂在后台（之后再也起不来）
    console.error('[QTV] 启动失败:', err);
    try {
      dialog.showErrorBox('QTV 启动失败', String(err?.message || err));
    } catch { /* ignore */ }
    try { app.releaseSingleInstanceLock(); } catch { /* ignore */ }
    app.exit(1);
  });
}
