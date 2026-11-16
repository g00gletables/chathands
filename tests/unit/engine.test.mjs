// Движок панели в сборе: модель хоста, «страница чата», песочница.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRig, settle, blockText } from '../helpers.mjs';
import { RESULT_MARK } from '../../web/shared/result.js';
import { EXAMPLE } from '../../web/shared/prompt.js';
import { scanBlocks } from '../../web/shared/blocks.js';
import { defaultProfiles } from '../../web/shared/profiles.js';

const results = (text) => text.split('\n').map((line) => JSON.parse(line.slice(RESULT_MARK.length + 1)));
const block = (id, steps, extra = {}) => blockText({ id: String(id), steps, ...extra });
const file = (t, rel) => join(t.host.state.ws, rel);

test('диалог двух моделей требует тему и разные профили', async () => {
  const t = await createRig();
  try {
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue' });
    assert.equal(await t.engine.startDialogue('  '), false, 'пустая тема — не стартует');
    await t.engine.updateSettings({ dialogueProfileA: 'chatgpt', dialogueProfileB: 'chatgpt' });
    assert.equal(await t.engine.startDialogue('тема'), false, 'одинаковые профили — не стартует');
    assert.equal(t.engine.state.conversation.active, false);
    assert.equal(t.engine.state.settings.dialoguePauseSeconds, 1, 'пауза по умолчанию — минимум одна секунда');
  } finally {
    t.cleanup();
  }
});

test('диалог: Модель 1 начинает, ответы чередуются, тема и история передаются обеим', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').outputSel = '.answer';
    t.engine.state.profiles.find((item) => item.id === 'claude').outputSel = '.answer';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialoguePauseSeconds: 1 });
    const openedUrls = [];
    let sends = 0;
    t.host.state.onChatOpen = (url) => {
      openedUrls.push(url);
      t.chat.hello();
      if (url === 'https://chatgpt.com/c/thread-a') t.engine.stopDialogue();
    };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends === 1 ? 'https://chatgpt.com/c/thread-a' : 'https://claude.ai/chat/thread-b';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.blocks(block(`command-${sends}`, [['fs.write', 'ignored.txt', 'no']]));
      t.chat.emit({ t: 'response', text: `Ответ модели ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема для обсуждения'), true);
    for (let i = 0; i < 30 && t.engine.state.conversation.turn < 2; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn === 1) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 2);
    assert.deepEqual(t.engine.state.conversation.transcript.map((item) => item.name), ['ChatGPT', 'Claude']);
    assert.match(t.chat.sentTexts[0], /Тема для обсуждения/);
    assert.match(t.chat.sentTexts[0], /Модель 1/);
    assert.match(t.chat.sentTexts[1], /Ответ модели 1/);
    assert.match(t.chat.sentTexts[1], /Модель 2/);
    assert.equal(t.engine.state.entries.length, 0, 'блоки команд из реплик в режиме диалога игнорируются');
    await t.clock.advance(1000);
    await settle();
    assert.ok(openedUrls.includes('https://chatgpt.com/c/thread-a'), 'при возврате открывается сохранённый URL чата первой модели');
    t.engine.stopDialogue();
  } finally {
    t.cleanup();
  }
});

test('диалог: после первого обмена отправляется только последняя реплика с подписью автора', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').outputSel = '.answer';
    t.engine.state.profiles.find((item) => item.id === 'claude').outputSel = '.answer';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialoguePauseSeconds: 1 });
    let sends = 0;
    t.host.state.onChatOpen = (url) => { t.chat.hello(); };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends % 2 === 1 ? 'https://chatgpt.com/c/t' : 'https://claude.ai/chat/t';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Реплика ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема'), true);
    for (let i = 0; i < 60 && t.engine.state.conversation.turn < 4; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 4) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 4, 'диалог дошёл до 4 ходов');
    // Ход 1 (Модель 1, ChatGPT) — полный промпт с темой.
    assert.match(t.chat.sentTexts[0], /Тема/);
    assert.match(t.chat.sentTexts[0], /Модель 1/);
    // Ход 2 (Модель 2, Claude) — полный промпт с репликой 1.
    assert.match(t.chat.sentTexts[1], /Реплика 1/);
    assert.match(t.chat.sentTexts[1], /Модель 2/);
    // Ход 3 (Модель 1 снова) — упрощённый: последняя реплика с подписью + напоминание про маркеры.
    assert.ok(t.chat.sentTexts[2].startsWith('Claude:\nРеплика 2'), 'ход 3 — последняя реплика с подписью автора');
    assert.doesNotMatch(t.chat.sentTexts[2], /Тема/, 'в упрощённом ходе темы и старых реплик нет');
    assert.match(t.chat.sentTexts[2], /@@REPLY[\s\S]*@@END/, 'в упрощённом ходе есть напоминание про маркеры');
    // Ход 4 (Модель 2 снова) — упрощённый.
    assert.ok(t.chat.sentTexts[3].startsWith('ChatGPT:\nРеплика 3'), 'ход 4 — последняя реплика с подписью автора');
    assert.match(t.chat.sentTexts[3], /@@REPLY[\s\S]*@@END/, 'в упрощённом ходе есть напоминание про маркеры');
    t.engine.stopDialogue();
  } finally {
    t.cleanup();
  }
});

test('диалог: при переключении модели ждёт, пока страница не прогрузится до поля ввода', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').outputSel = '.answer';
    t.engine.state.profiles.find((item) => item.id === 'claude').outputSel = '.answer';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialoguePauseSeconds: 1 });
    // При переключении на вторую модель эмулируем медленную загрузку: первые prepare
    // возвращают found=false (UI чата ещё не отрисован), и только потом found=true.
    // Без правки openDialogueProfile диалог падал бы с no_composer сразу после hello.
    let prepareCalls = 0;
    let slowLoading = false;
    t.chat.onPrepare = () => {
      prepareCalls += 1;
      if (slowLoading && prepareCalls >= 3) {
        t.chat.found = true;
        slowLoading = false;
      }
    };
    t.host.state.onChatOpen = (url) => {
      t.chat.hello();
    };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends === 1 ? 'https://chatgpt.com/c/thread-a' : 'https://claude.ai/chat/thread-b';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Ответ модели ${sends}` });
      // Перед вторым ходом включаем «медленную загрузку»: поле ввода появится не сразу.
      if (sends === 1) {
        t.chat.found = false;
        slowLoading = true;
        prepareCalls = 0;
      }
    };
    let sends = 0;
    assert.equal(await t.engine.startDialogue('Тема'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 2; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn === 1) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 2, 'диалог дошёл до второго ответа, не упав на загрузке страницы');
    assert.equal(t.engine.state.conversation.error, '', 'нет ошибки');
    assert.deepEqual(t.engine.state.conversation.transcript.map((item) => item.name), ['ChatGPT', 'Claude']);
    t.engine.stopDialogue();
  } finally {
    t.cleanup();
  }
});

