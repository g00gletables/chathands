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
import { DELIVER_TIMEOUT_MS } from '../../web/shared/engine.js';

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
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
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
    assert.match(t.chat.sentTexts[0], /Ты — ChatGPT\./, 'в промпте имя модели вместо «Модель 1»');
    assert.match(t.chat.sentTexts[0], /Собеседник — Claude/, 'модели представлены друг другу по имени');
    assert.match(t.chat.sentTexts[1], /Ответ модели 1/);
    assert.match(t.chat.sentTexts[1], /Ты — Claude\./);
    assert.match(t.chat.sentTexts[1], /Собеседник — ChatGPT/);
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
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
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
    // Ход 1 (ChatGPT) — полный промпт с темой и именами участников.
    assert.match(t.chat.sentTexts[0], /Тема/);
    assert.match(t.chat.sentTexts[0], /ChatGPT/);
    // Ход 2 (Claude) — полный промпт с репликой 1.
    assert.match(t.chat.sentTexts[1], /Реплика 1/);
    assert.match(t.chat.sentTexts[1], /Claude/);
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
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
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
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialogueIsCouncil: true, dialoguePauseSeconds: 1, councilReplies: 2 });
    const openedUrls = [];
    let sends = 0;
    t.host.state.onChatOpen = (url) => {
      openedUrls.push(url);
      t.chat.hello();
    };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends % 2 === 0 ? 'https://claude.ai/chat/council-b' : 'https://chatgpt.com/c/council-a';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Позиция ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема для Совета'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 5; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 5) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 5, '4 реплики спора (по 2 у каждой) + итог председателя');
    assert.equal(t.engine.state.conversation.active, false);
    assert.equal(t.engine.state.conversation.result, 'Позиция 5');
    assert.deepEqual(t.engine.state.conversation.transcript.map((item) => item.name), ['ChatGPT', 'Claude', 'ChatGPT', 'Claude', 'ChatGPT']);
    assert.match(t.chat.sentTexts[4], /Тема для Совета/);
    assert.match(t.chat.sentTexts[4], /Позиция 1/);
    assert.match(t.chat.sentTexts[4], /Позиция 4/);
    assert.match(t.chat.sentTexts[4], /председатель Совета/i);
    assert.match(t.chat.sentTexts[0], /[Нн]е хвали собеседника/, 'в промптах Совета есть запрет нахваливания');
    assert.ok(openedUrls.includes('https://chatgpt.com/c/council-a'), 'Совет возвращается в сохранённый чат участника 1');
    // Просмотр: решение Совета — одно сообщение (блок «Итог Совета» в начале),
    // обсуждение под ним; итоговая реплика председателя не дублируется.
    await t.engine.openView();
    const html = t.host.state.viewHtml;
    assert.equal((html.match(/Итог Совета/g) ?? []).length, 1, 'блок «Итог Совета» один');
    assert.equal((html.match(/Позиция 5/g) ?? []).length, 1, 'решение Совета показано один раз');
    assert.equal(html.indexOf('Итог Совета') < html.indexOf('Позиция 1'), true, 'решение — в начале, обсуждение под ним');
    for (const text of ['Позиция 1', 'Позиция 2', 'Позиция 3', 'Позиция 4']) assert.ok(html.includes(text), `обсуждение на месте: ${text}`);
  } finally {
    t.cleanup();
  }
});

test('Совет: смена ролей — поровну защиты и оппозиции, итог председателя последним', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialogueIsCouncil: true, councilRoles: true, dialoguePauseSeconds: 1, councilReplies: 2 });
    let sends = 0;
    t.host.state.onChatOpen = (url) => { t.chat.hello(); };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      const url = sends % 2 === 0 ? 'https://claude.ai/chat/council-b' : 'https://chatgpt.com/c/council-a';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Реплика ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Спорная тема'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 5; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 5) await t.clock.advance(1000);
    }
    assert.equal(t.engine.state.conversation.turn, 5, 'минимальный круг: 4 реплики спора, пятая — вывод');
    // Роли: первая защищает, вторая оппонирует; после смены — наоборот; итог у председателя.
    assert.match(t.chat.sentTexts[0], /защитник/);
    assert.match(t.chat.sentTexts[1], /оппонент/);
    assert.match(t.chat.sentTexts[2], /Роли поменялись/);
    assert.match(t.chat.sentTexts[2], /оппонент/, 'первая модель после смены — оппонент');
    assert.match(t.chat.sentTexts[3], /Роли поменялись/);
    assert.match(t.chat.sentTexts[3], /защитник/, 'вторая модель после смены — защитник');
    assert.match(t.chat.sentTexts[4], /председатель Совета/i);
    assert.deepEqual(t.engine.state.conversation.transcript.map((item) => item.speaker), ['A', 'B', 'A', 'B', 'A'], 'ходы чередуются строго');
  } finally {
    t.cleanup();
  }
});

