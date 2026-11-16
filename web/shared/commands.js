// Список команд. Он один на весь инструмент: по нему проверяются блоки, строится инструкция
// для ИИ и подписи в панели. Список заморожен — во время работы его изменить нельзя.
import { HandsError } from './errors.js';
import { isSensitivePath, isExecType, isWebPageType } from './policy.js';

/**
 * Описание аргумента.
 * Виды: path — путь (до 400 знаков); str — короткая строка (до 2000); text — текст файла (до 2 МБ);
 * code — код (до 200 КБ); int — целое число; bool — true/false; any — любое значение JSON.
 * literal — значение должно быть написано в самом блоке: взять его из переменной нельзя.
 */
const arg = (name, type, options = {}) => Object.freeze({ name, type, optional: false, literal: false, ...options });

const isRef = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.var === 'string' && Object.keys(value).length === 1;

/** Значение аргумента для подписи в панели. */
const show = (value) => {
  if (isRef(value)) return value.var === 'reply' ? '«результат предыдущего шага»' : `«переменная ${value.var}»`;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
};

const flags = (path) => {
  if (typeof path !== 'string') return '';
  return (isSensitivePath(path) ? ' ⚠ секреты' : '') + (isExecType(path) ? ' ⚠ исполняемый тип' : '');
};

const SKIP_DIRS = ['.git', 'node_modules', '.venv', '__pycache__', '.idea', '.vs'];

