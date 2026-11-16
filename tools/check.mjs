// Статическая проверка проекта: то, что можно проверить без браузера и без Windows.
//
//   node tools/check.mjs
//
// Проверяет: синтаксис всех файлов JavaScript; что собранные файлы не устарели; что
// сторонние файлы в lib не изменены; что версии совпадают; что каждая операция хоста,
// которую вызывает панель, существует в сценариях AutoHotkey; что список разрешённых
// команд браузера одинаков по обе стороны; что файл запуска пригоден для cmd.exe; что
// сценарии хоста удаляют только через корзину и не пользуются действиями, обходящими ссылки.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildAgent, buildFrame, OUTPUTS } from './build-agent.mjs';
import { CDP_METHODS } from '../web/shared/cdpinput.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const problems = [];
const done = [];
const fail = (text) => problems.push(text);

function walk(dir, accept, out = []) {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, accept, out);
    else if (accept(name)) out.push(rel);
  }
  return out;
}

// 1. Синтаксис JavaScript.
{
  const files = ['web', 'tools', 'tests'].flatMap((dir) => walk(dir, (name) => /\.(js|mjs)$/.test(name)));
  for (const rel of files) {
    const run = spawnSync(process.execPath, ['--check', join(ROOT, rel)], { encoding: 'utf8' });
    if (run.status !== 0) fail(`синтаксис: ${rel}\n${run.stderr.trim()}`);
  }
  done.push(`синтаксис JavaScript: файлов ${files.length}`);
}

// 2. Собранные файлы соответствуют источникам.
{
  const built = { [OUTPUTS.agent]: buildAgent(), [OUTPUTS.frame]: buildFrame() };
  for (const [rel, text] of Object.entries(built)) {
    if (!existsSync(join(ROOT, rel)) || read(rel) !== text) fail(`${rel} устарел: выполните node tools/build-agent.mjs`);
  }
  done.push('собранные файлы соответствуют источникам');
}

// 3. Сторонние файлы не изменены: контрольные суммы записаны в lib/THIRD-PARTY.md.
{
  const table = [...read('lib/THIRD-PARTY.md').matchAll(/^\| `([^`]+)` \| `([0-9a-f]{64})` \|/gm)];
  if (table.length < 5) fail('lib/THIRD-PARTY.md: не найдена таблица контрольных сумм');
  for (const [, rel, sum] of table) {
    const file = join(ROOT, 'lib', rel);
    if (!existsSync(file)) fail(`нет стороннего файла lib/${rel}`);
    else if (createHash('sha256').update(readFileSync(file)).digest('hex') !== sum) fail(`lib/${rel} изменён: контрольная сумма не совпадает с lib/THIRD-PARTY.md`);
  }
  const listed = new Set(table.map(([, rel]) => rel));
  for (const rel of walk('lib', (name) => name !== 'THIRD-PARTY.md')) {
    if (!listed.has(rel.slice(4))) fail(`${rel} не описан в lib/THIRD-PARTY.md`);
  }
  done.push(`сторонние файлы не изменены: ${table.length}`);
}

// 4. Версия одна во всех местах.
{
  const version = JSON.parse(read('package.json')).version;
  const core = /static Version := '([^']+)'/.exec(read('src/core.ahk'))?.[1];
  if (core !== version) fail(`версия в src/core.ahk (${core}) не совпадает с package.json (${version})`);
  if (!read('README.md').includes(version) || !read('docs/TZ.md').includes(version)) fail(`версия ${version} не упомянута в README.md или docs/TZ.md`);
  if (!read('tests/fake-host.mjs').includes(`'${version}'`)) fail(`версия ${version} не совпадает с моделью хоста tests/fake-host.mjs`);
  done.push(`версия ${version}`);
}

// 5. Операции хоста: всё, что вызывает панель, существует в AutoHotkey, и наоборот.
{
  const core = read('src/core.ahk');
  const app = read('src/app.ahk');
  const opsBlock = /static Ops := Map\(([\s\S]*?)\n\n/.exec(core)?.[1] ?? '';
  const known = new Set([...opsBlock.matchAll(/'([a-z]+(?:\.[A-Za-z]+)?)', \[/g)].map((m) => m[1]));
  for (const [, op] of app.matchAll(/^\s+case '([a-z]+\.[a-z]+)':/gm)) known.add(op);
  const used = new Map();
  for (const rel of walk('web', (name) => name.endsWith('.js') && name !== 'agent.bundle.js')) {
    for (const [, op] of read(rel).matchAll(/\bhost\.call\('([^']+)'/g)) used.set(op, rel);
  }
  for (const [op, rel] of used) {
    if (!known.has(op)) fail(`${rel} вызывает операцию хоста ${op}, которой нет в src/core.ahk и src/app.ahk`);
  }
  for (const op of known) {
    if (!used.has(op)) fail(`операция хоста ${op} нигде не вызывается из web/`);
  }
  const model = read('tests/fake-host.mjs');
  for (const op of known) {
    if (!model.includes(`'${op}'`) && !new RegExp(`\\b${op.replace('.', '\\.')}\\b`).test(model)) fail(`операции хоста ${op} нет в модели tests/fake-host.mjs`);
  }
  done.push(`операции хоста: ${known.size}, все используются и все существуют`);
}

// 6. Разрешённые команды браузера одинаковы в панели и в хосте.
{
  const listed = /static CdpMethods := \[([^\]]*)\]/.exec(read('src/app.ahk'))?.[1] ?? '';
  const ahk = [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (JSON.stringify(ahk) !== JSON.stringify([...CDP_METHODS])) fail(`команды браузера расходятся: src/app.ahk [${ahk}] и web/shared/cdpinput.js [${CDP_METHODS}]`);
  done.push(`команды браузера для страницы чата: ${ahk.join(', ')}`);
}

// 7. Внутренний адрес панели одинаков в хосте, в песочнице и в тестах.
{
  const host = /static PanelHost := '([^']+)'/.exec(read('src/app.ahk'))?.[1];
  if (!host || !read('tests/browser/harness.mjs').includes(`https://${host}`)) fail('внутренний адрес панели в src/app.ahk и tests/browser/harness.mjs расходится');
  if (!read('web/sandbox/frame.src.js').includes(`'https://${host}'`)) fail('внутренний адрес панели в src/app.ahk и web/sandbox/frame.src.js расходится');
  done.push(`внутренний адрес панели: ${host}`);
}