test('Совет: сброс забывает вкладки бесед, чистит историю и открывает начальные страницы', async () => {
  const t = await createRig();
  try {
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
    await t.engine.updateSettings({ experimentalModes: true, interactionMode: 'dialogue', dialogueIsCouncil: true, dialoguePauseSeconds: 1 });
    const openedUrls = [];
    let sends = 0;
    t.host.state.onChatOpen = (url) => {
      openedUrls.push(url);
      t.chat.hello();
    };
    t.host.state.onChatSubmit = () => {
      sends += 1;
      // Адрес беседы подсказывает профиль, который сейчас говорит: страница после
      // ответа получает свой разговор, у каждой модели свой сайт.
      const url = t.engine.state.settings.profileId === 'claude' ? 'https://claude.ai/chat/council-b' : 'https://chatgpt.com/c/council-a';
      t.engine.handleEvent('chatnav', [url, '0', '0']);
      t.chat.emit({ t: 'response', text: `Позиция ${sends}` });
    };
    assert.equal(await t.engine.startDialogue('Тема для Совета'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 5; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 5) await t.clock.advance(1000);
    }
    assert.ok(openedUrls.includes('https://chatgpt.com/c/council-a'), 'без сброса Совет возвращается в сохранённую беседу');
    await t.engine.resetConversation();
    assert.equal(t.engine.state.conversation.active, false);
    assert.equal(t.engine.state.conversation.turn, 0);
    assert.equal(t.engine.state.conversation.transcript.length, 0, 'история обсуждения очищена');
    assert.ok(t.engine.state.journal.some((line) => line.includes('сброшено')), 'сброс отмечен в журнале');
    assert.equal(openedUrls[openedUrls.length - 1], 'https://chatgpt.com/', 'текущая страница сразу ушла на начальную');
    // Новый запрос: модели открываются на начальных страницах, прежние беседы не открываются.
    const afterReset = openedUrls.length;
    assert.equal(await t.engine.startDialogue('Новая тема для Совета'), true);
    for (let i = 0; i < 50 && t.engine.state.conversation.turn < 2; i += 1) {
      await settle(5);
      if (t.engine.state.conversation.turn > 0 && t.engine.state.conversation.turn < 2) await t.clock.advance(1000);
    }
    t.engine.stopDialogue();
    const fresh = openedUrls.slice(afterReset);
    assert.ok(fresh.includes('https://claude.ai/'), 'вторая модель открыта на начальной странице');
    for (const url of fresh) {
      assert.ok(!url.includes('/c/council-a') && !url.includes('/chat/council-b'), `старая беседа не открылась: ${url}`);
    }
    assert.match(t.chat.sentTexts.find((text) => text.includes('Новая тема для Совета')), /Тема запроса Совету/, 'новый запрос отправлен');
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

test('пропажа приметы отправленного сообщения — предупреждение, а не тишина', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    t.chat.userSends();
    t.chat.emit({ t: 'anchorlost', href: 'https://chat.test/длинный-разговор' });
    await settle();
    assert.ok(t.engine.state.journal.some((line) => line.includes('примета отправленного сообщения пропала')), 'запись в журнале');
    assert.ok(t.engine.state.notices.some((n) => n.kind === 'warn' && n.text.includes('Примета последнего')), 'предупреждение показано');
    // Автоматика не встаёт на предохранитель: это подсказка, а не остановка.
    assert.equal(t.engine.state.hold, false);
  } finally {
    t.cleanup();
  }
});

test('молчание без блоков (noblock) — объяснение, а не тишина', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    t.chat.userSends();
    t.chat.emit({ t: 'noblock', href: 'https://chat.test/гигачат' });
    await settle();
    assert.ok(t.engine.state.journal.some((line) => line.includes('нет ни одного блока @@PC')), 'запись в журнале');
    assert.ok(t.engine.state.notices.some((n) => n.kind === 'warn' && n.text.includes('блоков «@@PC» на ней нет')), 'предупреждение с выходом показано');
    // Диагностика не останавливает автоматику: обмен продолжается, если ответ появится.
    assert.equal(t.engine.state.hold, false);
  } finally {
    t.cleanup();
  }
});

