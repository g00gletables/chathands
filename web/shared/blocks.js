// Поиск блоков «@@PC {…}» в тексте. Файл без зависимостей: он целиком вставляется в
// сценарий страницы чата (tools/build-agent.mjs), а панель подключает его как модуль.

const PC_MARK = '@@PC';

/**
 * Находит блоки в тексте. Конец блока — закрывающая скобка объекта; пока её нет, блок
 * не завершён, а поиск продолжается со следующей метки.
 * @param {string} text
 * @returns {Array<{start:number, end:number, json:string, complete:boolean}>}
 */
function scanBlocks(text) {
  const found = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(PC_MARK, from);
    if (at < 0) break;
    let pos = at + PC_MARK.length;
    from = pos;
    // «@@PC-RESULT» и слова вроде «@@PCx» — не блоки.
    while (pos < text.length && /[\s\u00a0\u200b]/.test(text[pos])) pos += 1;
    if (pos >= text.length) {
      // Метка в самом конце текста: возможно, объект ещё печатается.
      if (pos > at + PC_MARK.length || at + PC_MARK.length === text.length) found.push({ start: at, end: text.length, json: '', complete: false });
      break;
    }
    if (text[pos] !== '{') continue;
    const begin = pos;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (; pos < text.length; pos += 1) {
      const ch = text[pos];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          end = pos + 1;
          break;
        }
      }
    }
    // Незавершённый блок (ответ оборван или не закрыт) не выполняется, но и не закрывает
    // собой поиск: следующие блоки ищутся дальше по тексту (Раунд 58).
    if (end < 0) {
      found.push({ start: at, end: text.length, json: text.slice(begin), complete: false });
      continue;
    }
    found.push({ start: at, end, json: text.slice(begin, end), complete: true });
    from = end;
  }
  return found;
}

function hashText(text) {
  // Два независимых 32-разрядных хеша FNV-1a и длина: случайное совпадение неправдоподобно.
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((code << 5) | (code >>> 11)), 0x85ebca6b) >>> 0;
  }
  return `${text.length.toString(36)}-${a.toString(36)}-${b.toString(36)}`;
}

/** Ключ точного содержимого блока. */
function blockKey(json) {
  return hashText(json.trim());
}

/** Ключ без пробельных знаков: по нему блок на странице сравнивается с набранным в поле ввода. */
function looseKey(json) {
  return hashText(json.replace(/[\s\u00a0\u200b]+/g, ''));
}

export { PC_MARK, scanBlocks, blockKey, looseKey };
