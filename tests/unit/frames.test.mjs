import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, decodeFrame } from '../../web/shared/frames.js';

test('проводной формат: поля возвращаются без изменений', () => {
  const samples = [[], [''], ['', '', ''], ['r1', 'fs.read', 'папка/файл.txt'], ['12:34', '5:', ':', '0:'], ['строка\nс переводом', '\t', ' '], ['😀 пара', '\ud83d', 'x\ude00'], ['я'.repeat(70000), 'конец']];
  for (const list of samples) assert.deepEqual(decodeFrame(encodeFrame(list)), list);
});

test('проводной формат: вид сообщения и длина в единицах UTF-16', () => {
  assert.equal(encodeFrame(['r1', 'ok', 5]), '2:r12:ok1:5');
  assert.equal(encodeFrame(['😀']), '2:😀');
  assert.equal(encodeFrame([true, false]), '1:11:0');
});

test('проводной формат: повреждённые сообщения отклоняются', () => {
  for (const broken of ['abc', '5:ab', ':a', '1a:b', '-1:a', '2:a', '1:a2', '999999999:a', ' 1:a', '1 :a', null, 5]) {
    assert.throws(() => decodeFrame(broken), { code: 'bad_frame' }, String(broken));
  }
});

test('проводной формат: знак с кодом 0 передать нельзя', () => {
  assert.throws(() => encodeFrame(['a\0b']), { code: 'bad_args' });
});
