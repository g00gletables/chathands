// Песочница шагов js со стороны панели: скрытый кадр без происхождения (web/sandbox/frame.html),
// в котором код ИИ исполняется в отдельном потоке. Панель передаёт ему код и отвечает на
// его обращения pc.* — каждое проходит через шлюз (web/shared/jsapi.js) и ворота подтверждений.
import { HandsError } from '../shared/errors.js';

const VAR_NAME = /^[A-Za-zА-Яа-яЁё_][A-Za-zА-Яа-яЁё0-9_]{0,39}$/;
const MAX_RESULT = 4 * 1024 * 1024;

export function createSandbox({ src = '../sandbox/frame.html', mount = document.body } = {}) {
  let frame = null;
  let ready = null;
  let markReady = null;
  let active = null;
  let runSeq = 0;

  window.addEventListener('message', (event) => {
    if (!frame || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      markReady?.();
      return;
    }
    if (!active || message.run !== active.id) return;
    if (message.type === 'call') active.onCall(message);
    else if (message.type === 'done') active.onDone(message);
  });

  function ensureFrame() {
    if (ready) return ready;
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.className = 'sandbox-frame';
    ready = new Promise((resolve, reject) => {
      markReady = resolve;
      setTimeout(() => reject(new HandsError('js_error', 'песочница не запустилась')), 10000);
    });
    frame.src = src;
    mount.append(frame);
    return ready;
  }

  /** Убирает кадр вместе с потоком; следующий запуск создаст новый. */
  function dispose(reason) {
    frame?.remove();
    frame = null;
    ready = null;
    markReady = null;
    const run = active;
    active = null;
    run?.fail(reason);
  }

  /**
   * @param {string} code тело асинхронной функции
   * @param {{vars: object, reply: string, timeoutMs: number, signal?: AbortSignal, call: (method: string, args: unknown[]) => Promise<unknown>}} options
   * @returns {Promise<{value: unknown, logs: string}>}
   */
  async function run(code, { vars = {}, reply = '', timeoutMs = 30000, signal, call }) {
    if (active) throw new HandsError('busy', 'песочница занята другим шагом');
    try {
      await ensureFrame();
    } catch (err) {
      dispose(err);
      throw err;
    }
    const id = (runSeq += 1);
    return new Promise((resolve, reject) => {
      let left = timeoutMs;
      let since = 0;
      let timer = 0;
      let waiting = 0;
      const arm = () => {
        since = performance.now();
        timer = setTimeout(() => dispose(new HandsError('timeout', `код не завершился за ${Math.max(1, Math.round(timeoutMs / 1000))} с и был остановлен`)), Math.max(1, left));
      };
      const pause = () => {
        clearTimeout(timer);
        left -= performance.now() - since;
      };
      const onAbort = () => dispose(new HandsError('stopped', 'остановлено пользователем'));
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (active?.id === id) active = null;
      };
      const toFrame = (message) => frame?.contentWindow?.postMessage(message, '*');
      active = {
        id,
        fail(err) {
          finish();
          reject(err);
        },
        async onCall(message) {
          // Время, пока панель выполняет действие (и ждёт ответа пользователя), в счёт не идёт.
          if (waiting === 0) pause();
          waiting += 1;
          let answer;
          try {
            answer = { type: 'reply', run: id, id: message.id, ok: true, value: await call(message.method, message.args) };
          } catch (err) {
            answer = { type: 'reply', run: id, id: message.id, ok: false, code: typeof err?.code === 'string' ? err.code : 'internal', message: String(err?.message ?? err) };
          }
          if (active?.id !== id) return;
          waiting -= 1;
          if (waiting === 0) arm();
          try {
            toFrame(answer);
          } catch {
            toFrame({ type: 'reply', run: id, id: message.id, ok: false, code: 'internal', message: 'ответ не удалось передать в песочницу' });
          }
        },
        onDone(message) {
          finish();
          const logs = typeof message.logs === 'string' ? message.logs : '';
          if (!message.ok) {
            const code = typeof message.code === 'string' && /^[a-z_]{2,30}$/.test(message.code) ? message.code : 'js_error';
            reject(new HandsError(code, String(message.message ?? 'ошибка в коде'), { out: logs || undefined }));
            return;
          }
          let size = 0;
          try {
            size = JSON.stringify(message.value ?? null).length;
          } catch {
            size = MAX_RESULT + 1;
          }
          if (size > MAX_RESULT) {
            reject(new HandsError('too_big', 'результат кода слишком велик: запиши его в файл через pc.write и верни краткую сводку'));
            return;
          }
          // Переменные, которые код изменил, видны следующим шагам.
          if (message.vars && typeof message.vars === 'object') {
            for (const [name, value] of Object.entries(message.vars)) {
              if (VAR_NAME.test(name) && name !== 'reply') vars[name] = value;
            }
          }
          resolve({ value: message.value, logs });
        },
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      arm();
      try {
        toFrame({ type: 'run', run: id, code, vars, reply });
      } catch (err) {
        dispose(new HandsError('bad_args', 'переменные не удалось передать в песочницу'));
      }
    });
  }

  return { run, stop: () => dispose(new HandsError('stopped', 'остановлено пользователем')) };
}
