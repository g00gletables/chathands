// Правила путей на стороне панели. Те же правила хост применяет сам (src/core.ahk,
// HandsPaths.Normalize) — он и есть последняя инстанция. Здесь они нужны, чтобы панель
// судила о пути (секрет ли это, какой тип файла) по тому же виду, что и хост.
// Общий набор примеров: tests/vectors/paths.tsv.
import { HandsError } from './errors.js';

const RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'CLOCK$']);
for (const digit of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³']) {
  RESERVED.add(`COM${digit}`);
  RESERVED.add(`LPT${digit}`);
}

const same = (a, b) => a.toUpperCase() === b.toUpperCase();
const trimEnd = (text, ch) => {
  let end = text.length;
  while (end > 0 && text[end - 1] === ch) end -= 1;
  return text.slice(0, end);
};

/**
 * Путь от ИИ → путь от рабочей папки с косыми чертами ('' — сама папка).
 * @param {string} input
 * @param {string} [root] полный путь рабочей папки (C:\...); позволяет принять полный путь внутри неё
 */
export function normalizePath(input, root = '') {
  if (typeof input !== 'string') throw new HandsError('bad_args', 'путь должен быть строкой');
  let text = input;
  if (text.length > 1000) throw new HandsError('path_too_long', 'слишком длинный путь');
  if (/[\x00-\x1F\x7F]/.test(text)) throw new HandsError('bad_char', 'в пути есть управляющий знак');
  text = text.replaceAll('/', '\\');
  if (root) {
    const base = trimEnd(root.replaceAll('/', '\\'), '\\');
    if (same(trimEnd(text, '\\'), base)) return '';
    if (text.length > base.length + 1 && text[base.length] === '\\' && same(text.slice(0, base.length), base)) {
      text = text.slice(base.length + 1);
    }
  }
  if (text.startsWith('\\')) throw new HandsError('absolute', 'путь должен быть относительным — от рабочей папки');
  if (text.includes(':')) throw new HandsError('bad_colon', 'двоеточие в пути недопустимо: пути задаются от рабочей папки, без буквы диска');
  const parts = [];
  for (const seg of text.split('\\')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new HandsError('traversal', 'выход из рабочей папки через «..» запрещён');
    if (/[*?"<>|]/.test(seg)) throw new HandsError('bad_char', `в имени есть недопустимый знак: ${seg}`);
    const last = seg[seg.length - 1];
    if (last === '.' || last === ' ') throw new HandsError('bad_name', `имя не может оканчиваться точкой или пробелом: ${seg}`);
    if (seg.length > 255) throw new HandsError('bad_name', 'слишком длинное имя');
    const stem = trimEnd(seg.split('.')[0], ' ').toUpperCase();
    if (RESERVED.has(stem)) throw new HandsError('reserved_name', `это имя устройства Windows, а не файла: ${seg}`);
    parts.push(seg);
  }
  if (parts.length > 32) throw new HandsError('too_deep', 'слишком глубокая вложенность');
  return parts.join('/');
}

/** Последняя часть пути. */
export function baseName(rel) {
  const text = String(rel).replaceAll('\\', '/');
  return text.slice(text.lastIndexOf('/') + 1);
}

/** Расширение в нижнем регистре без точки; имя вида «.html» тоже считается расширением. */
export function extensionOf(rel) {
  const name = baseName(rel);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}
