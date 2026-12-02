import * as crypto from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Socket } from 'net';
import * as vscode from 'vscode';

const PORT = 9222;

type Json = Record<string, unknown>;

let chromeProcess: ChildProcess | undefined;
let socket: CdpSocket | undefined;
let panel: vscode.WebviewPanel | undefined;
let viewport = { width: 1280, height: 800 };
let latestHighlight = '';
let onHighlight: ((text: string) => void) | undefined;

export function latestBrowserHighlight(): string {
  return latestHighlight;
}

export function setBrowserHighlightHandler(handler: (text: string) => void): void {
  onHighlight = handler;
}

export async function openSharedBrowser(url?: string): Promise<string> {
  const target = normalizeUrl(url);
  const started = await ensureChrome();
  if (!started.ok) {
    return started.detail;
  }
  await ensurePage(target);
  revealPanel(target);
  return target === 'about:blank'
    ? 'Opened a blank browser tab in this window. Type an address, or use Markup to draw a circle, underline, arrow, or other mark for Auggie.'
    : `Opened ${target} in a browser tab in this window. You and Auggie share this page. Use Markup to point out a circle, underline, arrow, or other detail.`;
}

export async function browserGo(url: string): Promise<string> {
  const target = normalizeUrl(url);
  latestHighlight = '';
  await openSharedBrowser(target);
  return `Navigated the shared browser to ${target}.`;
}

export async function browserClick(xPercent: number, yPercent: number): Promise<string> {
  await ensureConnected();
  const point = percentPoint(xPercent, yPercent);
  await mouse(point.x, point.y, 'mousePressed');
  await mouse(point.x, point.y, 'mouseReleased');
  return `Clicked the shared browser at ${Math.round(xPercent)}% across and ${Math.round(yPercent)}% down.`;
}

export async function browserType(text: string): Promise<string> {
  await ensureConnected();
  for (const char of text) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: char, key: char });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
  }
  return `Typed into the shared browser.`;
}

export async function browserScroll(deltaY: number, deltaX = 0): Promise<string> {
  await ensureConnected();
  const point = percentPoint(50, 82);
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    deltaX: Math.max(-2000, Math.min(2000, deltaX)),
    deltaY: Math.max(-3000, Math.min(3000, deltaY)),
  });
  return `Scrolled the shared browser ${deltaY < 0 ? 'up' : 'down'} ${Math.abs(deltaY)} pixels.`;
}

const browserKeys: Record<string, { key: string; code: string }> = {
  Enter: { key: 'Enter', code: 'Enter' },
  Tab: { key: 'Tab', code: 'Tab' },
  Escape: { key: 'Escape', code: 'Escape' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft' },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight' },
  Home: { key: 'Home', code: 'Home' },
  End: { key: 'End', code: 'End' },
  PageDown: { key: 'PageDown', code: 'PageDown' },
  PageUp: { key: 'PageUp', code: 'PageUp' },
  Backspace: { key: 'Backspace', code: 'Backspace' },
  Delete: { key: 'Delete', code: 'Delete' },
  Space: { key: ' ', code: 'Space' },
};

export async function browserPressKey(key: string): Promise<string> {
  const keyInfo = browserKeys[key];
  if (!keyInfo) {
    throw new Error(`Unsupported browser key: ${key}`);
  }
  await ensureConnected();
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...keyInfo });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...keyInfo });
  return `Pressed ${key} in the shared browser.`;
}

export async function browserRead(): Promise<string> {
  await ensureConnected();
  const result = await send('Runtime.evaluate', {
    expression:
      '`${document.title}\\n${location.href}\\n${(document.body && document.body.innerText || "").slice(0, 4000)}`',
    returnByValue: true,
  });
  const value = String((result?.result as Json | undefined)?.value ?? '');
  const highlight = latestHighlight ? `\n\nLatest browser markup: ${latestHighlight}` : '';
  let screenshot = '';
  try {
    const captured = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const data = String(captured.data ?? '');
    if (data) {
      const directory = path.join(os.tmpdir(), 'auggie-shared-browser');
      fs.mkdirSync(directory, { recursive: true });
      const screenshotPath = path.join(directory, 'latest-page.png');
      fs.writeFileSync(screenshotPath, Buffer.from(data, 'base64'));
      screenshot = `\n\nPage screenshot saved to ${screenshotPath}. Use the image view tool when visual layout matters.`;
    }
  } catch {
    // Page text remains available if the browser cannot capture a screenshot.
  }
  return `${value}${highlight}${screenshot}`.trim() || 'The shared browser page is blank.';
}

