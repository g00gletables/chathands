// Запуск Chromium и общение с ним по протоколу DevTools — без сторонних пакетов.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Путь к Chrome, Chromium или Edge; переменная CHATHANDS_CHROME задаёт его явно. */
export function findChrome() {
  const candidates = [
    process.env.CHATHANDS_CHROME,
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ];
  return candidates.find((path) => path && existsSync(path)) ?? null;
}

export class Session {
  constructor(browser, sessionId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.handlers = new Map();
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(handler);
  }

  /** Выполнить выражение на странице и вернуть значение. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`страница: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }
}

export class Browser {
  constructor(child, socket, profileDir) {
    this.child = child;
    this.socket = socket;
    this.profileDir = profileDir;
    this.seq = 0;
    this.pending = new Map();
    this.sessions = new Map();
    socket.addEventListener('message', (event) => this.onMessage(JSON.parse(event.data)));
  }

  onMessage(message) {
    if (message.id) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    const session = this.sessions.get(message.sessionId);
    for (const handler of session?.handlers.get(message.method) ?? []) {
      try {
        handler(message.params);
      } catch (err) {
        console.error('обработчик события браузера:', err);
      }
    }
  }

  send(method, params = {}, sessionId) {
    const id = (this.seq += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  /** Новая вкладка. */
  async newPage() {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const session = new Session(this, sessionId);
    session.targetId = targetId;
    this.sessions.set(sessionId, session);
    return session;
  }

  async closePage(session) {
    this.sessions.delete(session.sessionId);
    await this.send('Target.closeTarget', { targetId: session.targetId }).catch(() => {});
  }

  async close() {
    try {
      this.socket.close();
    } catch {
      // уже закрыт
    }
    this.child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));
    rmSync(this.profileDir, { recursive: true, force: true });
  }
}

/** Запускает браузер без окна; null — браузер не найден. */
export async function launch() {
  const exe = findChrome();
  if (!exe) return null;
  const profileDir = mkdtempSync(join(tmpdir(), 'chathands-chrome-'));
  const args = [
    '--headless', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    // Страницы в фоне не должны «засыпать»: тест работает с двумя вкладками сразу.
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // Кадр песочницы остаётся в процессе страницы, чтобы его запросы перехватывались вместе с её запросами.
    '--disable-features=IsolateSandboxedIframes', '--disable-site-isolation-trials',
    ...(process.env.CHATHANDS_CHROME_FLAGS ?? '').split(' ').filter(Boolean),
    'about:blank',
  ];
  const env = { ...process.env };
  if (process.env.CHATHANDS_CHROME_LIBS) env.LD_LIBRARY_PATH = process.env.CHATHANDS_CHROME_LIBS;
  const child = spawn(exe, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`браузер не запустился за 20 с:\n${log.slice(-600)}`)), 20000);
    child.stderr.on('data', (chunk) => {
      log += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`браузер завершился с кодом ${code}:\n${log.slice(-600)}`));
    });
  });
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('не удалось подключиться к браузеру')), { once: true });
  });
  return new Browser(child, socket, profileDir);
}
