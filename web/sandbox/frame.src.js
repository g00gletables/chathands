// Песочница шагов js. Этот сценарий встроен в web/sandbox/frame.html (tools/build-agent.mjs)
// и работает в кадре без происхождения (sandbox="allow-scripts"). Политика содержимого кадра
// запрещает сеть и любые сценарии, кроме этого (по контрольной сумме) и потоков, созданных
// им из собственного текста. Код ИИ исполняется в таком отдельном потоке: у него нет ни
// страницы, ни хранилищ, ни сети — только действия pc.*, которые через этот кадр
// передаются панели и проходят там те же проверки и подтверждения, что и шаги.
'use strict';

const METHODS = /*JS_METHODS*/[];
const PARENT = 'https://chathands.example';
let worker = null;
let runId = 0;

// Текст потока: сначала наша обвязка, затем код ИИ как тело асинхронной функции.
const PRELUDE = `'use strict';
const __send = self.postMessage.bind(self);
const __pending = new Map();
let __seq = 0;
const __plain = (value) => {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch (err) { return String(value); }
};
const __show = (item) => (typeof item === 'string' ? item : (() => { try { return JSON.stringify(item); } catch (err) { return String(item); } })());
const pc = {};
for (const name of ${JSON.stringify(METHODS)}) {
  pc[name] = (...args) => new Promise((resolve, reject) => {
    const id = (__seq += 1);
    __pending.set(id, { resolve, reject });
    try {
      __send({ type: 'call', id, method: name, args });
    } catch (err) {
      __pending.delete(id);
      reject(new Error('pc.' + name + ': аргументы должны быть строками, числами или простыми объектами'));
    }
  });
}
Object.freeze(pc);
const __logs = [];
const __console = Object.freeze({
  log: (...items) => { if (__logs.length < 500) __logs.push(items.map(__show).join(' ')); },
});
self.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'reply') {
    const waiter = __pending.get(message.id);
    if (!waiter) return;
    __pending.delete(message.id);
    if (message.ok) waiter.resolve(message.value);
    else waiter.reject(Object.assign(new Error(message.message), { code: message.code }));
    return;
  }
  if (message.type !== 'run') return;
  const vars = message.vars;
  Promise.resolve()
    .then(() => __main(pc, vars, message.reply, __console))
    .then((value) => __send({ type: 'done', ok: true, value: __plain(value), vars: __plain(vars), logs: __logs.join('\\n').slice(0, 20000) }))
    .catch((err) => __send({ type: 'done', ok: false, code: (err && err.code) || 'js_error', message: String((err && err.message) || err).slice(0, 2000), logs: __logs.join('\\n').slice(0, 20000) }));
};
const __main = async function (pc, vars, reply, console) {
`;
const EPILOGUE = '\n};\n';

function stop() {
  if (worker) worker.terminate();
  worker = null;
}

function start(message) {
  stop();
  const id = message.run;
  runId = id;
  const toParent = (data) => {
    if (runId === id) parent.postMessage({ ...data, run: id }, PARENT);
  };
  let url = '';
  try {
    url = URL.createObjectURL(new Blob([PRELUDE, String(message.code), EPILOGUE], { type: 'text/javascript' }));
    worker = new Worker(url);
  } catch (err) {
    toParent({ type: 'done', ok: false, code: 'js_error', message: `не удалось запустить код: ${String(err && err.message)}` });
    return;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
  worker.onmessage = (event) => toParent(event.data);
  // Сюда попадает и ошибка в записи кода: поток с таким текстом не запускается.
  worker.onerror = (event) => {
    event.preventDefault();
    toParent({ type: 'done', ok: false, code: 'js_error', message: `${event.message || 'ошибка в коде'}${event.lineno ? ` (строка ${Math.max(1, event.lineno - PRELUDE.split('\n').length + 1)})` : ''}` });
    stop();
  };
  worker.postMessage({ type: 'run', vars: message.vars, reply: message.reply });
}

addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'run') start(message);
  else if (message.type === 'reply' && worker && message.run === runId) worker.postMessage(message);
  else if (message.type === 'stop') stop();
});

parent.postMessage({ type: 'ready' }, PARENT);
