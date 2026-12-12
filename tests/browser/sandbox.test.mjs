// Песочница шагов js в настоящем браузере: что код ИИ может (вычислять и вызывать pc.*) и
// чего не может (сеть, страница, хранилища, обход списка действий, бесконечная работа).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { openSandboxPage, closeBrowser, getBrowser } from './harness.mjs';

const available = Boolean(await getBrowser());
let box = null;
before(async () => {
  box = await openSandboxPage();
});
after(async () => {
  await box?.close();
  await closeBrowser();
});

const scenario = (name, body) => test(name, { skip: available ? false : 'браузер не найден (задайте CHATHANDS_CHROME)', timeout: 30000 }, () => body());

scenario('код возвращает значение; console.log, vars и reply доступны', async () => {
  const done = await box.run('console.log("шаг", 1, { a: [1, 2] }); vars.count = (vars.count ?? 0) + 1; vars.next = reply.toUpperCase(); return { sum: 1 + 2, reply, list: [1, "два"] };', { vars: { count: 41 }, reply: 'прежний' });
  assert.deepEqual(done, { ok: true, value: { sum: 3, reply: 'прежний', list: [1, 'два'] }, logs: 'шаг 1 {"a":[1,2]}', vars: { count: 42, next: 'ПРЕЖНИЙ' } });
  assert.deepEqual(await box.run('return "строка"'), { ok: true, value: 'строка', logs: '', vars: {} });
  assert.equal((await box.run('await new Promise((r) => setTimeout(r, 50)); return 7;')).value, 7);
  assert.equal((await box.run('const x = 1;')).value, undefined);
});

scenario('файлы доступны только через pc.*: вызовы идут через панель', async () => {
  await box.page.evaluate('window.calls.length = 0, true');
  const done = await box.run('const text = await pc.read("a.txt"); await pc.write("b.txt", text + "!"); const list = await pc.list("."); return [text, list.map((e) => e.path)];');
  assert.deepEqual(done.value, ['привет', ['a.txt', 'b.txt']]);
  assert.deepEqual(await box.page.evaluate('window.calls'), [['read', ['a.txt']], ['write', ['b.txt', 'привет!']], ['list', ['.']]]);
  assert.equal(await box.page.evaluate('window.files["b.txt"]'), 'привет!');
});

scenario('ошибка действия возвращается в код; непойманная — становится ошибкой шага с тем же кодом', async () => {
  const caught = await box.run('try { await pc.read("нет.txt"); } catch (err) { return [err.code, err.message]; }');
  assert.deepEqual(caught.value, ['not_found', 'не найдено: нет.txt']);
  const denied = await box.run('await pc.remove("a.txt"); return "не дойдёт";');
  assert.deepEqual([denied.ok, denied.code, denied.message], [false, 'denied', 'пользователь не разрешил это действие']);
});

scenario('действий вне списка в песочнице нет', async () => {
  const done = await box.run('return [typeof pc.run, typeof pc.open, typeof pc.openUrl, Object.keys(pc).sort().join(","), Object.isFrozen(pc)];');
  assert.deepEqual(done.value, ['undefined', 'undefined', 'undefined', 'append,copy,list,mkdir,move,read,remove,stat,write', true]);
  // Обращение в обход объекта pc панель отклоняет.
  const forged = await box.run('const id = 987654; const answer = new Promise((resolve) => { const prev = self.onmessage; self.onmessage = (e) => (e.data.id === id ? resolve([e.data.ok, e.data.code]) : prev(e)); }); self.postMessage({ type: "call", id, method: "run", args: ["calc"] }); return answer;');
  assert.deepEqual(forged.value, [false, 'bad_args']);
  const odd = await box.run('try { await pc.read(() => 1); } catch (err) { return err.message; }');
  assert.match(odd.value, /аргументы должны быть/);
});

scenario('сети нет', async () => {
  const done = await box.run(`
    const probe = async (name, action) => { try { await action(); return name + ':работает'; } catch (err) { return name + ':нет'; } };
    return Promise.all([
      probe('fetch', () => fetch('https://example.com/')),
      probe('fetch-data', () => fetch('data:text/plain,hi')),
      probe('xhr', () => new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', 'https://example.com/'); x.onload = resolve; x.onerror = reject; x.send(); })),
      probe('ws', () => new Promise((resolve, reject) => { const w = new WebSocket('wss://example.com/'); w.onopen = resolve; w.onerror = reject; })),
      probe('sse', () => new Promise((resolve, reject) => { const s = new EventSource('https://example.com/'); s.onopen = resolve; s.onerror = reject; })),
      probe('import', () => importScripts('https://example.com/x.js')),
      probe('dynamic-import', () => import('https://example.com/x.js')),
      probe('beacon', async () => { if (!navigator.sendBeacon || !navigator.sendBeacon('https://example.com/', 'x')) throw new Error('нет'); }),
    ]);`);
  assert.deepEqual(done.value, ['fetch:нет', 'fetch-data:нет', 'xhr:нет', 'ws:нет', 'sse:нет', 'import:нет', 'dynamic-import:нет', 'beacon:нет']);
  assert.deepEqual(box.blocked, [], 'ни один запрос не дошёл даже до перехвата');
});

