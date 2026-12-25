// СОБРАНО АВТОМАТИЧЕСКИ: tools/build-agent.mjs. Не править вручную.
// Источники: web/agent/agent.src.js и web/shared/blocks.js.
(() => {
  'use strict';
  // Только верхнее окно страницы: во вложенных кадрах сценарий не работает.
  if (window.top !== window) return;
  const webview = window.chrome && window.chrome.webview;
  if (!webview) return;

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

// Сценарий ChatHands на странице чата. Хост вставляет его в каждую страницу до её
// собственных сценариев (см. tools/build-agent.mjs: вокруг этого файла — функция, в которой
// уже есть webview и поиск блоков из web/shared/blocks.js).
//
// Что он делает:
//   • ищет в тексте страницы блоки «@@PC {…}» и сообщает о них панели;
//   • следит за полем ввода: что в нём набрано и когда сообщение отправлено;
//   • по поручению панели вставляет текст в поле ввода, читает его и нажимает «отправить».
// Решений он не принимает и доступа к компьютеру не имеет. Панель считает всё, что от
// него приходит, недоверенными данными.

const post = (() => {
  // Ссылки на нужные функции берутся сразу: страница не сможет их подменить позже.
  const send = webview.postMessage.bind(webview);
  const stringify = JSON.stringify;
  return (message) => {
    try {
      send(stringify(message));
    } catch (err) {
      // связь с хостом пропала — делать нечего
    }
  };
})();

// Поля ввода и ответов селекторов больше нет (Раунд 54): поле всегда находится
// автопоиском, ответы парсятся по видимому тексту. Приём ответа — по кнопке-якорю
// (главный сигнал), маркеру конца из инструкции и спасению на застое.
const cfg = { quietMs: 1500, sendSel: '', anchorSel: '', hideSelectors: '', endMark: '' };
let hideSelectorList = [];
const hiddenElements = new Map();

function splitCssSelectors(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '(') depth += 1;
    else if (char === ']' || char === ')') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      const selector = value.slice(start, i).trim();
      if (selector) parts.push(selector);
      start = i + 1;
    }
  }
  const last = value.slice(start).trim();
  if (last) parts.push(last);
  return parts.slice(0, 30);
}

function hideConfiguredElements() {
  const matches = new Set();
  for (const selector of hideSelectorList) {
    try {
      for (const element of document.querySelectorAll(selector)) {
        if (element.style) matches.add(element);
      }
    } catch {
      // Ошибочный селектор пропускается, другие продолжают работать.
    }
  }
  for (const [element, prior] of hiddenElements) {
    if (matches.has(element)) continue;
    if (element.style.getPropertyValue('display') === 'none' && element.style.getPropertyPriority('display') === 'important') {
      if (prior.display) element.style.setProperty('display', prior.display, prior.priority);
      else element.style.removeProperty('display');
    }
    hiddenElements.delete(element);
  }
  for (const element of matches) {
    const prior = hiddenElements.get(element);
    if (!prior) hiddenElements.set(element, { display: element.style.getPropertyValue('display'), priority: element.style.getPropertyPriority('display') });
    if (element.style.getPropertyValue('display') !== 'none' || element.style.getPropertyPriority('display') !== 'important') {
      element.style.setProperty('display', 'none', 'important');
    }
  }
}
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'BUTTON', 'SVG', 'CANVAS', 'IFRAME', 'HEAD', 'TITLE']);
const BLOCK_TAGS = new Set(['P', 'DIV', 'PRE', 'LI', 'UL', 'OL', 'TABLE', 'TR', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
  'MAIN', 'ASIDE', 'NAV', 'BLOCKQUOTE', 'BR', 'HR', 'FORM', 'DETAILS', 'SUMMARY', 'FIGURE']);
// Кнопки с такими подписями — не «отправить».
const NOT_SEND_WORDS = /attach|upload|file|voice|mic|record|dictat|stop|cancel|search|menu|setting|model|tool|plus|emoji|прикреп|голос|микрофон|останов|поиск/i;
const SEND_WORDS = /send|submit|отправ|послать|enviar|senden|envoyer|发送|送信/i;
const strip = (text) => String(text == null ? '' : text).replace(/[\s\u00a0\u200b\ufeff]+/g, '');

// ───────────── текст страницы ─────────────

let composer = null;
let lastFocused = null;
const shadowHosts = []; // элементы с открытым shadow root из последнего сбора текста

/** Весь текст страницы по порядку, кроме поля ввода, сценариев и кнопок. */
function collectText() {
  const parts = [];
  const nodes = [];
  const starts = [];
  let length = 0;
  shadowHosts.length = 0;
  const push = (text, node) => {
    if (!text) return;
    if (node) {
      nodes.push(node);
      starts.push(length);
    }
    parts.push(text);
    length += text.length;
  };
  // Неразрывный пробел — обычный пробел для всего, что мы читаем со страницы. Редакторы
  // кода (у Qwen команда приходит в блоке кода и рендерится Monaco-редактором) рисуют
  // КАЖДЫЙ пробел неразрывным: без этой замены команда из блока кода исполняется битой
  // («nvidia-smi\xa0--query-gpu» — для командной строки это один неразрывный токен),
  // а не «не находится» — парсер блоков такой текст разбирает, и в чат уезжает
  // ошибочный результат вместо результата команды.
  const plain = (value) => String(value).replace(/\u00a0/g, ' ');
  const walk = (parent) => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        push(plain(child.nodeValue), child);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (tag === 'IFRAME') {
        // Рамка обычно чужая (реклама, виджет) и пропускается дальше как SKIP_TAGS; но
        // часть сайтов показывает сам разговор внутри своей рамки того же происхождения:
        // её текст собираем как свой. Чужая рамка contentDocument не отдаёт — пропускается.
        let inner = null;
        try { inner = child.contentDocument; } catch { inner = null; }
        if (inner && inner.body) {
          push('\n', null);
          walk(inner.body);
          push('\n', null);
        }
        continue;
      }
      if (SKIP_TAGS.has(tag) || child === composer || child.isContentEditable) continue;
      const boundary = BLOCK_TAGS.has(tag);
      if (boundary) push('\n', null);
      if (child.shadowRoot) {
        shadowHosts.push(child);
        walk(child.shadowRoot);
      }
      walk(child);
      if (boundary) push('\n', null);
    }
  };
  if (document.body) walk(document.body);
  return { text: parts.join(''), nodes, starts };
}

/** Текстовый узел, в котором начинается знак с этим номером. */
function nodeAt(page, offset) {
  let low = 0;
  let high = page.starts.length - 1;
  let hit = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (page.starts[middle] <= offset) {
      hit = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return hit < 0 ? null : page.nodes[hit];
}

// ───────────── поле ввода ─────────────

const isVisible = (el) => {
  if (!el || !el.isConnected) return false;
  const box = el.getBoundingClientRect();
  return box.width >= 20 && box.height >= 10 && getComputedStyle(el).visibility !== 'hidden';
};
const isEditable = (el) => el && el.nodeType === 1 && (el.tagName === 'TEXTAREA' || el.isContentEditable || el.getAttribute('role') === 'textbox') && !el.disabled && !el.readOnly;

function queryAll(selector, root, out) {
  try {
    for (const el of root.querySelectorAll(selector)) out.push(el);
  } catch (err) {
    return out;
  }
  // Сайты на веб-компонентах прячут поле ввода в открытых теневых деревьях.
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot && out.length < 200) queryAll(selector, el.shadowRoot, out);
  }
  return out;
}

/** Первый ВИДИМЫЙ элемент по селектору. Сайты держат в разметке скрытые дубликаты
 * (у обновлённого Qwen рядом с живым полем стоит невидимая копия контейнера ввода
 * с display:none), и первый матч по порядку документа — часто именно дубликат: судить
 * о состоянии страницы по невидимой копии нельзя, она вечно «неактивна». Если видимых
 * нет, а матчи есть — возвращается null: у судьи свой ответ «скрыт». */
function pickVisible(selector) {
  for (const el of queryAll(selector, document, [])) {
    if (isVisible(el)) return el;
  }
  return null;
}

function findComposer() {
  // Селектора поля ввода больше нет (Раунд 54): поле всегда находится автопоиском —
  // он на всех сайтах справляется, а ручной селектор только ломался.
  if (composer && isVisible(composer) && isEditable(composer)) return composer;
  if (lastFocused && isVisible(lastFocused) && isEditable(lastFocused)) {
    composer = lastFocused;
    return composer;
  }
  const candidates = queryAll('textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]', document, [])
    .filter((el) => isVisible(el) && isEditable(el) && !el.closest('[aria-hidden="true"]'));
  // Вложенные редактируемые элементы: берётся внешний.
  const outer = candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
  let best = null;
  let bestScore = -1;
  for (const el of outer) {
    const box = el.getBoundingClientRect();
    // Поле чата обычно широкое и находится в нижней части окна.
    const score = box.width * Math.min(box.height, 200) + (box.top > innerHeight / 2 ? 1e6 : 0);
    if (score >= bestScore) {
      best = el;
      bestScore = score;
    }
  }
  composer = best;
  return composer;
}

function composerText(el) {
  if (!el) return '';
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value;
  return el.innerText || el.textContent || '';
}

function focusEnd(el) {
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch (err) {
      // у некоторых полей выделение недоступно
    }
    return;
  }
  const selection = getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Запись текста в поле напрямую (запасной способ; основной — вставка средствами браузера). */
function writeComposer(el, text, appendOnly) {
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, appendOnly ? el.value + text : text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  focusEnd(el);
  if (!appendOnly) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  let done = false;
  try {
    done = document.execCommand('insertText', false, text);
  } catch (err) {
    done = false;
  }
  if (!done || !strip(composerText(el)).includes(strip(text))) {
    if (appendOnly) el.append(document.createTextNode(text));
    else el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
  return true;
}

/** Очистка поля ввода (сайт получает событие input, как при ручном удалении текста). */
function clearComposer(el) {
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, '');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  focusEnd(el);
  const selection = getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(range);
  let done = false;
  try {
    done = document.execCommand('delete');
  } catch (err) {
    done = false;
  }
  if (!done || strip(composerText(el)) !== '') {
    el.textContent = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  }
  return true;
}

const isDisabledButton = (button) => Boolean(button.disabled || button.getAttribute('aria-disabled') === 'true');

/**
 * Кнопка отправки рядом с полем: { button, why } — why: 'ok' | 'disabled' | 'absent'.
 * Неактивная кнопка — отдельный ответ, а не «кнопки нет»: у сайтов она означает,
 * что вставленный текст не зарегистрирован (редактор пересобран, сайт ещё отвечает)
 * либо идёт генерация. Клик по такой кнопке браузер молча проглатывает — панель
 * должна не жать её, а перепечатать текст средствами браузера.
 */