test('Совет: учитывает число ответов участников и добавляет итоговую склонность', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').outputSel = '.answer';
    t.engine.state.profiles.find((item) => item.id === 'claude').outputSel = '.answer';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialogueIsCouncil: true, dialoguePauseSeconds: 1, councilRepliesA: 2, councilRepliesB: 1 });
    const openedUrls = [];
    let sends = 0;
    t.host.state.onChatOpen = (url) => {
      openedUrls.push(url);
      t.chat.hello();
    };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends === 2 ? 'https://claude.ai/chat/council-b' : 'https://chatgpt.com/c/council-a';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Позиция ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема для Совета'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 4; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 4) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 4);
    assert.equal(t.engine.state.conversation.active, false);
    assert.equal(t.engine.state.conversation.result, 'Позиция 4');
    assert.deepEqual(t.engine.state.conversation.transcript.map((item) => item.name), ['ChatGPT', 'Claude', 'ChatGPT', 'ChatGPT']);
    assert.match(t.chat.sentTexts[3], /Тема для Совета/);
    assert.match(t.chat.sentTexts[3], /Позиция 1/);
    assert.match(t.chat.sentTexts[3], /Позиция 2/);
    assert.match(t.chat.sentTexts[3], /Позиция 3/);
    assert.match(t.chat.sentTexts[3], /председатель Совета/i);
    assert.ok(openedUrls.includes('https://chatgpt.com/c/council-a'), 'Совет возвращается в сохранённый чат участника 1');
  } finally {
    t.cleanup();
  }
});

test('ручной режим: блок ждёт нажатия, выполняется, результат уходит в чат', async () => {
  const t = await createRig();
  try {
    t.chat.userSends('создай файл');
    t.chat.blocks(block(1, [['fs.write', 'привет.txt', 'проверка'], ['fs.read', 'привет.txt']]));
    t.chat.quiet();
    await settle();
    const entry = t.entry(1);
    assert.equal(entry.status, 'waiting');
    assert.deepEqual(entry.steps.map((s) => s.summary), ['Записать файл: привет.txt', 'Прочитать файл: привет.txt']);
    assert.equal(existsSync(file(t, 'привет.txt')), false, 'до нажатия ничего не выполнено');
    assert.ok(t.host.state.attention >= 1, 'окно просит внимания');
    t.engine.runEntry(entry.uid);
    await settle();
    assert.equal(entry.status, 'done');
    assert.equal(t.engine.state.ask, null, 'нажатие «Выполнить» покрывает видимые шаги');
    assert.equal(readFileSync(file(t, 'привет.txt'), 'utf8'), 'проверка');
    assert.equal(t.chat.sentTexts.length, 2);
    const [reply] = results(t.chat.sentTexts[1]);
    assert.deepEqual([reply.id, reply.ok, reply.steps[1].out], ['1', true, 'проверка']);
    assert.ok(t.engine.state.journal.some((line) => line.includes('блок 1: выполнен')));
  } finally {
    t.cleanup();
  }
});

