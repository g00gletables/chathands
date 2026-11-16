// Выполнение цепочек на модели хоста: команды, подстановка, ошибки, ворота.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeHost } from '../fake-host.mjs';
import { createFakeSandbox } from '../helpers.mjs';
import { createPcApi } from '../../web/shared/pcapi.js';
import { callJsApi } from '../../web/shared/jsapi.js';
import { parseBlock, validateChain } from '../../web/shared/chain.js';
import { runChain } from '../../web/shared/runner.js';
import { HandsError } from '../../web/shared/errors.js';

function rig({ policy = 'allow', deny = () => false } = {}) {
  const host = createFakeHost({ policy });
  const asked = [];
  const gate = async (action) => {
    asked.push(action);
    if (deny(action)) throw new HandsError('denied', 'пользователь не разрешил это действие');
  };
  const pc = createPcApi({ host, gate, root: () => host.state.root });
  const sandbox = createFakeSandbox();
  const put = (rel, text) => {
    mkdirSync(join(host.state.ws, rel, '..'), { recursive: true });
    writeFileSync(join(host.state.ws, rel), text);
  };
  const get = (rel) => readFileSync(join(host.state.ws, rel), 'utf8');
  const run = (object, extra = {}) => runChain(validateChain(parseBlock(JSON.stringify(object))), {
    pc,
    sleep: async () => {},
    runJs: (code, seconds, scope) => sandbox.run(code, { ...scope, call: (method, args) => callJsApi(pc, method, args) }),
    ...extra,
  });
  return { host, pc, asked, put, get, run, cleanup: () => host.cleanup() };
}