function normalizeUrl(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed === 'about:blank') {
    return 'about:blank';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function percentPoint(xPercent: number, yPercent: number): { x: number; y: number } {
  const x = Math.max(0, Math.min(100, xPercent)) / 100;
  const y = Math.max(0, Math.min(100, yPercent)) / 100;
  return {
    x: Math.round(x * viewport.width),
    y: Math.round(y * viewport.height),
  };
}

function profileDir(): string {
  const dir = path.join(os.homedir(), '.augment', 'auggie-shared-browser');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findBrowser(): string | null {
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) ?? null;
}

function debuggerUp(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/json/version`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(700, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureChrome(): Promise<{ ok: boolean; detail: string }> {
  if (await debuggerUp()) {
    return { ok: true, detail: '' };
  }
  const browser = findBrowser();
  if (!browser) {
    return { ok: false, detail: 'Chrome or Edge was not found, so the shared browser could not open.' };
  }
  chromeProcess = spawn(
    browser,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profileDir()}`,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--window-size=1280,800',
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' },
  );
  chromeProcess.unref();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await debuggerUp()) {
      return { ok: true, detail: '' };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, detail: 'The shared browser did not start.' };
}

function httpJson(pathname: string): Promise<Json[]> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${PORT}${pathname}`, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json | Json[];
            resolve(Array.isArray(parsed) ? parsed : [parsed]);
          } catch (error) {
            reject(error);
          }
        });
      })
      .on('error', reject);
  });
}

async function ensurePage(url: string): Promise<void> {
  const targets = await httpJson('/json/list');
  const page = targets.find((target) => target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string');
  const wsUrl = page?.webSocketDebuggerUrl;
  if (typeof wsUrl !== 'string') {
    throw new Error('The shared browser has no page to attach to.');
  }
  if (!socket || socket.url !== wsUrl) {
    socket?.close();
    socket = await CdpSocket.connect(wsUrl);
    socket.onEvent = (method, params) => {
      if (method !== 'Page.screencastFrame') {
        return;
      }
      const data = String(params.data ?? '');
      panel?.webview.postMessage({ type: 'frame', data });
      void send('Page.screencastFrameAck', { sessionId: params.sessionId });
    };
    await send('Page.enable', {});
    await send('Runtime.enable', {});
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await send('Page.startScreencast', {
      format: 'jpeg',
      quality: 96,
      maxWidth: 2560,
      maxHeight: 1600,
      everyNthFrame: 1,
    });
  }
  await send('Page.navigate', { url });
}

async function ensureConnected(): Promise<void> {
  const started = await ensureChrome();
  if (!started.ok) {
    throw new Error(started.detail);
  }
  if (!socket) {
    await ensurePage('about:blank');
  }
  if (!panel) {
    revealPanel('about:blank');
  } else {
    panel.reveal(vscode.ViewColumn.Active);
  }
}

function revealPanel(url: string): void {
  if (panel) {
    panel.reveal(vscode.ViewColumn.Active);
    panel.webview.postMessage({ type: 'url', url: url === 'about:blank' ? '' : url });
    return;
  }
  panel = vscode.window.createWebviewPanel('auggie.sharedBrowser', 'Auggie browser', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  panel.webview.onDidReceiveMessage((message: Json) => {
    void handlePanelMessage(message);
  });
  panel.webview.html = panelHtml(url);
  panel.onDidDispose(() => {
    panel = undefined;
  });
}

async function handlePanelMessage(message: Json): Promise<void> {
  const type = String(message.type ?? '');
  if (type === 'navigate') {
    await browserGo(String(message.url ?? ''));
    return;
  }
  if (type === 'clearMarkup') {
    latestHighlight = '';
    return;
  }
  if (type === 'click') {
    const point = percentPoint(Number(message.x) * 100, Number(message.y) * 100);
    const kind = message.kind === 'up' ? 'mouseReleased' : message.kind === 'move' ? 'mouseMoved' : 'mousePressed';
    await mouse(point.x, point.y, kind);
    return;
  }
  if (type === 'key') {
    const text = String(message.text ?? '');
    if (text) {
      await browserType(text);
    }
    return;
  }
  if (type === 'viewport') {
    const width = Math.max(320, Math.min(1920, Math.round(Number(message.width))));
    const height = Math.max(240, Math.min(1200, Math.round(Number(message.height))));
    if (Number.isFinite(width) && Number.isFinite(height) && (width !== viewport.width || height !== viewport.height)) {
      viewport = { width, height };
      if (socket) {
        await send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 2,
          mobile: false,
        });
      }
    }
    return;
  }
  if (type === 'laser') {
    const points = Array.isArray(message.points) ? message.points : [];
    const text = describeLaser(points as Array<{ x?: number; y?: number }>);
    latestHighlight = text;
    onHighlight?.(text);
  }
}

function describeLaser(points: Array<{ x?: number; y?: number }>): string {
  const stroke = points
    .map((point) => ({ x: Number(point.x), y: Number(point.y) }))
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    .map((point) => ({ x: Math.max(0, Math.min(1, point.x)), y: Math.max(0, Math.min(1, point.y)) }));
  if (!stroke.length) {
    return 'The user turned on browser markup but did not draw a mark.';
  }
  const xs = stroke.map((point) => point.x);
  const ys = stroke.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const toPercent = (value: number) => Math.round(value * 100);
  const sampleCount = Math.min(stroke.length, 20);
  const samples = Array.from({ length: sampleCount }, (_, index) => {
    const sourceIndex = sampleCount === 1 ? 0 : Math.round((index * (stroke.length - 1)) / (sampleCount - 1));
    const point = stroke[sourceIndex];
    return `${toPercent(point.x)},${toPercent(point.y)}`;
  });
  const start = stroke[0];
  const end = stroke[stroke.length - 1];
  return [
    'The user drew freehand markup on the shared browser. It may be a circle, underline, arrow, or another mark; do not assume it is a circle.',
    `Marked bounds: x ${toPercent(minX)}–${toPercent(maxX)}%, y ${toPercent(minY)}–${toPercent(maxY)}%.`,
    `Stroke starts at ${toPercent(start.x)}%, ${toPercent(start.y)}% and ends at ${toPercent(end.x)}%, ${toPercent(end.y)}%.`,
    `Approximate stroke path (x,y percentages): ${samples.join(' → ')}. Inspect the screenshot and page text around the mark before clicking.`,
  ].join(' ');
}

async function mouse(x: number, y: number, type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'): Promise<void> {
  await send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: type === 'mouseMoved' ? 'none' : 'left',
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

let nextId = 0;
const waiters = new Map<number, (result: Json) => void>();

async function send(method: string, params: Json): Promise<Json> {
  if (!socket) {
    throw new Error('The shared browser is not connected.');
  }
  const id = ++nextId;
  const result = new Promise<Json>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`The shared browser did not answer ${method}.`));
    }, 8000);
    waiters.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
  socket.sendText(JSON.stringify({ id, method, params }));
  return result;
}

class CdpSocket {
  readonly url: string;
  private readonly socket: Socket;
  private buffer = Buffer.alloc(0);
  private text = '';
  onEvent: (method: string, params: Json) => void = () => undefined;

  private constructor(url: string, socket: Socket) {
    this.url = url;
    this.socket = socket;
    socket.on('data', (chunk) => this.onData(chunk as Buffer));
  }

  static connect(wsUrl: string): Promise<CdpSocket> {
    const url = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_response, socket) => resolve(new CdpSocket(wsUrl, socket)));
      req.on('error', reject);
      req.end();
    });
  }

  sendText(text: string): void {
    this.sendFrame(0x81, Buffer.from(text));
  }

  close(): void {
    this.socket.end();
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let index = 0; index < payload.length; index += 1) {
      masked[index] = payload[index] ^ mask[index % 4];
    }
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.from([opcode, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = opcode;
      header[1] = 0xfe;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = opcode;
      header[1] = 0xff;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) {
        return;
      }
      const first = this.buffer[0];
      const second = this.buffer[1];
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) {
          return;
        }
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) {
          return;
        }
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (second & 0x80) !== 0;
      if (this.buffer.length < offset + (masked ? 4 : 0) + length) {
        return;
      }
      let payload = this.buffer.subarray(offset + (masked ? 4 : 0), offset + (masked ? 4 : 0) + length);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const copy = Buffer.from(payload);
        for (let index = 0; index < copy.length; index += 1) {
          copy[index] ^= mask[index % 4];
        }
        payload = copy;
      }
      this.buffer = this.buffer.subarray(offset + (masked ? 4 : 0) + length);
      const opcode = first & 0x0f;
      if (opcode === 9) {
        this.sendFrame(0x8a, Buffer.from(payload));
        continue;
      }
      if (opcode === 8) {
        this.socket.end();
        return;
      }
      if (opcode === 1 || opcode === 0) {
        this.text += payload.toString('utf8');
        if ((first & 0x80) !== 0) {
          const text = this.text;
          this.text = '';
          this.dispatch(text);
        }
      }
    }
  }

  private dispatch(text: string): void {
    let message: Json;
    try {
      message = JSON.parse(text) as Json;
    } catch {
      return;
    }
    const id = Number(message.id ?? 0);
    if (id && waiters.has(id)) {
      const resolve = waiters.get(id);
      waiters.delete(id);
      resolve?.((message.result as Json) ?? {});
    }
    if (typeof message.method === 'string') {
      this.onEvent(message.method, (message.params as Json) ?? {});
    }
  }
}

function panelHtml(url: string): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const initial = url === 'about:blank' ? '' : url.replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:;" />
<style>
  body { margin: 0; height: 100vh; display: flex; flex-direction: column; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); font-family: var(--vscode-font-family); }
  .bar { display: flex; gap: 6px; align-items: center; padding: 8px; border-bottom: 1px solid var(--vscode-panel-border, #333); }
  input { flex: 1; min-width: 0; height: 28px; border-radius: 6px; border: 1px solid var(--vscode-input-border, #555); background: var(--vscode-input-background); color: var(--vscode-input-foreground); padding: 0 8px; }
  button { height: 28px; border-radius: 6px; border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-secondaryBackground, #333); color: var(--vscode-button-secondaryForeground, inherit); padding: 0 10px; cursor: pointer; }
  button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  #stage { position: relative; flex: 1; min-height: 0; background: #111; overflow: hidden; }
  img, canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  canvas { pointer-events: none; }
  #stage.laser canvas { pointer-events: auto; cursor: crosshair; }
  .hint { padding: 6px 8px; color: var(--vscode-descriptionForeground); font-size: 12px; }
</style>
</head>
<body>
  <div class="bar">
    <input id="url" placeholder="Address, or leave blank" value="${initial}" />
    <button id="go" type="button">Go</button>
    <button id="laser" type="button">Markup</button>
    <button id="clear" type="button">Clear</button>
  </div>
  <div id="stage"><img id="frame" alt="" /><canvas id="ink"></canvas></div>
  <div class="hint">One shared page (other browser tabs stay separate). Markup off: navigate together. Markup on: circle, underline, draw an arrow, or mark anything Auggie should inspect.</div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const stage = document.getElementById('stage');
    const frame = document.getElementById('frame');
    const ink = document.getElementById('ink');
    const url = document.getElementById('url');
    const laser = document.getElementById('laser');
    const ctx = ink.getContext('2d');
    let drawing = false;
    let points = [];
    function resize() {
      const width = Math.max(320, Math.round(stage.clientWidth));
      const height = Math.max(240, Math.round(stage.clientHeight));
      if (ink.width !== width || ink.height !== height) {
        ink.width = width;
        ink.height = height;
      }
      vscode.postMessage({ type: 'viewport', width, height });
    }
    resize();
    new ResizeObserver(resize).observe(stage);
    window.addEventListener('resize', resize);
    function point(event) {
      const rect = stage.getBoundingClientRect();
      return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    }
    laser.addEventListener('click', () => {
      stage.classList.toggle('laser');
      laser.classList.toggle('on');
    });
    document.getElementById('clear').addEventListener('click', () => {
      ctx.clearRect(0, 0, ink.width, ink.height);
      vscode.postMessage({ type: 'clearMarkup' });
    });
    document.getElementById('go').addEventListener('click', () => {
      ctx.clearRect(0, 0, ink.width, ink.height);
      vscode.postMessage({ type: 'navigate', url: url.value });
    });
    url.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        ctx.clearRect(0, 0, ink.width, ink.height);
        vscode.postMessage({ type: 'navigate', url: url.value });
      }
    });
    stage.addEventListener('pointerdown', (event) => {
      const at = point(event);
      if (stage.classList.contains('laser')) {
        drawing = true;
        points = [at];
        ctx.strokeStyle = '#ff4d4f';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(at.x * ink.width, at.y * ink.height);
        return;
      }
      vscode.postMessage({ type: 'click', kind: 'down', x: at.x, y: at.y });
    });
    stage.addEventListener('pointermove', (event) => {
      const at = point(event);
      if (drawing) {
        points.push(at);
        ctx.lineTo(at.x * ink.width, at.y * ink.height);
        ctx.stroke();
        return;
      }
      if (event.buttons === 1 && !stage.classList.contains('laser')) {
        vscode.postMessage({ type: 'click', kind: 'move', x: at.x, y: at.y });
      }
    });
    stage.addEventListener('pointerup', (event) => {
      const at = point(event);
      if (drawing) {
        drawing = false;
        points.push(at);
        vscode.postMessage({ type: 'laser', points });
        return;
      }
      vscode.postMessage({ type: 'click', kind: 'up', x: at.x, y: at.y });
    });
    window.addEventListener('keydown', (event) => {
      if (event.target === url || stage.classList.contains('laser')) return;
      if (event.key.length === 1) vscode.postMessage({ type: 'key', text: event.key });
    });
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message.type === 'frame') frame.src = 'data:image/jpeg;base64,' + message.data;
      if (message.type === 'url') {
        url.value = message.url || '';
        ctx.clearRect(0, 0, ink.width, ink.height);
      }
    });
  </script>
</body>
</html>`;
}
