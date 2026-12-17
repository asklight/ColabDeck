import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, Menu, Notification, shell, Tray, nativeImage, session } from 'electron';
import { buildServerApp, type ColabDeckApp } from '@colab-deck/server/app';
import { loadConfig } from '@colab-deck/server/config';
import {
  clearDaemonDiscoveryFile,
  writeDaemonDiscoveryFile,
} from '@colab-deck/server/daemon-discovery';

if (process.env.COLAB_DECK_DATA_DIR) {
  app.setPath('userData', path.join(process.env.COLAB_DECK_DATA_DIR, 'electron-userdata'));
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

process.on('uncaughtException', (err) => {
  console.error('[ColabDeck] Uncaught main process exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[ColabDeck] Unhandled main process rejection:', reason);
});

app.setAppUserModelId('com.colabdeck.desktop');

const startHidden = process.argv.includes('--hidden');
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverApp: ColabDeckApp | null = null;
let baseUrl = '';
let isQuitting = false;

function resolveDesktopAssets() {
  const isPackaged = app.isPackaged;
  const resourcesDir = isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');

  const webDistDir = isPackaged
    ? path.join(resourcesDir, 'web-dist')
    : path.resolve(__dirname, '..', '..', 'web', 'dist');

  const bridgePath = isPackaged
    ? path.join(resourcesDir, 'mcp-bridge.cjs')
    : path.resolve(__dirname, 'mcp-bridge.cjs');

  const trayIconPath = path.join(resourcesDir, 'assets', 'tray.png');
  const windowIconPath = path.join(resourcesDir, 'assets', 'icon.ico');

  return { isPackaged, webDistDir, bridgePath, trayIconPath, windowIconPath };
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
    return;
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

function showDesktopNotification(title: string, body: string, iconPath?: string) {
  if (!Notification.isSupported()) return;
  try {
    const notice = new Notification({
      title,
      body,
      icon: iconPath && fs.existsSync(iconPath) ? iconPath : undefined,
    });
    notice.on('click', () => {
      focusMainWindow();
    });
    notice.show();
  } catch {
    // Ignore notification errors in headless/restricted sessions
  }
}

function createMainWindow(showImmediately: boolean) {
  const { windowIconPath } = resolveDesktopAssets();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: showImmediately,
    title: 'ColabDeck 工作台',
    autoHideMenuBar: true,
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (baseUrl && url.startsWith(baseUrl)) {
      return;
    }
    e.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
  });

  if (baseUrl) {
    void mainWindow.loadURL(baseUrl);
  }
}

function createTray(trayIconPath: string, windowIconPath: string) {
  try {
    const preferredPath =
      process.platform === 'win32' && fs.existsSync(windowIconPath)
        ? windowIconPath
        : trayIconPath;
    const iconImg = fs.existsSync(preferredPath)
      ? nativeImage.createFromPath(preferredPath)
      : nativeImage.createEmpty();
    tray = new Tray(iconImg);
    tray.setToolTip('ColabDeck · Colab GPU 算力与 Codex 训练工作台');

    const rebuildMenu = () => {
      const menu = Menu.buildFromTemplate([
        {
          label: '打开 ColabDeck 工作台',
          click: () => focusMainWindow(),
        },
        {
          label: '重新校准本机 Codex MCP 与 Skill',
          click: () => {
            if (!serverApp) return;
            try {
              const { bridgePath } = resolveDesktopAssets();
              const status = serverApp.codexIntegration.syncConfig({
                exePath: process.execPath,
                bridgePath,
                nodeCommand: process.execPath,
              });
              showDesktopNotification(
                'ColabDeck · Codex 已校准',
                status.pathValid
                  ? '已更新 ~/.codex/config.toml 与 colab-deck Skill'
                  : '已写入配置，请确认路径是否有效',
                windowIconPath,
              );
            } catch (err) {
              showDesktopNotification(
                'ColabDeck · Codex 校准失败',
                err instanceof Error ? err.message : String(err),
                windowIconPath,
              );
            }
          },
        },
        { type: 'separator' },
        {
          label: '彻底退出（停止后台守护服务）',
          click: () => {
            void quitCompletely();
          },
        },
      ]);
      tray?.setContextMenu(menu);
    };

    rebuildMenu();
    tray.on('click', () => focusMainWindow());
    tray.on('double-click', () => focusMainWindow());
  } catch (err) {
    console.warn('[ColabDeck] Tray initialization skipped:', err);
  }
}