test('оборванный блок на странице (truncated) — подсказка развернуть ответ', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    t.chat.emit({ t: 'truncated', partial: '@@PC {"id":"9","steps":[["fs.write","x.txt"' });
    await settle();
    assert.ok(t.engine.state.journal.some((line) => line.includes('оборван')), 'запись в журнале');
    assert.ok(t.engine.state.notices.some((n) => n.kind === 'warn' && n.text.includes('без закрытия')), 'подсказка показана');
    // Обрывок не создаёт карточку блока: это сообщение о состоянии страницы.
    assert.equal(t.engine.state.entries.length, 0);
  } finally {
    t.cleanup();
  }
});

test('блок без маркера конца (grace) выполняется сам и пишется в журнал', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.blocks({ text: block(7, [['fs.write', 'без-маркера.txt', 'работает']]), own: false, after: true, grace: true });
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(7).status, 'done', 'grace-блок выполняется как свежий ответ');
    assert.equal(readFileSync(file(t, 'без-маркера.txt'), 'utf8'), 'работает');
    assert.ok(t.engine.state.journal.some((line) => line.includes('блок 7: принят без маркера конца')), 'случай виден в журнале');
  } finally {
    t.cleanup();
  }
});

test('блок, принятый по якорю генерации, выполняется как свежий ответ (Раунд 52)', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    t.chat.userSends();
    // Примета потеряна (сайт переформатировал наше сообщение, after: false),
    // но страница объявила готовность кнопкой отправки — свежесть подтверждена.
    t.chat.blocks({ text: block(66001, [['fs.write', 'якорь.txt', 'работает']]), own: false, after: false, anchor: true });
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(66001).status, 'done', 'якорный блок выполняется как свежий ответ');
    assert.equal(readFileSync(file(t, 'якорь.txt'), 'utf8'), 'работает');
    assert.ok(t.engine.state.journal.some((line) => line.includes('принят по якорю генерации')), 'случай виден в журнале');
  } finally {
    t.cleanup();
  }
});

test('якорная отметка не спасает блок вне ожидания ответа и свой блок (Раунд 52)', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    // Панель не вооружена: «якорь» от страницы не делает блок свежим ответом.
    t.chat.blocks({ text: block(66002, [['fs.write', 'не-сейчас.txt', 'нет']]), own: false, after: false, anchor: true });
    await settle();
    assert.equal(t.entry(66002).status, 'history');
    assert.equal(existsSync(file(t, 'не-сейчас.txt')), false);
    // Теперь ждём ответа, но блок — из сообщения пользователя: свой не выполняется.
    t.chat.userSends();
    t.chat.blocks({ text: block(66003, [['fs.write', 'мой.txt', 'нет']]), own: true, after: false, anchor: true });
    await settle();
    assert.equal(t.entry(66003).status, 'own');
    assert.equal(existsSync(file(t, 'мой.txt')), false);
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
    // Перерисовка чуть меняет пробелы внутри блока — дедупликация не должна
    // от этого зависеть: блок с тем же содержимым, но в другой разметке,
    // тоже считается повтором.
    t.chat.blocks({ text: '{"id":"ai",  "steps":\t[["fs.write","ai.txt","x"]] }', own: false, after: true, n: 2 });
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.entries.filter((e) => e.id === 'ai').map((e) => e.status).join(), 'done,duplicate,duplicate');
    assert.equal(readFileSync(file(t, 'ai.txt'), 'utf8'), 'изменено', 'повтор с изменёнными пробелами не выполнялся');
    // Вручную запустить можно любой.
    t.engine.runEntry(t.entry('old').uid);
    await settle();
    assert.equal(t.entry('old').status, 'done');
    assert.equal(existsSync(file(t, 'old.txt')), true);
  } finally {
    t.cleanup();
  }
});

test('нумерация блоков: каждая инструкция выдаёт новую тысячу стартовых номеров', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    await t.engine.sendPrompt('start');
    await t.engine.sendPrompt('start');
    await settle();
    assert.match(t.chat.sentTexts[0], /НУМЕРАЦИЯ[\s\S]*с 1000: первый блок — id "1000"/, 'первая инструкция — старт с 1000');
    assert.match(t.chat.sentTexts[1], /НУМЕРАЦИЯ[\s\S]*с 2000: первый блок — id "2000"/, 'вторая инструкция — старт с 2000');
  } finally {
    t.cleanup();
  }
});

