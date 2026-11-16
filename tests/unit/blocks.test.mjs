import test from 'node:test';
import assert from 'node:assert/strict';
import { scanBlocks, blockKey, looseKey } from '../../web/shared/blocks.js';

const one = (text) => scanBlocks(text)[0];

test('блок: метка и объект JSON до закрывающей скобки', () => {
  const text = 'Сейчас посмотрю.\n@@PC {"id":"1","steps":[["fs.list","."]]}\nЖду ответа.';
  const found = scanBlocks(text);
  assert.equal(found.length, 1);
  assert.equal(found[0].complete, true);
  assert.equal(found[0].json, '{"id":"1","steps":[["fs.list","."]]}');
  assert.equal(text.slice(found[0].start, found[0].end), '@@PC {"id":"1","steps":[["fs.list","."]]}');
});

test('блок: скобки и кавычки внутри строк не сбивают поиск конца', () => {
  const json = '{"id":"2","steps":[["fs.write","a.js","if (x) { y = \\"}\\"; } // ]]"]]}';
  assert.equal(one(`@@PC ${json} и текст {после}`).json, json);
  assert.equal(one(`@@PC${json}`).json, json);
  assert.equal(one(`@@PC\u00a0\n ${json}`).json, json);
});

test('блок: пока объект не закрыт, блок не завершён', () => {
  assert.deepEqual(scanBlocks('@@PC {"id":"3","steps":[["fs.wri').map((b) => b.complete), [false]);
  assert.deepEqual(scanBlocks('@@PC {"id":"3","steps":[["fs.write","a","незакрытая строка }]}').map((b) => b.complete), [false]);
  assert.deepEqual(scanBlocks('текст @@PC').map((b) => b.complete), [false]);
  assert.deepEqual(scanBlocks('текст @@PC  ').map((b) => b.complete), [false]);
});

test('блок: результат инструмента и упоминания метки блоками не считаются', () => {
  assert.equal(scanBlocks('@@PC-RESULT {"id":"1","ok":true,"steps":[]}').length, 0);
  assert.equal(scanBlocks('метка @@PC и объект JSON, а также @@PCx {"a":1}').length, 0);
  assert.equal(scanBlocks('в ответе @@\u200bPC {"id":"1"} обезврежена').length, 0);
});

test('блок: несколько блоков в одном тексте', () => {
  const found = scanBlocks('@@PC {"id":"1","steps":[]} потом @@PC {"id":"2","steps":[]} и оборванный @@PC {"id":"3"');
  assert.deepEqual(found.map((b) => [b.complete, b.json]), [[true, '{"id":"1","steps":[]}'], [true, '{"id":"2","steps":[]}'], [false, '{"id":"3"']]);
});

test('ключи блока: точный и без пробелов', () => {
  const a = '{"id":"1","steps":[["fs.list","."]]}';
  const spaced = '{ "id": "1",\n "steps": [["fs.list", "."]] }';
  assert.equal(blockKey(a), blockKey(` ${a}\n`));
  assert.notEqual(blockKey(a), blockKey(spaced));
  assert.equal(looseKey(a), looseKey(spaced));
  assert.notEqual(looseKey(a), looseKey(a.replace('"1"', '"2"')));
  assert.match(blockKey(a), /^[a-z0-9-]{3,60}$/);
});
