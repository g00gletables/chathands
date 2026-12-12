// Панель и страница чата в настоящем браузере. Роль хоста играет модель на Node.js
// (tests/fake-host.mjs): сообщения ходят так же, как через окно на AutoHotkey —
//   панель → «хост» → панель, страница чата → «хост» → панель, панель → «хост» → страница чата.
// Файлы инструмента отдаются по адресу https://chathands.example/, как в настоящем окне;
// учебная страница чата — по любому другому адресу. Запросы в сеть не выполняются.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';
import { launch } from './cdp.mjs';
import { createFakeHost } from '../fake-host.mjs';
import { encodeFrame } from '../../web/shared/frames.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const WEB = join(ROOT, 'web');
export const PANEL_URL = 'https://chathands.example/panel/index.html';
export const CHAT_URL = 'https://chat.test/';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// Замена window.chrome.webview. Сообщения страницы складываются в очередь, которую тест
// забирает опросом; сообщения для страницы обрабатываются отдельной задачей, а не внутри
// вызова теста, — так обмен не зависит от особенностей отладочного протокола браузера.
const FAKE_WEBVIEW = `(() => {
  if (window.top !== window) return;
  const listeners = [];
  const outbox = [];
  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: (text) => { outbox.push(String(text)); },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); },
  };
  window.__hostTake = () => outbox.splice(0);
  window.__hostDeliver = (text) => { setTimeout(() => { for (const fn of [...listeners]) fn({ data: text }); }, 0); };
})();`;

// CHATHANDS_TRACE=1 — печатать ход обмена сообщениями (для отладки самих тестов).
const trace = process.env.CHATHANDS_TRACE ? (...items) => console.error('[trace]', ...items.map((item) => String(item).slice(0, 160))) : () => {};

export async function waitFor(check, { timeoutMs = 8000, label = '' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`не дождались: ${label || check}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Текст ответа «ИИ» с блоком команд внутри блока кода. */
export const fenced = (object, before = 'Сейчас сделаю.', after = 'Жду результат.') => `${before}\n\`\`\`json\n@@PC ${JSON.stringify(object)}\n\`\`\`\n${after}`;

let shared = null;

/** Один браузер на файл тестов; null — браузер не найден (тесты пропускаются). */
export async function getBrowser() {
  if (shared === null) shared = launch();
  return shared;
}

export async function closeBrowser() {
  const browser = await shared;
  shared = null;
  await browser?.close();
}

async function preparePage(browser, { scripts, onSend, serve, blocked, problems }) {
  const page = await browser.newPage();
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  page.on('Runtime.exceptionThrown', (event) => problems.push(`исключение: ${event.exceptionDetails.exception?.description ?? event.exceptionDetails.text}`));
  page.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error' && !/favicon/.test(entry.url ?? '')) problems.push(`журнал: ${entry.text}`);
  });
  page.on('Fetch.requestPaused', (event) => {
    const reply = serve(event.request.url, event.resourceType);
    trace('запрос', event.resourceType, event.request.url, reply ? 'отдан' : 'отклонён');
    if (reply) {
      page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: reply.type }, { name: 'Cache-Control', value: 'no-store' }], body: Buffer.from(reply.body).toString('base64') }).catch(() => {});
    } else {
      if (!/favicon/.test(event.request.url)) blocked.push(event.request.url);
      page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  for (const source of scripts) await page.send('Page.addScriptToEvaluateOnNewDocument', { source });
  // Новые сборки Chromium не выдают кадры фоновой вкладке: requestAnimationFrame панели
  // не срабатывает, и интерфейс не отрисовывается. Обе страницы объявляются активными
  // и сфокусированными — как настоящие видимые окна ChatHands.
  await page.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Доставка сообщений странице — строго по порядку.
  let chain = Promise.resolve();
  page.deliver = (text) => {
    chain = chain.then(() => page.send('Runtime.evaluate', { expression: `window.__hostDeliver && window.__hostDeliver(${JSON.stringify(text)})` })).catch(() => {});
    return chain;
  };
  // Опрос очереди сообщений страницы.
  let polling = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      // Ответ на запрос, пришедшийся на переход страницы, может не прийти вовсе — ждём недолго.
      const items = await Promise.race([
        page.evaluate('window.__hostTake ? window.__hostTake() : []'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('нет ответа')), 1500)),
      ]);
      // Запросы обрабатываются независимо, как в настоящем хосте: ответ на долгий запрос
      // (запуск программы) не задерживает следующие.
      for (const item of items) Promise.resolve(onSend(item)).catch(() => {});
    } catch (err) {
      trace('опрос страницы:', err.message);
    }
    polling = false;
  }, 10);
  page.stop = () => clearInterval(timer);
  return page;
}

