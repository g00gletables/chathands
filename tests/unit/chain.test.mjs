import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBlock, validateChain, coerceArg } from '../../web/shared/chain.js';
import { COMMANDS, commandUsage } from '../../web/shared/commands.js';

const check = (object) => validateChain(parseBlock(JSON.stringify(object)));
const errors = (object) => {
  try {
    check(object);
  } catch (err) {
    assert.equal(err.code, 'bad_block');
    return err.message;
  }
  return '';
};

test('блок: общий вид', () => {
  assert.deepEqual(check({ id: 7, steps: [['fs.list']] }), { id: '7', onError: 'stop', steps: [{ name: 'fs.list', args: [] }] });
  assert.equal(check({ steps: [['fs.list', '.']], onError: 'continue' }).onError, 'continue');
  assert.throws(() => parseBlock('{oops'), { code: 'bad_block', message: /не JSON/ });
  assert.throws(() => parseBlock('[1]'), { code: 'bad_block' });
  assert.match(errors({ steps: [] }), /непустой список/);
  assert.match(errors({ id: 'x'.repeat(41), steps: [['fs.list']] }), /id/);
  assert.match(errors({ steps: [['fs.list']], onError: 'ignore' }), /onError/);
  assert.match(errors({ steps: [['fs.list']], extra: 1 }), /неизвестное поле «extra»/);
  assert.match(errors({ steps: Array.from({ length: 61 }, () => ['fs.list']) }), /больше 60/);
  assert.throws(() => parseBlock(`{"steps":[["fs.write","a","${'x'.repeat(1024 * 1024)}"]]}`), { code: 'bad_block', message: /слишком велик/ });
});

test('блок: каждый шаг сверяется со списком команд', () => {
  assert.match(errors({ steps: [['nope', 1]] }), /шаг 1: нет команды «nope»/);
  assert.match(errors({ steps: ['fs.list'] }), /шаг записывается списком/);
  assert.match(errors({ steps: [['fs.list'], ['fs.read']] }), /шаг 2 \(fs.read\): неверное число аргументов. Запись: fs.read путь \[с_строки=N\] \[сколько=N\]/);
  assert.match(errors({ steps: [['fs.read', 'a', 1, 2, 3]] }), /неверное число аргументов/);
  assert.match(errors({ steps: [['fs.read', 5]] }), /аргумент «путь» должен быть строкой/);
  assert.match(errors({ steps: [['fs.read', 'a', 0]] }), /аргумент «с_строки» должен быть от 1/);
  assert.match(errors({ steps: [['fs.read', 'a', 1.5]] }), /целым числом/);
  assert.match(errors({ steps: [['fs.list', '.', 'да']] }), /true или false/);
  assert.match(errors({ steps: [['wait', 121]] }), /от 0 до 120/);
  assert.match(errors({ steps: [['fs.read', 'x'.repeat(401)]] }), /слишком длинный/);
  assert.match(errors({ steps: [['run', 'x'.repeat(7001)]] }), /слишком длинный/);
  assert.deepEqual(check({ steps: [['wait', '2'], ['fs.list', '.', 'true']] }).steps.map((s) => s.args), [[2], ['.', true]]);
});

test('подстановка — только целым аргументом и только заданных переменных', () => {
  const chain = check({ steps: [['fs.read', 'a.txt'], ['var', 'текст'], ['fs.write', 'b.txt', { var: 'текст' }], ['fs.write', 'c.txt', { var: 'reply' }]] });
  assert.deepEqual(chain.steps[2].args, ['b.txt', { var: 'текст' }]);
  assert.match(errors({ steps: [['fs.write', 'a', { var: 'нет' }]] }), /переменная «нет» не задана/);
  assert.match(errors({ steps: [['var', 'reply']] }), /имя переменной/);
  assert.match(errors({ steps: [['var', '1x']] }), /имя переменной/);
  // Строка с фигурными скобками — просто строка.
  assert.deepEqual(check({ steps: [['fs.write', 'a', '{"var":"reply"} и {{x}}']] }).steps[0].args[1], '{"var":"reply"} и {{x}}');
});

test('то, что исполняется и запускается, из переменной взять нельзя', () => {
  assert.match(errors({ steps: [['fs.read', 'cmd.txt'], ['run', { var: 'reply' }]] }), /шаг 2 \(run\): аргумент «команда» нельзя брать из переменной: напиши его прямо в шаге/);
  assert.match(errors({ steps: [['fs.read', 'url.txt'], ['open', { var: 'reply' }]] }), /шаг 2 \(open\): аргумент «путь_или_ссылка» нельзя брать из переменной/);
  assert.match(errors({ steps: [['fs.read', 'code.js'], ['js', { var: 'reply' }]] }), /шаг 2 \(js\): аргумент «код» нельзя брать из переменной/);
  assert.match(errors({ steps: [['var', { var: 'reply' }]] }), /аргумент «имя» нельзя брать из переменной/);
  // Время ожидания и пути — можно.
  assert.equal(errors({ steps: [['fs.read', 'n.txt'], ['wait', { var: 'reply' }]] }), '');
});

test('список команд заморожен и описан полностью', () => {
  assert.equal(Object.keys(COMMANDS).length, 16);
  assert.ok(Object.isFrozen(COMMANDS));
  for (const [name, spec] of Object.entries(COMMANDS)) {
    assert.ok(Object.isFrozen(spec), name);
    assert.ok(spec.ru && spec.en && typeof spec.summary === 'function' && typeof spec.run === 'function', name);
    assert.ok(commandUsage(name).startsWith(name), name);
  }
  assert.throws(() => { 'use strict'; COMMANDS.evil = {}; }, TypeError);
  assert.equal(coerceArg({ name: 'x', type: 'any' }, { a: [1, 'два'] }).a[1], 'два');
});

test('подписи шагов для панели', () => {
  assert.equal(COMMANDS['fs.write'].summary(['.env', 'x']), 'Записать файл: .env ⚠ секреты');
  assert.equal(COMMANDS['fs.write'].summary(['run.bat', 'x']), 'Записать файл: run.bat ⚠ исполняемый тип');
  assert.equal(COMMANDS.open.summary(['https://example.com/a']), 'Открыть ссылку: https://example.com/a');
  assert.equal(COMMANDS.open.summary(['report.html']), 'Открыть: report.html ⚠ страница откроется в браузере');
  assert.equal(COMMANDS['fs.write'].summary(['a.txt', { var: 'reply' }]), 'Записать файл: a.txt');
  assert.equal(COMMANDS['fs.read'].summary([{ var: 'путь' }]), 'Прочитать файл: «переменная путь»');
});