test('маркер конца ответа уходит агенту, «тихий переезд» останавливает автоматику и ждёт решения', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    await t.engine.sendPrompt('start');
    await settle();
    assert.match(t.chat.cfg.endMark, /^@@END\([a-z0-9]{6}\)$/, 'токен конца ответа в cfg агента');
    assert.ok(t.chat.sentTexts[0].includes(t.chat.cfg.endMark), 'инструкция содержит маркер конца');
    const escaped = t.chat.cfg.endMark.replaceAll('(', '\\(').replaceAll(')', '\\)');
    assert.match(t.chat.sentTexts[0], new RegExp(`9\\. [\\s\\S]*${escaped}`), 'маркер в правиле 9 инструкции');
    const count = t.chat.sentTexts.length;
    t.chat.moved();
    await settle();
    assert.equal(t.chat.sentTexts.length, count, 'после смены разговора ничего не отправляется само: это может быть ручной переход в другой чат');
    assert.equal(t.engine.state.hold, true, 'автоматика остановлена предохранителем');
    assert.ok(t.engine.state.unsent, 'последнее сообщение ждёт в карточке «Не отправлено»');
    assert.equal(t.engine.state.unsent.text, t.chat.sentTexts[0], 'в карточке именно последнее наше сообщение');
    await t.engine.resendUnsent();
    await settle();
    assert.equal(t.chat.sentTexts.length, count + 1, 'решение пользователя отправляет сообщение');
    assert.equal(t.chat.sentTexts.at(-1), t.chat.sentTexts[0], 'повторяется именно последнее наше сообщение');
  } finally {
    t.cleanup();
  }
});

test('конец ответа — сигнал для всех: без инструкции агент получает общий маркер @@END', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.hello();
    await settle();
    assert.equal(t.chat.cfg.endMark, '@@END', 'без токена агенту уходит общий маркер @@END — конец ответа признаётся в любом режиме');
    await t.engine.sendPrompt('start');
    await settle();
    assert.match(t.chat.cfg.endMark, /^@@END\([a-z0-9]{6}\)$/, 'после инструкции маркер становится персональным (с кодом)');
  } finally {
    t.cleanup();
  }
});

test('тишина с маркером конца (sealed): результат уходит сразу, хотя сайт «ещё генерирует» и якорь не активен', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends('создай файл');
    // Как обновлённый Qwen после готового ответа: примета генерации ещё на месте,
    // кнопка-якорь не активна. Без sealed доставка ждала бы их (до 15 секунд), с
    // sealed — модель уже объявила конец ответа маркером, и результат уезжает немедленно.
    t.chat.generating = true;
    t.chat.anchorReady = false;
    t.chat.anchorSel = '#voice';
    t.chat.blocks(block('se', [['fs.write', 'sealed.txt', 'готово']]));
    t.chat.quiet('', true);
    await settle();
    assert.equal(t.entry('se').status, 'done', 'блок выполнен');
    assert.equal(t.chat.sentTexts.length, 2, 'результат отправлен без ожидания примет покоя');
    assert.ok(!t.chat.requests.includes('isGenerating'), 'приметы генерации не запрашивались');
    assert.ok(!t.chat.requests.includes('anchorReady'), 'якорь не запрашивался');
    assert.ok(t.engine.state.journal.some((line) => line.includes('маркер конца ответа')), 'в журнале видно, почему вставка не ждала');
  } finally {
    t.cleanup();
  }
});

test('«разрешить всё в этом блоке» на запуске покрывает запуски следующих блоков до своего сообщения', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask' });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    // Заранее заданных ответов окну Windows нет: если бы хост или панель спросили, шаг упал бы с denied.
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo 1']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask.action.detail, 'echo 1');
    t.engine.answer(t.engine.state.ask.uid, 'approve-all');
    await settle();
    assert.equal(t.entry(1).status, 'done');
    // Протокол приносит каждую команду отдельным блоком — без гранта на обмен
    // подтверждать пришлось бы каждый.
    t.chat.blocks(block(2, [['run', 'echo 2']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask, null, 'второй блок с запуском не спрашивает');
    assert.equal(t.entry(2).status, 'done');
    t.chat.blocks(block(3, [['run', 'echo 3']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask, null, 'третий блок тоже не спрашивает');
    assert.equal(t.entry(3).status, 'done');
    // Своё сообщение в чат снимает грант: следующий запуск снова спрашивает.
    t.chat.userSends();
    t.chat.blocks(block(4, [['run', 'echo 4']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask?.action.detail, 'echo 4', 'после своего сообщения грант снят');
  } finally {
    t.cleanup();
  }
});

test('с правами администратора «разрешить всё» на запуски следующих блоков не распространяется', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask' });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    t.engine.state.hello.elevated = true;
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo 1'], ['run', 'echo 2']], { onError: 'continue' }));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask.action.detail, 'echo 1');
    t.engine.answer(t.engine.state.ask.uid, 'approve-all');
    await settle();
    assert.equal(t.engine.state.ask?.action.detail, 'echo 2', 'каждый запуск с повышенными правами спрашивается отдельно');
  } finally {
    t.cleanup();
  }
});

test('образец из инструкции не выполняется, даже если страница о нём промолчала', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    await t.engine.sendPrompt('start');
    await settle();
    assert.match(t.chat.sentTexts[0], /^Дальнейшее общение в этом чате ведётся по протоколу ChatHands/);
    assert.equal(t.engine.state.settings.introDone, true);
    // Сайт показал наше сообщение; сценарий страницы не пометил блок как «свой».
    t.chat.blocks({ text: scanBlocks(EXAMPLE)[0].json, own: false, after: true });
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.entries.length, 0, 'пустой образец не создаёт карточку');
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

test('«разрешить всё в этом блоке» снимает и окно Windows хоста', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask' });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    // Заранее заданных ответов окну Windows нет: если бы хост спросил, шаг упал бы с denied.
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo 1'], ['run', 'echo 2']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.ask.action.detail, 'echo 1');
    t.engine.answer(t.engine.state.ask.uid, 'approve-all');
    await settle();
    // Ни панель, ни хост больше не спрашивают: оба запуска покрыты грантом на блок.
    assert.equal(t.engine.state.ask, null, 'панель не спрашивает о втором запуске');
    assert.equal(t.host.state.asked.length, 0, 'хост не показывает окно Windows');
    assert.equal(t.entry(1).status, 'done');
    const [reply] = results(t.chat.sentTexts[1]);
    assert.deepEqual(reply.steps.map((s) => s.out), ['выполнено: echo 1', 'выполнено: echo 2']);
    // Одиночное «Разрешить» окно Windows сохраняет — это проверяет предыдущий тест.
  } finally {
    t.cleanup();
  }
});