function findSendButton(el) {
  if (cfg.sendSel) {
    // Первый видимый матч: по невидимому дубликату («кнопки нет») нельзя отказываться
    // от отправки, когда живая кнопка на месте и активна.
    const picked = pickVisible(cfg.sendSel);
    if (!picked) return { button: null, why: 'absent' };
    return isDisabledButton(picked) ? { button: picked, why: 'disabled' } : { button: picked, why: 'ok' };
  }
  // Кнопка ищется рядом с полем: в его форме или у ближайших предков.
  const search = (withDormant) => {
    let scope = el.closest('form');
    let best = null;
    let bestScore = 2;
    const box = el.getBoundingClientRect();
    for (let level = 0, parent = el.parentElement; !best && level < 6 && (scope || parent); level += 1) {
      const root = scope || parent;
      for (const button of root.querySelectorAll('button, [role="button"], input[type="submit"]')) {
        if (!isVisible(button) || button.contains(el)) continue;
        if (!withDormant && isDisabledButton(button)) continue;
        const label = [button.getAttribute('aria-label'), button.getAttribute('title'), button.getAttribute('data-testid'), button.id, button.className && String(button.className), button.textContent].join(' ').slice(0, 300);
        if (NOT_SEND_WORDS.test(label) && !SEND_WORDS.test(label)) continue;
        const place = button.getBoundingClientRect();
        let score = 0;
        if (SEND_WORDS.test(label)) score += 5;
        if (button.type === 'submit') score += 3;
        if (button.querySelector('svg')) score += 1;
        if (place.left >= box.left + box.width / 2 && place.top >= box.top - 20) score += 2;
        if (score > bestScore) {
          best = button;
          bestScore = score;
        }
      }
      if (scope) break;
      parent = parent.parentElement;
    }
    return best;
  };
  const ready = search(false);
  if (ready) return { button: ready, why: 'ok' };
  const dormant = search(true); // есть кнопка-кандидат, но она не активна
  return dormant ? { button: dormant, why: 'disabled' } : { button: null, why: 'absent' };
}

// ───────────── отправленные сообщения и блоки ─────────────

const reported = new Map(); // ключ блока → сколько его появлений уже сообщено
const typed = new Set(); // блоки, которые были в поле ввода: это текст пользователя, а не ИИ
let previousComposer = '';
let triggerAt = 0; // когда в последний раз нажимали Enter или кнопку
let sentAt = 0;
let sentHref = '';
let anchor = '';
let beforeSend = new WeakSet(); // текст, который был на странице в момент отправки
let beforeSendKeys = new Set(); // ключи блоков, которые были на странице в момент отправки
let pendingBefore = null;
let pendingKeys = null;
let pendingHref = '';
let quiet = true;
let quietTimer = 0;
let endCheckTimer = 0; // отложенная проверка «маркер конца уже на странице?» (см. scheduleEndCheck)
let lastActivityAt = Date.now(); // когда страница в последний раз менялась: долгая неподвижность — не «размышление», а обрыв
let stallGenerateAt = 0; // с какого момента застойная тишина сопровождается приметой генерации: окно ожидания глубокого размышления
let scanTimer = 0;
let heartbeatTimer = 0;
let lastHeartbeatText = '';
let lastPartial = '';
let responseSent = false;
const postedReplies = []; // хеши ответов, уже отправленных панели: один ответ не отдаётся дважды
let movedPosted = false; // событие «тихий переезд» для этого ожидания уже отправлено
const stableSince = new Map(); // ключ полного блока → когда его текст впервые увиден неизменным
let anchorLostAt = 0; // когда примета отправленного сообщения пропала со страницы
let anchorLostPosted = false; // предупреждение о пропаже приметы уже отправлено
let noblockPosted = false; // предупреждение «страница молчит без блоков» уже отправлено
let truncatedPosted = false; // предупреждение «блок на странице оборван» уже отправлено
let lastTail = null; // последний текстовый узел страницы: вокруг него прижимается прокрутка
let sessionFloor = 0; // стартовый номер нумерации блоков текущей инструкции (от панели): ниже — прошлое
let pendingFloorId = null; // пол нумерации, снятый в момент нажатия — до того, как ответ ИИ начал появляться
let floorId = 0; // пол нумерации текущего ожидания: наибольший номер блока на странице в момент отправки
let lastAcceptedId = 0; // наибольший номер блока, отданный панели в этом ожидании (Раунд 57: свежесть по номерам)
let genBusySeenAt = 0; // когда в последний раз видели занятость: генерация или неготовая кнопка-якорь
let anchorDone = false; // кнопка-якорь объявила ответ готовым в этом ожидании
let anchorCheckedAt = 0; // когда кнопку-якорь проверяли в последний раз (троттлинг проверки)

// Примета отправленного сообщения, по которой его можно узнать на странице: первые
// несколько слов подряд (буквы и цифры сайт при показе не меняет, в отличие от разметки).
// Пустая строка — сообщение слишком короткое, чтобы по нему что-то узнавать.
function makeAnchor(stripped) {
  const head = stripped.slice(0, 120);
  // Ответ самого инструмента начинается с отметки и JSON: такое начало сайты показывают как есть.
  if (head.startsWith(PC_MARK + '-RESULT')) return head.slice(0, 40);
  const run = /[\p{L}\p{N}]{12,}/u.exec(head);
  if (run) return run[0].slice(0, 40);
  // Короткое сообщение без длинного слова: приметой служит само его начало. Без неё
  // осталась бы проверка адреса страницы, и тогда прокрутка (виртуальный список снова
  // показывает старые блоки) принимала бы прошлое за свежий ответ.
  return head.slice(0, 40);
}

function noteComposer() {
  const el = findComposer();
  const text = composerText(el);
  if (text.includes(PC_MARK)) {
    for (const block of scanBlocks(text)) {
      if (block.complete && typed.size < 500) typed.add(looseKey(block.json));
    }
  }
  const now = strip(text);
  // Поле было с текстом и опустело сразу после Enter или нажатия кнопки — сообщение ушло.
  if (previousComposer && !now && Date.now() - triggerAt < 4000) {
    // Уже ждём ответ на ЭТО сообщение (вооружили после нажатия — панелью или здесь):
    // не перевооружаемся заново, чтобы не переснимуть обстановку и не проглотить
    // начавшийся ответ ИИ. Снимки нажатия в любом случае больше не нужны.
    if (!(sentAt && triggerAt <= sentAt)) {
      sentAt = Date.now();
      sentHref = pendingHref || location.href;
      anchor = makeAnchor(previousComposer);
      beforeSend = pendingBefore || new WeakSet(collectText().nodes);
      beforeSendKeys = pendingKeys || collectBlockKeys();
      responseSent = false;
      movedPosted = false;
      anchorLostAt = 0;
      anchorLostPosted = false;
      noblockPosted = false;
      truncatedPosted = false;
      genBusySeenAt = 0; // приметы занятости нового ожидания считаются заново
      anchorDone = false;
      // Свежесть по номерам (Раунд 57): пол — наибольший номер на странице в момент
      // отправки, дальше новым считается только блок с номером больше предыдущего
      // принятого. История чата не запоминается: старые блоки отсекает пол, а не
      // снимки узлов и ключей. Повтор одинаковой реплики диалога снимается очисткой
      // фильтра: структурно её отсекает пол (см. scanReply).
      postedReplies.length = 0;
      floorId = pendingFloorId !== null ? pendingFloorId : maxBlockId(scanBlocks(collectText().text));
      lastAcceptedId = floorId;
      chatBox = null;
      chatBoxAt = 0;
      userHoldsScroll = false;
    }
    pendingBefore = null;
    pendingKeys = null;
    pendingFloorId = null;
    // Текст ушедшего сообщения прилагается: панель отличает свои отправки (инструкция,
    // результат) от сообщения, набранного пользователем на странице вручную.
    post({ t: 'sent', text: previousComposer.slice(0, 100000) });
  }
  previousComposer = now;
}

// Ключи блоков, стоящих на странице прямо сейчас: снимок на момент отправки сообщения.
// Узлы при перерисовке пересоздаются, и проверка «этот текст уже был на странице»
// по узлам перестаёт работать — по ключам она работает всегда: прокрутка, достающая
// из истории старые блоки (виртуальные списки), не делает их свежим ответом ИИ.
function collectBlockKeys() {
  const keys = new Set();
  const text = collectText().text;
  if (!text.includes(PC_MARK)) return keys;
  for (const block of scanBlocks(text)) {
    if (!block.complete || block.json.length > 1024 * 1024) continue;
    keys.add(looseKey(block.json));
    if (keys.size >= 600) break;
  }
  return keys;
}

/** Решение гейта маркера конца: отдавать ли полный блок панели сейчас.
 * sealed — маркер найден ниже приметы (или ожидание не вооружено); armed — ждём ответ;
 * since — когда полный текст блока впервые увиден неизменным (undefined — только что);
 * graceMs — предельный простой полного блока без маркера. Чистая функция: проверяется
 * юнит-тестами из собранного бандла (см. tests/unit/reply.test.mjs). */
function markerGate(sealed, armed, since, nowMs, graceMs) {
  if (sealed) return { deliver: true, grace: false };
  if (!armed || since === undefined) return { deliver: false, grace: false };
  if (nowMs - since >= graceMs) return { deliver: true, grace: true };
  return { deliver: false, grace: false };
}

/** Решение тишины (onQuiet): sealed — конец ответа объявляется немедленно, hold —
 * тишина держится в ожидании обязательного маркера. Раунд 57: якорь (anchorDone —
 * кнопка покоя вернулась при пустом поле) объявляет готовность без маркера: раньше
 * ветка sealed решалась только по маркеру, и каждый забытый моделью @@END(код) стоил
 * удержания тишины до STALL_MS — «выполнило, но очень долго ждёт перед отправкой».
 * Чистая функция: проверяется юнит-тестами из собранного бандла. */
function quietSeal(markerSealed, anchorDone, endMarkRequired, stillMs, stallMs) {
  const sealed = markerSealed === true || anchorDone === true;
  const hold = !sealed && endMarkRequired === true && stillMs < stallMs;
  return { sealed, hold };
}

