// Проводной формат панель ↔ хост: поля «длина:значение» подряд, длина — в единицах UTF-16.
// Та же запись — в src/core.ahk (класс Frames). JSON хост не разбирает.
import { HandsError } from './errors.js';

/** @param {Array<string|number|boolean>} list */
export function encodeFrame(list) {
  let out = '';
  for (const value of list) {
    const text = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
    // Строки AutoHotkey обрываются на знаке с кодом 0, поэтому передать его нельзя.
    if (text.includes('\0')) throw new HandsError('bad_args', 'знак с кодом 0 передать нельзя');
    out += `${text.length}:${text}`;
  }
  return out;
}

/** @param {string} packed @returns {string[]} */
export function decodeFrame(packed) {
  const bad = () => new HandsError('bad_frame', 'повреждённое сообщение');
  if (typeof packed !== 'string') throw bad();
  const fields = [];
  let pos = 0;
  while (pos < packed.length) {
    const colon = packed.indexOf(':', pos);
    if (colon <= pos || colon - pos > 8) throw bad();
    const digits = packed.slice(pos, colon);
    if (!/^[0-9]+$/.test(digits)) throw bad();
    const length = Number(digits);
    if (colon + 1 + length > packed.length) throw bad();
    fields.push(packed.slice(colon + 1, colon + 1 + length));
    pos = colon + 1 + length;
  }
  return fields;
}
