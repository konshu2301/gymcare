import { app, BrowserWindow, ipcMain, dialog, session } from 'electron';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import net from 'node:net';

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
const PORT = +process.env.PORT || 3000;
// random per-launch secret: the server only accepts API calls that carry it (set as a cookie in our own session)
const API_TOKEN = randomBytes(32).toString('hex');
let tokenActive = false;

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

// ---------- background server: started with the app, stopped when the app quits ----------
let server = null, serverLog = '', quitting = false;

const portOpen = port => new Promise(res => {
  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); res(true); });
  s.once('error', () => { s.destroy(); res(false); });
});

async function startServer() {
  if (await portOpen(PORT)) return;                       // already running (e.g. started by hand): just use it

  // Ensure local dependencies (MongoDB & Ollama) are active if stopped
  if (!(await portOpen(27017))) {
    try { spawn('systemctl', ['start', 'mongod'], { stdio: 'ignore' }); } catch {}
  }
  if (!(await portOpen(11434))) {
    try { spawn('systemctl', ['start', 'ollama'], { stdio: 'ignore' }); } catch {}
  }

  tokenActive = true;
  // Electron's own Node runs server.js, so a separate `node` install is not needed
  server = spawn(process.execPath, [join(here, 'server.js')], {
    cwd: here, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT), GYMCARE_TOKEN: API_TOKEN }
  });
  const keep = d => { serverLog = (serverLog + d).slice(-1500); };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);
  server.on('exit', code => {
    server = null;
    if (!quitting) {
      dialog.showErrorBox('GymCare server stopped', serverLog.trim() || 'Exit code ' + code);
      app.quit();
    }
  });
  for (let i = 0; i < 80; i++) {                          // wait up to 20 s for the port
    if (await portOpen(PORT)) return;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('The server did not start.\n\n' + (serverLog.trim() || 'No output. Is MongoDB running?'));
}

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
  if (server) server.kill();
});

app.whenReady().then(async () => {
  try { await startServer(); }
  catch (e) { dialog.showErrorBox('GymCare could not start', e.message); return app.quit(); }
  if (tokenActive) {
    await session.defaultSession.cookies.set({ url: 'http://127.0.0.1:' + PORT, name: 'gc_token', value: API_TOKEN, httpOnly: true, sameSite: 'strict' });
  }
  // Wait a small tick on Linux for the window manager to bind the alpha channel
  setTimeout(createWindow, 20);
});

// ---------- Studio window: same frameless + transparent look as the main window ----------
let studioWin = null;

function openStudio() {
  if (studioWin && !studioWin.isDestroyed()) {
    if (studioWin.isMinimized()) studioWin.restore();
    studioWin.show();
    studioWin.focus();
    return studioWin;
  }
  studioWin = new BrowserWindow({
    title: 'GymAI Studio',
    icon: join(here, 'public', 'GC_logo.svg'),
    width: 1280,
    height: 800,
    useContentSize: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  studioWin.removeMenu();
  studioWin.once('ready-to-show', () => { studioWin.maximize(); studioWin.show(); studioWin.focus(); });
  studioWin.loadURL('http://127.0.0.1:' + PORT + '/studio');
  // tell the page when it is maximized so the bezel can fill the window edge to edge
  const sendMax = () => { if (studioWin && !studioWin.isDestroyed()) studioWin.webContents.send('studio-max', studioWin.isMaximized()); };
  studioWin.on('maximize', sendMax);
  studioWin.on('unmaximize', sendMax);
  studioWin.webContents.on('did-finish-load', sendMax);
  studioWin.on('closed', () => { studioWin = null; });
  return studioWin;
}

// window buttons inside studio.html (min / max / close)
ipcMain.on('studio-win', (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed()) return;
  if (action === 'min') w.minimize();
  else if (action === 'max') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
  else if (action === 'close') w.close();
});

// any window.open('/studio') from any page opens the frameless studio window instead of Electron's framed default
app.on('web-contents-created', (_, wc) => {
  // the app never needs to leave its own local origin
  wc.on('will-navigate', (e, url) => { if (!url.startsWith('http://127.0.0.1:' + PORT)) e.preventDefault(); });
  wc.setWindowOpenHandler(({ url }) => {
    if (/\/studio(\/|\?|#|$)/.test(url)) openStudio();
    return { action: 'deny' };
  });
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

  win.loadURL('http://127.0.0.1:' + PORT);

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
        if (!win.isDestroyed()) win.loadURL('http://127.0.0.1:' + PORT);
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
    if (studioWin && !studioWin.isDestroyed()) studioWin.close();
    if (win && !win.isDestroyed()) win.close();
  });

  ipcMain.on('win-min', () => win.minimize());
  ipcMain.on('win-max', () => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('win-close', () => win.close());
}