function serveTool(url) {
  if (!url.startsWith('https://chathands.example/')) return null;
  const rel = normalize(decodeURIComponent(new URL(url).pathname)).replace(/^[/\\]+/, '');
  const file = join(WEB, rel);
  if (!file.startsWith(WEB) || !existsSync(file)) return null;
  const ext = file.slice(file.lastIndexOf('.'));
  return { type: TYPES[ext] ?? 'application/octet-stream', body: readFileSync(file) };
}

/**
 * Открывает панель и учебную страницу чата.
 * @param {{root?: boolean, policy?: string, chatQuery?: string, mode?: string, quietMs?: number, seed?: boolean, settings?: object}} [options]
 *   seed: false — первый запуск, без сохранённых настроек (подключения — встроенный список).
 */
export async function openApp(options = {}) {
  const browser = await getBrowser();
  if (!browser) return null;
  const host = createFakeHost({ root: options.root, policy: options.policy });
  if (options.seed !== false) {
    // Одно подключение — учебный чат с короткой паузой тишины, чтобы тесты шли быстрее.
    await host.call('store.set', 'profiles', JSON.stringify(options.profiles ?? [{ id: 'test', name: 'Учебный чат', url: CHAT_URL, quietMs: options.quietMs ?? 400 }]));
    await host.call('store.set', 'settings', JSON.stringify({ profileId: 'test', mode: options.mode ?? 'manual', introDone: true, ...options.settings }));
  }
  const problems = [];
  const blocked = [];
  const fixture = readFileSync(join(HERE, '..', 'fixtures', 'chat.html'));
  const agent = readFileSync(join(WEB, 'agent', 'agent.bundle.js'), 'utf8');
  let panel = null;
  let chat = null;

  const toPanel = (frame) => panel.deliver(frame);
  host.state.onEvent = (kind, values) => { trace('событие хоста:', kind, values.map((v) => String(v).slice(0, 60)).join(' | ')); toPanel(encodeFrame(['!', kind, ...values])); };
  host.state.onChatPost = (text) => {
    chat.deliver(text);
  };
  // Ввод «как с клавиатуры» выполняет настоящий браузер — так же, как в окне на WebView2.
  host.state.onCdp = (method, params) => chat.send(method, params);

  panel = await preparePage(browser, {
    scripts: [FAKE_WEBVIEW],
    problems,
    blocked,
    serve: serveTool,
    onSend: async (frame) => {
      trace('панель →', frame);
      const reply = await host.handleFrame(frame);
      trace('панель ←', reply);
      if (reply) toPanel(reply);
    },
  });
  chat = await preparePage(browser, {
    scripts: [FAKE_WEBVIEW, agent],
    problems,
    blocked,
    serve: (url, type) => (type === 'Document' && /^https:\/\/(?!chathands\.example)/.test(url) ? { type: TYPES['.html'], body: fixture } : null),
    onSend: (text) => {
      trace('чат →', text);
      host.fromChat(text);
    },
  });
  await chat.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // Панель создана первой, страница чата — второй: в headless активной становится
  // последняя вкладка, и кадры уходят ей. Панель отрисовывается через
  // requestAnimationFrame — без кадров интерфейс не обновляется. Возвращаем активность
  // панели: страница чата работает и фоновой (таймеры не тормозят флагами запуска).
  await browser.send('Target.activateTarget', { targetId: panel.targetId }).catch(() => {});
  chat.on('Page.frameNavigated', ({ frame }) => {
    if (!frame.parentId) host.state.onEvent('chatnav', [frame.url, '0', '0']);
  });
  chat.on('Page.navigatedWithinDocument', ({ url }) => host.state.onEvent('chatnav', [url, '0', '0']));
  chat.on('Page.loadEventFired', () => {
    // Как настоящий хост: страница чата считает себя активной и после каждого перехода.
    chat.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    chat.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    host.state.onEvent('chatload', ['1', '']);
  });
  // Операция chat.open у настоящего хоста переводит страницу чата на адрес подключения.
  const originalCall = host.call;
  const openChat = (url) => {
    const query = options.chatQuery ?? '';
    const suffix = query ? `${url.includes('?') ? '&' : '?'}${query.replace(/^\?/, '')}` : '';
    return chat.send('Page.navigate', { url: `${url}${suffix}` });
  };
  let lastOpened = '';
  const watch = setInterval(() => {
    if (host.state.chatUrl && host.state.chatUrl !== lastOpened) {
      lastOpened = host.state.chatUrl;
      openChat(lastOpened).catch(() => {});
    }
  }, 20);

  trace('страницы подготовлены');
  await panel.send('Page.navigate', { url: PANEL_URL });
  trace('панель открыта');
  await waitFor(() => panel.evaluate('Boolean(document.querySelector(".workspace .path"))'), { label: 'панель загрузилась' });
  // Панель при запуске не восстанавливает выбор ИИ: подключение выбирает пользователь.
  // Выбираем посеянное подключение (при первом запуске — ChatGPT) и дожидаемся страницы чата.
  const seededProfile = options.settings?.profileId ?? (options.seed === false ? 'chatgpt' : 'test');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // Как настоящий пользователь: выбираем только пункт, который уже есть в списке.
    // Пока настройки читаются, в списке встроенные подключения — ранний dispatch с
    // чужим значением сбрасывает выбор в пустоту и затирает сохранённые настройки.
    await panel.evaluate(`(() => { const s = document.querySelector("[data-act=profile]"); if (!s) return "no"; const seeded = ${JSON.stringify(seededProfile)}; if (![...s.options].some((o) => o.value === seeded)) return "wait"; s.value = seeded; s.dispatchEvent(new Event("change", { bubbles: true })); return s.value; })()`);
    const value = await panel.evaluate('document.querySelector("[data-act=profile]")?.value ?? ""');
    // Готовность — не только выбранное значение: выбор должен дойти до хоста (chat.open).
    // Если событие change прилетело посреди init() (profileId ещё не сброшен), панель
    // сочла его «без изменения» и страницу не открыла — выбираем заново.
    if (value === seededProfile && host.state.chatUrl) break;
    await pause(400);
  }
  trace('подключение выбрано:', seededProfile);
  await waitFor(() => chat.evaluate('typeof window.aiSay === "function"').catch(() => false), { label: 'страница чата загрузилась' });
  // Адрес страницы чата отображается в панели после события chatnav и перерисовки:
  // ожидание «подсказки» ненадёжно — в первой отрисовке её ещё нет, и оно проходило
  // бы впустую, а тесты начинались бы раньше, чем панель показала адрес.
  await waitFor(async () => {
    const url = await panel.evaluate('document.querySelector(".top .url")?.textContent ?? ""').catch(() => '');
    return url !== '' && !url.includes('страница чата не открыта');
  }, { label: 'адрес страницы чата показан в панели' });

  const app = {
    host,
    panel,
    chat,
    problems,
    blocked,
    call: originalCall,
    /** Нажать кнопку панели по значению data-act (первую видимую). */
    async click(act, scope = '') {
      const found = await panel.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(`${scope} [data-act="${act}"]`)})].find((b) => !b.disabled && b.offsetParent !== null); if (!el) return false; el.click(); return true; })()`);
      if (!found) throw new Error(`в панели нет кнопки ${act}`);
    },
    /** Текст элемента панели ('' — элемента нет). */
    ui: (selector) => panel.evaluate(`(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`),
    has: (selector) => panel.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),
    /** Блоки в панели, от старых к новым: [{id, status}]. */
    entries: () => panel.evaluate('[...document.querySelectorAll(".entry")].reverse().map((el) => ({ id: el.dataset.id, status: el.dataset.status }))'),
    async waitEntry(id, status, timeoutMs = 8000) {
      try {
        await waitFor(async () => (await app.entries()).some((e) => e.id === String(id) && e.status === status), { timeoutMs });
      } catch {
        const mode = await panel.evaluate('(["manual","semi","auto"].map((m) => document.querySelector(`[data-act=mode-${m}]`)?.getAttribute("aria-pressed") === "true" ? m : null).filter(Boolean).join(",") || "?")').catch(() => '?');
        const hold = await panel.evaluate('Boolean(document.querySelector(".notice.hold"))').catch(() => false);
        const savedSettings = await app.call('store.get', 'settings').then((v) => { try { return JSON.parse(v[0]); } catch { return {}; } }).catch(() => ({}));
        throw new Error(`не дождались: блок ${id} → ${status}; сейчас в панели: ${JSON.stringify(await app.entries())}; режим: ${mode}; остановка: ${hold}; сохранено: ${JSON.stringify({ mode: savedSettings.mode, profileId: savedSettings.profileId })}; отправлено: ${JSON.stringify(await app.sent()).slice(0, 300)}`);
      }
    },
    /** Сообщения, отправленные в учебный чат. */
    sent: () => chat.evaluate('window.sentTexts'),
    waitSent: (count, timeoutMs = 8000) => waitFor(async () => (await app.sent()).length >= count && (await app.sent()), { label: `отправлено сообщений: ${count}`, timeoutMs }),
    /** Задать ответы «ИИ» на следующие сообщения. */
    script: (...replies) => chat.evaluate(`window.aiScript.push(...${JSON.stringify(replies)}), true`),
    /** Пользователь печатает в поле чата и нажимает Enter. */
    async userTypes(text) {
      await chat.evaluate('document.getElementById("input").focus()');
      await chat.send('Input.insertText', { text });
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await chat.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
      await chat.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    },
    async close() {
      clearInterval(watch);
      panel.stop();
      chat.stop();
      await browser.closePage(panel);
      await browser.closePage(chat);
      host.cleanup();
    },
  };
  return app;
}

// Страница для проверки песочницы отдельно от панели: тот же адрес, тот же кадр, а вместо
// файловых действий — простая заглушка в памяти.
const SANDBOX_PAGE = `<!doctype html><meta charset="utf-8"><title>песочница</title><body><script type="module">
import { createSandbox } from '/panel/sandbox.js';
import { callJsApi } from '/shared/jsapi.js';
const fail = (code, message) => Object.assign(new Error(message), { code });
window.files = { 'a.txt': 'привет' };
window.calls = [];
const pc = {
  read: async (path) => { if (!(path in files)) throw fail('not_found', 'не найдено: ' + path); return files[path]; },
  write: async (path, text) => { files[path] = text; return { bytes: text.length }; },
  append: async (path, text) => { files[path] = (files[path] ?? '') + text; return { bytes: files[path].length }; },
  list: async () => Object.keys(files).map((path) => ({ kind: 'file', path })),
  stat: async (path) => ({ kind: path in files ? 'file' : 'none' }),
  mkdir: async () => ({ created: true }),
  move: async () => { throw fail('denied', 'пользователь не разрешил это действие'); },
  copy: async () => ({ kind: 'file' }),
  remove: async () => { throw fail('denied', 'пользователь не разрешил это действие'); },
  run: async () => 'запущено',
};
window.sandbox = createSandbox({ src: '/sandbox/frame.html' });
window.runCode = async (code, options = {}) => {
  const vars = options.vars ?? {};
  try {
    const done = await sandbox.run(code, { vars, reply: options.reply ?? '', timeoutMs: options.timeoutMs ?? 5000, call: async (method, args) => {
      calls.push([method, args]);
      if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
      return callJsApi(pc, method, args);
    } });
    return { ok: true, value: done.value, logs: done.logs, vars };
  } catch (err) {
    return { ok: false, code: err.code, message: err.message };
  }
};
window.ready = true;
</script>`;

/** Открывает страницу с песочницей; null — браузер не найден. */
export async function openSandboxPage() {
  const browser = await getBrowser();
  if (!browser) return null;
  const problems = [];
  const blocked = [];
  const page = await preparePage(browser, {
    scripts: [],
    problems,
    blocked,
    onSend: () => {},
    serve: (url) => (url === 'https://chathands.example/__test__/sandbox.html' ? { type: TYPES['.html'], body: SANDBOX_PAGE } : serveTool(url)),
  });
  await page.send('Page.navigate', { url: 'https://chathands.example/__test__/sandbox.html' });
  await waitFor(() => page.evaluate('window.ready === true').catch(() => false), { label: 'страница песочницы загрузилась' });
  return {
    page,
    problems,
    blocked,
    /** Выполнить код в песочнице: {ok, value, logs, vars} либо {ok: false, code, message}. */
    run: (code, options = {}) => page.evaluate(`window.runCode(${JSON.stringify(code)}, ${JSON.stringify(options)})`),
    async close() {
      page.stop();
      await browser.closePage(page);
    },
  };
}