test('«Выполнить» на блоке снимает окно Windows для его запусков', async () => {
  const t = await createRig({ mode: 'manual', policy: 'ask' });
  try {
    t.host.state.runHandler = (command) => ({ code: 0, out: `выполнено: ${command}` });
    t.chat.userSends();
    t.chat.blocks(block(1, [['run', 'echo 1'], ['run', 'echo 2']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.entry(1).status, 'waiting');
    t.engine.runEntry(t.entry(1).uid);
    await settle();
    // Команды были видны в карточке блока: панель не спрашивает, окно Windows тоже.
    assert.equal(t.engine.state.ask, null, 'панель не спрашивает о запусках одобренного блока');
    assert.equal(t.host.state.asked.length, 0, 'хост не показывает окно Windows');
    assert.equal(t.entry(1).status, 'done');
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
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#voice';
    t.engine.state.profiles.find((item) => item.id === 'claude').anchorSel = '#voice';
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
    // Новая команда от ИИ не снимает остановку: «Стоп» — предохранитель. Блок виден
    // карточкой и ждёт ручного решения, ничего не выполняется и не отправляется.
    await t.engine.updateSettings({ mode: 'semi' });
    t.chat.blocks(block(3, [['fs.write', 'd.txt', '4']]));
    await settle();
    assert.equal(t.engine.state.hold, true, 'новая команда от ИИ не снимает остановку');
    assert.equal(t.entry(3).status, 'stopped', 'блок при остановке не выполняется');
    assert.equal(t.engine.state.ask, null, 'карточка подтверждения не появляется — автоматика стоит');
    assert.equal(existsSync(file(t, 'd.txt')), false);
    await t.clock.advance(30000);
    assert.equal(t.chat.sentTexts.length, 1, 'в чат ничего не отправлено');
    // «Продолжить» снимает предохранитель: автоматика снова работает, но остановленные
    // блоки по-прежнему ждут ручного запуска.
    await t.engine.resume();
    await settle();
    assert.equal(t.engine.state.hold, false);
    assert.equal(t.entry(3).status, 'stopped', 'остановленный блок сам не выполняется');
    // Ручной запуск («Выполнить») покрывает шаги, которые были видны в списке.
    t.engine.runEntry(t.entry(3).uid);
    await settle();
    assert.equal(t.entry(3).status, 'done', 'после ручного запуска блок выполнен');
    assert.equal(existsSync(file(t, 'd.txt')), true);
  } finally {
    t.cleanup();
  }
});

test('не доставленный результат не теряется: дописать к своему тексту, отправить только команду', async () => {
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
    assert.equal(unsent.fieldHasText, true, 'поле занято — панель показывает «Отправить только команду»');
    assert.equal(t.chat.composer, 'я как раз печатаю');
    assert.equal(t.chat.sentTexts.length, 1);
    // Дописать к своему тексту и отправить: клик по кнопке — и есть приказ «отправить».
    await t.engine.appendUnsent();
    assert.equal(t.chat.sentTexts.at(-1), `я как раз печатаю\n${unsent.text}`, 'дописанное сообщение ушло в чат само');
    assert.equal(t.chat.composer, '', 'поле опустело после автоматической отправки');
    assert.equal(t.engine.state.unsent, null);
    // Отправить только команду: набранный текст заменяется, поле очищается и уходит.
    t.chat.composer = 'снова занято';
    t.chat.blocks(block(2, [['fs.list']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.unsent.fieldHasText, true);
    await t.engine.resendUnsent();
    await settle();
    assert.equal(t.engine.state.unsent, null);
    assert.equal(results(t.chat.sentTexts.at(-1))[0].id, '2', 'результат доставлен');
    assert.equal(t.chat.composer, '', 'набранный текст удалён: ушла только команда');
  } finally {
    t.cleanup();
  }
});

test('поле опустело — кнопки возвращаются к «Отправить ещё раз» и «Дописать в поле»', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.composer = 'черновик в поле';
    t.chat.blocks(block(3, [['fs.list']]));
    t.chat.quiet();
    await settle();
    assert.equal(t.engine.state.unsent.fieldHasText, true);
    t.chat.composer = '';
    await t.clock.advance(1600); // наблюдатель поля перечитывает его раз в полторы секунды
    assert.equal(t.engine.state.unsent.fieldHasText, false, 'поле пусто — прежние имена кнопок');
    await t.engine.resendUnsent();
    assert.equal(t.engine.state.unsent, null);
    assert.equal(results(t.chat.sentTexts.at(-1))[0].id, '3');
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

test('состояние «ждём ответа ИИ» кончается перезагрузкой; долгий ответ историей не становится (Раунд 57)', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.hello();
    t.chat.blocks(block(1, [['fs.write', 'a.txt', '1']]));
    await settle();
    assert.equal(t.entry(1).status, 'history', 'после перезагрузки всё на странице — старое');
    t.chat.userSends();
    // Двадцатиминутный срок свежести убран: свежесть решает страница по номерам команд,
    // пол снимается при отправке. Ответ, пришедший через сорок минут (долгое
    // размышление, длинная генерация), — ответ на наше сообщение, а не история.
    await t.clock.advance(40 * 60 * 1000);
    t.chat.blocks(block(2, [['fs.write', 'b.txt', '1']]));
    await settle();
    assert.equal(t.entry(2).status, 'done', 'долгий ответ выполняется, а не помечается историей');
    assert.equal(existsSync(file(t, 'a.txt')), false, 'блок до перезагрузки не выполнялся');
    assert.equal(existsSync(file(t, 'b.txt')), true);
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

test('отказ устаревшей карточки: после своего сообщения — тихая отмена без ошибки в чат', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(5001, [['run', 'python script.py']]));
    await settle();
    assert.ok(t.engine.state.ask, 'карточка подтверждения появилась');
    // Пользователь вместо ответа на карточку отправляет своё сообщение.
    await t.engine.sendCustom('напомню правила: никаких установок без спроса');
    await settle();
    assert.equal(t.chat.sentTexts.length, 2);
    t.chat.busy(); // ИИ начала отвечать на сообщение пользователя
    const askUid = t.engine.state.ask.uid;
    t.engine.answer(askUid, 'reject');
    await settle();
    assert.equal(t.engine.state.ask, null, 'карточка закрылась');
    assert.equal(t.entry(5001).status, 'stopped');
    assert.equal(t.engine.state.pending, 0, 'ошибка отказа не встала в очередь отправки');
    t.chat.quiet();
    await settle();
    await t.clock.advance(25000);
    assert.equal(t.chat.sentTexts.length, 2, 'в чат ушло только сообщение пользователя');
    assert.match(t.engine.state.notices.at(-1).text, /отменено без отправки/);
  } finally {
    t.cleanup();
  }
});

test('свежий отказ карточки: ИИ получает отказ, как и раньше', async () => {
  const t = await createRig({ mode: 'auto', policy: 'ask' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(5002, [['run', 'python script.py']]));
    await settle();
    t.engine.answer(t.engine.state.ask.uid, 'reject');
    await settle();
    assert.equal(t.entry(5002).status, 'failed');
    assert.equal(t.engine.state.pending, 1);
    t.chat.quiet();
    await settle();
    assert.equal(t.chat.sentTexts.length, 2);
    assert.match(t.chat.sentTexts[1], /не разрешил|denied/);
  } finally {
    t.cleanup();
  }
});

test('отклонение блока после своего сообщения: тихая отмена без ошибки в чат', async () => {
  const t = await createRig({ mode: 'manual' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(5003, [['fs.list', '.']]));
    await settle();
    assert.equal(t.entry(5003).status, 'waiting');
    await t.engine.sendCustom('сначала правило: не трогать папку archive');
    await settle();
    t.engine.rejectEntry(t.entry(5003).uid);
    await settle();
    assert.equal(t.entry(5003).status, 'stopped');
    assert.equal(t.engine.state.pending, 0);
    t.chat.quiet();
    await settle();
    await t.clock.advance(25000);
    assert.equal(t.chat.sentTexts.length, 2, 'в чат ушло только сообщение пользователя');
  } finally {
    t.cleanup();
  }
});

test('остановка — предохранитель: новая команда от ИИ не снимает её и ничего не отправляется', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.engine.stop();
    await settle();
    assert.equal(t.engine.state.hold, true);
    t.chat.blocks(block(5004, [['fs.list', '.']]));
    await settle();
    const entry = t.entry(5004);
    assert.equal(t.engine.state.hold, true, 'новая команда от ИИ не снимает остановку');
    assert.equal(entry.status, 'stopped', 'блок не выполняется: ждёт ручного решения');
    await t.clock.advance(25000);
    assert.equal(t.chat.sentTexts.length, 1, 'ничего не уходит само — остановка не снята');
    // Ручной запуск блока снимает остановку: результат уходит в чат.
    t.engine.runEntry(entry.uid);
    await settle();
    assert.equal(t.engine.state.hold, false, 'ручной запуск снимает остановку');
    assert.equal(entry.status, 'done');
    t.chat.quiet();
    await settle();
    await t.clock.advance(25000);
    assert.equal(t.chat.sentTexts.length, 2, 'результат уходит после снятия остановки');
    assert.match(t.chat.sentTexts[1], /@@PC-RESULT/);
  } finally {
    t.cleanup();
  }
});