test('сами не выполняются: блок пользователя, старый блок, повтор', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    // До отправки сообщения из этого окна всё на странице — старое.
    t.chat.blocks(block('old', [['fs.write', 'old.txt', 'x']]));
    await settle();
    assert.equal(t.entry('old').status, 'history');
    t.chat.userSends();
    // Блок стоит на странице раньше нашего сообщения.
    t.chat.blocks({ text: block('before', [['fs.write', 'before.txt', 'x']]), own: false, after: false });
    // Блок из сообщения самого пользователя.
    t.chat.blocks({ text: block('mine', [['fs.write', 'mine.txt', 'x']]), own: true, after: true });
    await settle();
    assert.deepEqual([t.entry('before').status, t.entry('mine').status], ['history', 'own']);
    // Настоящий ответ ИИ выполняется сам.
    t.chat.blocks(block('ai', [['fs.write', 'ai.txt', 'x']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.entry('ai').status, 'done');
    assert.equal(t.chat.sentTexts.length, 2);
    // ИИ повторил тот же блок: сам он не выполняется, а ИИ получает объяснение.
    writeFileSync(file(t, 'ai.txt'), 'изменено');
    t.chat.blocks({ text: block('ai', [['fs.write', 'ai.txt', 'x']]), own: false, after: true, n: 2 });
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.entries.filter((e) => e.id === 'ai').map((e) => e.status).join(), 'done,duplicate');
    assert.equal(readFileSync(file(t, 'ai.txt'), 'utf8'), 'изменено');
    assert.equal(results(t.chat.sentTexts[2])[0].error, 'duplicate');
    for (const name of ['old.txt', 'before.txt', 'mine.txt']) assert.equal(existsSync(file(t, name)), false, name);
    // Перерисовка страницы (то же появление блока) ничего не добавляет.
    const count = t.engine.state.entries.length;
    t.chat.blocks(block('ai', [['fs.write', 'ai.txt', 'x']]));
    await settle();
    assert.equal(t.engine.state.entries.length, count);
    // Вручную запустить можно любой.
    t.engine.runEntry(t.entry('old').uid);
    await settle();
    assert.equal(t.entry('old').status, 'done');
    assert.equal(existsSync(file(t, 'old.txt')), true);
  } finally {
    t.cleanup();
  }
});

test('образец из инструкции не выполняется, даже если страница о нём промолчала', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    await t.engine.sendPrompt('start');
    await settle();
    assert.match(t.chat.sentTexts[0], /^Ты уже подключён и работаешь через инструмент ChatHands/);
    assert.equal(t.engine.state.settings.introDone, true);
    // Сайт показал наше сообщение; сценарий страницы не пометил блок как «свой».
    t.chat.blocks({ text: scanBlocks(EXAMPLE)[0].json.replaceAll(',', ', '), own: false, after: true });
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(0).status, 'own');
    assert.equal(t.chat.sentTexts.length, 1, 'в ответ на образец ничего не отправлено');
  } finally {
    t.cleanup();
  }
});

test('неверный блок: ИИ сразу получает объяснение', async () => {
  const t = await createRig();
  try {
    t.chat.userSends();
    t.chat.blocks('{"id":"b1","steps":[["fs.reed","a.txt"]]}', '{"id":"b2","steps":[["fs.read"', '{"id": 9, "steps": "нет"}');
    t.chat.quiet();
    await settle();
    assert.deepEqual(t.engine.state.entries.map((e) => [e.id, e.status]), [['b1', 'invalid'], ['b2', 'invalid'], ['9', 'invalid']]);
    const replies = results(t.chat.sentTexts[1]);
    assert.deepEqual(replies.map((r) => [r.id, r.ok, r.error]), [['b1', false, 'bad_block'], ['b2', false, 'bad_block'], ['9', false, 'bad_block']]);
    assert.match(replies[0].msg, /нет команды «fs.reed»/);
    assert.match(replies[1].msg, /не JSON/);
  } finally {
    t.cleanup();
  }
});

test('полуавто: чтение сразу, изменения — с вопросом; отказ возвращается ИИ', async () => {
  const t = await createRig({ mode: 'semi' });
  try {
    writeFileSync(file(t, 'a.txt'), 'данные');
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.read', 'a.txt'], ['fs.write', 'b.txt', { var: 'reply' }], ['fs.delete', 'a.txt'], ['fs.write', 'c.txt', 'x']], { onError: 'continue' }));
    t.chat.quiet();
    await settle();
    let ask = t.engine.state.ask;
    assert.deepEqual([ask.action.cmd, ask.action.paths, ask.action.risk, ask.canAll], ['fs.write', ['b.txt'], 'write', true]);
    assert.equal(t.entry(1).steps[0].state, 'ok', 'чтение прошло без вопроса');
    t.engine.answer(ask.uid, 'approve');
    await settle();
    ask = t.engine.state.ask;
    assert.deepEqual([ask.action.cmd, ask.action.risk], ['fs.delete', 'delete']);
    t.engine.answer(ask.uid, 'reject');
    await settle();
    ask = t.engine.state.ask;
    assert.equal(ask.action.cmd, 'fs.write', 'одно согласие не распространяется на следующие действия');
    t.engine.answer(ask.uid, 'approve');
    await settle();
    assert.equal(t.entry(1).status, 'failed');
    assert.equal(existsSync(file(t, 'a.txt')), true);
    const [reply] = results(t.chat.sentTexts[1]);
    assert.deepEqual(reply.steps.map((s) => (s.ok ? 'ok' : s.error)), ['ok', 'ok', 'denied', 'ok']);
    assert.equal(readFileSync(file(t, 'b.txt'), 'utf8'), 'данные');
  } finally {
    t.cleanup();
  }
});

