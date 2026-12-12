// Модель хоста проходит тот же сценарий, что и настоящее ядро на AutoHotkey.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../fake-host.mjs';
import { loadContract, compareReply } from '../vectors.mjs';
import { decodeFrame, encodeFrame } from '../../web/shared/frames.js';

test('модель хоста проходит общий сценарий-договор', async () => {
  const host = createFakeHost();
  const problems = [];
  let count = 0;
  try {
    for (const step of loadContract()) {
      if (step.confirm !== undefined) {
        host.state.confirms.push(step.confirm);
        continue;
      }
      count += 1;
      const reply = decodeFrame(await host.handleFrame(encodeFrame([`r${count}`, ...step.request])));
      assert.equal(reply.shift(), `r${count}`);
      const problem = compareReply(reply, step.expected);
      if (problem) problems.push(`строка ${step.number}: ${step.line.replaceAll('\t', ' | ')} — ${problem}`);
    }
  } finally {
    host.cleanup();
  }
  assert.deepEqual(problems, []);
  assert.ok(count >= 95, `запросов в сценарии: ${count}`);
});

test('модель хоста: непонятные сообщения остаются без ответа', async () => {
  const host = createFakeHost();
  try {
    assert.equal(await host.handleFrame('не сообщение'), null);
    assert.equal(await host.handleFrame(encodeFrame(['плохой номер', 'hello'])), null);
    assert.equal(await host.handleFrame(encodeFrame(['r1'])), null);
  } finally {
    host.cleanup();
  }
});

test('договор хранилища: разделы панели есть и в AHK-ядре, и в модели хоста', () => {
  // Раунд 22 научил панель читать blockStart при каждом запуске, а раздел добавили
  // только в модель тестов — настоящее ядро отвечало «неизвестный раздел хранилища»,
  // и панель падала в fatal на старте. Теперь разделы сверяются со всеми тремя местами.
  const ahk = readFileSync(fileURLToPath(new URL('../../src/core.ahk', import.meta.url)), 'utf8');
  const match = ahk.match(/static StoreKeys := HandsCore\.MakeSet\('([^']+)'\)/);
  assert.ok(match, 'белый список разделов найден в src/core.ahk');
  const ahkKeys = new Set(match[1].split(/\s+/));

  const fake = readFileSync(fileURLToPath(new URL('../fake-host.mjs', import.meta.url)), 'utf8');
  const fakeMatch = fake.match(/const STORE_KEYS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(fakeMatch, 'STORE_KEYS найден в tests/fake-host.mjs');
  const fakeKeys = new Set([...fakeMatch[1].matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...fakeKeys].sort(), [...ahkKeys].sort(), 'модель хоста и AHK-ядро знают одни и те же разделы');

  // Разделы, которыми панель пользуется по имени, должны быть известны ядру:
  // и литеральные вызовы store.*, и чтения через локальный read('…') в init.
  const used = new Set();
  for (const rel of ['engine.js', 'chatlink.js', 'memory.js']) {
    const src = readFileSync(fileURLToPath(new URL(`../../web/shared/${rel}`, import.meta.url)), 'utf8');
    for (const m of src.matchAll(/'store\.(?:get|set|append)',\s*'([a-zA-Z]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/read\('([a-zA-Z]+)'\)/g)) used.add(m[1]);
  }
  const missing = [...used].filter((key) => !ahkKeys.has(key));
  assert.deepEqual(missing, [], 'панель использует только известные ядру разделы');
});
