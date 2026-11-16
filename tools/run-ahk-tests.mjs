// Запуск тестов AutoHotkey: проверка, что ChatHands.ahk загружается, и два набора тестов.
//
//   node tools/run-ahk-tests.mjs            если AutoHotkey не найден — пропустить с сообщением
//   node tools/run-ahk-tests.mjs --require  если AutoHotkey не найден — ошибка
//
// AutoHotkey ищется так: переменная AHK_EXE (путь к AutoHotkey64.exe), затем обычные места
// установки в Windows. Переменная AHK_RUNNER задаёт вместо этого команду-обёртку, которой
// передаются путь к сценарию от корня проекта и ключи AutoHotkey (так тесты идут под Wine).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const required = process.argv.includes('--require');

function findExe() {
  const candidates = [
    process.env.AHK_EXE,
    join(ROOT, 'AutoHotkey64.exe'),
    join(ROOT, 'bin', 'AutoHotkey64.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'AutoHotkey', 'v2', 'AutoHotkey64.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'AutoHotkey', 'v2', 'AutoHotkey64.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'AutoHotkey', 'v2', 'AutoHotkey32.exe'),
  ];
  return candidates.find((path) => path && existsSync(path)) ?? null;
}

const runner = (process.env.AHK_RUNNER ?? '').split(' ').filter(Boolean);
const exe = runner.length ? null : findExe();
if (!runner.length && !exe) {
  const message = 'AutoHotkey v2 не найден: тесты AutoHotkey не выполнялись (задайте AHK_EXE или установите AutoHotkey v2).';
  if (required) {
    console.error(`ОШИБКА  ${message}`);
    process.exit(1);
  }
  console.log(`пропущено  ${message}`);
  process.exit(0);
}

/** Запускает сценарий; switches — ключи самого AutoHotkey. */
function run(script, switches = []) {
  const [command, ...args] = runner.length
    ? [...runner, script, ...switches]
    : [exe, '/ErrorStdOut', ...switches, join(ROOT, script)];
  const done = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
  return { status: done.status, out: `${done.stdout ?? ''}${done.stderr ?? ''}`, error: done.error };
}

let failed = false;

const load = run('ChatHands.ahk', ['/validate']);
if (load.status === 0) {
  console.log('ok  ChatHands.ahk: загружается без ошибок');
} else {
  failed = true;
  console.error(`ОШИБКА  ChatHands.ahk не загружается:\n${load.out.trim() || load.error}`);
}

for (const script of ['tests/ahk/app.test.ahk', 'tests/ahk/core.test.ahk']) {
  const name = script.split('/').pop();
  const done = run(script);
  const summary = /^# passed (\d+), failed (\d+), skipped (\d+)\s*$/m.exec(done.out);
  if (!summary || done.status !== 0 || Number(summary[2]) > 0) {
    failed = true;
    console.error(`ОШИБКА  ${name}: ${summary ? `не прошло проверок: ${summary[2]}` : 'набор не дошёл до конца'}`);
    const bad = done.out.split(/\r?\n/).filter((line, index, all) => line.startsWith('NOT OK') || (index > 0 && all[index - 1].startsWith('NOT OK')) || line.startsWith('    ожидалось') || line.startsWith('    получено'));
    console.error((bad.length ? bad.join('\n') : done.out.split(/\r?\n/).slice(-15).join('\n')) || String(done.error));
    continue;
  }
  console.log(`ok  ${name}: пройдено ${summary[1]}, пропущено ${summary[3]}`);
  for (const line of done.out.split(/\r?\n/)) {
    if (line.startsWith('skip - ')) console.log(`    ${line}`);
  }
}

if (failed) process.exit(1);
console.log('Тесты AutoHotkey пройдены.');