test('«разрешить всё в этом блоке» не касается секретов и ссылок', async () => {
  const t = await createRig({ mode: 'semi' });
  try {
    writeFileSync(file(t, '.env'), 'KEY=1');
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.write', 'a.txt', '1'], ['fs.write', 'b.txt', '2'], ['fs.read', '.env'], ['open', 'https://example.com/?q=1'], ['fs.write', 'c.txt', '3']], { onError: 'continue' }));
    t.chat.quiet();
    await settle();
    t.engine.answer(t.engine.state.ask.uid, 'approve-all');
    await settle();
    let ask = t.engine.state.ask;
    assert.deepEqual([ask.action.cmd, ask.action.secret, ask.canAll], ['fs.read', true, false], 'второй файл записан без вопроса, секрет — спрошен');
    t.engine.answer(ask.uid, 'approve-all');
    await settle();
    ask = t.engine.state.ask;
    assert.deepEqual([ask.action.risk, ask.action.detail, ask.canAll], ['url', 'https://example.com/?q=1', false]);
    t.engine.answer(ask.uid, 'reject');
    await settle();
    assert.equal(t.engine.state.ask, null);
    const [reply] = results(t.chat.sentTexts[1]);
    assert.deepEqual(reply.steps.map((s) => (s.ok ? 'ok' : s.error)), ['ok', 'ok', 'denied', 'denied', 'ok']);
    assert.deepEqual(t.host.state.external, []);
  } finally {
    t.cleanup();
  }
});

test('сетевая папка: режим ограничен полуавто, а каждая запись требует отдельного подтверждения', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.engine.state.hello.networkRoot = true;
    writeFileSync(file(t, 'a.txt'), 'read me');
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.read', 'a.txt'], ['fs.write', 'b.txt', '1'], ['fs.write', 'c.txt', '2']], { onError: 'continue' }));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask.action.risk, 'write', 'чтение прошло без подтверждения');
    t.engine.answer(t.engine.state.ask.uid, 'approve');
    await settle();
    assert.equal(t.engine.state.ask.action.paths[0], 'c.txt', 'следующая запись тоже требует отдельного подтверждения');
    t.engine.answer(t.engine.state.ask.uid, 'approve');
    await settle();
    assert.equal(t.engine.state.ask, null);
    assert.equal(t.entry(1).status, 'done');
  } finally {
    t.cleanup();
  }
});

test('авто в папке: изменения сразу; открытие файла и страницы — с вопросом', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.write', 'report.pdf', 'x'], ['fs.write', 'page.html', '<p>x</p>'], ['fs.delete', 'report.pdf']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(1).status, 'done');
    assert.equal(t.engine.state.ask, null);
    t.chat.blocks(block(2, [['fs.write', 'doc.pdf', 'x'], ['open', 'doc.pdf'], ['open', 'page.html']]));
    t.chat.quiet();
    await settle();
    let ask = t.engine.state.ask;
    assert.deepEqual([ask.action.cmd, ask.action.risk, ask.canAll], ['open', 'open', true]);
    t.engine.answer(ask.uid, 'approve');
    await settle();
    ask = t.engine.state.ask;
    assert.deepEqual([ask.action.risk, ask.canAll], ['url', false]);
    assert.match(ask.action.detail, /страница откроется в браузере/);
    t.engine.answer(ask.uid, 'approve');
    await settle();
    assert.deepEqual(t.host.state.opened, ['doc.pdf', 'page.html']);
    assert.equal(t.entry(2).status, 'done');
  } finally {
    t.cleanup();
  }
});

test('запуск программ: панель спрашивает первой, окно Windows — после', async () => {
  const t = await createRig({ mode: 'semi', policy: 'ask' });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    t.host.state.confirms.push(true); // хост скажет «Да» в окне Windows, когда дойдёт до него
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo 1']]));
    t.chat.quiet();
    await settle();
    // Сначала панель спрашивает: пользователь видит команду в карточке до того, как окно Windows перекроет экран.
    assert.equal(t.engine.state.ask.action.detail, 'echo 1');
    t.engine.answer(t.engine.state.ask.uid, 'approve');
    await settle();
    // После согласия панели хост показывает своё окно Windows (второе подтверждение).
    assert.equal(t.host.state.asked.length, 1);
    assert.equal(results(t.chat.sentTexts[1])[0].steps[0].out, 'выполнено: echo 1');
    // Хост не спрашивает (runPolicy='allow') — панель всё равно спрашивает, но Windows-окна не будет.
    t.host.state.confirms.push(true);
    await t.engine.setRunPolicy('allow');
    assert.equal(t.engine.state.hello.runPolicy, 'allow');
    t.chat.blocks(block(2, [['run', 'echo 2']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask.action.detail, 'echo 2');
    t.engine.answer(t.engine.state.ask.uid, 'reject');
    await settle();
    assert.equal(results(t.chat.sentTexts[2])[0].steps[0].error, 'denied');
    // Запуск выключен: панель спрашивает (как при allow), но хост возвращает run_disabled.
    await t.engine.setRunPolicy('deny');
    t.chat.blocks(block(3, [['run', 'echo 3']]));
    t.chat.quiet();
    await settle();
    t.engine.answer(t.engine.state.ask.uid, 'approve');
    await settle();
    assert.equal(results(t.chat.sentTexts[3])[0].steps[0].error, 'run_disabled');
  } finally {
    t.cleanup();
  }
});

test('полное доверие: в авто режиме run выполняется без вопросов панели и без окна Windows', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask', fullTrust: true });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo trusted']]));
    t.chat.quiet();
    await settle();
    // Ни панель не спросила, ни хост не показал окно Windows — команда выполнилась сразу.
    assert.equal(t.engine.state.ask, null, 'панель не спрашивает при полном доверии в авто');
    assert.equal(t.host.state.asked.length, 0, 'хост не показал окно Windows');
    assert.equal(results(t.chat.sentTexts[1])[0].steps[0].out, 'выполнено: echo trusted');
  } finally {
    t.cleanup();
  }
});