function scan() {
  scanTimer = 0;
  noteComposer();
  const page = collectText();
  if (sentAt > 0 && !responseSent) {
    // Ждём ответ: прижимаем страницу к низу, чтобы растущий ответ не уезжал за нижнюю
    // границу, а ленивые сайты держали свежий текст в разметке.
    lastTail = page.nodes[page.nodes.length - 1] || null;
    pinBottom(lastTail);
  }
  if (!page.text.includes(PC_MARK)) {
    lastPartial = '';
    return;
  }
  const found = scanBlocks(page.text);
  const armed = sentAt > 0;
  // Сплошной текст (без пустых знаков) и конец приметы отправленного сообщения: примета —
  // первые знаки нашего сообщения, на странице они стоят раньше живого ответа.
  let solid = '';
  let anchorEnd = -1;
  if (armed) {
    solid = strip(page.text);
    if (anchor) {
      const at = solid.indexOf(anchor);
      if (at >= 0) anchorEnd = at + anchor.length;
    }
  }
  // Блок относится к ответу на наше сообщение, если его текста не было на странице в
  // момент отправки, а разговор — тот же. Разговор тот же, если на странице виден
  // отправленный текст; когда сообщение слишком короткое для такой проверки, остаётся
  // сравнить адрес страницы. Так блоки другого разговора, открытого без перезагрузки
  // страницы, не принимаются за свежий ответ ИИ.
  let samePage = false;
  if (armed) samePage = anchor ? solid.includes(anchor) : location.href === sentHref;
  // Тихий переезд: ждали ответа, а адрес сменился и наше сообщение пропало со страницы —
  // сайт переставил разговор без перезагрузки (так делает GPT при переполнении контекста).
  // Один раз сообщаем панели: она повторит последнее сообщение, как после перезагрузки.
  if (armed && !samePage && sentHref && location.href !== sentHref && !movedPosted) {
    movedPosted = true;
    post({ t: 'moved', href: location.href.slice(0, 300) });
  }
  // Отступ начала каждого найденного блока в сплошном тексте: сырой и сплошной тексты
  // различаются только выброшенными пустыми знаками, их считает тот же strip().
  const solidAt = new Map();
  if (anchorEnd >= 0) {
    let skipped = 0;
    let prev = 0;
    for (const item of found) {
      skipped += (item.start - prev) - strip(page.text.slice(prev, item.start)).length;
      solidAt.set(item.start, item.start - skipped);
      prev = item.start;
    }
  }
  const isAfter = (block) => {
    if (!armed || !samePage) return false;
    const node = nodeAt(page, block.start);
    if (!node || beforeSend.has(node)) return false;
    // Снимок на момент отправки: если такой текст (без пробельных знаков) уже стоял
    // на странице, когда сообщение ушло, — это прошлое, как бы сайт ни перерисовал
    // его позже. Узлы пересоздаются при каждой перерисовке, ключи — нет.
    if (beforeSendKeys.size && beforeSendKeys.has(looseKey(block.json))) return false;
    // Новый узел — ещё не признак нового сообщения: прокрутка достаёт старые блоки
    // из истории (виртуальные списки и ленивая подгрузка создают новые узлы для старого
    // содержимого). Настоящий ответ появляется ниже отправленного сообщения, поэтому
    // блок, начинающийся выше приметы, — прошлое: раньше из-за него прокрутка могла
    // «оживить» остановленный обмен и отправить результат за давно выполненный блок.
    if (anchorEnd >= 0) {
      const at = solidAt.get(block.start);
      if (at !== undefined && at < anchorEnd) return false;
    }
    return true;
  };
  const counts = new Map();
  const fresh = [];
  lastPartial = '';
  // Ответ ещё пишется (своего маркера конца нет): блоки не отдаются. После закрытия
  // ответа они будут найдены заново и отданы — счётчик сообщённого это учитывает.
  // Исключения — застой: мёртвая страница выдаёт блоки как есть (путь «ответ оборван
  // без маркера»), и простой полного блока дольше MARKER_GRACE_MS: договор «@@END(код)»
  // модели нарушают, а живая страница не даёт спасти обмен по неподвижности.
  const sealed = replySealed(page, found, anchorEnd) || Date.now() - lastActivityAt >= STALL_MS || anchorDone;
  // Примета отправленного сообщения потеряна: сайт свернул или удалил наше сообщение.
  // Молчать нельзя — панель должна знать, что свежесть ответа теперь не определить.
  if (armed && anchor && anchorEnd < 0) {
    if (!anchorLostAt) anchorLostAt = Date.now();
    if (!anchorLostPosted && Date.now() - anchorLostAt >= ANCHOR_LOST_MS) {
      anchorLostPosted = true;
      post({ t: 'anchorlost', href: location.href.slice(0, 300) });
    }
  } else {
    anchorLostAt = 0;
    anchorLostPosted = false;
  }
  if (stableSince.size > 3000) stableSince.clear(); // длинный разговор не копит карту бесконечно
  diagScan(found, sealed, armed, anchorEnd);
  const nowMs = Date.now();
  for (const block of found) {
    if (!block.complete) {
      if (isAfter(block)) lastPartial = block.json.slice(0, 200) || PC_MARK;
      continue;
    }
    if (block.json.length > 1024 * 1024) continue;
    const key = blockKey(block.json);
    const gate = markerGate(sealed, armed, stableSince.get(key), nowMs, MARKER_GRACE_MS);
    if (!gate.deliver) {
      if (stableSince.get(key) === undefined) stableSince.set(key, nowMs);
      continue;
    }
    stableSince.delete(key);
    // Свежесть по номеру команды (Раунд 57): блок новее последнего принятого, не ниже
    // пола нумерации инструкции и — когда примета на месте — стоит ниже нашего
    // сообщения. Порядок номеров заменяет помнение истории чата: пол хранится одним
    // числом и сбрасывается при каждой отправке, накопления нет. Снимки узлов и ключей
    // (isAfter) остаются только для блоков без номера: номер по инструкции обязателен,
    // а без него порядок не определить.
    const id = commandIdOf(block.json);
    let posOk = anchorEnd < 0;
    if (!posOk) {
      const at = solidAt.get(block.start);
      posOk = at !== undefined && at >= anchorEnd;
    }
    const markId = markFor(location.href);
    const byId = markId !== null && Number.isInteger(id) && id > Math.max(lastAcceptedId, markId) && anchorIdOk(id, sessionFloor);
    const freshNow = byId || idFreshDue(id, lastAcceptedId, sessionFloor, posOk, armed);
    // Диагностика (Раунд 58в): по одной строке на номер — какое условие свежести не выполнено.
    if (Number.isInteger(id) && !diagSeenIds.has(id) && diagSeenIds.size < 300) {
      diagSeenIds.add(id);
      post({ t: 'scandiag', text: `блок ${id}: ${freshNow ? 'свежий' : 'старый'} — по метке ${byId ? 'да' : 'нет'} (метка ${markId ?? '-'}); вооружён ${armed ? 'да' : 'нет'}; по месту ${posOk ? 'да' : 'нет'}; больше последнего принятого (${lastAcceptedId || '-'}) ${id > lastAcceptedId ? 'да' : 'нет'}; не ниже пола (${sessionFloor || '-'}) ${anchorIdOk(id, sessionFloor) ? 'да' : 'нет'}` });
    }
    if (freshNow && fresh.length < 50) {
      lastAcceptedId = id;
      setMark(location.href, Math.max(markId ?? 0, id));
      fresh.push({ text: block.json, n: 1, own: typed.has(looseKey(block.json)), after: true, byId, grace: gate.grace });
      continue;
    }
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    if (count > (reported.get(key) || 0) && fresh.length < 50) {
      reported.set(key, count);
      // Номер есть, но не новее пола — прошлое (перерисовка, история, повтор): панели
      // уходит карточка «история», как и раньше. Номера нет — старый путь свежести:
      // снимок узлов и ключей на момент отправки плюс позиция ниже приметы.
      const live = Number.isInteger(id) ? false : isAfter(block);
      fresh.push({ text: block.json, n: count, own: typed.has(looseKey(block.json)), after: live, grace: gate.grace });
    }
  }
  if (fresh.length) post({ t: 'blocks', list: fresh });
}

// Диагностика скана (Раунд 58, без влияния на логику): строка в журнал — только когда
// меняется набор закрытых блоков или состояние ожидания; отдельная строка — когда появился
// незакрытый блок (он пропускается, разбор идёт дальше).
let diagSig = '';
let diagOpenId = '';
const diagSeenIds = new Set(); // номера блоков, по которым уже выведено решение свежести
function diagScan(found, sealed, armed, anchorEnd) {
  const idOf = (json) => {
    const id = commandIdOf(json);
    return Number.isInteger(id) ? id : '?';
  };
  const ids = [...new Set(found.filter((b) => b.complete).map((b) => idOf(b.json)))];
  const open = found.find((b) => !b.complete);
  const openId = open ? idOf(open.json) : '';
  const state = `${sealed ? 1 : 0}${armed ? 1 : 0}${anchorEnd >= 0 ? 1 : 0}`;
  const sig = `${ids.join(',')}|${openId}|${state}|${document.visibilityState}`;
  if (sig === diagSig) return;
  diagSig = sig;
  const announce = open && openId !== diagOpenId;
  diagOpenId = openId;
  const note = announce ? ` · незакрытый блок ${openId} пропущен, разбор идёт дальше` : '';
  post({ t: 'scandiag', text: `скан: блоков ${ids.length} [${ids.join(' ')}]; запечатан ${sealed ? 'да' : 'нет'}, ожидание ${armed ? 'да' : 'нет'}, якорь ${anchorEnd >= 0 ? 'найден' : 'нет'}; вкладка ${document.visibilityState}${note}` });
}

function scheduleScan() {
  if (!scanTimer) scanTimer = setTimeout(scan, 250);
}

// Сколько страница может стоять полностью неподвижной, пока мы ждём конец ответа.
// Размышление без видимого текста — это тишина на десятки секунд, но не навсегда:
// генерация, которая долго не меняет ни одного знака на странице, мертва.
const STALL_MS = 90000;
// Сколько можно ждать при застое, пока сайт показывает генерацию: глубокое размышление
// (модели с «подумать перед ответом») может минутами не менять ни одного знака на странице.
// Дольше этого примета генерации считается застрявшей навсегда, и мёртвый обмен завершается.
const STALL_GENERATE_MS = 300000;
// Сколько ещё ждём маркер конца ответа, прежде чем отдавать полные блоки без него.
// Договор «@@END(код)» модели нарушают: чем длиннее разговор, тем чаще «забывается»
// инструкция — ответ написан целиком, а маркера нет. Страница при этом продолжает
// жить (приметы генерации, анимации, часы), и спасение по 90-секундной неподвижности
// не срабатывает: полные блоки остаются закрытыми, но неотданными, и обмен стоит до
// перезагрузки вкладки. Выход: полный блок, простоявший на странице без изменений
// дольше этого срока, отдаётся и без маркера. Во время живой печати текст блока
// меняется постоянно, и отсчёт каждый раз начинается заново, — готовый ответ эта
// задержка не тормозит, а спасает только «забытый маркер».
const MARKER_GRACE_MS = 12000;
// Сколько ждём устойчивой пропажи приметы отправленного сообщения, прежде чем
// сообщить панели: сайт свернул или удалил наше сообщение (виртуальные списки
// длинных разговоров), и свежесть ответа больше не определить.
const ANCHOR_LOST_MS = 8000;
// Сколько страница должна простоять без единой перемены, чтобы диагноз «оборванный
// блок» считался диагнозом, а не паузой печати: живая генерация меняет страницу,
// приговор выносится только действительно неподвижной.
const DIAGNOSIS_STILL_MS = 12000;

/** Решение «страница молчит без блоков»: ждём ответ (waiting), на странице нет ни одного
 * «@@PC» (hasMark), тишина стоит дольше предельного размышления STALL_MS — столько живое
 * размышление молчать не может, — и предупреждение ещё не отправлено. Чистая функция:
 * проверяется юнит-тестами из собранного бандла (см. tests/unit/reply.test.mjs). */
function noBlockDue(waiting, hasMark, stillMs, limitMs, posted) {
  return waiting === true && !hasMark && stillMs >= limitMs && !posted;
}

/** Решение «блок на странице оборван»: «@@PC» на странице есть, но последний блок не
 * закрыт, страница неподвижна дольше предела — живая печать страницу меняет, а закрытия
 * в разметке не появится: сайт свернул или обрезал ответ. Раньше диагноз относился только
 * к разбору истории (ответа не ждём); с Раунда 57 — и к живому ожиданию: ждём ответа, блок
 * начат и не закрыт, страница затихла — модель не пишет, сайт показать остаток не даёт.
 * Чистая функция: проверяется юнит-тестами. */
function truncationDue(hasMark, lastComplete, stillMs, limitMs, posted) {
  return hasMark === true && lastComplete === false && stillMs >= limitMs && !posted;
}

/** Номер команды внутри JSON блока: поле «id» (число или строка-число). NaN — номера
 * нет или он не числовой. Ищется в начале JSON: образец формата в инструкции сам
 * блоком не является, а сравнение с полем далёких участков текста не нужно. */
function commandIdOf(json) {
  const match = /"id"\s*:\s*("(?:[^"\\]|\\.){0,40}"|\d{1,20})/.exec(String(json == null ? '' : json).slice(0, 2000));
  if (!match) return NaN;
  try { return Number(JSON.parse(match[1])); } catch { return NaN; }
}

/** Решение «блок свежий по номеру» (Раунд 57): вооружены (ждём ответ), номер целый,
 * больше последнего принятого, не ниже пола нумерации инструкции и — когда примета
 * наша на месте (posOk) — блок стоит ниже нашего сообщения. Порядок номеров заменяет
 * помнение истории чата: старые блоки отсекает пол, накопления состояния нет.
 * Чистая функция: проверяется юнит-тестами из собранного бандла. */
