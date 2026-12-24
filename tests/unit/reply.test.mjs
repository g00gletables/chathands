// Парсинг ответа модели в «Общении моделей»: реальные функции из собранного бандла.
// Агент работает на странице (нужен браузер), но эти функции чистые — их можно
// проверить в Node, извлекая из agent.bundle.js. Это страхует от регрессии: бандл
// проверяется тем же кодом, что исполняется на странице чата.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const bundle = readFileSync(join(ROOT, 'web', 'agent', 'agent.bundle.js'), 'utf8');

/** Извлекает исходник `function name(…) { … }` из бандла простым подсчётом скобок.
 * Трекинг строк и кавычек здесь не нужен и даже вреден: в regex-классах вида
 * `[ \t>*_`~#-]` стоят кавычки и бэктики, а в строках-шаблонах скобки всегда
 * сбалансированы (`${…}`). Извлечённый текст проверяется компиляцией: если скобки
 * сошлись раньше конца функции, в область попадут и соседние — они не мешают. */
function extractFn(name) {
  const at = bundle.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `в бандле нет функции ${name}`);
  let depth = 0;
  let end = -1;
  for (let i = bundle.indexOf('{', at); i < bundle.length; i += 1) {
    if (bundle[i] === '{') depth += 1;
    else if (bundle[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > 0, `у функции ${name} не найден конец`);
  const source = bundle.slice(at, end);
  new Function(`${source}; return ${name};`)(); // синтаксис извлечённого должен быть корректен
  return source;
}

const names = ['hashText', 'blockKey', 'lastMarkerLine', 'scanReply', 'hasOpenReply', 'markerGate', 'noBlockDue', 'truncationDue', 'commandIdOf', 'anchorIdOk', 'anchorAcceptDue'];
const fn = new Function(
  `${names.map(extractFn).join('\n')}; return { ${names.join(', ')} };`,
)();
const { lastMarkerLine, scanReply, blockKey, hasOpenReply, markerGate, noBlockDue, truncationDue, commandIdOf, anchorIdOk, anchorAcceptDue } = fn;

const promptFull = [
  'ChatHands ведёт между тобой и второй моделью последовательный диалог. Это обычное сообщение, не команда для компьютера.',
  'Тема: Нужен ли ИИ доступ к компьютеру',
  'Сейчас говорит Модель 1 (ChatGPT). Ты — Модель 1. Начни содержательный диалог по теме.',
  'ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.',
  'Не описывай автоматизацию и не выводи блоки команд ChatHands.',
].join('\n\n');
const reply1 = 'Реплика модели 1: доступ нужен, но с подтверждением опасных действий.';
const marker = (text) => `@@REPLY\n${text}\n@@END`;

test('маркер в строке инструкции не принимается за ответ', () => {
  assert.equal(scanReply(`${promptFull}\n\n${marker(reply1)}`), reply1);
});

test('маркеры ищутся снизу: последняя пара на странице', () => {
  const page = `${promptFull}\n\n${marker(reply1)}\n\n${marker('Реплика 2')}`;
  assert.equal(scanReply(page), 'Реплика 2');
});

test('текст в одной строке с маркером — начало реплики', () => {
  assert.equal(scanReply('Текст\n@@REPLY Привет, это ответ.\n@@END'), 'Привет, это ответ.');
  assert.equal(hasOpenReply('Текст\n@@REPLY Привет, это ответ.'), true, 'без @@END пара открыта');
});

test('оформленные маркеры (** @@REPLY **, > @@REPLY) тоже признаются', () => {
  assert.equal(scanReply('Текст\n**@@REPLY**\nОтвет\n**@@END**\nЕщё текст'), 'Ответ');
  assert.equal(scanReply('Текст\n> @@REPLY\nОтвет\n> @@END'), 'Ответ');
});

test('неразрывный пробел после маркера не прячет его (Gemini ставит &nbsp; сразу за @@END)', () => {
  // На Gemini после @@END стоит &nbsp; (кнопки ответа вставляют неразрывный пробел).
  // Класс [ \t] его не пропускал — маркер не узнавался, приём ответа стоял до
  // перезагрузки вкладки. \s пропускает все пустые знаки.
  const page = `${promptFull}\n\n@@REPLY\nРеплика с NBSP.\n@@END\u00a0`;
  assert.equal(scanReply(page), 'Реплика с NBSP.', 'реплика найдена');
  assert.equal(hasOpenReply(page), false, 'пара считается закрытой');
});

test('персональный маркер с кодом узнаётся с неразрывным пробелом после него', () => {
  const page = '@@PC {"id":"83703","steps":[["fs.list","."]]}\n\n@@END(0f3737)\u00a0';
  assert.ok(lastMarkerLine(page, '@@END(0f3737)', page.length, false) >= 0, 'маркер на своей строке найден');
  const inline = 'Текст @@END(0f3737) посреди строки';
  assert.equal(lastMarkerLine(inline, '@@END(0f3737)', inline.length, false), -1, 'посреди строки — по-прежнему не маркер');
  const tail = '@@END(0f3737) и текст дальше';
  assert.equal(lastMarkerLine(tail, '@@END(0f3737)', tail.length, false), -1, 'текст после маркера — не конец ответа');
  const nbspTail = '@@END(0f3737)\u00a0';
  assert.ok(lastMarkerLine(nbspTail, '@@END(0f3737)', nbspTail.length, false) >= 0, 'NBSP после маркера маркеру не мешает');
});

test('без завершённой пары ответа нет, но пара считается открытой', () => {
  const text = `${promptFull}\n\n@@REPLY\nпечатается…`;
  assert.equal(scanReply(text), '');
  assert.equal(hasOpenReply(text), true);
  assert.equal(hasOpenReply(`${text}\n@@END`), false);
  assert.equal(hasOpenReply('обычный текст без маркеров'), false);
  assert.equal(scanReply('обычный текст без маркеров'), '');
});

test('пока модель думает, снизу видна прошлая (уже отправленная) пара', () => {
  const page = `${promptFull}\n\n${marker(reply1)}\n\nПродолжай диалог. ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END.`;
  assert.equal(scanReply(page), reply1, 'снизу — прошлая пара; повтор отсекает postedReplies в onQuiet');
  assert.equal(hasOpenReply(page), false);
});

test('упомянутый @@END посреди тела ответа не обрывает реплику', () => {
  const page = `${promptFull}\n\n@@REPLY\nНачало реплики.\nНапоминание: последняя строка — @@END.\nКонец реплики.\n@@END`;
  assert.equal(scanReply(page), 'Начало реплики.\nНапоминание: последняя строка — @@END.\nКонец реплики.');
});

test('процитированная строка инструкции не мешает найти настоящую пару', () => {
  const page = `${promptFull}\n\nПрошлый ход выглядел так: «ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END.»\n\n${marker('Реплика 3')}`;
  assert.equal(scanReply(page), 'Реплика 3');
});

test('у разных ответов разные blockKey — фильтр повторов в onQuiet различает их', () => {
  assert.notEqual(blockKey(reply1), blockKey('Реплика модели 1: доступ нужен, но с ограничениями.'));
  assert.equal(blockKey(`  ${reply1}  `), blockKey(reply1), 'пробелы по краям не меняют ключ');
});

test('гейт маркера: маркер найден — блок отдаётся сразу, без устойчивости', () => {
  assert.deepEqual(markerGate(true, true, undefined, 1000, 12000), { deliver: true, grace: false });
  assert.deepEqual(markerGate(true, false, 0, 1000, 12000), { deliver: true, grace: false });
});

test('гейт маркера: без маркера блок держится, пока не простоит срок, потом отдаётся с пометкой grace', () => {
  assert.deepEqual(markerGate(false, true, undefined, 1000, 12000), { deliver: false, grace: false }, 'первое появление — только отсчёт');
  assert.deepEqual(markerGate(false, true, 1000, 8000, 12000), { deliver: false, grace: false }, 'младше срока — ждём');
  assert.deepEqual(markerGate(false, true, 1000, 13000, 12000), { deliver: true, grace: true }, 'простоял срок — отдаётся без маркера');
  assert.deepEqual(markerGate(false, true, 0, 12000, 12000), { deliver: true, grace: true }, 'ровно срок — уже отдаётся');
  assert.deepEqual(markerGate(false, false, 0, 13000, 12000), { deliver: false, grace: false }, 'не вооружено — гейт не работает (без ожидания sealed и так true)');
});

test('noBlockDue: молчание без блоков признаётся только у ждущего, неподвижного дольше предела и ещё не предупреждённого', () => {
  assert.equal(noBlockDue(true, false, 90000, 90000, false), true);
  assert.equal(noBlockDue(true, false, 89000, 90000, false), false, 'тишина ещё в пределах размышления');
  assert.equal(noBlockDue(true, true, 90000, 90000, false), false, 'блоки на странице есть — дело не в показе');
  assert.equal(noBlockDue(false, false, 90000, 90000, false), false, 'ответа не ждём');
  assert.equal(noBlockDue(true, false, 90000, 90000, true), false, 'уже предупреждено — не повторяем');
});

test('truncationDue: оборванный блок признаётся у не ждущего, с отметкой, без закрытия и после срока', () => {
  assert.equal(truncationDue(false, true, false, 12000, 12000, false), true);
  assert.equal(truncationDue(false, true, false, 11000, 12000, false), false, 'страница живая — модель может печатать');
  assert.equal(truncationDue(false, true, true, 12000, 12000, false), false, 'последний блок закрыт — обрыва нет');
  assert.equal(truncationDue(true, true, false, 12000, 12000, false), false, 'ждём ответ: обрыв покажет плашка тишины, не это');
  assert.equal(truncationDue(false, false, false, 12000, 12000, false), false, 'блоков на странице нет');
  assert.equal(truncationDue(false, true, false, 12000, 12000, true), false, 'уже предупреждено — не повторяем');
});

test('commandIdOf: номер команды извлекается из JSON блока, отсутствует или не число — NaN', () => {
  assert.equal(commandIdOf('@@PC {"id":"65662","steps":[["fs.write","x.txt","текст"]]}'), 65662);
  assert.equal(commandIdOf('@@PC {"id":7,"steps":[]}'), 7, 'число без кавычек тоже признаётся');
  assert.equal(commandIdOf('@@PC {"id":" 42 ","steps":[]}'), 42, 'пробелы вокруг номера сайт может добавить при показе');
  assert.equal(commandIdOf('@@PC {"steps":[]}'), NaN, 'номера нет');
  assert.equal(commandIdOf('@@PC {"id":"двенадцать"}'), NaN, 'не числовой номер не годен');
  assert.equal(commandIdOf(null), NaN, 'пустой блок');
});

test('anchorIdOk: без пола решает снимок страницы; с полом блоки прошлых сессий не годны', () => {
  assert.equal(anchorIdOk(65662, 0), true, 'пол неизвестен — годен любой (решает снимок)');
  assert.equal(anchorIdOk(NaN, 0), true, 'пол неизвестен — годен и блок без номера');
  assert.equal(anchorIdOk(66001, 66000), true, 'текущая сессия нумерации');
  assert.equal(anchorIdOk(66000, 66000), true, 'ровно стартовый номер — уже годен');
  assert.equal(anchorIdOk(65662, 66000), false, 'номер ниже стартового — прошлые сессии не принимаются');
  assert.equal(anchorIdOk(NaN, 66000), false, 'без номера при известном поле — не годен');
});

test('anchorAcceptDue: якорь судит только ждущего, видевшего занятость, с готовой кнопкой и не сработавший', () => {
  assert.equal(anchorAcceptDue(true, true, true, false), true);
  assert.equal(anchorAcceptDue(false, true, true, false), false, 'ответа не ждём');
  assert.equal(anchorAcceptDue(true, false, true, false), false, 'занятость не видели: сразу после отправки кнопка ещё «готова»');
  assert.equal(anchorAcceptDue(true, true, false, false), false, 'кнопка не вернулась к готовности');
  assert.equal(anchorAcceptDue(true, true, true, true), false, 'в этом ожидании якорь уже срабатывал');
});