test('права администратора: панель спрашивает за каждый запуск, даже с полным доверием', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask', fullTrust: true });
  try {
    t.engine.state.hello.elevated = true;
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo admin']]));
    t.chat.quiet();
    await settle();
    // Полное доверие при elevated снимает только окно Windows: панель спрашивает,
    // чтобы пользователь видел, что именно ИИ запускает с правами администратора.
    const ask = t.engine.state.ask;
    assert.notEqual(ask, null, 'панель спрашивает о запуске с правами администратора');
    assert.deepEqual([ask.action.cmd, ask.action.risk], ['run', 'exec']);
    assert.equal(t.host.state.asked.length, 0, 'окна Windows нет — только согласие в панели');
    t.engine.answer(ask.uid, 'approve');
    await settle();
    assert.equal(results(t.chat.sentTexts[1])[0].steps[0].out, 'выполнено: echo admin');
  } finally {
    t.cleanup();
  }
});

test('полное доверие: включение требует подтверждения Windows, выключение — нет', async () => {
  const t = await createRig({ policy: 'ask' });
  try {
    // Включение: хост спросит, пользователь откажет — fullTrust остаётся выключенным.
    assert.equal(t.engine.state.hello.fullTrust, false);
    await t.engine.setFullTrust(true);
    assert.equal(t.engine.state.hello.fullTrust, false, 'отказ в окне Windows — не включилось');
    assert.equal(t.host.state.asked.length, 1, 'хест спросил при включении');
    // Включение с согласием.
    t.host.state.confirms.push(true);
    await t.engine.setFullTrust(true);
    assert.equal(t.engine.state.hello.fullTrust, true);
    // Выключение подтверждения не требует.
    const askedBefore = t.host.state.asked.length;
    await t.engine.setFullTrust(false);
    assert.equal(t.engine.state.hello.fullTrust, false);
    assert.equal(t.host.state.asked.length, askedBefore, 'выключение без вопроса');
  } finally {
    t.cleanup();
  }
});

