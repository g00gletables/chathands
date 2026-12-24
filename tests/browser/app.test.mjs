// Панель, сценарий страницы чата и песочница в настоящем браузере — весь путь
// «блок на странице → решение → выполнение → результат в поле чата» на учебной странице.
// Хост заменён моделью (tests/fake-host.mjs). Браузер: Chrome, Chromium или Edge
// (переменная CHATHANDS_CHROME задаёт путь); если его нет, тесты пропускаются.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openApp, closeBrowser, getBrowser, fenced, waitFor, CHAT_URL } from './harness.mjs';

const available = Boolean(await getBrowser());
after(closeBrowser);

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = (text) => text.split('\n').filter((line) => line.startsWith('@@PC-RESULT ')).map((line) => JSON.parse(line.slice(12)));

function scenario(name, options, body) {
  test(name, { skip: available ? false : 'браузер не найден (задайте CHATHANDS_CHROME)', timeout: 60000 }, async () => {
    const app = await openApp(options);
    try {
      await body(app);
      assert.deepEqual(app.problems, [], 'ошибок на страницах нет');
      assert.deepEqual(app.blocked, [], 'страницы не обращались в сеть');
    } finally {
      await app.close();
    }
  });
}

scenario('первый запуск: панель открывается без ошибок и открывает сайт чата', { seed: false }, async (app) => {
  assert.equal(await app.ui('.workspace .path'), 'C:\\FakeWork');
  assert.equal(await app.panel.evaluate('document.querySelector("[data-act=mode-manual]").getAttribute("aria-pressed")'), 'true');
  assert.match(await app.ui('.blocks'), /Блоков команд пока нет/);
  assert.equal(await app.panel.evaluate('document.querySelectorAll("[data-act=profile] option").length'), 14);
  assert.equal(await app.chat.evaluate('location.href'), 'https://chatgpt.com/');
  assert.match(await app.ui('.top .url'), /Учебный чат|chatgpt\.com/);
  assert.equal(await app.panel.evaluate('document.querySelector("[data-act=prompt-start]").className'), 'primary', 'при первом запуске главная кнопка — инструкция для ИИ');
  assert.equal(await app.has('[data-act="scenario-dialogue"]'), false, 'экспериментальные режимы скрыты в основном интерфейсе');
  await app.click('settings');
  assert.equal(await app.has('[data-act="experimental-modes"]'), true, 'экспериментальные режимы включаются в настройках');
  await app.panel.evaluate('(() => { const e = document.querySelector("[data-act=experimental-modes]"); e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await waitFor(() => app.has('[data-act="scenario-dialogue-setting"]'), { label: 'сценарии стали доступны после включения экспериментов' });
  await app.click('scenario-dialogue-setting');
  await waitFor(() => app.has('[data-act="dialogue-model-a"]'), { label: 'режим диалога показывает выбор первой модели' });
  assert.equal(await app.panel.evaluate('document.querySelector("[data-act=dialogue-pause]").value'), '1', 'пауза между ответами начинается с одной секунды');
  await app.panel.evaluate('(() => { const e = document.querySelector(".dialogue .check input"); e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await waitFor(() => app.has('[data-act="council-replies-dec"]'), { label: 'режим Совета показывает степпер ответов' });
  assert.match(await app.ui('.dialogue'), /Тема конкретного запроса Совету/);
  // Возврат в режим задач: отдельной кнопки сценариев в настройках больше нет,
  // задачи возвращаются снятием галочки экспериментов. Карточка диалога при этом
  // скрывается (hidden), а не удаляется из разметки — ждём именно скрытия.
  await app.panel.evaluate('(() => { const e = document.querySelector("[data-act=experimental-modes]"); e.checked = false; e.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await waitFor(() => app.panel.evaluate('document.querySelector(".dialogue")?.hidden === true'), { label: 'возврат в режим задач' });
  await app.click('settings');
  app.host.state.pick = 'D:\\AgentWorkspace';
  await app.click('choose-root');
  await waitFor(async () => /AgentWorkspace/i.test(await app.ui('.workspace .path')), { label: 'выбранная рабочая папка показана в панели' });
});

scenario('ручной режим: блок ждёт нажатия, выполняется, результат уходит в чат', {}, async (app) => {
  await app.script(fenced({ id: '1', steps: [['fs.write', 'привет.txt', 'проверка'], ['fs.read', 'привет.txt']] }), 'Готово, файл создан.');
  await app.userTypes('создай файл привет.txt и прочитай его');
  await app.waitEntry(1, 'waiting');
  assert.equal(existsSync(join(app.host.state.ws, 'привет.txt')), false, 'до нажатия ничего не сделано');
  assert.match(await app.ui('.entry'), /Записать файл: привет\.txt[\s\S]*Прочитать файл: привет\.txt/);
  await app.click('run');
  await app.waitEntry(1, 'done');
  const sent = await app.waitSent(2);
  assert.equal(readFileSync(join(app.host.state.ws, 'привет.txt'), 'utf8'), 'проверка');
  const [reply] = results(sent[1]);
  assert.deepEqual([reply.id, reply.ok, reply.steps[1].out], ['1', true, 'проверка']);
  await waitFor(() => app.chat.evaluate('document.getElementById("log").textContent.includes("Готово, файл создан.")'), { label: 'ИИ ответил на результат' });
  assert.equal((await app.entries()).length, 1, 'строка результата на странице не стала новым блоком');
  assert.equal(await app.has('.ask'), false);
});

scenario('инструкция для ИИ: образец из неё не выполняется', { mode: 'auto' }, async (app) => {
  await app.script('Понял, жду задачу.');
  await app.click('prompt-start');
  const sent = await app.waitSent(1);
  assert.match(sent[0], /^Дальнейшее общение в этом чате ведётся по протоколу ChatHands/);
  assert.ok(sent[0].length > 3000, 'инструкция вставлена целиком');
  // Образец записи в инструкции — «@@PC {...}» без id и steps: карточки он не создаёт
  // вовсе (проверено модульным тестом), в ответ ничего не отправляется.
  await pause(900);
  assert.deepEqual(await app.entries(), [], 'пустой образец не создаёт карточку');
  assert.deepEqual(await app.sent(), sent, 'в ответ на образец ничего не отправлено');
});

scenario('авто в папке: цепочка из двух ходов без участия пользователя', { mode: 'auto' }, async (app) => {
  await app.script(
    fenced({ id: 'a', steps: [['fs.mkdir', 'src'], ['fs.write', 'src/a.txt', 'первый ход']] }),
    fenced({ id: 'b', steps: [['fs.read', 'src/a.txt'], ['fs.append', 'src/a.txt', ' + второй']] }, 'Теперь проверю.'),
    'Всё готово.',
  );
  await app.userTypes('сделай в два приёма');
  const sent = await app.waitSent(3, 15000);
  assert.deepEqual(results(sent[1]).map((r) => [r.id, r.ok]), [['a', true]]);
  assert.deepEqual(results(sent[2]).map((r) => [r.id, r.ok, r.steps[0].out]), [['b', true, 'первый ход']]);
  assert.equal(readFileSync(join(app.host.state.ws, 'src', 'a.txt'), 'utf8'), 'первый ход + второй');
  assert.deepEqual(await app.entries(), [{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }]);
  await waitFor(() => app.chat.evaluate('document.getElementById("log").textContent.includes("Всё готово.")'), { label: 'разговор дошёл до конца' });
});

scenario('полуавто: о записи спрашивают; отказ возвращается ИИ', { mode: 'semi' }, async (app) => {
  writeFileSync(join(app.host.state.ws, 'data.txt'), 'исходное');
  await app.script(fenced({ id: 's1', steps: [['fs.read', 'data.txt'], ['fs.write', 'data.txt', 'новое'], ['fs.delete', 'data.txt']], onError: 'continue' }));
  await app.userTypes('замени и удали');
  await waitFor(() => app.has('.ask'), { label: 'вопрос о записи' });
  assert.match(await app.ui('.ask'), /Блок s1 просит разрешения[\s\S]*Записать файл[\s\S]*data\.txt/);
  assert.equal(await app.has('.ask [data-act="approve-all"]'), true);
  await app.click('reject');
  await waitFor(async () => /Удалить в корзину/.test(await app.ui('.ask')), { label: 'вопрос об удалении' });
  await app.click('approve');
  const sent = await app.waitSent(2);
  assert.deepEqual(results(sent[1])[0].steps.map((s) => (s.ok ? 'ok' : s.error)), ['ok', 'denied', 'ok']);
  assert.equal(existsSync(join(app.host.state.ws, 'data.txt')), false);
  assert.ok(app.host.state.attention >= 1, 'окно просило внимания');
});

scenario('старые блоки и блоки чужого разговора сами не выполняются', { mode: 'auto' }, async (app) => {
  // Блок был в разговоре до того, как из этого окна что-либо отправили.
  await app.chat.evaluate(`window.addHistory('ai', ${JSON.stringify(fenced({ id: 'old', steps: [['fs.write', 'old.txt', 'x']] }))}), true`);
  await app.waitEntry('old', 'history');
  // Пользователь отправил сообщение и перешёл в другой разговор (страница не перезагружается).
  await app.userTypes('привет');
  await app.waitSent(1);
  await app.chat.evaluate('document.getElementById("new-chat").click(), true');
  await app.chat.evaluate(`window.addHistory('user', 'давний вопрос'), window.addHistory('ai', ${JSON.stringify(fenced({ id: 'other', steps: [['fs.write', 'other.txt', 'x']] }))}), true`);
  await app.waitEntry('other', 'history');
  await pause(900);
  assert.deepEqual(await app.sent(), ['привет']);
  assert.equal(existsSync(join(app.host.state.ws, 'old.txt')) || existsSync(join(app.host.state.ws, 'other.txt')), false);
  // Вручную — можно.
  await app.click('run', '.entry[data-id="other"]');
  await app.waitEntry('other', 'done');
  assert.equal(existsSync(join(app.host.state.ws, 'other.txt')), true);
});

scenario('поле ввода занято: результат не теряется', { mode: 'auto', quietMs: 2000 }, async (app) => {
  // Пауза тишины 2 с: у теста есть заведомо достаточное окно, чтобы вставить черновик
  // между «блок выполнен» и отправкой результата.
  await app.script(fenced({ id: 'u1', steps: [['fs.list']] }));
  await app.userTypes('покажи файлы');
  await app.waitEntry('u1', 'done');
  // Пока ИИ допечатывает ответ, пользователь начал набирать следующий вопрос.
  await app.chat.evaluate('document.getElementById("input").focus()');
  await app.chat.send('Input.insertText', { text: 'мой черновик' });
  await waitFor(() => app.has('.unsent'), { label: 'сообщение о не отправленном результате' });
  assert.match(await app.ui('.unsent'), /в поле ввода уже есть текст[\s\S]*@@PC-RESULT/);
  assert.equal(await app.chat.evaluate('document.getElementById("input").textContent'), 'мой черновик');
  assert.deepEqual(await app.sent(), ['покажи файлы']);
  await app.chat.evaluate('document.getElementById("input").textContent = "", true');
  await app.click('unsent-send');
  const sent = await app.waitSent(2);
  assert.equal(results(sent[1])[0].id, 'u1');
  await waitFor(async () => !(await app.has('.unsent')), { label: 'сообщение убрано' });
});

scenario('сайт с обычным текстовым полем (textarea)', { mode: 'auto', chatQuery: '?input=textarea' }, async (app) => {
  assert.equal(await app.chat.evaluate('document.getElementById("input").tagName'), 'TEXTAREA');
  await app.script(fenced({ id: 't1', steps: [['fs.write', 'из textarea.txt', 'строка 1\nстрока 2']] }), 'Готово.');
  await app.userTypes('запиши файл');
  const sent = await app.waitSent(2);
  assert.deepEqual(results(sent[1]).map((r) => [r.id, r.ok]), [['t1', true]]);
  assert.equal(readFileSync(join(app.host.state.ws, 'из textarea.txt'), 'utf8'), 'строка 1\r\nстрока 2');
});

scenario('«Стоп»: выполнение прерывается, в чат ничего не уходит', { mode: 'auto', policy: 'allow' }, async (app) => {
  app.host.state.runHandler = () => new Promise(() => {});
  await app.script(fenced({ id: 'r1', steps: [['fs.write', 'до.txt', '1'], ['run', 'ping -n 30 127.0.0.1'], ['fs.write', 'после.txt', '2']] }));
  await app.userTypes('запусти долгую команду');
  await app.waitEntry('r1', 'running');
  await waitFor(() => app.has('[data-act="stop"]'), { label: 'кнопка «Стоп»' });
  await app.click('stop');
  await app.waitEntry('r1', 'stopped');
  await pause(1200);
  assert.deepEqual(await app.sent(), ['запусти долгую команду']);
  assert.equal(app.host.state.runs.size, 0, 'программа остановлена');
  assert.equal(existsSync(join(app.host.state.ws, 'после.txt')), false);
  assert.equal(await app.has('[data-act="stop"]'), false);
});

scenario('прокрутка не оживляет остановленный обмен: старый блок выше отправленного — история', { mode: 'auto' }, async (app) => {
  await app.script(fenced({ id: 'z1', steps: [['fs.write', 'z.txt', 'первый']] }));
  // В инструкции есть длинное слово: по нему отправленное сообщение узнаётся на странице.
  await app.userTypes('настроитьпринтер и остановить обмен');
  await app.waitEntry('z1', 'done');
  await app.waitSent(2);
  await waitFor(() => app.has('[data-act="stop"]'), { label: 'кнопка «Остановить» доступна после начала обмена' });
  await app.click('stop');
  await waitFor(async () => !(await app.has('[data-act="stop"]')), { label: 'обмен остановлен' });
  // Прокрутка достаёт из истории старый блок: узел на странице новый, но стоит выше
  // отправленного сообщения — это прошлое, а не новая команда ИИ.
  await app.chat.evaluate(`(() => { const el = window.addHistory('ai', ${JSON.stringify(fenced({ id: 'ghost', steps: [['fs.write', 'ghost.txt', 'старое']] }))}); document.getElementById('log').prepend(el); return true; })()`);
  await app.waitEntry('ghost', 'history');
  await pause(1200);
  assert.equal((await app.sent()).length, 2, 'за старый блок в чат ничего не отправлено');
  assert.equal(existsSync(join(app.host.state.ws, 'ghost.txt')), false, 'старый блок не выполнялся');
  // Настоящая новая команда от ИИ при остановленной автоматике не выполняется:
  // «Стоп» — предохранитель, снимается только явным действием пользователя.
  await app.chat.evaluate(`window.addHistory('ai', ${JSON.stringify(fenced({ id: 'late', steps: [['fs.write', 'late.txt', 'новое']] }))}), true`);
  await app.waitEntry('late', 'stopped');
  await pause(1200);
  assert.equal((await app.sent()).length, 2, 'за новую команду в чат ничего не отправлено');
  assert.equal(existsSync(join(app.host.state.ws, 'late.txt')), false, 'новый блок при остановке не выполнялся');
  // «Продолжить» снимает предохранитель; остановленные блоки запускаются вручную,
  // и только тогда результат уходит в чат.
  await app.click('resume');
  await app.click('run', '.entry[data-id="late"]');
  await app.waitEntry('late', 'done');
  const sent = await app.waitSent(3, 15000);
  assert.equal(results(sent[2])[0].id, 'late');
  assert.equal(existsSync(join(app.host.state.ws, 'late.txt')), true);
});

scenario('шаг js в настоящей песочнице; страница .html — только после вопроса; длинный код виден целиком', { mode: 'auto' }, async (app) => {
  writeFileSync(join(app.host.state.ws, 'числа.csv'), 'a,1\nb,2\nc,39\n');
  const filler = Array.from({ length: 700 }, (_, i) => `// строка пояснения ${i}`).join('\n');
  const code = `${filler}\nconst rows = (await pc.read('числа.csv')).trim().split('\\n');\nconst sum = rows.reduce((n, row) => n + Number(row.split(',')[1]), 0);\nconsole.log('строк', rows.length);\nawait pc.write('p.html', '<p>' + sum + '</p>');\nreturn sum; // КОНЕЦ-КОДА`;
  assert.ok(code.length > 9000);
  // Учебный «ИИ» печатает по несколько знаков; длинный блок пусть выдаёт крупными кусками.
  await app.chat.evaluate('window.aiChunk = 700, true');
  await app.script(fenced({ id: 'w1', steps: [['js', code], ['open', 'p.html']] }));
  await app.userTypes('посчитай и покажи');
  await waitFor(() => app.has('.ask'), { label: 'вопрос об открытии страницы', timeoutMs: 15000 });
  assert.match(await app.ui('.ask'), /Открыть страницу в браузере[\s\S]*p\.html[\s\S]*страница откроется в браузере и сможет обращаться к сети/);
  assert.equal(await app.has('.ask [data-act="approve-all"]'), false, '«разрешить всё» для страниц не предлагается');
  assert.equal(readFileSync(join(app.host.state.ws, 'p.html'), 'utf8'), '<p>42</p>', 'код в песочнице отработал без вопросов');
  await app.click('details', '.entry[data-id="w1"]');
  await waitFor(() => app.has('.entry[data-id="w1"] .arg-value'), { label: 'подробности блока' });
  const shown = await app.panel.evaluate('document.querySelector(".entry[data-id=w1] .arg-value").textContent');
  assert.equal(shown, code, 'код показан целиком, а не начало и конец');
  await app.click('approve');
  const sent = await app.waitSent(2);
  const [reply] = results(sent[1]);
  assert.deepEqual([reply.ok, reply.steps[0].out, reply.steps[0].log, reply.steps[1].ok], [true, '42', 'строк 3', true]);
  assert.deepEqual(app.host.state.opened, ['p.html']);
});

scenario('неверный блок: объяснение уходит ИИ само, даже в ручном режиме', {}, async (app) => {
  await app.script('```\n@@PC {"id":"x1","steps":[["fs.reed","a.txt"]]}\n```', 'Исправляюсь.');
  await app.userTypes('прочитай файл');
  await app.waitEntry('x1', 'invalid');
  const sent = await app.waitSent(2);
  const [reply] = results(sent[1]);
  assert.deepEqual([reply.id, reply.ok, reply.error], ['x1', false, 'bad_block']);
  assert.match(reply.msg, /нет команды «fs\.reed»/);
  assert.match(await app.ui('.entry'), /неверный блок[\s\S]*нет команды/);
});

scenario('текст со страницы чата попадает в панель только как текст', {}, async (app) => {
  const id = '<img src=x onerror=alert(1)>';
  await app.script(fenced({ id, steps: [['fs.write', '<b>жирный</b>.txt', '<script>alert(2)</script>']] }));
  await app.userTypes('проверка разметки');
  await waitFor(async () => (await app.entries()).length === 1, { label: 'блок появился' });
  assert.equal(await app.panel.evaluate('document.querySelectorAll("#app img, #app b:not(.entry-head b), #app script").length'), 0);
  assert.equal(await app.panel.evaluate('document.querySelector(".entry").dataset.id'), id);
  assert.match(await app.ui('.entry'), /<img src=x onerror=alert\(1\)>/);
  // Недопустимый знак в имени файла отклонён ещё до вопроса: блок проверен, шаг вернёт ошибку.
  await app.click('run');
  const sent = await app.waitSent(2);
  assert.equal(results(sent[1])[0].steps[0].error, 'bad_char');
});

scenario('оборванный блок: пользователь видит его и может сообщить ИИ', {}, async (app) => {
  await app.script('Начинаю.\n```\n@@PC {"id":"p1","steps":[["fs.write","a.txt","текст без конца', 'Присылаю заново.');
  await app.userTypes('запиши файл');
  await waitFor(() => app.has('.partial'), { label: 'сообщение об оборванном блоке' });
  assert.match(await app.ui('.partial'), /ИИ начал блок команд и не закончил его[\s\S]*"id":"p1"/);
  assert.deepEqual(await app.entries(), []);
  await app.click('prompt-partial');
  const sent = await app.waitSent(2);
  assert.match(sent[1], /оборван/);
});

scenario('блоки обрабатываются только после конца ответа @@END', { mode: 'auto' }, async (app) => {
  // Инструкция выдаёт токен конца ответа; печать ИИ не считается законченной, пока на
  // странице не появился свой @@END(токен) ниже последнего блока.
  await app.click('prompt-start');
  const instruction = (await app.waitSent(1))[0];
  const token = /@@END\(([a-z0-9]+)\)/.exec(instruction)?.[1] ?? '';
  assert.ok(token, 'инструкция содержит токен конца ответа');
  // ИИ написал блок, но конец ответа ещё не написал: блок не обрабатывается — ни карточки,
  // ни выполнения. Промежуточные куски печати больше не дают карточек «неверный блок».
  const block = fenced({ id: 's1', steps: [['fs.write', 'seal.txt', 'готово']] });
  await app.script(block);
  await app.userTypes('запиши файл');
  await app.waitSent(2);
  await pause(1500);
  assert.deepEqual(await app.entries(), [], 'без конца ответа карточек нет');
  assert.equal(existsSync(join(app.host.state.ws, 'seal.txt')), false, 'команда не выполнялась');
  // ИИ дописал конец ответа — маркер ниже блока закрывает приём: блок обрабатывается,
  // выполняется, результат уходит в чат.
  await app.chat.evaluate(`window.aiSay(${JSON.stringify(`@@END(${token})`)}), true`);
  await app.waitEntry('s1', 'done', 15000);
  assert.equal(existsSync(join(app.host.state.ws, 'seal.txt')), true);
  const sent = await app.waitSent(3, 15000);
  assert.deepEqual(results(sent[2]).map((r) => [r.id, r.ok]), [['s1', true]]);
  assert.deepEqual(await app.entries(), [{ id: 's1', status: 'done' }]);
});

scenario('конец ответа по маркеру: результат вставляется сразу, не дожидаясь примет покоя', { mode: 'auto' }, async (app) => {
  // Как обновлённый Qwen после готового ответа: кнопка покоя видна, но не активна.
  // Без маркера доставка ждала бы её активации 15 секунд (запас якоря); маркер
  // @@END(токен) — модель сама объявила готовность: результат уезжает немедленно,
  // и якорь при этом даже не опрашивается.
  await app.click('prompt-start');
  const instruction = (await app.waitSent(1))[0];
  const token = /@@END\(([a-z0-9]+)\)/.exec(instruction)?.[1] ?? '';
  assert.ok(token, 'инструкция содержит токен конца ответа');
  // Неактивная кнопка-якорь появляется после инструкции — как у Qwen после ответа.
  await app.chat.evaluate('(() => { const b = document.createElement("button"); b.className = "rest-anchor"; b.textContent = "отправить"; b.disabled = true; document.getElementById("form").append(b); })()');
  // Счётчик опросов якоря: доставка результата с маркером не должна его увеличить.
  await app.chat.evaluate('(() => { const orig = window.__hostDeliver; window.__anchorAsked = 0; window.__hostDeliver = (text) => { try { const m = JSON.parse(text); if (m.t === "req" && m.op === "anchorReady") window.__anchorAsked += 1; } catch {} orig(text); }; })()');
  const askedBefore = await app.chat.evaluate('window.__anchorAsked');
  // Ответ ИИ: блок команд и сразу маркер конца — одним сообщением, как у настоящей модели.
  await app.script(`${fenced({ id: 's2', steps: [['fs.write', 'fast.txt', 'готово']] })}\n@@END(${token})`);
  await app.userTypes('запиши файл');
  await app.waitEntry('s2', 'done', 10000);
  await app.waitSent(3, 10000);
  assert.equal(existsSync(join(app.host.state.ws, 'fast.txt')), true);
  assert.deepEqual(results((await app.sent())[2]).map((r) => [r.id, r.ok]), [['s2', true]]);
  assert.equal(await app.chat.evaluate('window.__anchorAsked'), askedBefore, 'доставка результата не опрашивала якорь: готовность объявила модель маркером');
});

scenario('смена подключения и настройки', { seed: false }, async (app) => {
  // Выбор другого подключения: страница чата переходит на его адрес.
  await app.panel.evaluate('(() => { const s = document.querySelector("[data-act=profile]"); s.value = "claude"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await waitFor(async () => (await app.chat.evaluate('location.href').catch(() => '')) === 'https://claude.ai/', { label: 'страница чата перешла на адрес подключения' });
  await waitFor(async () => !(await app.has('.top .hint')), { label: 'сценарий новой страницы вышел на связь' });
  // Режим и ширина панели сохраняются.
  await app.click('mode-semi');
  await app.click('settings');
  assert.equal(await app.has('input[name="autoSend"]'), false, 'переключателя автоотправки больше нет');
  assert.equal(await app.has('input[name="autoClearOnProfileChange"]'), true, 'настройка автоочистки доступна');
  assert.equal(await app.has('input[name="panelWidth"]'), false, 'ширина панели регулируется перетаскиванием разделителя, а не настройкой');
  assert.equal(await app.has('input[name="uiScale"]'), true, 'масштаб интерфейса регулируется в настройках');
  assert.equal(await app.has('input[name="fontSize"]'), true, 'размер шрифта регулируется в настройках');
  await app.panel.evaluate('window.confirm = () => true');
  await app.click('clear-browser-data');
  // Своя модалка вместо системного confirm(): подтверждаем её кнопкой «Да».
  await app.click('confirm-yes');
  await waitFor(() => app.host.state.browserDataClears === 1, { label: 'очистка профиля передана хосту' });
  await app.panel.evaluate('document.scrollingElement.scrollTop = 700');
  const scrollBeforeEdit = await app.panel.evaluate('document.scrollingElement.scrollTop');
  await app.click('profile-edit');
  await waitFor(() => app.has('.editor'), { label: 'форма редактирования профиля' });
  // Полная форма правки: все поля видны сразу; усилители (селекторы поля ввода и
  // ответов) убраны (Раунд 54) — остаются скрытие, вставка, отправка и пауза тишины.
  assert.equal(await app.has('.editor input[name="outputSel"]'), false, 'селектора ответов в форме больше нет');
  assert.equal(await app.has('.editor input[name="inputSel"]'), false, 'селектора поля ввода в форме больше нет');
  const scrollAfterEdit = await app.panel.evaluate('document.scrollingElement.scrollTop');
  assert.ok(scrollBeforeEdit > 0, 'страница настроек прокручена до проверки');
  assert.ok(scrollAfterEdit >= scrollBeforeEdit - 2, 'редактирование не сбрасывает прокрутку вверх');
  await app.click('profile-cancel');
  // Новое подключение через форму: она короткая — только название и адрес (раунд 30),
  // тонкие настройки делаются кнопкой «Изменить» после сохранения.
  await app.click('profile-add');
  assert.equal(await app.has('.editor input[name="outputSel"]'), false, 'короткая форма без тонких настроек');
  await app.panel.evaluate('(() => { const set = (name, value) => { const el = document.querySelector(`.editor input[name=${name}]`); el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); }; set("name", "Мой чат"); set("url", "https://my.example/chat"); })()');
  await app.click('profile-save');
  await waitFor(async () => (await app.panel.evaluate('[...document.querySelectorAll("[data-act=profile] option")].map((o) => o.textContent)')).includes('Мой чат'), { label: 'подключение появилось в списке' });
  const stored = async (key) => {
    const text = (await app.call('store.get', key))[0];
    return text ? JSON.parse(text) : null;
  };
  const saved = await waitFor(async () => {
    const value = await stored('settings');
    return value && value.mode === 'semi' ? value : null;
  }, { label: 'настройки сохранены' });
  assert.deepEqual([saved.mode, saved.profileId], ['semi', 'claude']);
  const profiles = await waitFor(async () => {
    const value = await stored('profiles');
    return value && value.length === 14 ? value : null;
  }, { label: 'подключения сохранены' });
  assert.equal(profiles.at(-1).url, 'https://my.example/chat');
  assert.equal(profiles.length, 14);
  // Запуск программ включается только через окно Windows: отказ в нём возвращает список на место.
  const pick = (value) => app.panel.evaluate(`(() => { const s = document.querySelector("[data-act=run-policy]"); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const shown = () => app.panel.evaluate('document.querySelector("[data-act=run-policy]").value');
  await pick('ask');
  await waitFor(() => app.host.state.asked.length === 1, { label: 'вопрос в окне Windows' });
  await waitFor(async () => (await shown()) === 'deny', { label: 'после отказа правило прежнее' });
  app.host.state.confirms.push(true);
  await pick('ask');
  // Подсказка правила видна только в «?» (title) — надёжный признак успеха: состояние хоста,
  // затем панель показывает новое правило в списке.
  await waitFor(() => app.host.state.policy === 'ask', { label: 'правило изменено' });
  await waitFor(async () => (await shown()) === 'ask', { label: 'панель показывает новое правило' });
  assert.equal(await shown(), 'ask');
  assert.equal(app.host.state.policy, 'ask');
  // Негодный адрес не сохраняется.
  await app.click('profile-add');
  await app.panel.evaluate('(() => { const el = document.querySelector(".editor input[name=url]"); el.value = "javascript:alert(1)"; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
  await app.click('profile-save');
  await waitFor(async () => /Адрес должен начинаться/.test(await app.ui('.editor')), { label: 'объяснение про адрес' });
  assert.equal(JSON.parse((await app.call('store.get', 'profiles'))[0]).length, 14);
});

scenario('общение: две модели чередуются, ответы извлекаются по маркерам и якорю', {
  chatQuery: '?autoresponse=1&threaded=dialogue',
  profiles: [
    { id: 'model-a', name: 'Модель 1', url: CHAT_URL, anchorSel: '#send', quietMs: 300 },
    { id: 'model-b', name: 'Модель 2', url: `${CHAT_URL}second`, anchorSel: '#send', quietMs: 300 },
  ],
  settings: { experimentalModes: true, interactionMode: 'dialogue', dialogueProfileA: 'model-a', dialogueProfileB: 'model-b', profileId: 'model-a', dialoguePauseSeconds: 1 },
}, async (app) => {
  await waitFor(() => app.has('[data-act="dialogue-topic"]'), { label: 'поле темы диалога' });
  await app.panel.evaluate('(() => { const e = document.querySelector("[data-act=dialogue-topic]"); e.value = "Почему важно проверять источники?"; e.dispatchEvent(new Event("input", { bubbles: true })); })()');
  await app.click('dialogue-start');
  await waitFor(() => app.panel.evaluate('document.querySelectorAll(".dialogue-feed .chat-msg").length >= 2'), { label: 'получены ответы обеих моделей', timeoutMs: 15000 });
  const turns = await app.panel.evaluate('[...document.querySelectorAll(".dialogue-feed .chat-msg")].map((e) => e.querySelector(".chat-author b").textContent)');
  assert.deepEqual(turns.slice(-2), ['Модель 1', 'Модель 2']);
  await waitFor(() => app.host.state.navigated.some(([action, url]) => action === 'open' && url.startsWith('https://chat.test/c/root-dialogue')), { label: 'при возврате модель получает исходный URL беседы', timeoutMs: 10000 });
  await app.click('dialogue-stop');
  await waitFor(() => app.has('[data-act="dialogue-start"]'), { label: 'диалог можно остановить' });
});

scenario('Совет: по теме выполняет ограниченный запрос и показывает итоговую склонность', {
  chatQuery: '?autoresponse=1',
  profiles: [
    { id: 'council-a', name: 'Участник 1', url: CHAT_URL, anchorSel: '#send', quietMs: 300 },
    { id: 'council-b', name: 'Участник 2', url: `${CHAT_URL}second`, anchorSel: '#send', quietMs: 300 },
  ],
  settings: { experimentalModes: true, interactionMode: 'dialogue', dialogueIsCouncil: true, dialogueProfileA: 'council-a', dialogueProfileB: 'council-b', profileId: 'council-a', dialoguePauseSeconds: 1 },
}, async (app) => {
  await waitFor(() => app.has('[data-act="dialogue-start"]'), { label: 'кнопка запроса Совету' });
  assert.match(await app.ui('.dialogue'), /Тема конкретного запроса Совету/);
  assert.equal(await app.panel.evaluate('document.querySelector(".stepper-value").textContent'), '2', 'число ответов у каждой модели показывается степпером');
  await app.panel.evaluate('(() => { const e = document.querySelector("[data-act=dialogue-topic]"); e.value = "Нужно ли внедрять изменение?"; e.dispatchEvent(new Event("input", { bubbles: true })); })()');
  await app.click('dialogue-start');
  await waitFor(() => app.panel.evaluate('document.querySelector(".dialogue .chat-msg.final") !== null'), { label: 'Совет сформировал итог с заданным числом ответов', timeoutMs: 20000 });
  assert.match(await app.ui('.dialogue'), /Итог Совета/);
  assert.equal(await app.has('[data-act="dialogue-start"]'), true, 'после итогового ответа запрос завершён');
});

scenario('скрытие элементов по локальным CSS-селекторам профиля', {
  profiles: [{ id: 'hidden', name: 'Сайт с фильтрами', url: CHAT_URL, hideSelectors: '#sponsor-slot, .cookie-notice, .late-ad' }],
  settings: { profileId: 'hidden' },
}, async (app) => {
  await waitFor(() => app.chat.evaluate('getComputedStyle(document.querySelector("#sponsor-slot")).display === "none"'), { label: 'сразу скрыты найденные селекторами элементы' });
  assert.equal(await app.chat.evaluate('getComputedStyle(document.querySelector(".cookie-notice")).display'), 'none');
  await app.chat.evaluate('document.body.append(Object.assign(document.createElement("div"), { className: "late-ad", textContent: "динамический баннер" }))');
  await waitFor(() => app.chat.evaluate('getComputedStyle(document.querySelector(".late-ad")).display === "none"'), { label: 'скрыты элементы, появившиеся позже' });
  await app.call('chat.post', JSON.stringify({ t: 'cfg', hideSelectors: '' }));
  await waitFor(() => app.chat.evaluate('getComputedStyle(document.querySelector("#sponsor-slot")).display !== "none"'), { label: 'отключение фильтра возвращает исходный стиль' });
});