test('кнопка «Остановить» появляется после первого блока ИИ', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    assert.equal(t.engine.state.cycleStarted, false, 'до обмена командами кнопки нет');
    t.chat.userSends();
    t.chat.blocks(block(6001, [['fs.list', '.']]));
    await settle();
    assert.equal(t.engine.state.cycleStarted, true, 'первый блок ИИ открывает цикл');
  } finally {
    t.cleanup();
  }
});

test('зачистка при снятии предохранителя: блок, пропущенный сканером, не выполняется после «Продолжить»', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(7001, [['fs.list', '.']]));
    await settle();
    await t.engine.stop();
    await settle();
    assert.equal(t.engine.state.hold, true);
    const missed = block(7002, [['fs.write', 'sweep.txt', 'пропущен']]);
    // Блок уже стоит на странице, но сканер в спящей вкладке его не заметил: он
    // входит в снимок видимых блоков (sweep), а не в поток «blocks».
    t.chat.visibleBlocks = [missed];
    await t.engine.resume();
    assert.equal(t.engine.state.hold, false);
    // Снова сообщаем тот же блок (сканер «догнал»): он должен быть пропущен молча.
    const before = t.engine.state.entries.length;
    t.chat.blocks(missed);
    await settle();
    await t.clock.advance(25000);
    assert.equal(t.engine.state.entries.length, before, 'пропущенный блок не создаёт карточку');
    assert.equal(existsSync(file(t, 'sweep.txt')), false, 'и не выполняется');
    assert.equal(t.chat.sentTexts.length, 1, 'в чат ничего не ушло');
  } finally {
    t.cleanup();
  }
});

