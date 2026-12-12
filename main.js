import { app, BrowserWindow, ipcMain, net, session } from 'electron';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname, sep } from 'node:path';
import * as gauth from './desktop-auth.js';

// Prevent EIO and EPIPE crashes when running without a terminal or when detached
for (const stream of [process.stdout, process.stderr]) {
  if (stream) {
    stream.on('error', err => {
      if (err.code === 'EIO' || err.code === 'EPIPE') return;
    });
  }
}
process.on('uncaughtException', err => {
  if (err.code === 'EIO' || err.code === 'EPIPE' || (err.message && err.message.includes('write EIO'))) {
    return;
  }
  console.error('Uncaught Exception:', err);
});

const here = dirname(fileURLToPath(import.meta.url));
let quitting = false;

// Set desktop application identity for Linux window managers
app.setName('GymCare');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('class', 'GymCare');
}

// Fix Linux transparent window white border / glitching & sandbox
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('enable-transparent-visuals');
app.commandLine.appendSwitch('disable-gpu-sandbox');

// Offline stability flags: disable background network prediction, crash telemetry, and enforce ipv4 loopback
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-features', 'NetworkPrediction,CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('dns-result-order', 'ipv4first');

// If running into Wayland/X11 compositor issues, uncomment this fallback:
// app.disableHardwareAcceleration();

let win;
// The window runs against the hosted Cloudflare Worker. GYMCARE_REMOTE can point it at another Worker (plain https origins only, so tokens never go out over http).
const DEFAULT_ORIGIN = 'https://gymcare.gymcare.workers.dev';
const pickOrigin = v => { const m = /^https:\/\/[^/\s]+$/.exec(String(v || '').trim().replace(/\/+$/, '')); return m ? m[0] : ''; };
const ORIGIN = pickOrigin(process.env.GYMCARE_REMOTE) || DEFAULT_ORIGIN;
const backToLogin = () => { if (win && !win.isDestroyed()) win.loadURL(ORIGIN + '/login'); };

// ---------- local UI: the pages ship with this app; only /api/* goes to the Worker ----------
// The page keeps the Worker's https origin, so the login cookie and the API calls work unchanged.
const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function serveLocalUi(origin, publicDir) {
  session.defaultSession.protocol.handle('https', async request => {
    const url = new URL(request.url);
    // the API (and any other site) goes out to the network as usual
    if (url.origin !== origin || url.pathname.startsWith('/api/'))
      return net.fetch(request, { bypassCustomProtocolHandlers: true });

    let path = url.pathname.replace(/^\/public\//, '/');
    if (path === '/' || path === '/login') path = '/index.html';
    const file = normalize(join(publicDir, path));
    if (!file.startsWith(publicDir + sep)) return new Response('not found', { status: 404 });
    try {
      return new Response(await readFile(file), { headers: {
        'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
        'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store'
      } });
    } catch { return new Response('not found', { status: 404 }); }
  });
}

// ---------- sign-in lock: the page asks, this process talks to Google and Firebase ----------
ipcMain.on('auth-login', async e => {
  try {
    await gauth.signIn();
    await gauth.applyCookie(ORIGIN);
    gauth.watch(ORIGIN, backToLogin);
    e.sender.send('auth-state', { status: 'ok' });
    if (win && !win.isDestroyed()) win.loadURL(ORIGIN + '/');
  } catch (err) {
    if (!e.sender.isDestroyed()) e.sender.send('auth-state', { status: 'error', message: String(err.message || err) });
  }
});
ipcMain.on('auth-logout', async () => { await gauth.signOut(ORIGIN); backToLogin(); });

// one window only
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('win-show');
  }
});
app.on('before-quit', () => {
  quitting = true;
});

app.whenReady().then(async () => {
  serveLocalUi(ORIGIN, join(here, 'public'));   // UI from this computer, API from the Worker
  // remembered account: sign in silently so the lock screen only shows when there is no valid login
  try { if (await gauth.restore()) { await gauth.applyCookie(ORIGIN); gauth.watch(ORIGIN, backToLogin); } } catch { }
  // Wait a small tick on Linux for the window manager to bind the alpha channel
  setTimeout(createWindow, 20);
});

// the app never needs to leave its own origin, and never opens extra windows
app.on('web-contents-created', (_, wc) => {
  wc.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN)) e.preventDefault(); });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});

function createWindow() {
  const iconPath = join(here, 'public', 'GC_logo.svg');
  win = new BrowserWindow({
    title: 'GymCare',
    icon: iconPath,
    width: 1040,
    height: 679,
    useContentSize: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  win.once('ready-to-show', () => {
    win.show();
    win.focus();
    win.webContents.send('win-show');
  });

  win.loadURL(ORIGIN);

  // Ctrl+Shift+L signs out and returns to the lock screen
  win.webContents.on('before-input-event', (ev, input) => {
    if (input.type === 'keyDown' && input.control && input.shift && String(input.key).toLowerCase() === 'l') { ev.preventDefault(); gauth.signOut(ORIGIN).then(backToLogin); }
  });

  win.webContents.on('render-process-gone', (event, details) => {
    console.error('Renderer process gone:', details);
    if (details.reason !== 'clean-exit' && !quitting) {
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.reload();
      }, 1000);
    }
  });

  win.webContents.on('did-fail-load', (event, errorCode) => {
    if (errorCode === -102 || errorCode === -105 || errorCode === -106) {
      setTimeout(() => {
        if (!win.isDestroyed()) win.loadURL(ORIGIN);
      }, 500);
    }
  });

  // Closing asks the page first ("save this session to a profile?"); the page answers with 'save-done'
  let closing = false;
  win.on('close', e => {
    if (closing || !win.webContents || win.webContents.isDestroyed() || win.webContents.isLoading() || win.webContents.isCrashed()) return;
    e.preventDefault();
    try {
      win.webContents.send('ask-save');
    } catch {
      closing = true;
      if (!win.isDestroyed()) win.close();
    }
  });
  ipcMain.on('save-done', () => {
    closing = true;
    if (win && !win.isDestroyed()) win.close();
  });

  ipcMain.on('win-min', () => win.minimize());
  ipcMain.on('win-max', () => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('win-close', () => win.close());
}
