import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePath, baseName, extensionOf } from '../../web/shared/paths.js';
import { loadPathVectors } from '../vectors.mjs';

test('правила путей: общий набор примеров (тот же, что у ядра на AutoHotkey)', () => {
  const { root, cases } = loadPathVectors();
  assert.ok(root && cases.length >= 70, `примеров: ${cases.length}`);
  const problems = [];
  for (const item of cases) {
    let got;
    try {
      got = `=${normalizePath(item.input, root)}`;
    } catch (err) {
      got = `!${err.code}`;
    }
    if (got !== item.want) problems.push(`${item.raw}: ожидалось ${item.want}, получено ${got}`);
  }
  assert.deepEqual(problems, []);
});

test('правила путей: длина и вложенность', () => {
  assert.throws(() => normalizePath('x'.repeat(1001)), { code: 'path_too_long' });
  assert.throws(() => normalizePath('d/'.repeat(33) + 'f'), { code: 'too_deep' });
  assert.throws(() => normalizePath('x'.repeat(256)), { code: 'bad_name' });
  assert.throws(() => normalizePath(5), { code: 'bad_args' });
  assert.equal(normalizePath('d/'.repeat(31) + 'f').split('/').length, 32);
});

test('имя и расширение', () => {
  assert.equal(baseName('a/b\\c.TXT'), 'c.TXT');
  assert.equal(extensionOf('a/b/c.TXT'), 'txt');
  assert.equal(extensionOf('.html'), 'html');
  assert.equal(extensionOf('Makefile'), '');
  assert.equal(extensionOf('a.b/c'), '');
});
