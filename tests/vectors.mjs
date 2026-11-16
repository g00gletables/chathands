// Чтение общих наборов примеров (tests/vectors/*.tsv).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

/** «%XX» → знак с этим кодом; «(empty)» → пустая строка. */
export function decodeField(raw) {
  if (raw === '(empty)') return '';
  return raw.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const lines = (name) => readFileSync(join(HERE, 'vectors', name), 'utf8').split('\n').map((line, index) => ({ line: line.replace(/\r$/, ''), number: index + 1 }))
  .filter(({ line }) => line !== '' && !line.startsWith('#'));

/** @returns {{root: string, cases: Array<{input: string, raw: string, want: string}>}} */
export function loadPathVectors() {
  let root = '';
  const cases = [];
  for (const { line } of lines('paths.tsv')) {
    const [left, right] = line.split('\t');
    if (left === '@root') {
      root = right;
      continue;
    }
    cases.push({ raw: left, input: decodeField(left), want: right.startsWith('=') ? `=${decodeField(right.slice(1))}` : right });
  }
  return { root, cases };
}

/** @returns {Array<{number: number, line: string, confirm?: boolean, request?: string[], expected?: string[]}>} */
export function loadContract() {
  const steps = [];
  for (const { line, number } of lines('host-contract.tsv')) {
    const parts = line.split('\t');
    if (parts[0] === '@confirm') {
      steps.push({ number, line, confirm: parts[1] === 'да' });
      continue;
    }
    const arrow = parts.indexOf('=>');
    steps.push({ number, line, request: [parts[0], ...parts.slice(1, arrow).map(decodeField)], expected: parts.slice(arrow + 1) });
  }
  return steps;
}

/** Сравнивает ответ хоста с ожиданием из сценария; '' — совпало. */
export function compareReply(reply, expected) {
  if (reply[0] !== expected[0]) return `ожидалось ${expected[0]}, получено ${reply.slice(0, 3).join(' ')}`;
  if (expected[0] === 'err') return reply[1] === expected[1] ? '' : `ожидался код ${expected[1]}, получен ${reply[1]}`;
  if (reply.length !== expected.length) return `ожидалось значений: ${expected.length - 1}, получено: ${reply.length - 1}`;
  for (let i = 1; i < expected.length; i += 1) {
    const want = expected[i];
    if (want === '*') continue;
    if (want.startsWith('~')) {
      if (!new RegExp(want.slice(1)).test(reply[i])) return `значение ${i} не подходит под ${want}: ${JSON.stringify(reply[i])}`;
    } else if (reply[i] !== decodeField(want)) {
      return `значение ${i}: ожидалось ${JSON.stringify(decodeField(want))}, получено ${JSON.stringify(reply[i])}`;
    }
  }
  return '';
}
