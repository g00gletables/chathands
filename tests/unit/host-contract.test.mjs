// Модель хоста проходит тот же сценарий, что и настоящее ядро на AutoHotkey.
import test from 'node:test';
import assert from 'node:assert/strict';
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