function idFreshDue(id, lastAccepted, sessionFloor, posOk, armed) {
  return armed === true && Number.isInteger(id) && id > lastAccepted && anchorIdOk(id, sessionFloor) && posOk === true;
}

/** Наибольший номер команды среди завершённых блоков (см. scanBlocks) — пол нумерации
 * на момент вызова: всё с номером не больше него — прошлое. Незавершённые блоки и блоки
 * без номера не учитываются; блоков нет — 0. Один вызов вместо помнения всей истории:
 * пол снимается в момент отправки (см. markTrigger) и хранится одним числом (Раунд 57).
 * Чистая функция: проверяется юнит-тестами из собранного бандла. */
function maxBlockId(blocks) {
  let max = 0;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || !block.complete) continue;
    const id = commandIdOf(block.json);
    if (Number.isInteger(id) && id > max) max = id;
  }
  return max;
}

/** Годен ли блок для приёма по якорю: стартовый номер текущей инструкции неизвестен
 * (floor = 0) — решает снимок страницы на момент отправки; известен — блоки прошлых
 * сессий (номер ниже стартового) не принимаются, как бы сайт ни переставил разговор
 * и ни потерял текстовую примету. NaN (номера нет) при известном полу — не годен. */
// Метка адреса (Раунд 58г): наибольший номер блока, который агент уже видел для этого адреса
// чата. Хранится в сеансе вкладки: переживает обновление страницы и не зависит от карточек
// панели (их очистка метку не трогает). Одно число на адрес, адресов не больше сорока.
const memMarks = {};
function trimMarks(marks) {
  const keys = Object.keys(marks);
  for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete marks[key];
  return marks;
}
function readStoredMarks() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem('chathands.marks') || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}
function markFor(href) {
  if (Number.isInteger(memMarks[href])) return memMarks[href];
  const stored = readStoredMarks()[href];
  return Number.isInteger(stored) ? stored : null;
}
function setMark(href, id) {
  if (!Number.isInteger(id) || id < 0) return;
  memMarks[href] = id;
  trimMarks(memMarks);
  try {
    const marks = readStoredMarks();
    delete marks[href];
    marks[href] = id;
    sessionStorage.setItem('chathands.marks', JSON.stringify(trimMarks(marks)));
  } catch (err) {
    // хранилища нет: метка живёт до перезагрузки страницы (memMarks)
  }
}

function anchorIdOk(id, floor) {
  if (!(floor > 0)) return true;
  return Number.isInteger(id) && id >= floor;
}

/** Решение «якорь объявил ответ готовым»: ждём ответ (waiting), занятость уже видели
 * (busySeen — генерация или неготовая кнопка-якорь), кнопка вернулась к готовности
 * при пустом поле (idle), и в этом ожидании якорь ещё не срабатывал (done). Чистая
 * функция: проверяется юнит-тестами из собранного бандла (см. tests/unit/reply.test.mjs). */
function anchorAcceptDue(waiting, busySeen, idle, done) {
  return waiting === true && busySeen === true && idle === true && done === false;
}

/** Позиция в сплошном (strip) тексте, ниже которой начинается свежий ответ ИИ: конец
 * приметы последнего отправленного сообщения. Ответ всегда стоит на странице ниже нашего
 * сообщения, поэтому всё, что выше этой позиции (включая @@END прошлых ответов с тем же
 * кодом), — прошлое. -1 — примета не найдена, пол не определён. */
function responseFloor(page) {
  if (!sentAt || !anchor) return -1;
  const at = strip(page.text).indexOf(anchor);
  return at >= 0 ? at + anchor.length : -1;
}

/** Ответ закрыт маркером конца — найденные блоки можно отдавать панели. Маркер должен
 * стоять ниже приметы последнего отправленного сообщения (само упоминание маркера в
 * инструкции не в счёт: оно выше приметы и в начале строки не стоит) и ниже начала
 * последнего найденного блока: нельзя подниматься выше начала ответа. Пока своего
 * маркера на странице нет, ответ ещё пишется — сайт при печати перерисовывает текст,
 * промежуточные состояния выглядят как закрытый, но недописанный блок, и отдавать
 * их панели нельзя: карточки «неверный блок» на каждый кусок печати. Гейт только у
 * персонального маркера с кодом (endMarkRequired — договор из инструкции): без него
 * приём как раньше — по закрытию скобок; общий @@END без кода блоки не задерживает,
 * он только ускоряет тишину (см. onQuiet). */
function replySealed(page, found, anchorEnd) {
  if (!cfg.endMark || !cfg.endMarkRequired) return true;
  if (!sentAt) return true; // ожидание не вооружено — панель разберёт блоки как «историю»
  if (anchorEnd < 0) return false; // примета потеряна: решает общий путь тишины при застое
  const endAt = lastMarkerLine(page.text, cfg.endMark, page.text.length, false);
  if (endAt < 0) return false;
  if (found.length && endAt < found[found.length - 1].start) return false;
  return strip(page.text.slice(0, endAt)).length >= anchorEnd;
}

function onQuiet() {
  // Маркер конца ответа — самый надёжный сигнал: модель сама сообщила, что ответ готов
  // (режим команд — строка @@END(код) из инструкции; диалог и ответы без инструкции —
  // строка @@END). Кнопки и «генерация» не проверяются: маркер на своей строке виден,
  // даже когда сайт сменил разметку. Но только маркер ТЕКУЩЕГО ответа: ищем его ниже
  // приметы нашего последнего сообщения. Раньше поиск шёл по всей странице и находил
  // @@END прошлого ответа (код один на всю инструкцию) — прошлый конец объявлял ответ
  // готовым посреди генерации, и результаты уезжали в чат, пока модель ещё писала.
  clearTimeout(quietTimer); // прямой вызов (якорь объявил покой) гасит отложенную тишину
  quietTimer = 0;
  let sealed = false;
  if (sentAt && !responseSent && cfg.endMark) {
    const page = collectText();
    const endAt = lastMarkerLine(page.text, cfg.endMark, page.text.length, false);
    const floor = endAt >= 0 ? responseFloor(page) : -1;
    sealed = endAt >= 0 && floor >= 0 && strip(page.text.slice(0, endAt)).length >= floor;
  }
  // Решение тишины — в quietSeal: якорь (anchorDone) объявляет готовность без маркера,
  // обязательный маркер держит паузу только до застоя. Персональный маркер с кодом —
  // договор с моделью из инструкции: раз своего маркера нет и якорь не судит, ответ
  // ещё пишется, и тишина на паузе — не готовность (прежние «обрывки» не показываем).
  // Общий маркер @@END без кода — только ускоритель: модели, которой его не заказывали,
  // можно и не писать его, поэтому без маркера решают общие приметы (генерация, пауза
  // тишины). Исключение у персонального маркера одно — неподвижность дольше STALL_MS:
  // так долго размышление не молчит, ответ, видимо, оборван без маркера — идём по
  // общему пути ниже, панель увидит «обрывок».
  if (sentAt && !responseSent) {
    const decision = quietSeal(sealed, anchorDone, cfg.endMarkRequired, Date.now() - lastActivityAt, STALL_MS);
    sealed = decision.sealed;
    if (decision.hold) {
      quietTimer = setTimeout(onQuiet, cfg.quietMs);
      return;
    }
  }
  clearTimeout(endCheckTimer); // тихую проверку маркера снял вызов onQuiet: она больше не нужна
  endCheckTimer = 0;
  if (sealed) {
    // Модель закончила ответ и сказала об этом: тишина не нужна — объявляем готовность
    // сразу, как только маркер появился на странице (тихая проверка — scheduleEndCheck).
    clearTimeout(scanTimer);
    scan();
    quiet = true;
    post(lastPartial ? { t: 'quiet', sealed: true, partial: lastPartial } : { t: 'quiet', sealed: true });
  } else {
    // Если сайт ещё генерирует ответ (кнопка Stop, aria-busy) — не объявляем тишину,
    // ждём дальше. Решает проблему «раздумья» на сайтах типа GigaChat,
    // где страница не меняется во время thinking, но генерация ещё идёт.
    // Исключение — та же неподвижность дольше STALL_MS: приметы генерации могут
    // застрять на странице навсегда (кнопка «Stop» у медиаплеера и т.п.) и заморозить
    // приём ответа; мёртвый обмен должен завершаться.
    // Но и на застое примета живой генерации держит приём: глубокое размышление может
    // минутами не менять ни одного знака на странице, и «обрывок» в этот момент — ложная
    // тревога. Предел — STALL_GENERATE_MS с начала застойного ожидания: дольше примета
    // считается застрявшей, и мёртвый обмен завершается.
    if (sentAt && !responseSent && Date.now() - lastActivityAt >= STALL_MS) {
      if (!stallGenerateAt) stallGenerateAt = Date.now();
      if (Date.now() - stallGenerateAt < STALL_GENERATE_MS && OPS.isGenerating().generating) {
        quietTimer = setTimeout(onQuiet, cfg.quietMs);
        return;
      }
    }
    stallGenerateAt = 0;
    // Кнопка-якорь в приёме не участвует: раньше она ещё и задерживала тишину
    // (якорь «не готов» — ответ не искался), и на сайте, где якорь перестал
    // находиться (сменил разметку, переставил разговор без перезагрузки — как GPT),
    // ответ молча терялся до пятнадцатиминутного таймаута. Теперь приём ответа —
    // только наблюдатель: маркер конца, приметы генерации и пауза тишины.
    if (sentAt && !responseSent && Date.now() - lastActivityAt < STALL_MS) {
      const activity = OPS.isGenerating();
      if (activity.generating) {
        quietTimer = setTimeout(onQuiet, cfg.quietMs);
        return;
      }
    }
    clearTimeout(scanTimer);
    scan();
    quiet = true;
    post(lastPartial ? { t: 'quiet', partial: lastPartial } : { t: 'quiet' });
  }
  if (sentAt && !responseSent) {
    // Ответ — только то, что стоит между маркерами: ищем снизу вверх, последний
    // '@@END' на странице, а перед ним ближайший '@@REPLY' (см. scanReply). Пара без
    // закрытия (модель ещё печатает) отсеивается — тогда тишина просто ждёт дальше.
    // Пара ВЫШЕ приметы нашего сообщения (floor) — прошлая реплика: без этой проверки
    // сразу после отправки старая пара уходила бы как ответ на новое сообщение (Раунд
    // 57: замена фильтра повторов по содержимому — он одинаковые подряд реплики
    // отбрасывал навсегда). Примета не найдена — ответ не ищем вовсе: без неё свежесть
    // не определить, а старая пара за новую не выдастся. Мусор со страницы вместо
    // ответа не отправляется никогда. Диалог моделей приходит к этому и через
    // sealed-путь: его '@@END' без кода — тот же сигнал готовности.
    const pageText = collectText().text;
    const floor = responseFloor({ text: pageText });
    const reply = floor >= 0 ? scanReply(pageText, floor) : '';
    const key = reply ? blockKey(reply) : '';
    if (reply && !postedReplies.includes(key)) {
      postedReplies.push(key);
      if (postedReplies.length > 40) postedReplies.shift();
      responseSent = true;
      post({ t: 'response', text: reply });
    }
  }
}

