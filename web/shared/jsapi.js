// Шлюз между песочницей шагов js и файловыми действиями панели. Код ИИ может вызвать
// только перечисленные методы и только с простыми значениями.
import { HandsError } from './errors.js';

export const JS_METHODS = Object.freeze(['read', 'write', 'append', 'list', 'stat', 'mkdir', 'move', 'copy', 'remove']);

const isPlain = (value, depth = 0) => {
  if (value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value)) return true;
  if (depth >= 2 || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.length <= 50 && value.every((item) => isPlain(item, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.keys(value).length <= 10 && Object.values(value).every((item) => isPlain(item, depth + 1));
};

/**
 * @param {object} pc файловые действия (createPcApi) с воротами для кода js
 * @param {string} method
 * @param {unknown[]} args
 */
export async function callJsApi(pc, method, args) {
  if (typeof method !== 'string' || !JS_METHODS.includes(method)) throw new HandsError('bad_args', `в песочнице нет действия pc.${String(method).slice(0, 40)}`);
  if (!Array.isArray(args) || args.length > 4 || !args.every((item) => isPlain(item))) {
    throw new HandsError('bad_args', `pc.${method}: аргументы должны быть строками, числами или простыми объектами`);
  }
  const result = await pc[method](...args);
  // Список — массив с дополнительным свойством: в песочницу уходит обычный массив.
  return Array.isArray(result) ? [...result] : result;
}