export const COMMANDS = Object.freeze({
  'fs.list': Object.freeze({
    risk: 'look',
    args: [arg('папка', 'path', { optional: true }), arg('вглубь', 'bool', { optional: true })],
    ru: 'список файлов и папок (вглубь — вместе с вложенными)',
    en: 'list files and folders (deep: including nested ones)',
    summary: (a) => `Список файлов: ${show(a[0] ?? '.')}${a[1] === true ? ' (вглубь)' : ''}`,
    async run(ctx, [dir = '.', deep = false]) {
      const entries = await ctx.pc.list(dir, { deep, skip: deep ? SKIP_DIRS : [] });
      const lines = entries.map((e) => (e.kind === 'dir' ? `d  ${e.path}/` : e.kind === 'link' ? `l  ${e.path}` : `f  ${e.size}  ${e.path}`));
      const notes = [`записей: ${entries.length}`];
      if (entries.truncated) notes.push('список неполный: слишком много записей, смотри папки по отдельности');
      if (deep) notes.push(`папки ${SKIP_DIRS.join(', ')} не раскрываются`);
      return { out: lines.join('\n') || '(пусто)', note: notes.join('; ') };
    },
  }),

  'fs.info': Object.freeze({
    risk: 'look',
    args: [arg('путь', 'path')],
    ru: 'есть ли такой файл или папка, размер и время изменения',
    en: 'whether a file or folder exists, its size and modification time',
    summary: (a) => `Сведения: ${show(a[0])}`,
    async run(ctx, [path]) {
      const info = await ctx.pc.stat(path);
      return { out: JSON.stringify(info.kind === 'none' ? { kind: 'none' } : { kind: info.kind, size: info.size, modified: info.mtime }) };
    },
  }),

  'fs.read': Object.freeze({
    risk: 'read',
    args: [arg('путь', 'path'), arg('с_строки', 'int', { optional: true, min: 1, max: 10000000 }), arg('сколько', 'int', { optional: true, min: 1, max: 10000000 })],
    ru: 'прочитать текстовый файл (можно частями)',
    en: 'read a text file (optionally a range of lines)',
    summary: (a) => `Прочитать файл: ${show(a[0])}${flags(a[0])}`,
    async run(ctx, [path, from, count]) {
      const text = await ctx.pc.read(path);
      if (from === undefined && count === undefined) return { out: text };
      const lines = text.split('\n');
      const start = (from ?? 1) - 1;
      const end = count === undefined ? lines.length : Math.min(lines.length, start + count);
      if (start >= lines.length) throw new HandsError('out_of_range', `в файле ${lines.length} строк`);
      return { out: lines.slice(start, end).join('\n'), note: `строки ${start + 1}–${end} из ${lines.length}` };
    },
  }),

  'fs.find': Object.freeze({
    risk: 'read',
    args: [arg('текст', 'str'), arg('папка', 'path', { optional: true })],
    ru: 'найти строки с этим текстом в файлах папки (без учёта регистра)',
    en: 'find lines containing this text in the files of a folder (case-insensitive)',
    summary: (a) => `Найти в файлах: «${show(a[0])}» в ${show(a[1] ?? '.')}`,
    async run(ctx, [needle, dir = '.']) {
      if (!needle) throw new HandsError('bad_args', 'пустая строка поиска');
      const entries = await ctx.pc.list(dir, { deep: true, skip: SKIP_DIRS });
      const wanted = needle.toLowerCase();
      const hits = [];
      let scanned = 0;
      let skipped = 0;
      let secrets = 0;
      for (const entry of entries) {
        if (entry.kind !== 'file') continue;
        if (hits.length >= 200) break;
        if (isSensitivePath(entry.path)) {
          secrets += 1;
          continue;
        }
        if (entry.size > 1024 * 1024) {
          skipped += 1;
          continue;
        }
        let text;
        try {
          text = await ctx.pc.read(entry.path);
        } catch (err) {
          if (err instanceof HandsError && (err.code === 'denied' || err.code === 'stopped')) throw err;
          skipped += 1;
          continue;
        }
        scanned += 1;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < 200; i += 1) {
          if (lines[i].toLowerCase().includes(wanted)) hits.push(`${entry.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      }
      const notes = [`просмотрено файлов: ${scanned}`];
      if (skipped) notes.push(`пропущено (большие или не текстовые): ${skipped}`);
      if (secrets) notes.push(`пропущено файлов с секретами: ${secrets}`);
      if (hits.length >= 200) notes.push('показаны первые 200 совпадений');
      if (entries.truncated) notes.push('список файлов неполный');
      return { out: hits.join('\n') || '(ничего не найдено)', note: notes.join('; ') };
    },
  }),

  'fs.write': Object.freeze({
    risk: 'write',
    args: [arg('путь', 'path'), arg('текст', 'text'), arg('кодировка', 'str', { optional: true })],
    ru: 'создать или заменить файл (прежняя версия уходит в корзину)',
    en: 'create or replace a file (the old version goes to the Recycle Bin)',
    summary: (a) => `Записать файл: ${show(a[0])}${flags(a[0])}`,
    async run(ctx, [path, text, enc]) {
      const done = await ctx.pc.write(path, text, { enc: enc || 'auto' });
      return { out: `записано байт: ${done.bytes}`, note: `кодировка ${done.enc}${done.replaced ? '; прежняя версия в корзине' : ''}` };
    },
  }),

  'fs.append': Object.freeze({
    risk: 'write',
    args: [arg('путь', 'path'), arg('текст', 'text')],
    ru: 'дописать текст в конец файла',
    en: 'append text to the end of a file',
    summary: (a) => `Дописать в файл: ${show(a[0])}${flags(a[0])}`,
    async run(ctx, [path, text]) {
      const done = await ctx.pc.append(path, text);
      return { out: `размер файла, байт: ${done.bytes}` };
    },
  }),

  'fs.replace': Object.freeze({
    risk: 'write',
    args: [arg('путь', 'path'), arg('найти', 'text'), arg('заменить_на', 'text'), arg('все', 'bool', { optional: true })],
    ru: 'заменить фрагмент текста в файле (фрагмент должен встречаться один раз; все=true — заменить все вхождения)',
    en: 'replace a text fragment in a file (it must occur exactly once; all=true replaces every occurrence)',
    summary: (a) => `Заменить текст в файле: ${show(a[0])}${flags(a[0])}`,
    async run(ctx, [path, find, replacement, all = false]) {
      if (!find) throw new HandsError('bad_args', 'пустой фрагмент для поиска');
      const text = await ctx.pc.read(path);
      const count = text.split(find).length - 1;
      if (count === 0) throw new HandsError('not_found_text', 'такого фрагмента в файле нет (сравнение точное, с пробелами и переводами строк)');
      if (count > 1 && !all) throw new HandsError('ambiguous', `фрагмент встречается ${count} раз: возьми фрагмент побольше или укажи четвёртым аргументом true`);
      const next = all ? text.split(find).join(replacement) : text.replace(find, () => replacement);
      await ctx.pc.write(path, next);
      return { out: `заменено вхождений: ${all ? count : 1}` };
    },
  }),

  'fs.mkdir': Object.freeze({
    risk: 'write',
    args: [arg('путь', 'path')],
    ru: 'создать папку (вместе с промежуточными)',
    en: 'create a folder (with intermediate ones)',
    summary: (a) => `Создать папку: ${show(a[0])}`,
    async run(ctx, [path]) {
      const done = await ctx.pc.mkdir(path);
      return { out: done.created ? 'папка создана' : 'папка уже есть' };
    },
  }),

  'fs.move': Object.freeze({
    risk: 'write',
    args: [arg('откуда', 'path'), arg('куда', 'path'), arg('заменить', 'bool', { optional: true })],
    ru: 'перенести или переименовать (заменить=true — поверх существующего, оно уйдёт в корзину)',
    en: 'move or rename (replace=true: over an existing item, which goes to the Recycle Bin)',
    summary: (a) => `Перенести: ${show(a[0])} → ${show(a[1])}${a[2] === true ? ' (с заменой)' : ''}${flags(a[0])}${flags(a[1])}`,
    async run(ctx, [from, to, replace = false]) {
      const done = await ctx.pc.move(from, to, { replace });
      return { out: done.replaced ? 'перенесено; прежнее на месте назначения — в корзине' : 'перенесено' };
    },
  }),

  'fs.copy': Object.freeze({
    risk: 'write',
    args: [arg('откуда', 'path'), arg('куда', 'path'), arg('заменить', 'bool', { optional: true })],
    ru: 'скопировать файл или папку',
    en: 'copy a file or a folder',
    summary: (a) => `Скопировать: ${show(a[0])} → ${show(a[1])}${a[2] === true ? ' (с заменой)' : ''}${flags(a[0])}${flags(a[1])}`,
    async run(ctx, [from, to, replace = false]) {
      const done = await ctx.pc.copy(from, to, { replace });
      return { out: done.replaced ? 'скопировано; прежнее на месте назначения — в корзине' : 'скопировано' };
    },
  }),

  'fs.delete': Object.freeze({
    risk: 'delete',
    args: [arg('путь', 'path')],
    ru: 'удалить файл или папку в корзину',
    en: 'delete a file or a folder to the Recycle Bin',
    summary: (a) => `Удалить в корзину: ${show(a[0])}${flags(a[0])}`,
    async run(ctx, [path]) {
      const done = await ctx.pc.remove(path);
      return { out: done.kind === 'dir' ? 'папка в корзине' : 'файл в корзине' };
    },
  }),

  run: Object.freeze({
    risk: 'exec',
    args: [arg('команда', 'str', { literal: true, max: 7000 }), arg('секунд', 'int', { optional: true, min: 1, max: 86400 })],
    ru: 'выполнить одну строку cmd в рабочей папке и дождаться конца (по умолчанию до 60 с). Может потребоваться согласие пользователя; если запуск программ выключен, вернётся ошибка run_disabled',
    en: 'run one cmd line in the work folder and wait for it (60 s by default). It may wait for the user\'s confirmation; if program launching is disabled, the error run_disabled is returned',
    summary: (a) => `Выполнить программу: ${show(a[0])}`,
    async run(ctx, [command, seconds]) {
      const done = await ctx.pc.run(command, seconds ?? 60);
      const cut = done.truncated ? ' (вывод сокращён)' : '';
      if (done.timedOut) {
        throw new HandsError('timeout', `программа не завершилась за ${Math.max(1, Math.round(done.ms / 1000))} с и была остановлена${cut}`, { out: done.out });
      }
      if (done.code !== 0) throw new HandsError('exit_code', `код завершения ${done.code}${cut}`, { out: done.out });
      return { out: done.out, note: `код завершения 0${cut}` };
    },
  }),

  open: Object.freeze({
    risk: 'open',
    args: [arg('путь_или_ссылка', 'str', { literal: true })],
    ru: 'открыть файл или папку программой по умолчанию либо ссылку http(s) в браузере (всегда с согласия пользователя)',
    en: 'open a file or a folder with the default program, or an http(s) link in the browser (always with the user\'s consent)',
    summary: (a) => {
      const target = a[0];
      if (typeof target === 'string' && /^https?:\/\//i.test(target)) return `Открыть ссылку: ${show(target)}`;
      return `Открыть: ${show(target)}${flags(target)}${typeof target === 'string' && isWebPageType(target) ? ' ⚠ страница откроется в браузере' : ''}`;
    },
    async run(ctx, [target]) {
      if (/^https?:\/\//i.test(target)) {
        await ctx.pc.openUrl(target);
        return { out: 'ссылка открыта в браузере' };
      }
      if (/^[a-z][a-z0-9+.-]{1,20}:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) {
        throw new HandsError('bad_url', 'открываются только ссылки http(s) и файлы рабочей папки');
      }
      const kind = await ctx.pc.open(target);
      return { out: kind === 'dir' ? 'папка открыта' : 'файл открыт' };
    },
  }),

  js: Object.freeze({
    risk: 'write',
    args: [arg('код', 'code', { literal: true }), arg('секунд', 'int', { optional: true, min: 1, max: 600 })],
    ru: 'выполнить код JavaScript в изолированной песочнице (тело async-функции; верни результат через return). Доступны pc.read, pc.write, pc.append, pc.list, pc.stat, pc.mkdir, pc.move, pc.copy, pc.remove, а также vars, reply и console.log. Сети, страницы и запуска программ нет',
    en: 'run JavaScript in an isolated sandbox (an async function body; return the result). Available: pc.read, pc.write, pc.append, pc.list, pc.stat, pc.mkdir, pc.move, pc.copy, pc.remove, plus vars, reply and console.log. No network, no page, no program launching',
    summary: () => 'Выполнить код JavaScript в песочнице',
    async run(ctx, [code, seconds]) {
      const done = await ctx.runJs(code, seconds ?? 30);
      const value = done.value;
      const out = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
      return { out, log: done.logs || undefined };
    },
  }),

  var: Object.freeze({
    risk: 'look',
    args: [arg('имя', 'str', { literal: true }), arg('значение', 'any', { optional: true })],
    ru: 'запомнить значение под именем (без значения — результат предыдущего шага); потом подставляется как {"var":"имя"}',
    en: 'remember a value under a name (without a value: the previous step\'s result); use it later as {"var":"name"}',
    summary: (a) => `Запомнить как «${show(a[0])}»`,
    async run(ctx, [name, value]) {
      ctx.vars[name] = value === undefined ? ctx.reply : value;
      return { out: `запомнено: ${name}` };
    },
  }),

  wait: Object.freeze({
    risk: 'look',
    args: [arg('секунд', 'int', { min: 0, max: 120 })],
    ru: 'подождать',
    en: 'wait',
    summary: (a) => `Подождать, с: ${show(a[0])}`,
    async run(ctx, [seconds]) {
      await ctx.sleep(seconds * 1000);
      return { out: 'готово' };
    },
  }),
});

/** Строка вида «fs.read путь [с_строки=N] [сколько=N]».
 *  Типы показываются только там, где это снимает неоднозначность: bool → =true, int → =N.
 *  Для строковых и текстовых аргументов подсказка не добавляется: имя и так говорящее. */
export function commandUsage(name) {
  const spec = COMMANDS[name];
  const hint = (a) => (a.type === 'bool' ? '=true' : a.type === 'int' ? '=N' : '');
  return [name, ...spec.args.map((a) => {
    const placeholder = a.name + hint(a);
    return a.optional ? `[${placeholder}]` : placeholder;
  })].join(' ');
}

export { isRef };