test('просмотр: openView открывает окно или fallback на app.view', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').outputSel = '.answer';
    t.engine.state.profiles.find((item) => item.id === 'claude').outputSel = '.answer';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialoguePauseSeconds: 1 });
    let sends = 0;
    t.host.state.onChatOpen = (url) => { t.chat.hello(); };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      t.engine.handleEvent('chatnav', [`https://${sends === 1 ? 'chatgpt' : 'claude'}.com/c/t`, '0', '0']);
      t.chat.emit({ t: 'response', text: `Ответ ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема просмотра'), true);
    for (let i = 0; i < 40 && t.engine.state.conversation.turn < 2; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn === 1) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 2);
    // openView без реплик — предупреждение.
    t.engine.state.conversation.transcript = [];
    t.engine.openView();
    await settle();
    assert.ok(t.engine.state.notices.some((n) => /нет реплик/.test(n.text)), 'предупреждение о пустом транскрипте');
    // Восстанавливаем транскрипт и вызываем просмотр.
    t.engine.state.conversation.transcript = [
      { turn: 1, speaker: 'A', name: 'ChatGPT', text: '<b>ответ & текст</b>' },
      { turn: 2, speaker: 'B', name: 'Claude', text: 'второй ответ' },
    ];
    t.engine.openView();
    await settle();
    // window.open нет в Node.js → fallback на app.view через хост.
    assert.ok(t.host.state.viewHtml, 'fallback: app.view вызван с HTML');
    assert.match(t.host.state.viewHtml, /Диалог/, 'HTML содержит заголовок');
    assert.match(t.host.state.viewHtml, /&lt;b&gt;ответ &amp; текст&lt;\/b&gt;/, 'HTML-экранирование работает');
    t.engine.stopDialogue();
  } finally {
    t.cleanup();
  }
});

test('шаг js: чтение и запись покрыты нажатием «Выполнить», удаление спрашивается отдельно', async () => {
  const t = await createRig();
  try {
    writeFileSync(file(t, 'in.txt'), 'abc');
    t.chat.userSends();
    t.chat.blocks(block(1, [['js', 'const s = await pc.read("in.txt"); await pc.write("out.txt", s.toUpperCase()); await pc.remove("in.txt"); return "готово";']]));
    t.chat.quiet();
    await settle();
    t.engine.runEntry(t.entry(1).uid);
    await settle();
    const ask = t.engine.state.ask;
    assert.deepEqual([ask.action.cmd, ask.origin], ['fs.delete', 'js']);
    assert.equal(readFileSync(file(t, 'out.txt'), 'utf8'), 'ABC');
    t.engine.answer(ask.uid, 'reject');
    await settle();
    const [reply] = results(t.chat.sentTexts[1]);
    assert.deepEqual([reply.ok, reply.steps[0].error], [false, 'denied']);
    assert.equal(existsSync(file(t, 'in.txt')), true);
  } finally {
    t.cleanup();
  }
});

test('результаты всех блоков одного ответа уходят одним сообщением и только после тишины', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.busy();
    t.chat.blocks(block(1, [['fs.write', 'a.txt', '1']]));
    await settle();
    assert.equal(t.entry(1).status, 'done');
    assert.equal(t.chat.sentTexts.length, 1, 'ИИ ещё печатает — результат ждёт');
    assert.equal(t.engine.state.pending, 1);
    t.chat.blocks(block(2, [['fs.read', 'a.txt']]));
    await settle();
    t.chat.quiet();
    await settle();
    assert.equal(t.chat.sentTexts.length, 2);
    assert.deepEqual(results(t.chat.sentTexts[1]).map((r) => r.id), ['1', '2']);
    assert.equal(t.chat.sentTexts[1].split('\n').length, 2);
  } finally {
    t.cleanup();
  }
});

test('страница не затихает: результат всё равно уходит через 20 секунд', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.busy();
    t.chat.blocks(block(1, [['fs.list']]));
    await settle();
    await t.clock.advance(19000);
    assert.equal(t.chat.sentTexts.length, 1);
    await t.clock.advance(1500);
    assert.equal(t.chat.sentTexts.length, 2);
  } finally {
    t.cleanup();
  }
});

test('в ручном режиме результат ждёт, пока решены не все блоки ответа; отклонённый блок тоже получает ответ', async () => {
  const t = await createRig();
  try {
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]), block(2, [['fs.delete', 'x']]));
    t.chat.quiet();
    await settle();
    t.engine.runEntry(t.entry(1).uid);
    await settle();
    assert.equal(t.entry(1).status, 'done');
    assert.equal(t.chat.sentTexts.length, 1, 'второй блок ещё ждёт решения');
    t.engine.rejectEntry(t.entry(2).uid);
    await settle();
    assert.deepEqual(results(t.chat.sentTexts[1]).map((r) => [r.id, r.ok, r.error ?? '']), [['1', true, ''], ['2', false, 'rejected']]);
    assert.equal(t.entry(2).status, 'rejected');
  } finally {
    t.cleanup();
  }
});

test('«Стоп»: всё прерывается, в чат ничего не отправляется', async () => {
  const t = await createRig({ mode: 'auto', policy: 'allow' });
  try {
    let started = 0;
    t.host.state.runHandler = () => {
      started += 1;
      return new Promise(() => {});
    };
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.write', 'a.txt', '1'], ['run', 'долго'], ['fs.write', 'b.txt', '2']]), block(2, [['fs.write', 'c.txt', '3']]));
    t.chat.quiet();
    await settle();
    assert.equal(started, 1);
    assert.equal(t.engine.state.running, true);
    await t.engine.stop();
    await settle();
    assert.deepEqual([t.entry(1).status, t.entry(2).status], ['stopped', 'stopped']);
    assert.equal(t.engine.state.running, false);
    assert.equal(t.host.state.runs.size, 0, 'программы хоста остановлены');
    assert.equal(t.sandbox.stopped, 1);
    assert.equal(t.chat.sentTexts.length, 1);
    assert.equal(existsSync(file(t, 'b.txt')), false);
    assert.equal(existsSync(file(t, 'c.txt')), false);
    await t.clock.advance(30000);
    assert.equal(t.chat.sentTexts.length, 1, 'и позже тоже ничего');
    // Остановка во время вопроса.
    await t.engine.updateSettings({ mode: 'semi' });
    t.chat.blocks(block(3, [['fs.write', 'd.txt', '4']]));
    await settle();
    assert.ok(t.engine.state.ask);
    await t.engine.stop();
    await settle();
    assert.equal(t.engine.state.ask, null);
    assert.equal(t.entry(3).status, 'stopped');
    assert.equal(existsSync(file(t, 'd.txt')), false);
  } finally {
    t.cleanup();
  }
});

test('не доставленный результат не теряется', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.composer = 'я как раз печатаю';
    t.chat.blocks(block(1, [['fs.list']]));
    t.chat.quiet();
    await settle();
    const unsent = t.engine.state.unsent;
    assert.match(unsent.text, /^@@PC-RESULT \{"id":"1"/);
    assert.match(unsent.reason, /уже есть текст/);
    assert.equal(t.chat.composer, 'я как раз печатаю');
    assert.equal(t.chat.sentTexts.length, 1);
    // Дописать к своему тексту.
    await t.engine.appendUnsent();
    assert.equal(t.chat.composer, `я как раз печатаю\n${unsent.text}`);
    assert.equal(t.engine.state.unsent, null);
    // Отправить ещё раз.
    t.chat.composer = 'снова занято';
    t.chat.blocks(block(2, [['fs.list']]));
    t.chat.quiet();
    await settle();
    t.chat.composer = '';
    await t.engine.resendUnsent();
    assert.equal(t.engine.state.unsent, null);
    assert.equal(results(t.chat.sentTexts.at(-1))[0].id, '2');
  } finally {
    t.cleanup();
  }
});

test('результат отправляется автоматически; старый autoSend=false из настроек игнорируется', async () => {
  const t = await createRig({ mode: 'auto', settings: { autoSend: false } });
  try {
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.chat.composer, '');
    assert.equal(t.chat.sentTexts.length, 2, 'запрос пользователя и автоотправленный результат');
    assert.match(t.chat.sentTexts.at(-1), /^@@PC-RESULT/);
    assert.ok(!t.engine.state.notices.some((n) => /отправьте его сами/.test(n.text)));
  } finally {
    t.cleanup();
  }
});

test('предел автоматических ходов: дальше блок ждёт пользователя', async () => {
  const t = await createRig({ mode: 'auto', settings: { maxAutoTurns: 2 } });
  try {
    t.chat.userSends();
    for (const id of [1, 2]) {
      t.chat.blocks(block(id, [['fs.list']]));
      t.chat.quiet();
      await settle();
      assert.equal(t.entry(id).status, 'done');
    }
    t.chat.blocks(block(3, [['fs.list']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(3).status, 'waiting');
    assert.match(t.entry(3).reason, /Подряд без вашего участия выполнено блоков: 2/);
    t.engine.runEntry(t.entry(3).uid);
    await settle();
    t.chat.blocks(block(4, [['fs.list']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(4).status, 'done', 'после участия пользователя счёт начинается заново');
  } finally {
    t.cleanup();
  }
});

test('состояние «ждём ответа ИИ» кончается: перезагрузка страницы и 20 минут', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.hello();
    t.chat.blocks(block(1, [['fs.write', 'a.txt', '1']]));
    await settle();
    assert.equal(t.entry(1).status, 'history', 'после перезагрузки всё на странице — старое');
    t.chat.userSends();
    await t.clock.advance(21 * 60 * 1000);
    t.chat.blocks(block(2, [['fs.write', 'b.txt', '1']]));
    await settle();
    assert.equal(t.entry(2).status, 'history');
    assert.equal(existsSync(file(t, 'a.txt')) || existsSync(file(t, 'b.txt')), false);
  } finally {
    t.cleanup();
  }
});

test('страница чата недоверенная: мусор и подделки не ломают движок', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    for (const raw of ['не json', 'null', '5', '[]', '{"t":5}', '{"t":"blocks","list":"x"}', '{"t":"blocks","list":[null,5,{"text":5},{"text":"x","after":"да"}]}', '{"t":"re","id":"нет"}', '{"t":"нет такого"}']) {
      t.host.fromChat(raw);
    }
    t.host.fromChat(JSON.stringify({ t: 'blocks', list: [{ text: `{"id":"big","steps":[["fs.write","a","${'x'.repeat(1024 * 1024)}"]]}`, after: true }] }));
    await settle();
    assert.deepEqual(t.engine.state.entries.map((e) => e.status), ['history'], 'есть только запись о непонятном блоке «x»');
    assert.equal(t.engine.state.notices.length, 0);
    // Блок без отметки «после нашего сообщения» сам не выполняется, даже при ожидании ответа.
    t.chat.userSends();
    t.host.fromChat(JSON.stringify({ t: 'blocks', list: [{ text: block('fake', [['fs.write', 'f.txt', 'x']]) }] }));
    await settle();
    assert.equal(t.entry('fake').status, 'history');
    assert.equal(existsSync(file(t, 'f.txt')), false);
  } finally {
    t.cleanup();
  }
});

test('оборванный блок: пользователь видит его и может сообщить ИИ', async () => {
  const t = await createRig();
  try {
    t.chat.userSends();
    t.chat.quiet('{"id":"7","steps":[["fs.wri');
    await settle();
    assert.equal(t.engine.state.partial, '{"id":"7","steps":[["fs.wri');
    await t.engine.sendPrompt('partial');
    assert.match(t.chat.sentTexts.at(-1), /оборван/);
    assert.equal(t.engine.state.partial, '');
  } finally {
    t.cleanup();
  }
});

test('настройки, подключения и память блоков сохраняются между запусками', async () => {
  const t = await createRig({ mode: 'semi' });
  try {
    await t.engine.saveProfiles([{ id: 'mine', name: 'Мой', url: 'https://my.example/chat' }]);
    await t.engine.updateSettings({ profileId: 'mine', panelWidth: 600, popups: 'browser' });
    await t.engine.savePrompts([{ title: 'План', text: 'Составь план' }, { text: '' }]);
    assert.deepEqual(t.host.state.navigated.at(-1), ['open', 'https://my.example/chat', '']);
    t.chat.hello();
    // Изменились только настройки подключения, адрес тот же — страница получает их сразу.
    await t.engine.saveProfiles([{ id: 'mine', name: 'Мой', url: 'https://my.example/chat', quietMs: 4000 }]);
    assert.equal(t.host.state.navigated.filter((n) => n[0] === 'open').length, 1, 'лишнего перехода нет — при запуске профиль пустой, чат не открывается автоматически');
    assert.equal(t.host.state.layout.at(-1), 60);
    assert.equal(t.host.state.popups.at(-1), 'browser');
    assert.equal(t.chat.cfg.quietMs, 4000);
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]));
    t.chat.quiet();
    await settle();
    await t.clock.advance(1000);
    // Второй запуск на тех же данных.
    const { createEngine } = await import('../../web/shared/engine.js');
    const again = createEngine({ host: { call: t.host.call }, sandbox: t.sandbox, sleep: t.clock.sleep, now: t.clock.now });
    t.host.state.onEvent = (kind, values) => again.handleEvent(kind, values);
    await again.init();
    assert.deepEqual([again.state.settings.mode, again.state.settings.profileId, again.state.settings.panelWidth], ['semi', '', 60]);
    assert.deepEqual(again.state.profiles.map((p) => p.name), ['Мой']);
    assert.deepEqual(again.state.prompts, [{ title: 'План', text: 'Составь план' }]);
    t.chat.hello();
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]));
    await settle();
    assert.equal(again.state.entries[0].status, 'duplicate', 'блок помнится и после перезапуска');
    // Сброс подключений.
    await again.resetProfiles();
    assert.ok(again.state.profiles.length > 5);
    assert.equal(again.state.settings.profileId, again.state.profiles[0].id);
  } finally {
    t.cleanup();
  }
});

test('карточки очищаются вручную и автоматически при смене подключения', async () => {
  const t = await createRig();
  try {
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]));
    await settle();
    assert.equal(t.engine.state.entries.length, 1);
    assert.equal(t.engine.clearEntries(), 1);
    assert.equal(t.engine.state.entries.length, 0);

    await t.engine.saveProfiles([...defaultProfiles(), { id: 'other', name: 'Другой ИИ', url: 'https://other.example/chat' }]);
    assert.equal(t.engine.state.entries.length, 0);
    await t.engine.updateSettings({ profileId: 'other' });
    t.chat.userSends();
    t.chat.blocks(block(2, [['fs.list']]));
    await settle();
    assert.equal(t.engine.state.entries.length, 1);
    await t.engine.updateSettings({ profileId: 'chatgpt' });
    assert.equal(t.engine.state.entries.length, 0, 'при включённой настройке смена подключения очищает карточки');
    t.chat.userSends();
    t.chat.blocks(block(3, [['fs.list']]));
    await settle();
    await t.engine.updateSettings({ autoClearOnProfileChange: false, profileId: 'other' });
    t.chat.userSends();
    t.chat.blocks(block(4, [['fs.list']]));
    await settle();
    const count = t.engine.state.entries.length;
    await t.engine.updateSettings({ profileId: 'chatgpt' });
    assert.equal(t.engine.state.entries.length, count, 'при выключенной настройке карточки остаются');
  } finally {
    t.cleanup();
  }
});

test('очистка профиля браузера вызывает хост и запрещена во время работы', async () => {
  const t = await createRig();
  try {
    assert.equal(await t.engine.clearBrowserData(), true);
    assert.equal(t.host.state.browserDataClears, 1);
    assert.ok(t.engine.state.notices.some((notice) => /данные сайтов очищены/i.test(notice.text)));
    t.engine.state.running = true;
    assert.equal(await t.engine.clearBrowserData(), false);
    assert.equal(t.host.state.browserDataClears, 1, 'выполняющаяся задача не прерывается очисткой');
    assert.ok(t.engine.state.notices.some((notice) => /остановите выполнение/i.test(notice.text)));
  } finally {
    t.cleanup();
  }
});

test('рабочая папка, адрес страницы, уведомления', async () => {
  const t = await createRig({ root: false });
  try {
    assert.equal(t.engine.state.hello.root, '');
    t.chat.userSends();
    t.chat.blocks(block(1, [['fs.list']]));
    await settle();
    t.engine.runEntry(t.entry(1).uid);
    assert.match(t.engine.state.notices.at(-1).text, /выберите рабочую папку/);
    assert.equal(t.entry(1).status, 'waiting');
    await t.engine.chooseWorkspace();
    assert.equal(t.engine.state.hello.root, '', 'отказ в диалоге — не ошибка');
    t.host.state.pick = 'C:\\Windows';
    await t.engine.chooseWorkspace();
    assert.match(t.engine.state.notices.at(-1).text, /Эту папку выбрать нельзя/);
    t.host.state.pick = 'C:\\FakeWork';
    await t.engine.chooseWorkspace();
    assert.equal(t.engine.state.hello.root, 'C:\\FakeWork');
    t.engine.handleEvent('chatnav', ['https://chat.test/c/1', '1', '0']);
    t.engine.handleEvent('chattitle', ['Новый чат']);
    t.engine.handleEvent('chatload', ['0', 'адрес сайта не найден']);
    assert.deepEqual(t.engine.state.chat, { url: 'https://chat.test/c/1', title: 'Новый чат', canBack: true, canForward: false, error: 'адрес сайта не найден', agent: false });
    const uid = t.engine.state.notices[0].uid;
    t.engine.dismissNotice(uid);
    assert.ok(!t.engine.state.notices.some((n) => n.uid === uid));
  } finally {
    t.cleanup();
  }
});
