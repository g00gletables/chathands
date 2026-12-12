// Доставка текста в чат: вставка, проверка, отправка — на «странице чата» из tests/helpers.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from '../fake-host.mjs';
import { createFakeChat, createClock } from '../helpers.mjs';
import { createChatLink, sameText, ANCHOR_GRACE_MS } from '../../web/shared/chatlink.js';
import { buildStartPrompt } from '../../web/shared/prompt.js';
import { normalizeProfile } from '../../web/shared/profiles.js';

function rig(profilePatch = {}) {
  const host = createFakeHost();
  const chat = createFakeChat(host);
  const clock = createClock();
  const waiters = new Map();
  let seq = 0;
  host.state.onEvent = (kind, [raw]) => {
    const message = JSON.parse(raw);
    if (message.t === 're') waiters.get(message.id)?.(message);
  };
  const agent = (op, payload = {}) => new Promise((resolve, reject) => {
    const id = (seq += 1);
    waiters.set(id, resolve);
    host.call('chat.post', JSON.stringify({ t: 'req', id, op, ...payload })).catch(reject);
  });
  const link = createChatLink({ host, agent, sleep: clock.sleep });
  const profile = { ...normalizeProfile({ url: 'https://chat.test/' }), ...profilePatch };
  return { host, chat, link, profile, cleanup: () => host.cleanup() };
}

const TEXT = '@@PC-RESULT {"id":"1","ok":true,"steps":[{"n":1,"ok":true,"out":"строка 1\\nстрока 2"}]}';

test('доставка: вставка средствами браузера, проверка, Enter', async () => {
  const t = rig();
  try {
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.deepEqual(t.host.state.cdp.map((c) => c[0]), ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    assert.ok(!t.chat.requests.includes('insert') && !t.chat.requests.includes('click'));
  } finally {
    t.cleanup();
  }
});

test('доставка: если вставка средствами браузера не сработала, текст записывается в поле напрямую', async () => {
  const t = rig();
  try {
    t.chat.cdpWorks = false;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.ok(t.chat.requests.includes('insert'));
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    const dom = rig({ insert: 'dom' });
    assert.deepEqual(await dom.link.deliver(TEXT, { profile: dom.profile }), { ok: true, sent: true });
    assert.equal(dom.host.state.cdp.filter((c) => c[0] === 'Input.insertText').length, 0);
    dom.cleanup();
  } finally {
    t.cleanup();
  }
});

test('доставка: в занятое поле ничего не вставляется', async () => {
  const t = rig();
  try {
    t.chat.composer = 'я печатаю вопрос';
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'composer_busy');
    assert.equal(t.chat.composer, 'я печатаю вопрос');
    assert.equal(t.host.state.cdp.length, 0);
    t.chat.composer = '';
    t.chat.found = false;
    assert.equal((await t.link.deliver(TEXT, { profile: t.profile })).reason, 'no_composer');
    // Поле ввода не появилось — система ждала его до 90 секунд, вызывая prepare многократно,
    // а не падала после первого вызова (как было до объединения циклов ожидания).
    const prepareCalls = t.chat.requests.filter((op) => op === 'prepare').length;
    assert.ok(prepareCalls > 1, `prepare вызвано ${prepareCalls} раз, ожидается больше 1`);
  } finally {
    t.cleanup();
  }
});

test('маркер конца ответа (sealed): доставка вставляет сразу, не спрашивая ни примет генерации, ни якоря', async () => {
  const t = rig({ anchorSel: '#voice' });
  try {
    // Как обновлённый Qwen после ответа: сайт всё ещё показывает примету генерации,
    // кнопка-якорь на месте, но не активна — без маркера доставка стояла бы на них.
    t.chat.generating = true;
    t.chat.anchorReady = false;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile, sealed: true }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT], 'модель сама объявила конец ответа — результат уехал немедленно');
    assert.ok(!t.chat.requests.includes('isGenerating'), 'приметы генерации не запрашивались');
    assert.ok(!t.chat.requests.includes('anchorReady'), 'якорь не запрашивался');
    assert.equal(t.chat.composer, '', 'поле опустело — сообщение ушло');
  } finally {
    t.cleanup();
  }
});

test('без sealed доставка по-прежнему ждёт приметы: генерация даёт отказ, неактивный якорь — запас', async () => {
  const t = rig({ anchorSel: '#voice' });
  try {
    t.chat.generating = true;
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.equal(outcome.reason, 'generation_busy');
    assert.deepEqual(t.chat.sentTexts, []);
    // Якорь на месте, но не активен: доставка ждёт весь запас, потом идёт по общим приметам.
    t.chat.generating = false;
    t.chat.anchorReady = false;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    const anchorCalls = t.chat.requests.filter((op) => op === 'anchorReady').length;
    assert.ok(anchorCalls >= ANCHOR_GRACE_MS / 500, `якорь опрашивался весь запас (${anchorCalls} раз)`);
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
  } finally {
    t.cleanup();
  }
});

