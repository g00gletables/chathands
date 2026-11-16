// Сборка двух файлов, которые нельзя подключить как модули:
//   web/agent/agent.bundle.js — сценарий для страницы чата (один файл без import);
//   web/sandbox/frame.html    — кадр песочницы со встроенным сценарием и политикой
//                               содержимого, в которой записана его контрольная сумма.
//
//   node tools/build-agent.mjs           собрать
//   node tools/build-agent.mjs --check   проверить, что собранные файлы не устарели
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JS_METHODS } from '../web/shared/jsapi.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

export const OUTPUTS = Object.freeze({
  agent: 'web/agent/agent.bundle.js',
  frame: 'web/sandbox/frame.html',
});

export function buildAgent() {
  const blocks = read('web/shared/blocks.js');
  const agent = read('web/agent/agent.src.js');

  const exportLine = /^export \{[^}]*\};\n?$/m;
  if (!exportLine.test(blocks)) throw new Error('blocks.js: не найдена завершающая строка export { … }');
  const shared = blocks.replace(exportLine, '').trimEnd();
  for (const [name, text] of [['blocks.js', shared], ['agent.src.js', agent]]) {
    if (/^\s*(import|export)\s/m.test(text)) throw new Error(`${name}: import и export в сценарии страницы недопустимы`);
  }

  // Текст источников вставляется без изменений (в том числе без отступов), чтобы сборка
  // не могла исказить строки, занимающие несколько строк кода.
  return [
    '// СОБРАНО АВТОМАТИЧЕСКИ: tools/build-agent.mjs. Не править вручную.',
    '// Источники: web/agent/agent.src.js и web/shared/blocks.js.',
    '(() => {',
    "  'use strict';",
    '  // Только верхнее окно страницы: во вложенных кадрах сценарий не работает.',
    '  if (window.top !== window) return;',
    '  const webview = window.chrome && window.chrome.webview;',
    '  if (!webview) return;',
    '',
    shared,
    '',
    agent.trimEnd(),
    '})();',
    '',
  ].join('\n');
}

/** Политика кадра: ни сети, ни посторонних сценариев; потоки — только из созданного здесь же кода. */
export const frameCsp = (hash) => `default-src 'none'; script-src 'sha256-${hash}' blob:; worker-src blob:`;

export function buildFrame() {
  const source = read('web/sandbox/frame.src.js');
  if (!source.includes('/*JS_METHODS*/[]')) throw new Error('frame.src.js: не найдено место для списка действий pc.*');
  const script = source.replace('/*JS_METHODS*/[]', JSON.stringify([...JS_METHODS])).trimEnd();
  if (script.includes('</script')) throw new Error('frame.src.js: текст сценария не должен содержать </script');
  const body = `\n${script}\n`;
  const hash = createHash('sha256').update(body, 'utf8').digest('base64');
  return [
    '<!doctype html>',
    '<!-- СОБРАНО АВТОМАТИЧЕСКИ: tools/build-agent.mjs. Не править вручную. Источник: web/sandbox/frame.src.js. -->',
    '<html lang="ru">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${frameCsp(hash)}">`,
    '<title>ChatHands: песочница</title>',
    '</head>',
    '<body>',
    `<script>${body}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const built = { [OUTPUTS.agent]: buildAgent(), [OUTPUTS.frame]: buildFrame() };
  if (process.argv.includes('--check')) {
    const stale = Object.entries(built).filter(([rel, text]) => {
      try {
        return read(rel) !== text;
      } catch {
        return true;
      }
    }).map(([rel]) => rel);
    if (stale.length) {
      console.error(`Устарели собранные файлы: ${stale.join(', ')}. Выполните: node tools/build-agent.mjs`);
      process.exit(1);
    }
    console.log('Собранные файлы соответствуют источникам.');
  } else {
    for (const [rel, text] of Object.entries(built)) {
      writeFileSync(join(ROOT, rel), text, 'utf8');
      console.log(`собрано: ${rel} (${text.length} знаков)`);
    }
  }
}