test('зачистка при снятии: блок, которого нет на странице, после «Продолжить» выполняется как новый', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    t.chat.userSends();
    t.chat.blocks(block(7101, [['fs.list', '.']]));
    await settle();
    await t.engine.stop();
    await settle();
    t.chat.visibleBlocks = []; // снимок пуст: свежих блоков на странице не видно
    await t.engine.resume();
    assert.equal(t.engine.state.hold, false);
    t.chat.blocks(block(7102, [['fs.write', 'fresh.txt', 'новый']]));
    await settle();
    assert.equal(t.entry(7102).status, 'done', 'новый блок после снятия выполняется');
    assert.equal(existsSync(file(t, 'fresh.txt')), true);
  } finally {
    t.cleanup();
  }
});


test('адрес страницы: открытие из строки адреса панели, кривой адрес отклоняется', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    const opened = await t.engine.openAddress('https://huggingface.co/spaces/demo-model');
    assert.equal(opened, true, 'адрес принят');
    assert.ok(t.host.state.navigated.some((item) => item[0] === 'open' && item[1] === 'https://huggingface.co/spaces/demo-model'), 'chat.open вызван с этим адресом');
    t.engine.handleEvent('chatnav', ['https://huggingface.co/spaces/demo-model', '0', '0']);
    assert.equal(t.engine.state.chat.url, 'https://huggingface.co/spaces/demo-model', 'строка адреса обновилась');
    const bad = await t.engine.openAddress('javascript:alert(1)');
    assert.equal(bad, false, 'не-адрес отклонён');
    assert.ok(t.engine.state.notices.some((n) => /http/.test(n.text)), 'есть объяснение, каким должен быть адрес');
    assert.equal(await t.engine.openAddress('   '), false, 'пустая строка тоже отклоняется');
  } finally {
    t.cleanup();
  }
});

