import { app, BrowserWindow, ipcMain, dialog } from 'electron';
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

  // Electron's own Node runs server.js, so a separate `node` install is not needed
  server = spawn(process.execPath, [join(here, 'server.js')], {
    cwd: here, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT) }
  });
  const keep = d => { serverLog = (serverLog + d).slice(-1500); };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);
  server.on('exit', code => {
    server = null;
    if (!quitting) {
      dialog.showErrorBox('GymCare server stopped', serverLog.trim() || 'Exit code ' + code);
      app.quit();