// 8. Файл запуска: cmd.exe требует переводы строк CRLF и не терпит метку порядка байтов.
{
  const raw = readFileSync(join(ROOT, 'ChatHands.cmd'));
  if (raw[0] === 0xef && raw[1] === 0xbb) fail('ChatHands.cmd начинается с метки порядка байтов');
  const text = raw.toString('utf8');
  if (/(^|[^\r])\n/.test(text)) fail('ChatHands.cmd: переводы строк должны быть CRLF');
  // AutoHotkey v2 читает сценарии как UTF-8: файл в другой кодировке испортил бы русский текст.
  for (const rel of ['ChatHands.ahk', ...walk('src', (name) => name.endsWith('.ahk')), ...walk('tests', (name) => name.endsWith('.ahk'))]) {
    if (readFileSync(join(ROOT, rel)).toString('utf8').includes('\ufffd')) fail(`${rel}: файл не в UTF-8`);
  }
  done.push('файл запуска и кодировка сценариев');
}

// 9. Удаление и обход папок в сценариях хоста: только названный объект и только в корзину.
{
  // Строки-примечания (после «;») в расчёт не идут.
  const code = (rel) => read(rel).split('\n').map((line) => line.replace(/(^|\s);.*$/, '')).join('\n');
  const sources = ['ChatHands.ahk', ...walk('src', (name) => name.endsWith('.ahk'))];
  for (const rel of sources) {
    const text = code(rel);
    // Встроенные действия AutoHotkey, которые идут через оболочку Windows и поэтому заходят
    // за точки соединения или прихватывают «связанные» файлы, а также удаление папок насовсем.
    for (const name of ['FileRecycle', 'FileRecycleEmpty', 'DirCopy', 'DirDelete']) {
      if (new RegExp(`\\b${name}\\s*\\(`).test(text)) fail(`${rel}: ${name} использовать нельзя (см. Recycle и CopyTree в src/core.ahk)`);
    }
    for (const [call] of text.matchAll(/\bDirMove\s*\([^\n]*/g)) {
      if (!/,\s*'R'\s*\)/.test(call)) fail(`${rel}: папки переносятся только переименованием — DirMove(…, 'R'): ${call.trim()}`);
    }
  }
  const core = code('src/core.ahk');
  const calls = [...core.matchAll(/\bShellFileOp\s*\(([^\n]*)/g)].map((m) => m[1].trim()).filter((rest) => !rest.startsWith('action,'));
  if (calls.length !== 1 || !calls[0].startsWith('3, target, HandsCore.RecycleFlags)')) fail(`src/core.ahk: вызов оболочки Windows допустим один — отправка в корзину; найдено: ${calls.join(' | ') || 'ничего'}`);
  const flags = Number(/static RecycleFlags := (0x[0-9A-Fa-f]+)/.exec(core)?.[1]);
  // 0x40 — в корзину; 0x4000 — безвозвратно только с вопросом Windows; 0x2000 — без «связанных» файлов.
  if ((flags & 0x6040) !== 0x6040) fail('src/core.ahk: RecycleFlags должны включать 0x0040, 0x2000 и 0x4000');
  done.push('удаление в сценариях хоста: только через корзину, без обхода ссылок оболочкой');
}

// 10. Обязательные файлы поставки.
{
  const required = ['README.md', 'docs/TZ.md', 'ChatHands.ahk', 'ChatHands.cmd', 'src/core.ahk', 'src/app.ahk', 'web/panel/index.html', 'lib/THIRD-PARTY.md'];
  for (const rel of required) if (!existsSync(join(ROOT, rel))) fail(`нет файла ${rel}`);
  done.push(`обязательные файлы: ${required.length}`);
}

for (const line of done) console.log(`ok  ${line}`);
if (problems.length) {
  for (const text of problems) console.error(`ОШИБКА  ${text}`);
  console.error(`\nНайдено проблем: ${problems.length}`);
  process.exit(1);
}
console.log('\nСтатическая проверка пройдена.');