test('доставка зависла — предохранитель прерывает её, статус в панели сбрасывается', async () => {
  const t = await createRig({ mode: 'auto' });
  try {
    // Запрос вставки средствами браузера никогда не отвечает: без предохранителя
    // доставка висела бы вечно, панель молчала («после клика тишина»).
    t.host.state.onCdp = () => new Promise(() => {});
    const sending = t.engine.sendPrompt('start');
    await settle();
    assert.equal(t.engine.state.delivering, true, 'доставка в процессе');
    assert.ok(t.engine.state.deliverStep, 'текущий шаг доставки виден в панели');
    await t.clock.advance(DELIVER_TIMEOUT_MS);
    await sending;
    assert.equal(t.engine.state.delivering, false, 'доставка завершена предохранителем');
    assert.equal(t.engine.state.deliverStep, '', 'статус шага сброшен');
    assert.match(t.engine.state.unsent.reason, /предохранителем/, 'карточка «Не отправлено» объясняет, что случилось');
    assert.ok(t.engine.state.journal.some((line) => line.includes('не доставлено')), 'журнал пишет отказ');
  } finally {
    t.cleanup();
  }
});

test('диагностика: хронология в журнале и вердикт о вечном покое якоря', async () => {
  const t = await createRig();
  try {
    // Картинка обновлённого Qwen: якорь «отправить» при пустом поле всегда неактивен,
    // о покое судит микрофон. Диагностика обязана это увидеть и назвать словами.
    t.engine.state.profiles.find((item) => item.id === 'chatgpt').anchorSel = '#send';
    await t.engine.updateSettings({ profileId: 'chatgpt' });
    t.chat.hello(); // профиль уже был выбран: hello переотправляет cfg с якорем на страницу
    t.chat.anchorSel = '#send';
    t.chat.anchorReady = false;
    t.chat.anchorWhy = 'disabled';
    let phase = 'idle';
    t.host.state.onChatSubmit = () => { phase = 'generating'; t.chat.generating = true; };
    const run = t.engine.runDiagnostics();
    await settle();
    assert.ok(t.engine.state.diagnosing, 'диагностика идёт');
    for (let i = 0; i < 10; i += 1) await t.clock.advance(2000); // запас якоря в доставке + такты сэмплов
    assert.equal(phase, 'generating', 'пробное сообщение ушло, сайт «генерирует»');
    t.chat.generating = false; // ответ готов, поле пустое — обмен завершён
    for (let i = 0; i < 6; i += 1) await t.clock.advance(2000);
    await run;
    assert.equal(t.engine.state.diagnosing, false, 'диагностика завершилась');
    const journalText = t.engine.state.journal.join('\n');
    assert.match(journalText, /диагностика покой:/, 'снимок покоя до отправки');
    assert.match(journalText, /диагностика \+\d+ с: генерация \| disabled/, 'переход в генерацию попал в хронологию');
    assert.match(journalText, /диагностика итог: ответ получен за \d+ с/, 'итог с длительностью цикла');
    assert.match(journalText, /вечный покой/, 'вердикт называет вечный покой якоря');
    assert.match(journalText, /о покое судит кнопка «Voice Input»/, 'вердикт называет судью покоя');
  } finally {
    t.cleanup();
  }
});

test('диагностика: без доставляемого поля — наблюдение прекращается, карточка объясняет', async () => {
  const t = await createRig();
  try {
    t.chat.found = false;
    t.chat.hello(); // страница «перегрузилась» и поле ввода ещё не появилось
    const run = t.engine.runDiagnostics();
    await settle();
    for (let i = 0; i < 6; i += 1) await t.clock.advance(2000);
    await run;
    const journalText = t.engine.state.journal.join('\n');
    assert.match(journalText, /диагностика покой:/, 'снимок покоя снят, даже когда поля ещё нет');
    assert.match(journalText, /доставить не удалось/, 'итог объясняет, что обмен не начался');
    assert.equal(t.engine.state.diagnosing, false);
  } finally {
    t.cleanup();
  }
});
