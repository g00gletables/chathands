// Разбор и проверка блока. Блок проверяется целиком до начала выполнения: одна ошибка —
// и не выполняется ни один шаг.
import { HandsError } from './errors.js';
import { COMMANDS, commandUsage, isRef } from './commands.js';

export const MAX_STEPS = 60;
export const MAX_BLOCK_CHARS = 1024 * 1024;
const VAR_NAME = /^[A-Za-zА-Яа-яЁё_][A-Za-zА-Яа-яЁё0-9_]{0,39}$/;
const LIMITS = { path: 400, str: 2000, text: 2 * 1024 * 1024, code: 200 * 1024 };

const bad = (message) => new HandsError('bad_block', message);

/**
 * Проверяет и приводит значение аргумента к его виду.
 * @returns значение или бросает HandsError('bad_args')
 */
export function coerceArg(spec, value) {
  const fail = (what) => new HandsError('bad_args', `аргумент «${spec.name}» ${what}`);
  switch (spec.type) {
    case 'path':
    case 'str':
    case 'text':
    case 'code': {
      if (typeof value !== 'string') throw fail('должен быть строкой');
      const limit = spec.max ?? LIMITS[spec.type];
      if (value.length > limit) throw fail(`слишком длинный (больше ${limit} знаков)`);
      if (value.includes('\0')) throw fail('содержит знак с кодом 0');
      return value;
    }
    case 'int': {
      const number = typeof value === 'string' && /^-?\d{1,9}$/.test(value) ? Number(value) : value;
      if (typeof number !== 'number' || !Number.isInteger(number)) throw fail('должен быть целым числом');
      if (number < (spec.min ?? -Infinity) || number > (spec.max ?? Infinity)) throw fail(`должен быть от ${spec.min} до ${spec.max}`);
      return number;
    }
    case 'bool': {
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      throw fail('должен быть true или false');
    }
    default: {
      const text = JSON.stringify(value);
      if (text === undefined) throw fail('должен быть значением JSON');
      if (text.length > LIMITS.code) throw fail('слишком большой');
      return value;
    }
  }
}

/**
 * Текст JSON → блок. Проверяется только общий вид.
 * @returns {{id: string, steps: unknown[], onError: 'stop'|'continue'}}
 */
export function parseBlock(jsonText) {
  if (typeof jsonText !== 'string' || jsonText.length > MAX_BLOCK_CHARS) throw bad('блок слишком велик');
  // «@@PC {...}» — это показ формы записи, а не команда: внутри нет данных.
  if (jsonText.replace(/[\s\u00a0\u200b]+/g, '') === '{...}') return { id: '', steps: [], onError: 'stop', empty: true };
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch (err) {
    throw bad(`это не JSON: ${String(err.message).slice(0, 160)}. Внутри строк кавычки и переводы строк записываются как \\" и \\n`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw bad('после @@PC должен идти объект {…}');
  for (const key of Object.keys(data)) {
    if (!['id', 'steps', 'onError'].includes(key)) throw bad(`неизвестное поле «${key.slice(0, 40)}»; есть только id, steps, onError`);
  }
  const id = data.id === undefined ? '' : data.id;
  if ((typeof id !== 'string' && typeof id !== 'number') || String(id).length > 40) throw bad('id — строка или число не длиннее 40 знаков');
  // Пустой объект без id и steps — это образец записи или упоминание формата, а не команда.
  if (data.id === undefined && data.steps === undefined) return { id: '', steps: [], onError: 'stop', empty: true };
  if (!Array.isArray(data.steps) || data.steps.length === 0) throw bad('steps — непустой список шагов');
  if (data.steps.length > MAX_STEPS) throw bad(`шагов больше ${MAX_STEPS}: раздели задачу на несколько блоков`);
  const onError = data.onError === undefined ? 'stop' : data.onError;
  if (onError !== 'stop' && onError !== 'continue') throw bad('onError — "stop" или "continue"');
  return { id: String(id), steps: data.steps, onError };
}

/**
 * Проверяет каждый шаг по списку команд.
 * @returns {{id: string, onError: string, steps: Array<{name: string, args: unknown[]}>}}
 */
export function validateChain(block) {
  const known = new Set(['reply']);
  const steps = block.steps.map((raw, index) => {
    const where = `шаг ${index + 1}`;
    if (!Array.isArray(raw) || typeof raw[0] !== 'string') throw bad(`${where}: шаг записывается списком ["команда", аргументы…]`);
    const [name, ...args] = raw;
    if (!Object.hasOwn(COMMANDS, name)) throw bad(`${where}: нет команды «${name.slice(0, 40)}». Команды: ${Object.keys(COMMANDS).join(', ')}`);
    const spec = COMMANDS[name];
    const required = spec.args.filter((a) => !a.optional).length;
    if (args.length < required || args.length > spec.args.length) throw bad(`${where} (${name}): неверное число аргументов. Запись: ${commandUsage(name)}`);
    const checked = args.map((value, position) => {
      const argSpec = spec.args[position];
      if (isRef(value)) {
        if (argSpec.literal) throw bad(`${where} (${name}): аргумент «${argSpec.name}» нельзя брать из переменной: напиши его прямо в шаге`);
        if (!known.has(value.var)) throw bad(`${where} (${name}): переменная «${value.var.slice(0, 40)}» не задана. Сначала шаг ["var","имя"]`);
        return { var: value.var };
      }
      try {
        return coerceArg(argSpec, value);
      } catch (err) {
        throw bad(`${where} (${name}): ${err.message}. Запись: ${commandUsage(name)}`);
      }
    });
    if (name === 'var') {
      if (!VAR_NAME.test(checked[0]) || checked[0] === 'reply') throw bad(`${where} (var): имя переменной — буквы, цифры и «_», не «reply»`);
      known.add(checked[0]);
    }
    return { name, args: checked };
  });
  return { id: block.id, onError: block.onError, steps };
}

export { isRef };
