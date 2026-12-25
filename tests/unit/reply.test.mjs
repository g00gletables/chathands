// Парсинг ответа модели в «Общении моделей»: реальные функции из собранного бандла.
// Агент работает на странице (нужен браузер), но эти функции чистые — их можно
// проверить в Node, извлекая из agent.bundle.js. Это страхует от регрессии: бандл
// проверяется тем же кодом, что исполняется на странице чата.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanBlocks } from '../../web/shared/blocks.js';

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

const names = ['hashText', 'blockKey', 'lastMarkerLine', 'scanReply', 'markerGate', 'quietSeal', 'noBlockDue', 'truncationDue', 'commandIdOf', 'maxBlockId', 'idFreshDue', 'anchorIdOk', 'anchorAcceptDue'];
const fn = new Function(
  `const PC_MARK = '@@PC';\n${names.map(extractFn).join('\n')}; return { ${names.join(', ')} };`,
)();
const { lastMarkerLine, scanReply, blockKey, markerGate, quietSeal, noBlockDue, truncationDue, commandIdOf, maxBlockId, idFreshDue, anchorIdOk, anchorAcceptDue } = fn;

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

test('без завершённой пары ответа нет', () => {
  const text = `${promptFull}\n\n@@REPLY\nпечатается…`;
  assert.equal(scanReply(text), '');
  assert.equal(scanReply(`${text}\n@@END`) !== '', true);
  assert.equal(scanReply('обычный текст без маркеров'), '');
});