// Позиция последнего вхождения маркера до предела, стоящего в начале строки
// (перед ним — только пустые знаки, оформление вроде ** или > и знаки препинания).
// Для маркера начала реплики (tail = true) текст после маркера в той же строке разрешён
// — это начало реплики («@@REPLY Привет»); для закрывающего маркера после него — только
// пустые знаки, оформление и знаки препинания. Маркеры посреди строки (наша строка-
// инструкция «… — @@REPLY, последняя — @@END. …») так не выглядят и потому
// автоматически пропускаются.
// Пустые знаки — \s, а не [ \t]: сайты вставляют после маркера неразрывный пробел
// (Gemini ставит &nbsp; сразу за @@END, и с классом [ \t] маркер не узнавался — приём
// ответа стоял до перезагрузки вкладки). Раунд 57: в класс добавлены знаки
// препинания и нулевой пробел — модели ставят после закрывающей скобки точку, скобку,
// тире или многоточие, и раньше такой маркер не узнавался: команда ждала конец ответа
// до застоя, диалог — до таймаута. Буквы в класс не входят: строка-инструкция и цитаты
// маркера по-прежнему концом ответа не считаются. -1 — не найдено.
function lastMarkerLine(text, marker, limit, tail) {
  for (;;) {
    const at = text.lastIndexOf(marker, limit - 1);
    if (at < 0) return -1;
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const lineEndAt = text.indexOf('\n', at);
    const line = text.slice(lineStart, lineEndAt < 0 ? text.length : lineEndAt);
    if (/^[\s\u200b>*_`~#.,…:;!?«»"'()\[\]{}—–-]*$/.test(line.slice(0, at - lineStart))
      && (tail || /^[\s\u200b>*_`~#.,…:;!?«»"'()\[\]{}—–-]*$/.test(line.slice(at - lineStart + marker.length)))) return at;
    limit = at;
    if (!limit) return -1; // маркер стоит в самом начале текста и строкой не признан — раньше искать нечего
  }
}

// Ответ — текст между маркерами, ищем снизу вверх: последний '@@END' на своей строке,
// а перед ним ближайший '@@REPLY' в начале строки. Всё между ними — реплика, сами
// маркеры не входят. Строка-инструкция лежит выше последней пары и на своих строках
// маркеров не имеет, поэтому в интервал не попадает.
// floor — позиция конца нашего последнего сообщения в сплошном тексте (см.
// responseFloor): пара, заканчивающаяся выше приметы, — прошлая реплика, а не ответ на
// это сообщение; так структурно отсекается и старая пара сразу после отправки (модель
// ещё не ответила), и повтор одинаковой реплики (Раунд 57: фильтр postedReplies по
// содержимому пары одинаковые подряд реплики отбрасывал навсегда). floor < 0 или не
// передан — фильтр выключен, решает только фильтр повторов в onQuiet. Пока модель
// печатает, закрывающего '@@END' после её '@@REPLY' ещё нет, и функция возвращает
// пустоту — то есть «ждать». Текст после маркера в той же строке — начало реплики:
// модели часто пишут «@@REPLY Привет».
function scanReply(text, floor) {
  const limit = Number.isFinite(floor) ? floor : -1;
  let probe = text.length;
  for (;;) {
    const endAt = lastMarkerLine(text, '@@END', probe, false);
    if (endAt < 0) return '';
    if (limit >= 0 && text.slice(0, endAt).replace(/[\s\u00a0\u200b\ufeff]+/g, '').length < limit) return '';
    const at = lastMarkerLine(text, '@@REPLY', endAt, true);
    if (at < 0) return '';
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const lineEndAt = text.indexOf('\n', at);
    const line = text.slice(lineStart, lineEndAt < 0 ? text.length : lineEndAt);
    if (line.includes('@@END')) { probe = at; continue; } // оба маркера в одной строке
    if (!probe) return ''; // и то и другое в первой же строке — до неё годной пары нет
    const head = line.slice(at - lineStart + 7).replace(/[\s>*_`~#-]+$/, '');
    const endLineStart = text.lastIndexOf('\n', endAt) + 1;
    const body = (head ? `${head}\n` : '') + text.slice(lineEndAt < 0 ? text.length : lineEndAt + 1, endLineStart);
    return body.trim().slice(0, 100000);
  }
}

function onActivity() {
  lastActivityAt = Date.now();
  stallGenerateAt = 0; // страница ожила: окно застойного ожидания начинается заново
  if (quiet) {
    quiet = false;
    post({ t: 'busy' });
  }
  clearTimeout(quietTimer);
  quietTimer = setTimeout(onQuiet, cfg.quietMs);
  scheduleEndCheck();
  checkAnchorReception(); // смена примет (кнопка «стоп» сменилась «отправить») — главный сигнал приёма
  scheduleScan();
}

// Немедленная реакция на маркер конца ответа. Обычная тишина ждёт quietMs после
// последней перемены страницы и всё это время сбрасывается каждой новой мутацией —
// сайты, которые перерисовывают интерфейс вокруг ответа (кнопки, оформление),
// откладывали готовность на секунды после того, как модель уже написала @@END(код).
// Каждая вспышка мутаций планирует одну тихую проверку (150 мс, сливая подряд идущие):
// если маркер ТЕКУЩЕГО ответа уже стоит ниже приметы последнего сообщения, onQuiet
// вызывается сразу — готовность объявляется через мгновение после появления маркера,
// не дожидаясь тишины. Проверка по полному маркеру (с кодом): недописанный «@@END(код»,
// нарисованный посреди печати, сигналом не считается.
function scheduleEndCheck() {
  if (!sentAt || responseSent || !cfg.endMark) return;
  if (endCheckTimer) return;
  endCheckTimer = setTimeout(() => {
    endCheckTimer = 0;
    if (!sentAt || responseSent || !cfg.endMark) return;
    const page = collectText();
    const endAt = lastMarkerLine(page.text, cfg.endMark, page.text.length, false);
    if (endAt < 0) return;
    const floor = responseFloor(page);
    if (floor < 0 || strip(page.text.slice(0, endAt)).length < floor) return;
    clearTimeout(quietTimer);
    onQuiet();
  }, 150);
}

// ───────────── приём по якорю ─────────────

// Кнопка-якорь — универсальная примета готовности страницы: пока модель отвечает,
// кнопка состояния покоя у поля спрятана, неактивна или заменена кнопкой «остановить»;
// когда ответ готов, она возвращается при пустом поле. Сайты меняют разметку и названия
// селекторов, но само это поведение держится на всех. Поэтому якорь — главный сигнал
// приёма: как только занятость сменилась готовностью, страница разбирается немедленно,
// без ожидания тишины, маркера конца и застойных сроков. Запасные пути (маркер,
// тишина, застой, милость маркера) работают, только когда якорь не судит.
// Судья состояния покоя — не «кнопка отправки» по имени, а любая кнопка этого узла,
// какая видна и активна при пустом поле: чаще всего это микрофон (голосовой набор),
// на некоторых сайтах — отправка. Поэтому из судей исключены только слова-инструменты
// («прикрепить», «поиск», «настройки») и слова генерации («остановить», «стоп»):
// инструмент виден всегда и о покое не говорит, кнопка генерации видна только пока
// модель отвечает. Микрофон и отправка — приметы состояния, они и судят.
// Страховки от ложного срабатывания: занятость должна быть видена хотя бы раз за
// ожидание (сразу после отправки кнопка ещё «готова»); готовая кнопка обязана стоять
// справа от поля или рядом с ним (кнопки боковой панели судить не могут); пока в поле
// есть текст, якорь не судит вовсе — пишет человек, а не сайт. Мышь ничем не
// перехватывается: судья только смотрит на страницу.

// Слова, по которым кнопка НЕ судит о состоянии покоя: инструменты и генерация.
const NOT_JUDGE_WORDS = /attach|upload|file|plus|emoji|image|camera|search|menu|setting|model|tool|прикреп|файл|поиск|настрой|меню|инструм|картин|камер|stop|cancel|останов|прервать|стоп|отмен|停止|生成|stoppen|anhalten|detener|arrêter/i;
// Слова кнопок состояния покоя: они усиливают кандидата (микрофон, отправка).
const JUDGE_IDLE_WORDS = /mic|voice|dictat|record|send|submit|отправ|голос|микрофон|дикт|запис|послат/i;

/** Судья кнопок у поля ввода: готовность — видимая активная кнопка правее поля или в
 * его узле (микрофон, отправка); занятость — видимая, но неактивная (сайт погасил
 * кнопку на время генерации). Метки не судятся только по имени «отправить»: у кнопки
 * состояния покоя они свои на каждом сайте. */
function composerJudge(el) {
  const out = { ready: null, dormant: null, score: 0, dormantScore: -1 };
  const box = el.getBoundingClientRect();
  const scan = (root) => {
    for (const button of root.querySelectorAll('button, [role="button"], input[type="submit"]')) {
      if (!isVisible(button) || button.contains(el)) continue;
      const label = [button.getAttribute('aria-label'), button.getAttribute('title'), button.getAttribute('data-testid'), button.id, button.className && String(button.className)].join(' ').slice(0, 300);
      if (NOT_JUDGE_WORDS.test(label) && !JUDGE_IDLE_WORDS.test(label)) continue;
      const place = button.getBoundingClientRect();
      let score = 0;
      if (place.left >= box.left + box.width / 2 && place.top >= box.top - 20) score += 2;
      if (JUDGE_IDLE_WORDS.test(label)) score += 3;
      if (button.querySelector('svg')) score += 1;
      if (isDisabledButton(button)) {
        if (score > out.dormantScore) { out.dormant = button; out.dormantScore = score; }
        continue;
      }
      // Порог 3: кнопка должна стоять у поля (справа или чуть выше) и/или быть
      // помечена словом состояния. Случайные кнопки страницы («Новый чат», пункты
      // меню) порог не проходят и о покое не судят.
      if (score >= 3 && (!out.ready || score > out.score)) { out.ready = button; out.score = score; }
    }
  };
  let scope = el.closest('form');
  for (let level = 0, parent = el.parentElement; level < 6 && (scope || parent); level += 1) {
    scan(scope || parent);
    if (out.ready || out.dormant) break; // достаточно одного уровня: кнопки состояния живут вместе
    if (scope) break;
    parent = parent.parentElement;
  }
  return out;
}

/** Кто судит о готовности страницы для приёма ответа. Привязанный якорь (селектор
 * профиля) судит, только когда на странице видна его кнопка: спрятана — занятость,
 * виден и активен — готовность. Селектор, который не находит кнопку (сайт обновил
 * разметку — раньше из-за этого приём молча умирал до перезагрузки вкладки), больше не
 * выключает путь: судят кнопки у поля ввода. Отдельный случай — кнопка видна, но
 * неактивна при ПУСТОМ поле: на одних сайтах это генерация, на других (обновлённый
 * Qwen держит неактивную «отправить» всегда) — вечный покой. Приметы генерации к этому
 * моменту уже проверены (isGenerating в checkAnchorReception) и молчат, поэтому решает
 * судья у поля: если рядом с полем есть готовая кнопка покоя (микрофон) — покой, и
 * приём не должен стоять из-за того, что привязанная кнопка сама о покое сказать не
 * умеет; готовой кнопки покоя нет — занятость. */
function anchorProbe() {
  if (cfg.anchorSel) {
    const picked = pickVisible(cfg.anchorSel);
    if (picked) {
      if (!isDisabledButton(picked)) return { busy: false, ready: picked };
      const judge = composerJudge(findComposer());
      return judge.ready ? { busy: false, ready: judge.ready } : { busy: true, ready: null };
    }
    // Селектор не находит видимую кнопку (сайт спрятал её на время генерации или
    // обновил разметку) — судят кнопки у поля ввода.
  }
  const composer = findComposer();
  return composer ? composerJudge(composer) : { ready: null, dormant: null };
}

function checkAnchorReception() {
  const now = Date.now();
  if (!sentAt || responseSent || anchorDone) return;
  if (now - anchorCheckedAt < 700) return; // проверка дешёвая, но мутации при печати летят потоком
  anchorCheckedAt = now;
  if (now - sentAt < 1500) return; // сразу после отправки кнопка ещё «готова» — не судья
  if (strip(composerText(findComposer())) !== '') return; // в поле текст: судит не якорь
  if (OPS.isGenerating().generating) { genBusySeenAt = now; return; }
  const probe = anchorProbe();
  if (probe.busy || probe.dormant) { genBusySeenAt = now; return; } // занят: кнопка спрятана, сменена или погашена
  if (!genBusySeenAt) return; // занятость не видели: якорь не судья
  if (!probe.ready) return; // готовой кнопки нет — приём по запасным путям
  if (anchorAcceptDue(sentAt > 0 && !responseSent, true, true, anchorDone)) {
    anchorDone = true;
    scan(); // разбор страницы немедленно: ответ получен, сайт ждёт ввода
    // Тишина тоже сразу (Раунд 57): якорь — главный сигнал готовности, sealed-ветка
    // onQuiet его признаёт, и результат уходит в чат, не дожидаясь ни маркера конца
    // (модель его часто забывает), ни девяноста секунд застоя.
    onQuiet();
  }
}

// ───────────── прокрутка при генерации ─────────────

// Длинный ответ растёт вниз. На сайтах с ленивым показом в разметке живёт только то,
// что попало в кадр: пока страница не долистана до низа, свежего текста на ней нет
// вовсе, и приём ответа стоит — перезагрузка вкладки тут не помогает. Поэтому пока
// ждём ответ, прижимаем к низу контейнер списка сообщений и сам прокручиваемый
// документ: растущий ответ не уезжает за нижнюю границу, а ленивые сайты держат
// свежий текст в разметке.
//
// Контейнер разговора ищется, а не берётся «где придётся»: сначала прокручиваемые
// предки последнего текста страницы; но когда новый ответ ещё не показан (ленивый
// список), последним узлом разметки стоит что-то служебное — поле ввода, подвал, —
// и у него списка сообщений среди предков нет. Тогда берётся самый длинный крупный
// прокручиваемый контейнер страницы: у длинного разговора самая длинная прокрутка,
// «появление полосы прокрутки» — и есть примета списка сообщений.
//
// Пользователь автопрокрутке не помеха: колёсико вверх, палец на списке, PageUp или
// стрелка вверх — и прижим молчит, пока он сам не вернётся к концу списка или не
// уйдёт новое сообщение. Мышь ничем не перехватывается: события слушаются на просмотр
// (passive) и ничего не отменяют — прокрутка страницы работает как работала.

let chatBox = null;          // найденный контейнер списка сообщений
let chatBoxAt = 0;           // когда контейнер искали в последний раз
let userHoldsScroll = false; // пользователь листает сам — автопрокрутка уступает

/** Наблюдение за желанием листать. Только просмотр событий: ничего не перехватывается
 * и не отменяется, прокрутка и выделение работают как работали. */
function onScrollIntent(event) {
  if (event.type === 'wheel') {
    if (event.deltaY < 0) userHoldsScroll = true; // колёсико вверх — читает историю
    return;
  }
  if (event.type === 'touchstart') { userHoldsScroll = true; return; }
  if (event.type === 'keydown' && (event.key === 'PageUp' || event.key === 'ArrowUp' || event.key === 'Home')) userHoldsScroll = true;
}

/** Прокручиваемые предки узла: вертикальная прокрутка включена, содержимое не влезает,
 * контейнер достаточно высок, чтобы быть списком сообщений, а не выпадающим меню.
 * Через границу shadow root подъём продолжается на его host-элемент: разговор может
 * жить внутри веб-компонента. */
function scrollableAncestors(node, out) {
  let el = node && node.nodeType === 1 ? node : node && node.parentElement;
  for (let depth = 0; el && depth < 30; depth += 1) {
    let overflow = '';
    try { overflow = getComputedStyle(el).overflowY; } catch { break; }
    if (/(auto|scroll|overlay)/.test(overflow) && el.scrollHeight - el.clientHeight > 40 && el.clientHeight > 60) out.push(el);
    const parent = el.parentElement;
    if (parent) {
      el = parent;
      continue;
    }
    const root = el.getRootNode();
    el = root && root !== document && root.host ? root.host : null;
  }
}

/** Прокручиваемые контейнеры страницы: обходятся типовые контейнеры (списки сообщений
 * живут в div, section, main), а также открытые shadow roots веб-компонентов, собранные
 * при последнем сборе текста. Дешёвая проверка размеров отсеивает почти всё, дорогой
 * getComputedStyle достаётся немногим. */
function findScrollables(out) {
  const inspect = (root) => {
    const nodes = root.querySelectorAll('div, section, main, article, ul, ol, aside, nav');
    for (const el of nodes) {
      if (el.scrollHeight - el.clientHeight <= 40 || el.clientHeight <= 60) continue;
      let overflow = '';
      try { overflow = getComputedStyle(el).overflowY; } catch { continue; }
      if (/(auto|scroll|overlay)/.test(overflow)) {
        out.push(el);
        if (out.length >= 12) return;
      }
    }
  };
  inspect(document);
  for (const host of shadowHosts) {
    if (out.length >= 12) break;
    if (host.shadowRoot) inspect(host.shadowRoot);
  }
}

/** Контейнер списка сообщений: широкий прокручиваемый предок последнего текста страницы;
 * если у последнего текста таких нет (ответ ещё не показан), — самый длинный широкий
 * прокручиваемый контейнер страницы. Ширина отсекает узкие боковые списки: список
 * сообщений занимает большую часть окна. */
function pickChatBox(tail) {
  const widthMin = Math.max(280, Math.floor((window.innerWidth || 900) * 0.3));
  const ancestors = [];
  if (tail && tail.isConnected) scrollableAncestors(tail, ancestors);
  const near = ancestors.find((el) => el.clientWidth >= widthMin);
  if (near) return near;
  const all = [];
  findScrollables(all);
  let best = null;
  let bestScore = 0;
  for (const el of all) {
    if (el.clientWidth < widthMin) continue;
    const score = el.scrollHeight - el.clientHeight + el.clientHeight;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

/** Прижать прокручиваемые контейнеры к низу. Пока пользователь листает сам, прижим
 * уступает — и возвращается, как только список снова у него на дне. Контейнер
 * перепоискивается, если пропал из разметки или давно не проверялся: сайт может
 * пересобрать страницу между сообщениями. */
function pinBottom(tail) {
  const now = Date.now();
  if (!chatBox || !chatBox.isConnected || now - chatBoxAt > 5000) {
    chatBox = pickChatBox(tail);
    chatBoxAt = now;
  }
  const targets = [];
  const scroller = document.scrollingElement;
  if (scroller && scroller.scrollHeight - scroller.clientHeight > 40) targets.push(scroller);
  if (chatBox && chatBox.isConnected && !targets.includes(chatBox)) targets.push(chatBox);
  for (const el of targets) {
    if (userHoldsScroll) {
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= 8) userHoldsScroll = false; // сам вернулся к концу
      else continue;
    }
    const bottom = el.scrollHeight - el.clientHeight;
    if (el.scrollTop < bottom - 4) {
      el.scrollTop = bottom;
      if (el.scrollTop < bottom - 4) {
        // Контейнер не поддался прямой прокрутке: сайт листает виртуальными списками
        // через события. Просим прокрутку колёсиком — событие не доверенное, ничего
        // не отменяет и повтором не становится: прямой прокрутки не было.
        try {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: bottom - el.scrollTop, bubbles: true, cancelable: true }));
        } catch {
          // старый движок без WheelEvent — обойдёмся прямой прокруткой
        }
      }
    }
  }
}

// ───────────── поручения панели ─────────────

const OPS = {
  isGenerating() {
    const roots = [document.body, ...Array.from(document.querySelectorAll('[aria-busy="true"], [data-testid*="stop" i], button[aria-label], button[title]'))];
    for (const root of roots) {
      if (!root || root.nodeType !== 1 || !isVisible(root)) continue;
      if (root.getAttribute('aria-busy') === 'true') return { generating: true };
      if (root === document.body) continue;
      // Два уровня примет: точные фразы ищутся и в тексте кнопки, а короткие («stop»,
      // «остановить») — только в её атрибутах. В тексте страницы короткие слова попадаются
      // по делу и без него, и ложная примета навсегда задерживала бы тишину.
      const attrs = [root.getAttribute('aria-label'), root.getAttribute('title'), root.getAttribute('data-testid')].join(' ').slice(0, 300).toLowerCase();
      const label = `${attrs} ${(root.textContent || '').slice(0, 300).toLowerCase()}`;
      if (/stop generating|stop response|stop streaming|остановить генерац|остановить ответ|прекратить генерац|cancel response|停止生成|生成を停止|detener respuesta|arrêter la réponse|stoppen|anhalten/.test(label)) return { generating: true };
      if (/\bstop\b|остановить|прервать|стоп|停止|中断/.test(attrs)) return { generating: true };
    }
    return { generating: false };
  },
  anchorReady(message) {
    // Поручение панели: проверить конкретную кнопку-якорь. Селектор передаётся в message.sel
    // (панель подставляет якорь своего профиля, поэтому синхронизация cfg не важна); без
    // параметра проверяется якорь из cfg. Здесь «готов» означает «кнопка на месте, видна
    // и активна». Проверка выполняется ДО вставки текста, при пустом поле: так выглядит
    // состояние «модель ответила и сайт ждёт ввода». Кнопка этого состояния (голосового
    // набора или отправки) после вставки может смениться другой или исчезнуть — поэтому
    // после вставки якорь не проверяется, а «не готов» до вставки значит «модель ещё
    // отвечает» либо якорь выбран неверно и его надо перевыбрать.
    const sel = typeof message.sel === 'string' && message.sel.trim() ? message.sel.trim().slice(0, 300) : (cfg.anchorSel || cfg.sendSel);
    if (!sel) return { ok: true, has: false, ready: true, why: 'none' };
    try {
      const matches = queryAll(sel, document, []);
      // Судит первый ВИДИМЫЙ матч: скрытые дубликаты разметки (копия контейнера ввода
      // с display:none у Qwen) не должны объявлять якорь «скрытым», когда живая кнопка
      // на месте. Видимых нет, а матчи есть — кнопка действительно спрятана («скрыт»).
      const el = pickVisible(sel);
      if (!el) return { ok: true, has: matches.length > 0, ready: false, why: matches.length ? 'hidden' : 'absent' };
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: true, has: true, ready: false, why: 'disabled' };
      return { ok: true, has: true, ready: true, why: 'active' };
    } catch {
      return { ok: true, has: true, ready: false, why: 'invalid' };
    }
  },
  prepare() {
    const el = findComposer();
    if (!el) return { found: false, empty: true };
    focusEnd(el);
    return { found: true, empty: strip(composerText(el)) === '' };
  },
  focus() {
    const el = findComposer();
    if (!el) return { ok: false };
    focusEnd(el);
    return { ok: true };
  },
  read() {
    return { text: composerText(findComposer()).slice(0, 2000000) };
  },
  insert(message) {
    const el = findComposer();
    if (!el || typeof message.text !== 'string') return { ok: false };
    // Пустой текст — поручение «очистить поле»: команда «Отправить только команду»
    // убирает набранный пользователем текст, прежде чем вписать свой.
    if (message.text === '') return { ok: clearComposer(el) };
    return { ok: writeComposer(el, message.text, false) };
  },
  append(message) {
    const el = findComposer();
    if (!el || typeof message.text !== 'string') return { ok: false };
    const prefix = strip(composerText(el)) ? '\n' : '';
    return { ok: writeComposer(el, prefix + message.text, true) };
  },
  click() {
    const el = findComposer();
    if (!el) return { ok: false, why: 'absent' };
    // Пустое поле не отправляется: на многих сайтах та же кнопка в это время значит «остановить».
    if (strip(composerText(el)) === '') return { ok: false, why: 'empty' };
    const found = findSendButton(el);
    if (!found.button || found.why === 'disabled') return { ok: false, why: found.button ? 'disabled' : 'absent' };
    markTrigger();
    found.button.click();
    return { ok: true };
  },
  sweep() {
    // Снимок для снятия предохранителя: все полные блоки, стоящие на странице прямо
    // сейчас, — те же тексты, что уходят в «blocks»; панель помечает их увиденными.
    // Так блок, который сканер пропустил в спящей вкладке (таймеры фоновой вкладки
    // тормозят), после «Продолжить» не выполнится как свежий ответ ИИ.
    const page = collectText();
    const list = [];
    if (page.text.includes(PC_MARK)) {
      for (const block of scanBlocks(page.text)) {
        if (!block.complete || block.json.length > 1024 * 1024) continue;
        list.push(block.json);
        if (list.length >= 600) break;
      }
    }
    return { ok: true, list };
  },
  sentCheck(message) {
    // Примета ушедшего сообщения: начало текста ищется в тексте страницы БЕЗ поля
    // ввода (collectText его пропускает). Если сообщение уже стоит в разговоре — оно
    // ушло, даже когда сайт ещё держит его в поле (так делает Gemini несколько секунд
    // после отправки): нажимать запасной способ нельзя — уйдёт дубликат.
    const text = typeof message.text === 'string' ? message.text : '';
    const stripped = strip(text);
    if (stripped.length < 60) return { ok: true, sent: false };
    findComposer(); // актуализировать поле: страница могла пересобрать редактор
    const mark = makeAnchor(stripped);
    if (!mark) return { ok: true, sent: false };
    return { ok: true, sent: collectText().text.includes(mark) };
  },
  armSent(message) {
    // Вооружить ожидание ответа со стороны панели: страница сама замечает отправку
    // по опустевшему после нажатия полю, но на некоторых сайтах поле опустевает
    // позже четырёх секунд — тогда панель, убедившись по примете, что сообщение
    // ушло, вооружает ожидание сама.
    if (sentAt && triggerAt <= sentAt) return { ok: true, armed: true, why: 'already' };
    const passed = typeof message.text === 'string' ? message.text : '';
    const source = strip(passed) ? passed : previousComposer; // текст нажатия — из поля
    const stripped = strip(source);
    if (!stripped) return { ok: true, armed: false };
    sentAt = Date.now();
    sentHref = pendingHref || location.href;
    anchor = makeAnchor(stripped);
    beforeSend = pendingBefore || new WeakSet(collectText().nodes);
    beforeSendKeys = pendingKeys || collectBlockKeys();
    responseSent = false;
    movedPosted = false;
    anchorLostAt = 0;
    anchorLostPosted = false;
    noblockPosted = false;
    truncatedPosted = false;
    genBusySeenAt = 0; // приметы занятости нового ожидания считаются заново
    anchorDone = false;
    // Пол нумерации и очистка фильтра реплик — как в noteComposer (Раунд 57).
    postedReplies.length = 0;
    floorId = pendingFloorId !== null ? pendingFloorId : maxBlockId(scanBlocks(collectText().text));
    lastAcceptedId = floorId;
    chatBox = null;
    chatBoxAt = 0;
    userHoldsScroll = false;
    pendingBefore = null;
    pendingKeys = null;
    pendingFloorId = null;
    if (Number.isFinite(message.startId) && message.startId > 0) sessionFloor = Math.round(message.startId);
    // Метка при отправке: не ниже пола страницы; для новой инструкции — от её стартового номера.
    const startFloor = Number.isFinite(message.startId) && message.startId > 0 ? Math.round(message.startId) - 1 : 0;
    setMark(location.href, startFloor > 0 ? Math.max(startFloor, floorId) : Math.max(markFor(location.href) ?? 0, floorId));
    return { ok: true, armed: true };
  },
  pickStart(message) {
    if (pickerActive) pickStop();
    pickerField = typeof message.field === 'string' ? message.field : '';
    pickerActive = true;
    pickerOverlay = document.createElement('div');
    pickerOverlay.style.cssText = 'position:fixed;border:2px solid #526f98;background:rgba(82,111,152,0.08);pointer-events:none;z-index:2147483647;transition:all 30ms ease;display:none;box-shadow:0 0 0 9999px rgba(0,0,0,0.15)';
    document.body.appendChild(pickerOverlay);
    pickerTip = document.createElement('div');
    pickerTip.style.cssText = 'position:fixed;background:#1a1a2e;color:#fff;padding:4px 8px;border-radius:4px;font:12px/1.3 monospace;z-index:2147483647;pointer-events:none;display:none;max-width:500px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    document.body.appendChild(pickerTip);
    pickerBanner = document.createElement('div');
    pickerBanner.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#526f98;color:#fff;padding:6px 12px;font:14px/1.3 sans-serif;z-index:2147483647;text-align:center;pointer-events:none';
    pickerBanner.textContent = 'Выбор элемента: наведите курсор и кликните. Esc — отмена.';
    document.body.appendChild(pickerBanner);
    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKey, true);
    return { ok: true };
  },
  pickStop() {
    pickStop();
    return { ok: true };
  },
  diag() {
    // Снимок для «Диагностики» (панель): что на странице видно прямо сейчас — без
    // всяких действий, только наблюдение. Метки кнопок укорочены: снимок лёгкий,
    // панель снимает его каждые две секунды на протяжении всего пробного обмена.
    const describeButton = (el) => ({
      tag: el.tagName.toLowerCase(),
      label: [el.getAttribute('aria-label'), el.getAttribute('title'), String(el.textContent || '').trim().slice(0, 30)].filter(Boolean).join(' | ').slice(0, 80),
      disabled: isDisabledButton(el),
      visible: isVisible(el),
    });
    const composer = findComposer();
    const judge = composer ? composerJudge(composer) : null;
    const send = composer ? findSendButton(composer) : null;
    const anchorSel = cfg.anchorSel;
    let anchor = { sel: '' };
    if (anchorSel) {
      const matches = queryAll(anchorSel, document, []);
      const picked = pickVisible(anchorSel);
      anchor = {
        sel: anchorSel.slice(0, 120),
        matches: matches.length,
        visible: matches.filter((el) => isVisible(el)).length,
        picked: picked
          ? { why: isDisabledButton(picked) ? 'disabled' : 'active', ...describeButton(picked) }
          : (matches.length ? { why: 'hidden' } : { why: 'absent' }),
      };
    }
    const page = collectText();
    return {
      ok: true,
      composer: composer ? { tag: composer.tagName.toLowerCase(), empty: strip(composerText(composer)) === '', focused: composer === document.activeElement } : null,
      generating: Boolean(OPS.isGenerating().generating),
      anchor,
      judge: judge ? {
        ready: judge.ready ? describeButton(judge.ready) : null,
        dormant: judge.dormant ? describeButton(judge.dormant) : null,
      } : null,
      send: send ? { why: send.why, ...(send.button ? describeButton(send.button) : {}) } : { why: 'absent' },
      page: {
        chars: page.text.length,
        hasMark: page.text.includes(PC_MARK),
        endMark: Boolean(cfg.endMark && lastMarkerLine(page.text, cfg.endMark, page.text.length, false) >= 0),
      },
    };
  },
};

// ───────────── режим выбора селектора ─────────────

let pickerActive = false;
let pickerField = '';
let pickerOverlay = null;
let pickerTip = null;
let pickerBanner = null;

function pickStop() {
  pickerActive = false;
  if (pickerOverlay) { pickerOverlay.remove(); pickerOverlay = null; }
  if (pickerTip) { pickerTip.remove(); pickerTip = null; }
  if (pickerBanner) { pickerBanner.remove(); pickerBanner = null; }
  document.removeEventListener('mousemove', onPickerMove, true);
  document.removeEventListener('click', onPickerClick, true);
  document.removeEventListener('keydown', onPickerKey, true);
}

function onPickerMove(e) {
  if (!pickerActive) return;
  const el = e.target;
  if (!el || el === pickerOverlay || el === pickerTip || el === pickerBanner) return;
  const rect = el.getBoundingClientRect();
  pickerOverlay.style.display = 'block';
  pickerOverlay.style.left = rect.left + 'px';
  pickerOverlay.style.top = rect.top + 'px';
  pickerOverlay.style.width = rect.width + 'px';
  pickerOverlay.style.height = rect.height + 'px';
  const info = describeElement(el);
  pickerTip.style.display = 'block';
  pickerTip.style.left = Math.min(e.clientX + 12, window.innerWidth - 400) + 'px';
  pickerTip.style.top = Math.max(e.clientY - 30, 0) + 'px';
  pickerTip.textContent = info;
}

function onPickerClick(e) {
  if (!pickerActive) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  const el = e.target;
  if (!el || el === pickerOverlay || el === pickerTip || el === pickerBanner) return;
  // Для якоря клик поднимается к самой кнопке: иконочные кнопки отдают клики
  // внутреннему svg/path, а судить о состоянии должен селектор самой кнопки.
  const selector = generateSelector(el, pickerField === 'anchorSel');
  const field = pickerField;
  pickStop();
  post({ t: 'picker-result', field, selector });
}

function onPickerKey(e) {
  if (!pickerActive) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    const field = pickerField;
    pickStop();
    post({ t: 'picker-result', field, selector: '' });
  }
}

function describeElement(el) {
  let s = el.tagName.toLowerCase();
  if (el.id) s += '#' + el.id;
  if (el.className && typeof el.className === 'string') {
    const classes = el.className.trim().split(/\s+/).slice(0, 3);
    if (classes.length) s += '.' + classes.join('.');
  }
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) s += ` [aria-label="${ariaLabel.slice(0, 40)}"]`;
  return s.slice(0, 200);
}

/** Кликабельный предок точки клика. Иконочные кнопки (отправка, микрофон) отдают
 * клики внутреннему svg или path, а судья состояния и селектор нужны самой кнопке:
 * у неё aria-label и title, по ним пикер и строит селектор. */
function clickableAncestor(el) {
  return el.closest('button, [role="button"], input[type="submit"], input[type="button"]') || el;
}

function generateSelector(el, wantClickable = false) {
  const target = wantClickable ? clickableAncestor(el) : el;
  const tag = target.tagName.toLowerCase();
  // Кандидаты в порядке убывания доверия: осмысленные атрибуты с человеческим текстом
  // (aria-label, title, data-testid) надёжнее классов, которые сайты генерируют хешами
  // и пересобирают при каждом обновлении. Каждый кандидат проверяется документом:
  // он должен указывать именно на выбранный элемент; дубликаты («Отправить» стоит
  // не в одном месте разметки) уточняются тегом и стабильным предком.
  const candidates = [];
  const add = (sel) => {
    if (typeof sel === 'string' && sel.length > 0 && sel.length <= 300 && !candidates.includes(sel)) candidates.push(sel);
  };
  const attrSel = (name) => {
    const value = target.getAttribute(name);
    if (!value) return '';
    return `[${name}="${CSS.escape(value)}"]`;
  };
  // Стабильный предок: id или data-testid сами уникальны на странице, поэтому
  // «предок + признак» почти всегда однозначен.
  let scope = '';
  for (let node = target.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    if (node.id) { scope = `[id="${CSS.escape(node.id)}"]`; break; }
    const testid = node.getAttribute('data-testid');
    if (testid) { scope = `[data-testid="${CSS.escape(testid)}"]`; break; }
  }
  for (const name of ['data-testid', 'aria-label', 'title']) {
    const sel = attrSel(name);
    if (!sel) continue;
    add(sel); // [aria-label="Отправить"]
    add(tag + sel); // button[aria-label="Отправить"] — уточнение при дубликатах
    if (scope) add(`${scope} ${tag}${sel}`);
  }
  if (target.id && /^[a-zA-Z][\w-]*$/.test(target.id)) add(`[id="${CSS.escape(target.id)}"]`);
  // Класс — стабильная часть без динамического хеша:
  // styled-components: Name__Sub-sc-hash-N → Name__Sub; CSS modules: name__hash → name.
  if (target.className && typeof target.className === 'string') {
    const classes = target.className.trim().split(/\s+/).filter((cls) => cls && /^[a-zA-Z_-]/.test(cls));
    for (const cls of classes) {
      const stable = stableClassPart(cls);
      if (!stable) continue;
      const sel = `[class*="${CSS.escape(stable)}"]`;
      add(sel);
      add(tag + sel);
      if (scope) add(`${scope} ${tag}${sel}`);
    }
  }
  // Первый проход: уникальный и точно указывающий на выбранный элемент — сразу его.
  // Второй: неуникальный годен, только если выбранный элемент — первый матч
  // (по нему судят queryAll(...)[0]: первым стоит видимый, а не скрытый дубликат).
  let firstMatch = '';
  for (const sel of candidates) {
    let found;
    try { found = Array.from(document.querySelectorAll(sel)); } catch { continue; }
    if (!found.includes(target)) continue;
    if (found.length === 1) return sel;
    if (!firstMatch && found[0] === target) firstMatch = sel;
  }
  if (firstMatch) return firstMatch;
  // Структурный путь — последний ресурс: от ближайшего «опознаваемого» предка
  // (id, testid, стабильный класс) вниз по nth-child.
  const parts = [];
  let current = target;
  while (current && current !== document.documentElement) {
    let part = current.tagName.toLowerCase();
    if (current.id && /^[a-zA-Z][\w-]*$/.test(current.id)) {
      parts.unshift(`[id="${CSS.escape(current.id)}"]`);
      break;
    }
    const testid2 = current.getAttribute('data-testid');
    if (testid2) {
      parts.unshift(`[data-testid="${CSS.escape(testid2)}"]`);
      break;
    }
    if (current.className && typeof current.className === 'string') {
      const classes = current.className.trim().split(/\s+/).filter((cls) => cls && /^[a-zA-Z_-]/.test(cls));
      const stable = classes.map(stableClassPart).find(Boolean);
      if (stable) {
        parts.unshift(`[class*="${CSS.escape(stable)}"]`);
        break;
      }
    }
    const parent = current.parentElement;
    if (parent && parent.children.length > 1) {
      const index = Array.from(parent.children).indexOf(current) + 1;
      part += `:nth-child(${index})`;
    }
    parts.unshift(part);
    current = parent;
  }
  return parts.join(' > ');
}

// Выделяет стабильную часть имени класса, отбрасывая динамический хеш.
function stableClassPart(cls) {
  // styled-components: обрезаем по "-sc-"
  const scIdx = cls.indexOf('-sc-');
  if (scIdx > 0) return cls.slice(0, scIdx);
  // CSS modules / хеш-суффикс: обрезаем по "__" + hex
  const modMatch = cls.match(/^(.+?)__[a-f0-9]{5,}/i);
  if (modMatch) return modMatch[1];
  // Хеш-суффикс: обрезаем по "-" + hex (6+)
  const hashMatch = cls.match(/^(.+?)-[a-f0-9]{6,}/i);
  if (hashMatch) return hashMatch[1];
  return cls;
}

function onHostMessage(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch (err) {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (message.t === 'cfg') {
    if (Number.isFinite(message.quietMs)) cfg.quietMs = Math.min(20000, Math.max(300, message.quietMs));
    cfg.sendSel = typeof message.sendSel === 'string' ? message.sendSel.slice(0, 300) : '';
    cfg.anchorSel = typeof message.anchorSel === 'string' ? message.anchorSel.slice(0, 300) : '';
    if (Number.isFinite(message.startId)) sessionFloor = Math.max(0, Math.round(message.startId)); // пол нумерации для якорного приёма
    cfg.hideSelectors = typeof message.hideSelectors === 'string' ? message.hideSelectors.slice(0, 2000) : '';
    cfg.endMark = typeof message.endMark === 'string' ? message.endMark.slice(0, 80) : '';
    cfg.endMarkRequired = message.endMarkRequired === true;
    hideSelectorList = splitCssSelectors(cfg.hideSelectors);
    hideConfiguredElements();
    composer = null;
    return;
  }
  if (message.t !== 'req' || !Object.prototype.hasOwnProperty.call(OPS, message.op)) return;
  let reply;
  try {
    reply = OPS[message.op](message);
  } catch (err) {
    reply = { ok: false, error: String(err && err.message).slice(0, 200) };
  }
  post({ t: 're', id: message.id, ...reply });
  // Поручение могло изменить поле ввода: запомнить набранное и заметить отправку.
  setTimeout(noteComposer, 0);
  scheduleScan();
}

// ───────────── запуск ─────────────

// Страховочный скан по таймеру. Наблюдатель мутаций не видит изменений внутри
// shadow root (для сайта на веб-компонентах новый ответ не вызовет ни одного
// события) и изменений атрибутами, а таймеры фоновой вкладки иногда тормозят.
// Раз в две секунды страница перепроверяется: текст изменился — это активность
// (скан и переоценка тишины); ждём ответа, а текст стоит — это уже повод
// объявить тишину и поискать ответ. Так появление блока не зависит только
// от событий наблюдателя.
function heartbeat() {
  heartbeatTimer = 0;
  const page = collectText();
  const text = page.text;
  if (text !== lastHeartbeatText) {
    lastHeartbeatText = text;
    onActivity();
  } else if (sentAt && !responseSent) {
    // Текст стоит на месте — переоценка тишины: маркер конца, приметы генерации,
    // поиск ответа. onQuiet сам запускает скан и объявляет тишину панелям.
    onQuiet();
  } else {
    scheduleScan();
  }
  // Диагностика и прокрутка на паузе, раз в две секунды. Ждём ответ: прижимаем
  // страницу к низу; если тишина стоит дольше предельного размышления, а блоков
  // на странице нет вообще — сообщаем панели: молча висящий обмен без объяснения
  // пользователь лечит вслепую перезагрузками вкладки. Ответа не ждём: осматриваем
  // оборванный блок (история после перезагрузки или чтение разговора).
  const waiting = sentAt > 0 && !responseSent;
  const stillMs = Date.now() - lastActivityAt;
  // Базовая линия (Раунд 58г): адрес без метки, ответа не ждём, страница стоит 3 секунды —
  // блоки, которые на ней уже есть, прошлые. Метка — их наибольший номер; новее — свежие.
  if (!(sentAt > 0) && stillMs >= 3000 && markFor(location.href) === null && text.includes(PC_MARK)) {
    setMark(location.href, maxBlockId(scanBlocks(text)));
  }
  if (waiting) {
    lastTail = page.nodes[page.nodes.length - 1] || null;
    pinBottom(lastTail);
    checkAnchorReception(); // такт проверки якоря для затихшей страницы: мутаций нет, а ответ мог уже готов
    if (noBlockDue(waiting, text.includes(PC_MARK), stillMs, STALL_MS, noblockPosted)) {
      noblockPosted = true;
      post({ t: 'noblock', href: location.href.slice(0, 300) });
    }
  }
  // Оборванный блок осматривается и при ожидании, и без него: свёрнутый сайтом ответ
  // одинаково невиден в живом обмене и в истории после перезагрузки (Раунд 57).
  checkTruncation(text, stillMs);
  heartbeatTimer = setTimeout(heartbeat, 2000);
}

/** Осмотр оборванного блока на паузе: последний блок начат и не закрыт, страница стоит
 * на месте дольше предела — живая печать страницу меняет, значит закрытия в разметке не
 * появится: сайт свернул или обрезал ответ. Пока блок не развернуть, принят он не будет. */
function checkTruncation(text, stillMs) {
  if (!text.includes(PC_MARK)) {
    truncatedPosted = false;
    return;
  }
  const blocks = scanBlocks(text);
  const last = blocks[blocks.length - 1];
  if (last && last.complete) {
    truncatedPosted = false;
    return;
  }
  if (!truncationDue(true, Boolean(last && !last.complete), stillMs, DIAGNOSIS_STILL_MS, truncatedPosted)) return;
  truncatedPosted = true;
  post({ t: 'truncated', partial: String((last && last.json) || '').slice(0, 200) });
}

function start() {
  webview.addEventListener('message', onHostMessage);
  const observer = new MutationObserver((records) => {
    hideConfiguredElements();
    const el = composer;
    // Изменения внутри поля ввода (пользователь печатает) — не «ответ ИИ».
    const outside = !el || records.some((record) => !el.contains(record.target));
    if (outside) onActivity();
    else scheduleScan();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  // Желание листать наблюдается на просмотре: события не перехватываются и не
  // отменяются, прокрутка и выделение на странице работают как работали.
  document.addEventListener('wheel', onScrollIntent, { passive: true, capture: true });
  document.addEventListener('touchstart', onScrollIntent, { passive: true, capture: true });
  document.addEventListener('keydown', onScrollIntent, true);
  document.addEventListener('focusin', (event) => {
    if (isEditable(event.target)) lastFocused = event.target;
  }, true);
  document.addEventListener('input', scheduleScan, true);
  // Эти обработчики срабатывают раньше обработчиков самого сайта.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') markTrigger();
  }, true);
  document.addEventListener('pointerdown', markTrigger, true);
  post({ t: 'hello', url: location.href });
  scheduleScan();
  heartbeatTimer = setTimeout(heartbeat, 2000);
  // Разовый прижим после открытия вкладки: сайт мог открыть разговор не с конца,
  // а ленивые списки рендерят только кадр — без прокрутки хвост разговора (последние
  // блоки) в разметку не попадает, и «история» после перезагрузки остаётся невидимой.
  setTimeout(() => {
    try {
      const page = collectText();
      pinBottom(page.nodes[page.nodes.length - 1] || null);
    } catch {
      // страница ещё собирается — прижим не обязателен
    }
  }, 1500);
}

// Нажат Enter или кнопка: возможно, сейчас уйдёт сообщение. Текст страницы запоминается
// сразу — до того, как сайт начнёт показывать ответ, — а что сообщение действительно ушло,
// станет ясно, когда поле опустеет (сайт очищает его не сразу, поэтому проверок несколько).
function markTrigger() {
  triggerAt = Date.now();
  const text = strip(composerText(findComposer()));
  if (text) {
    previousComposer = text;
    const page = collectText();
    pendingBefore = new WeakSet(page.nodes);
    pendingKeys = collectBlockKeys();
    // Пол нумерации снимается в момент нажатия: если ответ начнёт появляться раньше,
    // чем страница поймает опустевшее поле, его блоки в пол не попадут.
    pendingFloorId = maxBlockId(scanBlocks(page.text));
    pendingHref = location.href;
  }
  for (const delay of [50, 300, 1000, 2500]) setTimeout(noteComposer, delay);
}

if (document.documentElement && document.readyState !== 'loading') start();
else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