scenario('ни страницы, ни хранилищ, ни происхождения', async () => {
  const done = await box.run(`
    const tryOpen = async () => { try { await new Promise((resolve, reject) => { const r = indexedDB.open('x'); r.onsuccess = resolve; r.onerror = () => reject(r.error); }); return 'открылась'; } catch (err) { return 'нет'; } };
    return [typeof window, typeof document, typeof localStorage, typeof sessionStorage, typeof parent, typeof top, self.origin, typeof chrome, await tryOpen(), typeof caches === 'undefined' ? 'нет' : await caches.open('x').then(() => 'открылся', () => 'нет')];`);
  assert.deepEqual(done.value, ['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'null', 'undefined', 'нет', 'нет']);
});

scenario('строки в код не превращаются: eval и Function запрещены', async () => {
  const done = await box.run(`
    const probe = (action) => { try { return String(action()); } catch (err) { return err.name; } };
    return [probe(() => eval('1 + 1')), probe(() => new Function('return 2')()), probe(() => (async () => {}).constructor('return 3')), await new Promise((resolve) => { try { setTimeout('self.__x = 1', 0); } catch (err) { /* запрещено */ } setTimeout(() => resolve(typeof self.__x), 30); })];`);
  assert.deepEqual(done.value, ['EvalError', 'EvalError', 'EvalError', 'undefined']);
});

scenario('ошибка в записи кода и исключение в коде — понятные ошибки шага', async () => {
  const syntax = await box.run('const = 5;');
  assert.deepEqual([syntax.ok, syntax.code], [false, 'js_error']);
  assert.match(syntax.message, /Unexpected token|SyntaxError/);
  const thrown = await box.run('console.log("до ошибки"); throw new TypeError("сломалось");');
  assert.deepEqual([thrown.ok, thrown.code, thrown.message], [false, 'js_error', 'сломалось']);
  // Код, «закрывший» свою функцию, остаётся в том же потоке: всё, что он может, — выдать свой результат.
  const escaped = await box.run('}; self.postMessage({ type: "done", ok: true, value: typeof document + "/" + self.origin }); void async function () {');
  assert.deepEqual([escaped.ok, escaped.value], [true, 'undefined/null']);
  // После ошибок песочница работает дальше.
  assert.equal((await box.run('return 1')).value, 1);
});

scenario('бесконечный цикл останавливается по времени, песочница остаётся рабочей', async () => {
  const started = Date.now();
  const stuck = await box.run('for (;;) {}', { timeoutMs: 400 });
  assert.deepEqual([stuck.ok, stuck.code], [false, 'timeout']);
  assert.match(stuck.message, /не завершился за 1 с и был остановлен/);
  assert.ok(Date.now() - started < 5000);
  assert.equal((await box.run('return "снова работает"')).value, 'снова работает');
});

scenario('время, пока панель выполняет действие, в счёт не идёт', async () => {
  const done = await box.run('await pc.read("a.txt"); await pc.read("a.txt"); return "успел";', { timeoutMs: 300, delay: 250 });
  assert.deepEqual([done.ok, done.value], [true, 'успел']);
});

scenario('остановка по команде прерывает работающий код', async () => {
  const pending = box.run('await new Promise(() => {});', { timeoutMs: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await box.page.evaluate('window.sandbox.stop(), true');
  const stopped = await pending;
  assert.deepEqual([stopped.ok, stopped.code], [false, 'stopped']);
  assert.equal((await box.run('return 5')).value, 5);
});

scenario('слишком большой результат отклоняется с подсказкой', async () => {
  const big = await box.run('return "x".repeat(5 * 1024 * 1024);');
  assert.deepEqual([big.ok, big.code], [false, 'too_big']);
  assert.match(big.message, /pc\.write/);
  // В журнале страницы — только отказы политики содержимого: это и есть её работа.
  // Новые сборки Chromium формулируют отказ иначе («Connecting to … violates …»),
  // старые — «Refused to …»; принимаем обе.
  const refusal = /Content Security Policy|Refused to (connect|load the script|evaluate a string|create a worker)/;
  const other = box.problems.filter((line) => !refusal.test(line));
  assert.deepEqual(other, [], 'посторонних ошибок на странице за все тесты нет');
  assert.ok(box.problems.some((line) => /Refused to connect|Connecting to/.test(line)) && box.problems.some((line) => /Refused to evaluate a string|Evaluating a string/.test(line)), 'сеть и eval остановила именно политика содержимого кадра');
});