test('доставка: если поле ввода появляется не сразу, система ждёт его и потом вставляет текст', async () => {
  const t = rig();
  try {
    t.chat.found = false;
    let prepareCalls = 0;
    // Эмулируем страницу, которая грузится: первые два prepare возвращают found=false,
    // третий — found=true (UI чата отрисовался).
    t.chat.onPrepare = () => {
      prepareCalls += 1;
      if (prepareCalls >= 3) t.chat.found = true;
    };
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.sent, true);
    assert.ok(prepareCalls >= 3, `prepare вызвано ${prepareCalls} раз, ожидается не меньше 3`);
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
  } finally {
    t.cleanup();
  }
});

test('доставка: если в поле оказался другой текст, повторной вставки и отправки нет', async () => {
  const t = rig();
  try {
    t.chat.transform = (text) => text.slice(0, 20);
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.reason, outcome.inserted], [false, 'insert_mismatch', true]);
    assert.deepEqual(t.chat.sentTexts, []);
    assert.equal(t.host.state.cdp.filter((c) => c[0] === 'Input.insertText').length, 1);
    assert.ok(!t.chat.requests.includes('insert'));
    // Сайт, который только меняет пробелы и переводы строк, — не помеха.
    const soft = rig();
    soft.chat.transform = (text) => `${text.replaceAll(' ', '\u00a0')}\n`;
    assert.deepEqual(await soft.link.deliver(TEXT, { profile: soft.profile }), { ok: true, sent: true });
    soft.cleanup();
  } finally {
    t.cleanup();
  }
});

test('отправка: запасной способ, если основной не сработал; без повторных нажатий', async () => {
  const t = rig();
  try {
    t.chat.enterWorks = false;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.equal(t.chat.requests.filter((op) => op === 'click').length, 1);
    const click = rig({ send: 'click' });
    assert.deepEqual(await click.link.deliver(TEXT, { profile: click.profile }), { ok: true, sent: true });
    assert.equal(click.host.state.cdp.filter((c) => c[0] === 'Input.dispatchKeyEvent').length, 0, 'Enter не нажимался: поле уже опустело');
    click.cleanup();
  } finally {
    t.cleanup();
  }
});

test('доставка: сообщение ушло, а поле ещё держит текст — запасной способ не нажимается второй раз (у Gemini двоилась отправка)', async () => {
  const t = rig();
  try {
    // Как Gemini: Enter отправил сообщение, но поле ещё несколько секунд показывает текст.
    t.chat.keepsText = true;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT], 'сообщение в чате одно, без дубликата');
    assert.ok(!t.chat.requests.includes('click'), 'кнопка не нажималась: примета показала, что сообщение уже ушло');
    assert.equal(t.host.state.cdp.filter((c) => c[0] === 'Input.dispatchKeyEvent').length, 2, 'Enter нажат один раз');
  } finally {
    t.cleanup();
  }
});

test('кнопка отправки появляется не сразу — клик повторяется, и сообщение уходит', async () => {
  const t = rig({ send: 'click' });
  try {
    t.chat.clickFailsFirst = 3; // сайт сменяет микрофон на кнопку отправки с задержкой
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.equal(t.chat.requests.filter((op) => op === 'click').length, 4);
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.equal(t.host.state.cdp.filter((c) => c[0] === 'Input.dispatchKeyEvent').length, 0, 'Enter не понадобился');
  } finally {
    t.cleanup();
  }
});

test('кнопка есть, но не активна (сайт не зарегистрировал текст) — перепечатка средствами браузера, отправка проходит (как у Qwen)', async () => {
  const t = rig({ send: 'button' });
  try {
    t.chat.clickDisabled = 1; // первый клик: кнопка disabled, текст в поле сайт «не увидел»
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    // Перепечатка: поле очищалось (insert с пустым текстом) и текст вписан заново
    // средствами браузера, как настоящий ввод с клавиатуры.
    assert.ok(t.chat.requests.includes('insert'), 'поле очищалось перед перепечаткой');
    assert.equal(t.host.state.cdp.filter((c) => c[0] === 'Input.insertText').length >= 2, true, 'текст перепечатан средствами браузера');
  } finally {
    t.cleanup();
  }
});

test('Enter не сработал, кнопка не активна — перепечатка спасает отправку и в порядке по умолчанию', async () => {
  const t = rig(); // порядок: Enter, затем кнопка
  try {
    t.chat.enterWorks = false;
    t.chat.clickDisabled = 1;
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
  } finally {
    t.cleanup();
  }
});