test('цепочка: шаги по порядку, результат предыдущего шага и переменные', async () => {
  const t = rig();
  try {
    t.put('a.txt', 'первая\nвторая\nтретья\n');
    const result = await t.run({ id: 'c1', steps: [
      ['fs.read', 'a.txt', 2, 1],
      ['var', 'строка'],
      ['fs.write', 'b.txt', { var: 'reply' }],
      ['fs.write', 'c.txt', { var: 'строка' }],
      ['fs.append', 'c.txt', '!'],
      ['fs.info', 'c.txt'],
      ['fs.list', '.'],
    ] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.steps.map((s) => s.ok), [true, true, true, true, true, true, true]);
    assert.equal(result.steps[0].out, 'вторая');
    assert.equal(result.steps[0].note, 'строки 2–2 из 4');
    assert.equal(t.get('b.txt'), 'запомнено: строка');
    assert.equal(t.get('c.txt'), 'вторая!');
    assert.equal(JSON.parse(result.steps[5].out).kind, 'file');
    assert.deepEqual(result.steps[6].out.split('\n').map((line) => line.split(/\s+/).pop()), ['a.txt', 'b.txt', 'c.txt']);
  } finally {
    t.cleanup();
  }
});

test('цепочка: после ошибки остальные шаги пропускаются; onError continue — продолжаются', async () => {
  const t = rig();
  try {
    let result = await t.run({ steps: [['fs.read', 'нет.txt'], ['fs.write', 'x.txt', 'x'], ['fs.list']] });
    assert.equal(result.ok, false);
    assert.deepEqual(result.steps.map((s) => (s.skipped ? 'skipped' : s.ok ? 'ok' : s.error)), ['not_found', 'skipped', 'skipped']);
    assert.equal(existsSync(join(t.host.state.ws, 'x.txt')), false);
    result = await t.run({ onError: 'continue', steps: [['fs.read', 'нет.txt'], ['fs.write', 'x.txt', { var: 'reply' }], ['fs.read', '../x']] });
    assert.deepEqual(result.steps.map((s) => (s.ok ? 'ok' : s.error)), ['not_found', 'ok', 'traversal']);
    assert.equal(t.get('x.txt'), '', 'после ошибки «результат предыдущего шага» пуст');
    assert.equal(result.ok, false);
  } finally {
    t.cleanup();
  }
});

test('fs.replace: точная замена одного вхождения', async () => {
  const t = rig();
  try {
    t.put('code.js', 'let a = 1;\nlet b = 1;\n');
    let result = await t.run({ onError: 'continue', steps: [
      ['fs.replace', 'code.js', 'let c', 'x'],
      ['fs.replace', 'code.js', '= 1', '= 2'],
      ['fs.replace', 'code.js', 'let a = 1', 'const a = $& + 1'],
      ['fs.replace', 'code.js', '= 1', '= 3', true],
    ] });
    assert.deepEqual(result.steps.map((s) => (s.ok ? s.out : s.error)), ['not_found_text', 'ambiguous', 'заменено вхождений: 1', 'заменено вхождений: 1']);
    assert.equal(t.get('code.js'), 'const a = $& + 1;\nlet b = 3;\n');
  } finally {
    t.cleanup();
  }
});

test('fs.find: поиск по файлам, секреты пропускаются без вопросов', async () => {
  const t = rig();
  try {
    t.put('src/a.js', 'const TOKEN = 1;\nfoo();\n');
    t.put('src/deep/b.txt', 'нет\nи тут Token два\n');
    t.put('.env', 'TOKEN=secret\n');
    t.put('node_modules/x/index.js', 'token\n');
    const result = await t.run({ steps: [['fs.find', 'token']] });
    assert.deepEqual(result.steps[0].out.split('\n'), ['src/a.js:1: const TOKEN = 1;', 'src/deep/b.txt:2: и тут Token два']);
    assert.match(result.steps[0].note, /пропущено файлов с секретами: 1/);
    assert.ok(!t.asked.some((a) => a.secret), 'о файлах с секретами даже не спрашивали');
  } finally {
    t.cleanup();
  }
});

test('перенос, копирование, удаление: вид действия зависит от замены', async () => {
  const t = rig();
  try {
    t.put('a.txt', 'a');
    t.put('b.txt', 'b');
    const result = await t.run({ steps: [['fs.copy', 'a.txt', 'c.txt'], ['fs.move', 'c.txt', 'b.txt', true], ['fs.mkdir', 'd/e'], ['fs.delete', 'a.txt']] });
    assert.equal(result.ok, true);
    assert.deepEqual(t.asked.map((a) => `${a.cmd}:${a.risk}`), ['fs.copy:write', 'fs.move:delete', 'fs.mkdir:write', 'fs.delete:delete']);
    assert.equal(t.get('b.txt'), 'a');
    assert.equal(readdirSync(t.host.state.trash).length, 2, 'заменённое и удалённое — в корзине');
  } finally {
    t.cleanup();
  }
});

test('отказ пользователя: шаг завершается ошибкой denied, действие не выполнено', async () => {
  const t = rig({ deny: (action) => action.risk === 'delete' });
  try {
    t.put('a.txt', 'a');
    const result = await t.run({ steps: [['fs.delete', 'a.txt'], ['fs.write', 'b.txt', 'x']] });
    assert.deepEqual(result.steps.map((s) => (s.skipped ? 'skipped' : s.ok ? 'ok' : s.error)), ['denied', 'skipped']);
    assert.equal(t.get('a.txt'), 'a');
  } finally {
    t.cleanup();
  }
});

test('неверный путь отклоняется до вопроса пользователю', async () => {
  const t = rig();
  try {
    const result = await t.run({ onError: 'continue', steps: [['fs.write', '../x.txt', 'x'], ['fs.read', 'C:\\Windows\\win.ini'], ['fs.delete', 'nul']] });
    assert.deepEqual(result.steps.map((s) => s.error), ['traversal', 'bad_colon', 'reserved_name']);
    assert.equal(t.asked.length, 0);
  } finally {
    t.cleanup();
  }
});

test('run: вывод, код завершения, превышение времени', async () => {
  const t = rig();
  try {
    t.host.state.runHandler = (command, seconds) => {
      if (command === 'ok') return { code: 0, out: 'готово\n' };
      if (command === 'fail') return { code: 3, out: 'ошибка сборки' };
      if (command === 'slow') return { code: 1, timedOut: true, ms: seconds * 1000, out: 'начало…', truncated: true };
      return { code: 0, out: String(seconds) };
    };
    const result = await t.run({ onError: 'continue', steps: [['run', 'ok'], ['run', 'fail'], ['run', 'slow', 5], ['run', 'default']] });
    assert.deepEqual(result.steps.map((s) => [s.ok, s.error ?? '', s.out]), [[true, '', 'готово\n'], [false, 'exit_code', 'ошибка сборки'], [false, 'timeout', 'начало…'], [true, '', '60']]);
    assert.match(result.steps[2].msg, /не завершилась за 5 с и была остановлена \(вывод сокращён\)/);
    assert.equal(result.steps[0].note, 'код завершения 0');
    assert.deepEqual(t.asked.map((a) => [a.risk, a.detail]), [['exec', 'ok'], ['exec', 'fail'], ['exec', 'slow'], ['exec', 'default']]);
    t.host.state.policy = 'deny';
    assert.equal((await t.run({ steps: [['run', 'ok']] })).steps[0].error, 'run_disabled');
  } finally {
    t.cleanup();
  }
});

test('run: при правах администратора команды доступны только с полным доверием', async () => {
  const t = rig();
  try {
    t.host.state.runHandler = () => ({ code: 0, out: 'готово\n' });
    t.host.state.elevated = true;
    assert.equal((await t.run({ steps: [['run', 'ok']] })).steps[0].error, 'run_disabled');
    t.host.state.fullTrust = true;
    assert.equal((await t.run({ steps: [['run', 'ok']] })).steps[0].ok, true, 'с полным доверием команды выполняются с правами администратора');
    t.host.state.fullTrust = false;
    assert.equal((await t.run({ steps: [['run', 'ok']] })).steps[0].error, 'run_disabled');
    // Правило запуска при elevated менять можно: панель спрашивает, но хост всё равно
    // держит команды закрытыми, пока не включено полное доверие.
    t.host.state.policy = 'ask';
    assert.equal((await t.run({ steps: [['run', 'ok']] })).steps[0].error, 'run_disabled');
  } finally {
    t.cleanup();
  }
});

test('open: документ, страница, программа, папка, ссылка', async () => {
  const t = rig({ policy: 'deny' });
  try {
    for (const name of ['report.pdf', 'page.html', 'pics/logo.SVG', 'tool.exe']) t.put(name, 'x');
    let result = await t.run({ steps: [['open', 'report.pdf'], ['open', 'https://example.com/a?b=1']] });
    assert.equal(result.ok, true);
    assert.deepEqual(t.asked.map((a) => a.risk), ['open', 'url']);
    assert.deepEqual(t.host.state.opened, ['report.pdf']);
    assert.deepEqual(t.host.state.external, ['https://example.com/a?b=1']);
    t.asked.length = 0;
    // Страница откроется в браузере — это вопрос как о ссылке; svg хост без запуска программ не откроет.
    result = await t.run({ onError: 'continue', steps: [['open', 'page.html'], ['open', 'pics/logo.SVG'], ['open', '.'], ['open', 'tool.exe']] });
    assert.deepEqual(result.steps.map((s) => (s.ok ? 'ok' : s.error)), ['ok', 'run_disabled', 'ok', 'run_disabled']);
    assert.deepEqual(t.asked.map((a) => a.risk), ['url', 'url', 'open', 'exec']);
    assert.match(t.asked[0].detail, /страница откроется в браузере/);
    result = await t.run({ onError: 'continue', steps: [['open', 'https://exa mple.com/'], ['open', 'HTTP://x.example/"q"'], ['open', 'javascript:alert(1)'], ['open', 'file:///C:/x']] });
    assert.deepEqual(result.steps.map((s) => s.error), ['bad_url', 'bad_url', 'bad_url', 'bad_url']);
    assert.equal(t.host.state.external.length, 1);
  } finally {
    t.cleanup();
  }
});

test('js: код работает с файлами только через pc.*, результат и console.log возвращаются', async () => {
  const t = rig();
  try {
    t.put('data.csv', 'a,1\nb,2\n');
    const code = 'const text = await pc.read("data.csv"); const sum = text.trim().split("\\n").reduce((n, line) => n + Number(line.split(",")[1]), 0);'
      + ' console.log("строк", 2); await pc.write("sum.txt", String(sum)); vars.sum = sum; return { sum, prev: reply };';
    const result = await t.run({ steps: [['fs.info', 'data.csv'], ['js', code], ['fs.read', 'sum.txt']] });
    assert.equal(result.ok, true);
    assert.equal(JSON.parse(result.steps[1].out).sum, 3);
    assert.equal(result.steps[1].log, 'строк 2');
    assert.equal(result.steps[2].out, '3');
    assert.deepEqual(t.asked.slice(1, 3).map((a) => a.cmd), ['fs.read', 'fs.write']);
    const bad = await t.run({ onError: 'continue', steps: [['js', 'return pc.run("calc")'], ['js', 'return pc.read({toString(){return "x"}})'], ['js', 'throw new Error("сломалось")']] });
    assert.deepEqual(bad.steps.map((s) => s.error), ['bad_args', 'bad_args', 'internal']);
    assert.match(bad.steps[0].msg, /нет действия pc.run/);
  } finally {
    t.cleanup();
  }
});

test('остановка: цепочка прерывается, результата нет', async () => {
  const t = rig();
  try {
    const abort = new AbortController();
    const states = [];
    const pending = t.run({ steps: [['fs.write', 'a.txt', '1'], ['wait', 60], ['fs.write', 'b.txt', '2']] }, {
      signal: abort.signal,
      sleep: () => new Promise(() => {}),
      onStep: (index, state) => {
        states.push(`${index}:${state}`);
        if (index === 1 && state === 'running') setTimeout(() => abort.abort(), 0);
      },
    });
    await assert.rejects(pending, { code: 'stopped' });
    assert.deepEqual(states, ['0:running', '0:ok', '1:running']);
    assert.equal(existsSync(join(t.host.state.ws, 'b.txt')), false);
  } finally {
    t.cleanup();
  }
});