async function listenWithFallback(appInstance: ColabDeckApp, host: string, preferredPort: number) {
  try {
    await appInstance.fastify.listen({ host, port: preferredPort });
  } catch {
    await appInstance.fastify.listen({ host, port: 0 });
  }
  const addr = appInstance.fastify.server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : preferredPort;
  return `http://${host}:${actualPort}`;
}

async function quitCompletely() {
  if (isQuitting) return;
  isQuitting = true;
  if (serverApp) {
    clearDaemonDiscoveryFile(serverApp.config.dataDir, process.pid);
    await serverApp.close().catch(() => undefined);
    serverApp = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  app.quit();
}

app.on('second-instance', () => {
  focusMainWindow();
});

app.on('window-all-closed', () => {
  // Keep background daemon and tray alive on Windows when window is hidden/closed
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.whenReady().then(async () => {
  const { isPackaged, webDistDir, bridgePath, trayIconPath, windowIconPath } =
    resolveDesktopAssets();
  const config = loadConfig();
  const googleSession = session.fromPartition('colabdeck-google');

  serverApp = await buildServerApp({
    startBackground: false,
    googleFetch: (input, init) => googleSession.fetch(
      input instanceof URL ? input.toString() : input,
      { ...init, credentials: 'omit' },
    ),
    configOverrides: {
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      masterKeyPath: config.masterKeyPath,
    },
    webDistDir,
    codexDefaults: {
      exePath: process.execPath,
      bridgePath,
      nodeCommand: process.execPath,
    },
    desktopHooks: {
      onOpenExternal: (url) => {
        // Existing MCP sessions may still request a Drive page opened by the desktop event.
        if (serverApp?.driveSync.listPendingAuthorizations().some((auth) => auth.consentUrl === url)) {
          return;
        }
        void shell.openExternal(url);
      },
      onFocusWindow: () => {
        focusMainWindow();
      },
    },
  });

  baseUrl = await listenWithFallback(serverApp, serverApp.config.host, serverApp.config.port);
  const parsedUrl = new URL(baseUrl);

  writeDaemonDiscoveryFile(serverApp.config.dataDir, {
    app: 'colab-deck',
    pid: process.pid,
    host: serverApp.config.host,
    port: Number(parsedUrl.port),
    url: baseUrl,
    exePath: process.execPath,
    startedAt: new Date().toISOString(),
  });

  if (isPackaged && fs.existsSync(bridgePath)) {
    try {
      serverApp.codexIntegration.syncConfig({
        exePath: process.execPath,
        bridgePath,
        nodeCommand: process.execPath,
      });
    } catch (err) {
      console.error('[ColabDeck] Failed to auto-sync Codex integration:', err);
    }
  }

  serverApp.eventBus.subscribe((ev) => {
    if (ev.type === 'training.alert') {
      showDesktopNotification(ev.title, ev.message, windowIconPath);
    } else if (ev.type === 'runtime.preempted') {
      showDesktopNotification(
        `ColabDeck 算力实例中断 (${ev.notice.accelerator})`,
        ev.notice.reason,
        windowIconPath,
      );
    } else if (
      ev.type === 'drive.auth_required' &&
      ev.isNewRequest &&
      !serverApp?.getAdapter().isMock
    ) {
      void shell.openExternal(ev.consentUrl).catch(() => {
        focusMainWindow();
        showDesktopNotification(
          'ColabDeck · 需要 Google Drive 挂载授权',
          '未能打开默认浏览器，请在工作台重新打开授权页。',
          windowIconPath,
        );
      });
    }
  });

  createTray(trayIconPath, windowIconPath);
  createMainWindow(!startHidden);
  serverApp.startBackgroundServices();

  process.on('SIGINT', () => {
    void quitCompletely();
  });
  process.on('SIGTERM', () => {
    void quitCompletely();
  });
}).catch((err) => {
  console.error('[ColabDeck] Fatal desktop startup error:', err);
  if (serverApp) {
    clearDaemonDiscoveryFile(serverApp.config.dataDir, process.pid);
  }
  app.quit();
  process.exit(1);
});