test('кнопка не активна и после перепечатки — сообщение не уходит, причина объясняет', async () => {
  const t = rig({ send: 'button' });
  try {
    t.chat.clickDisabled = 99; // кнопка не активна всё время
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.reason, outcome.inserted], [false, 'send_failed', true]);
    assert.ok(outcome.message.includes('не активна'), outcome.message);
    assert.equal(t.chat.composer, TEXT, 'текст остался в поле — отправить можно вручную');
    assert.deepEqual(t.chat.sentTexts, []);
  } finally {
    t.cleanup();
  }
});

test('способ «только кнопкой»: Enter не нажимается никогда', async () => {
  const t = rig({ send: 'button' });
  try {
    t.chat.clickWorks = false;
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.reason, outcome.inserted], [false, 'send_failed', true]);
    assert.equal(t.host.state.cdp.filter((c) => c[0] === 'Input.dispatchKeyEvent').length, 0, 'Enter не нажимался: режим «только кнопкой»');
    assert.equal(t.chat.composer, TEXT, 'текст остался в поле');
    const ok = rig({ send: 'button' });
    assert.deepEqual(await ok.link.deliver(TEXT, { profile: ok.profile }), { ok: true, sent: true });
    assert.equal(ok.host.state.cdp.filter((c) => c[0] === 'Input.dispatchKeyEvent').length, 0);
    ok.cleanup();
  } finally {
    t.cleanup();
  }
});

test('отправка не удалась: текст остаётся в поле, об этом сообщается', async () => {
  const t = rig();
  try {
    t.chat.enterWorks = false;
    t.chat.clickWorks = false;
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.reason, outcome.inserted], [false, 'send_failed', true]);
    assert.equal(t.chat.composer, TEXT);
    assert.deepEqual(t.chat.sentTexts, []);
  } finally {
    t.cleanup();
  }
});

test('отправка всегда выполняется автоматически, даже для старого профиля с send=none', async () => {
  const t = rig({ send: 'none' });
  try {
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.equal(t.chat.composer, '');
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
  } finally {
    t.cleanup();
  }
});

test('дописать к тексту в поле: без профиля — только дописать, с профилем — дописать и отправить', async () => {
  const t = rig();
  try {
    t.chat.composer = 'мой вопрос';
    assert.deepEqual(await t.link.append(TEXT), { ok: true });
    assert.equal(t.chat.composer, `мой вопрос\n${TEXT}`);
    assert.deepEqual(t.chat.sentTexts, [], 'без профиля отправки нет — старое поведение');
    const withProfile = rig();
    withProfile.chat.composer = 'мой вопрос';
    assert.deepEqual(await withProfile.link.append(TEXT, { profile: withProfile.profile }), { ok: true, sent: true });
    assert.deepEqual(withProfile.chat.sentTexts, [`мой вопрос\n${TEXT}`], 'клик «Отправить вместе с текстом» — приказ отправить: сообщение ушло само');
    assert.equal(withProfile.chat.composer, '');
    withProfile.cleanup();
  } finally {
    t.cleanup();
  }
});

test('сверка вставленного текста: оформление разметки допускается, обрыв и подмена — нет', () => {
  const prompt = buildStartPrompt();
  assert.equal(sameText(prompt, prompt), true);
  assert.equal(sameText(prompt.replaceAll('\n', '\n\n').replaceAll(' ', '\u00a0'), prompt), true, 'пробелы и переводы строк');
  // Редактор сайта превратил ``` в блок кода, а «1.» и «1)» в начале строки — в
  // нумерованный список (CommonMark допускает оба разделителя) — маркеры пропали.
  const formatted = prompt.replaceAll('```', '').replace(/^\d{1,3}[.)] /gm, '').replace(/^- /gm, '');
  assert.notEqual(formatted.length, prompt.length);
  assert.equal(sameText(formatted, prompt), true, 'служебные знаки разметки пропали — текст тот же');
  assert.equal(sameText(prompt.slice(0, prompt.length - 200), prompt), false, 'оборванный текст');
  assert.equal(sameText(prompt.slice(0, Math.floor(prompt.length * 0.95)), prompt), false, 'оборван на двадцатую часть');
  assert.equal(sameText(prompt.replace('ChatHands', 'ChatHandz'), prompt), false, 'изменённое слово');
  assert.equal(sameText(`${prompt} и ещё мой текст`, prompt), false, 'лишний текст');
  assert.equal(sameText('', prompt), false);
  assert.equal(sameText('', ''), true);
  const result = '@@PC-RESULT {"id":"1","ok":true,"steps":[{"n":1,"ok":true,"out":"42"}]}';
  assert.equal(sameText(result.replace('"42"', '"43"'), result), false, 'другая цифра в результате');
});