test('пока модель думает, снизу видна прошлая (уже отправленная) пара', () => {
  const page = `${promptFull}\n\n${marker(reply1)}\n\nПродолжай диалог. ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END.`;
  assert.equal(scanReply(page), reply1, 'снизу — прошлая пара; повтор отсекает postedReplies в onQuiet');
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

test('truncationDue: оборванный блок признаётся и при ожидании, и без него — с отметкой, без закрытия и после срока', () => {
  assert.equal(truncationDue(true, false, 12000, 12000, false), true, 'ждём ответ: свёрнутый сайт блок тоже диагностируется (Раунд 57)');
  assert.equal(truncationDue(true, false, 11000, 12000, false), false, 'страница живая — модель может печатать');
  assert.equal(truncationDue(true, true, 12000, 12000, false), false, 'последний блок закрыт — обрыва нет');
  assert.equal(truncationDue(false, false, 12000, 12000, false), false, 'блоков на странице нет');
  assert.equal(truncationDue(true, false, 12000, 12000, true), false, 'уже предупреждено — не повторяем');
});

test('quietSeal: якорь объявляет готовность без маркера; обязательный маркер держит тишину только до застоя', () => {
  assert.deepEqual(quietSeal(false, true, true, 1000, 90000), { sealed: true, hold: false }, 'якорь — конец ответа, маркер не обязателен (Раунд 57)');
  assert.deepEqual(quietSeal(true, false, true, 1000, 90000), { sealed: true, hold: false }, 'маркер найден — сразу');
  assert.deepEqual(quietSeal(true, true, true, 1000, 90000), { sealed: true, hold: false }, 'оба сигнала');
  assert.deepEqual(quietSeal(false, false, true, 1000, 90000), { sealed: false, hold: true }, 'нет маркера и якоря — тишина на паузе');
  assert.deepEqual(quietSeal(false, false, true, 90000, 90000), { sealed: false, hold: false }, 'застой отпускает паузу');
  assert.deepEqual(quietSeal(false, false, false, 1000, 90000), { sealed: false, hold: false }, 'без обязательного маркера паузы нет');
});

test('idFreshDue: свежесть по номеру — вооружен, номер больше предыдущего и не ниже пола', () => {
  assert.equal(idFreshDue(1001, 1000, 1000, true, true), true, 'следующий номер — свежий');
  assert.equal(idFreshDue(1001, 1001, 1000, true, true), false, 'номер не больше предыдущего — прошлое');
  assert.equal(idFreshDue(1000, 0, 1000, true, true), true, 'ровно стартовый номер — свежий');
  assert.equal(idFreshDue(999, 0, 1000, true, true), false, 'ниже пола инструкции — прошлые сессии');
  assert.equal(idFreshDue(1001, 1000, 1000, false, true), false, 'примета на месте, блок выше нашего сообщения');
  assert.equal(idFreshDue(1001, 1000, 1000, true, false), false, 'не вооружены — ответа не ждём');
  assert.equal(idFreshDue(NaN, 1000, 0, true, true), false, 'номера нет — решает старый путь');
  assert.equal(idFreshDue(1001, 1000, 0, true, true), true, 'пол инструкции неизвестен — решает порядок');
});

test('maxBlockId: наибольший номер среди завершённых блоков — пол нумерации страницы', () => {
  assert.equal(maxBlockId(scanBlocks('обычный текст без блоков')), 0, 'блоков нет — пол ноль');
  assert.equal(maxBlockId(scanBlocks('@@PC {"id":1001,"steps":[]} и @@PC {"id":1005,"steps":[]}')), 1005, 'берётся наибольший');
  assert.equal(maxBlockId(scanBlocks('@@PC {"id":"1003","steps":[]}')), 1003, 'строковый номер тоже годен');
  assert.equal(maxBlockId(scanBlocks('@@PC {"id":1009,"steps":[')), 0, 'незавершённый блок не учитывается');
  assert.equal(maxBlockId(scanBlocks('@@PC {"steps":[]}')), 0, 'блок без номера не учитывается');
  assert.equal(maxBlockId(scanBlocks('@@PC-RESULT {"id":5000,"ok":true}')), 0, 'результат — не блок');
  assert.equal(maxBlockId(null), 0, 'пустой ввод');
  assert.equal(maxBlockId([{ complete: true, json: '{"id":7,"steps":[]}' }]), 7, 'принимает готовые блоки напрямую');
});

test('lastMarkerLine: знаки после закрывающей скобки и перед маркером не мешают; буквы мешают', () => {
  const dotted = 'Ответ готов.\n@@END(0f3737).\n';
  assert.ok(lastMarkerLine(dotted, '@@END(0f3737)', dotted.length, false) >= 0, 'точка после скобки');
  const dash = '— @@END(0f3737)\n';
  assert.ok(lastMarkerLine(dash, '@@END(0f3737)', dash.length, false) >= 0, 'тире перед маркером');
  const quoted = '«@@END(0f3737)»\n';
  assert.ok(lastMarkerLine(quoted, '@@END(0f3737)', quoted.length, false) >= 0, 'кавычки вокруг маркера');
  const ellipsis = '…@@END(0f3737)…\n';
  assert.ok(lastMarkerLine(ellipsis, '@@END(0f3737)', ellipsis.length, false) >= 0, 'многоточие по краям');
  const letters = 'Готово @@END(0f3737) жди дальше\n';
  assert.equal(lastMarkerLine(letters, '@@END(0f3737)', letters.length, false), -1, 'буквы после маркера — не конец ответа');
});

test('scanReply с полом: пара выше нашей приметы — не ответ, ниже — ответ; без пола решает фильтр повторов', () => {
  const page = `${marker(reply1)}\n\nнаше сообщение\n\n${marker('Новая реплика')}`;
  const secondAt = page.lastIndexOf('@@REPLY');
  const floor = page.slice(0, secondAt).replace(/[\s\u00a0\u200b\ufeff]+/g, '').length;
  assert.equal(scanReply(page, floor), 'Новая реплика', 'пара ниже пола — ответ на это сообщение');
  assert.equal(scanReply(page, floor + 10000), '', 'пол за последней парой — ответа ещё нет, старая пара не уходит');
  assert.equal(scanReply(page), 'Новая реплика', 'без пола — как раньше, решает фильтр повторов в onQuiet');
  assert.equal(scanReply(page, -1), 'Новая реплика', 'отрицательный пол — фильтр выключен');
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

test('scanBlocks: незавершённый блок не прячет следующие — блок после него находится (Раунд 58)', () => {
  const found = scanBlocks('@@PC {"id":"49583","steps":[["fs.write","a","обрыв ответа"]] хвост страницы @@PC {"id":"49584","steps":[]}');
  assert.equal(found.length, 2, 'оба блока найдены');
  assert.equal(found[0].complete, false, 'первый не закрыт');
  assert.equal(found[1].complete, true, 'второй закрыт');
  assert.equal(commandIdOf(found[1].json), 49584, 'это блок 49584');
});
