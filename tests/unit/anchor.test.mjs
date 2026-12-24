// Кнопка-якорь (индикатор состояния покоя при пустом поле): ожидание ДО вставки текста,
// сессионный выбор с «Запомнить», пикер в редакторе подключения. Агентская проверка
// anchorReady эмулируется «страницей чата» (tests/helpers.mjs), движок и доставка — настоящие.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHost } from '../fake-host.mjs';
import { createFakeChat, createClock, createRig, settle } from '../helpers.mjs';
import { createChatLink } from '../../web/shared/chatlink.js';
import { normalizeProfile } from '../../web/shared/profiles.js';

const TEXT = '@@PC-RESULT {"id":"1","ok":true,"steps":[{"n":1,"ok":true,"out":"готово"}]}';
const SEL = '[data-testid="send-button"]';

function linkRig(profilePatch = {}) {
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

test('доставка без якоря работает по-старому: запросов anchorReady нет', async () => {
  const t = linkRig();
  try {
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.ok(!t.chat.requests.includes('anchorReady'), 'без якоря проверка не запрашивается');
  } finally {
    t.cleanup();
  }
});

test('якорь активен: отправка идёт сразу, проверка якоря была ДО вставки', async () => {
  const t = linkRig({ anchorSel: SEL });
  try {
    assert.deepEqual(await t.link.deliver(TEXT, { profile: t.profile }), { ok: true, sent: true });
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.equal(t.chat.requests.filter((op) => op === 'anchorReady').length, 1);
    assert.ok(t.chat.requests.indexOf('anchorReady') < t.chat.requests.indexOf('prepare'), 'якорь проверяется раньше prepare');
    assert.ok(t.chat.requests.indexOf('anchorReady') < t.chat.requests.indexOf('read'), 'якорь проверяется раньше вставки и чтения поля');
  } finally {
    t.cleanup();
  }
});

test('якорь занят (модель отвечает): вставка не начинается, пока якорь не появится', async () => {
  const t = linkRig({ anchorSel: SEL });
  try {
    t.chat.anchorReady = false;
    let checks = 0;
    t.chat.onAnchorReady = () => {
      checks += 1;
      if (checks >= 3) t.chat.anchorReady = true;
    };
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.sent], [true, true]);
    assert.ok(checks >= 3, `проверок якоря: ${checks}, ожидается не меньше 3`);
    assert.ok(t.chat.requests.indexOf('prepare') > t.chat.requests.lastIndexOf('anchorReady'), 'prepare идёт после готового якоря');
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.equal(t.chat.composer, '');
  } finally {
    t.cleanup();
  }
});

test('якорь долго не активен, примет генерации нет: после запаса доставка идёт по общим приметам', async () => {
  // Покой вида «кнопка отправки постоянно видна и неактивна при пустом поле» (обновлённый
  // Qwen сменил голосовой набор на такую кнопку) раньше держал доставку 90 секунд и ронял
  // её с anchor_busy: каждое сообщение после первого молча терялось, а панель молчала.
  // Теперь такой якорь задерживает доставку только на запас, дальше решают общие приметы.
  const t = linkRig({ anchorSel: SEL });
  try {
    t.chat.anchorReady = false; // why: 'disabled' — кнопка на месте, но не активна
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.sent], [true, true], 'доставка прошла по общим приметам');
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.ok(t.host.state.cdp.some((item) => item[0] === 'Input.insertText'), 'текст вставлен средствами браузера');
    assert.ok(t.chat.requests.filter((op) => op === 'anchorReady').length >= 25, `якорь опрашивался весь запас (проверок: ${t.chat.requests.filter((op) => op === 'anchorReady').length})`);
    assert.ok(t.chat.requests.indexOf('prepare') > t.chat.requests.lastIndexOf('anchorReady'), 'prepare идёт после запаса, вставка — после него');
  } finally {
    t.cleanup();
  }
});

test('селектор якоря не находит кнопку (сайт обновил разметку) — доставка идёт по общим приметам сразу', async () => {
  // «Мёртвый» якорь (сайт обновил разметку или переставил разговор — как GPT) больше
  // не блокирует отправку и не роняет её с anchor_busy: он ничего не может сказать
  // о состоянии страницы, поэтому решают приметы генерации и готовность поля.
  const t = linkRig({ anchorSel: SEL });
  try {
    t.chat.anchorReady = false;
    t.chat.anchorWhy = 'absent';
    const outcome = await t.link.deliver(TEXT, { profile: t.profile });
    assert.deepEqual([outcome.ok, outcome.sent], [true, true], 'доставка прошла без якоря');
    assert.deepEqual(t.chat.sentTexts, [TEXT]);
    assert.ok(t.chat.requests.includes('insert') || t.chat.sentTexts.length, 'вставка состоялась');
    assert.ok(!outcome.message, 'ошибки anchor_busy нет');
    const invisible = linkRig({ anchorSel: SEL });
    try {
      // Отсутствующий якорь пропускается сразу (одна проверка — и дальше), неактивный
      // с запасом — отличие проверяется отдельно в сценарии про запас.
      invisible.chat.anchorReady = false;
      invisible.chat.anchorWhy = 'absent';
      const outcome = await invisible.link.deliver(TEXT, { profile: invisible.profile });
      assert.deepEqual([outcome.ok, outcome.sent], [true, true], 'доставка прошла без якоря');
      assert.equal(invisible.chat.requests.filter((op) => op === 'anchorReady').length, 1, 'отсутствующий якорь проверяется один раз');
    } finally {
      invisible.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

test('выбор якоря на сессию: cfg получает якорь, подключение не изменяется', async () => {
  const rig = await createRig();
  try {
    rig.engine.pickAnchor();
    assert.ok(rig.chat.requests.includes('pickStart'), 'пикер запущен на странице');
    rig.chat.cfg = null;
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, SEL, 'якорь живёт в сессии');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'в подключении ничего не сохранено');
    assert.equal(rig.chat.cfg?.anchorSel, SEL, 'агент получил якорь в cfg');
    const stored = await rig.host.call('store.get', 'profiles');
    assert.ok(!stored[0].includes(SEL), 'в хранилище якоря нет');
  } finally {
    rig.cleanup();
  }
});

test('выбор якоря с «Запомнить»: селектор сохраняется в подключении', async () => {
  const rig = await createRig();
  try {
    rig.engine.pickAnchor({ remember: true });
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, SEL);
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, SEL);
    const stored = await rig.host.call('store.get', 'profiles');
    const saved = JSON.parse(stored[0]).find((p) => p.id === 'chatgpt');
    assert.equal(saved.anchorSel, SEL, 'в хранилище якорь записан');
    assert.equal(rig.chat.cfg?.anchorSel, SEL);
  } finally {
    rig.cleanup();
  }
});

test('пикер редактора: селектор попадает в pickerResult, ничего не сохраняется', async () => {
  const rig = await createRig();
  try {
    rig.engine.handleEvent('chatnav', ['https://chat.test/', '1', '0']);
    rig.engine.pickAnchor({ mode: 'editor', url: 'https://chat.test/' });
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.deepEqual(rig.engine.state.pickerResult, { field: 'anchorSel', selector: SEL, seq: 1 });
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'подключение не тронуто');
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, undefined, 'сессия не тронута');
  } finally {
    rig.cleanup();
  }
});

test('пикер редактора отказывается выбирать на чужом сайте', async () => {
  const rig = await createRig();
  try {
    rig.engine.handleEvent('chatnav', ['https://other.example/', '1', '0']);
    rig.engine.pickAnchor({ mode: 'editor', url: 'https://chat.test/' });
    await settle();
    assert.ok(!rig.chat.requests.includes('pickStart'), 'пикер не запускался');
    assert.ok(rig.engine.state.notices.some((n) => /того же сайта/.test(n.text)), 'есть объяснение');
  } finally {
    rig.cleanup();
  }
});

test('выбранная кнопка не активна: предупреждение сразу после выбора', async () => {
  const rig = await createRig();
  try {
    rig.chat.anchorReady = false;
    rig.engine.pickAnchor();
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.ok(rig.engine.state.notices.some((n) => /не видна или не активна/.test(n.text)), 'предупреждение о «не той» кнопке');
  } finally {
    rig.cleanup();
  }
});

test('нормализация профиля сохраняет якорь, обрезает длину и мусор', () => {
  const kept = normalizeProfile({ url: 'https://chat.test/', anchorSel: '  button.send  ' });
  assert.equal(kept.anchorSel, 'button.send');
  const long = normalizeProfile({ url: 'https://chat.test/', anchorSel: `button[data-x="${'a'.repeat(400)}"]` });
  assert.ok(long.anchorSel.length <= 300);
  assert.equal(normalizeProfile({ url: 'https://chat.test/' }).anchorSel, '', 'по умолчанию якоря нет');
});

test('выбор скрываемого элемента (кнопка «Скрыть» в шапке): селектор запоминается в подключении', async () => {
  const rig = await createRig();
  try {
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    assert.ok(rig.chat.requests.includes('pickStart'), 'пикер запущен на странице');
    assert.equal(rig.engine.state.picking, 'hideSelectors', 'панель видит, что идёт выбор');
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.cookie-banner' });
    await settle();
    assert.equal(rig.engine.state.picking, '', 'выбор завершён');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').hideSelectors, '.cookie-banner', 'селектор сохранён в подключении');
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, undefined, 'карта якорей не тронута');
    // Один pickStart — один результат: после клика пикер на странице останавливается.
    // Каждый следующий выбор — новый запуск (клик в шапке или кнопка в редакторе).
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.cookie-banner' });
    await settle();
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.ads' });
    await settle();
    const saved = JSON.parse((await rig.host.call('store.get', 'profiles'))[0]).find((p) => p.id === 'chatgpt');
    assert.equal(saved.hideSelectors, '.cookie-banner, .ads', 'повтор не дублируется, новый элемент дописывается');
    assert.equal(rig.chat.cfg?.hideSelectors, '.cookie-banner, .ads', 'агент получил обновлённый список скрытия');
  } finally {
    rig.cleanup();
  }
});

test('пикер редактора выбирает на переехавшем сайте: редактируется открытое подключение', async () => {
  // Сайт подключения переехал редиректом (lmarena.ai отвечает 301 на arena.ai): страница
  // в браузере живёт на другом origin, но это всё ещё страница открытого подключения.
  // Раньше проверка origin запрещала выбор на той самой странице, где пользователь находится.
  const rig = await createRig();
  try {
    rig.engine.handleEvent('chatnav', ['https://moved.example/chat', '1', '0']);
    rig.engine.pickAnchor({ mode: 'editor', url: 'https://chat.test/', profileId: 'chatgpt' });
    assert.ok(rig.chat.requests.includes('pickStart'), 'пикер запущен на странице');
    assert.equal(rig.engine.state.picking, 'anchorSel', 'выбор начат');
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.deepEqual(rig.engine.state.pickerResult, { field: 'anchorSel', selector: SEL, seq: 1 }, 'селектор попал в редактор');
    assert.ok(!rig.engine.state.notices.some((n) => /того же сайта/.test(n.text)), 'предупреждения нет');
  } finally {
    rig.cleanup();
  }
});

test('пикер редактора по-прежнему отказывает на чужом сайте чужого подключения', async () => {
  // Редактируется одно подключение, а на странице открыт совсем другой сайт, и
  // profileId в редакторе не совпадает с открытым подключением: выбор запрещён.
  const rig = await createRig();
  try {
    rig.engine.handleEvent('chatnav', ['https://other.example/', '1', '0']);
    rig.engine.pickAnchor({ mode: 'editor', url: 'https://chat.test/', profileId: 'claude' });
    await settle();
    assert.ok(!rig.chat.requests.includes('pickStart'), 'пикер не запускался');
    assert.ok(rig.engine.state.notices.some((n) => /того же сайта/.test(n.text)), 'есть объяснение');
  } finally {
    rig.cleanup();
  }
});

test('Esc из панели отменяет выбор: пикер остановлен, состояние сброшено', async () => {
  // Выбор запускается кнопкой панели, поэтому клавиатурный фокус стоит в панели и
  // страница чата свой Esc не видит. Отмена живёт в панели: движок сам сбрасывает
  // состояние и шлёт странице pickStop.
  const rig = await createRig();
  try {
    rig.engine.pickAnchor({ remember: true });
    assert.equal(rig.engine.state.picking, 'anchorSel', 'выбор начат');
    assert.equal(rig.engine.cancelPicker(), true, 'отмена принята');
    await settle();
    assert.equal(rig.engine.state.picking, '', 'выбор завершён');
    assert.ok(rig.chat.requests.includes('pickStop'), 'странице ушёл pickStop');
    assert.ok(rig.engine.state.notices.some((n) => /Выбор отменён/.test(n.text)), 'есть сообщение об отмене');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'ничего не сохранено');
    assert.equal(rig.engine.cancelPicker(), false, 'повторная отмена, когда выбора нет, — false: Esc работает как раньше');
  } finally {
    rig.cleanup();
  }
});

test('просроченный picker-result после отмены игнорируется', async () => {
  // Страница не успела получить pickStop и прислала результат уже отменённого выбора:
  // сохранять его нельзя — иначе отмена «сработает» сохранением чужого селектора.
  const rig = await createRig();
  try {
    rig.engine.pickAnchor({ remember: true });
    rig.engine.cancelPicker();
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'просроченный селектор не сохранён');
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, undefined, 'сессия не тронута');
    assert.equal(rig.engine.state.picking, '', 'выбор не возобновился');
    assert.equal(rig.engine.state.pickerResult, null, 'редактор ничего не получил');
  } finally {
    rig.cleanup();
  }
});

test('быстрая проверка: скрытие без выбранного подключения действует на сессию', async () => {
  // Страница открыта вставкой адреса (кнопка «Адрес»), подключение не выбрано: раньше
  // выбор элемента упирался в «выберите ИИ в выпадающем списке сверху», хотя скрытие
  // к подключению не привязано. Теперь селектор живёт до конца сессии панели.
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    rig.engine.handleEvent('chatnav', ['https://quick.example/chat', '1', '0']);
    rig.chat.hello(); // страница быстрой проверки: cfg уходит и без подключения
    await settle();
    assert.equal(rig.chat.cfg.hideSelectors, '', 'без сессии страница получает пустой список скрытия');
    assert.equal(rig.chat.cfg.anchorSel, '', 'якоря нет');
    assert.equal(rig.chat.cfg.endMark, '', 'маркер конца без инструкции не ставится');
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.cookie-banner' });
    await settle();
    assert.deepEqual(rig.engine.state.sessionHides, ['.cookie-banner'], 'селектор в сессии быстрой проверки');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').hideSelectors, '', 'подключение не тронуто');
    assert.equal(rig.chat.cfg.hideSelectors, '.cookie-banner', 'агент получил сессионный список скрытия');
    assert.ok(rig.engine.state.notices.some((n) => /до конца сессии/.test(n.text)), 'в сообщении сказано, сколько живёт скрытие');
    // Повтор не дублируется, новый элемент дописывается.
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.cookie-banner' });
    await settle();
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.ads' });
    await settle();
    assert.deepEqual(rig.engine.state.sessionHides, ['.cookie-banner', '.ads'], 'повтор убран, новый элемент добавлен');
    assert.equal(rig.chat.cfg.hideSelectors, '.cookie-banner, .ads', 'агент получил обновлённый сессионный список');
    // Перезагрузка страницы не теряет сессию: hello снова доезжает до cfg.
    rig.chat.hello();
    await settle();
    assert.equal(rig.chat.cfg.hideSelectors, '.cookie-banner, .ads', 'скрытия переживают перезагрузку страницы');
  } finally {
    rig.cleanup();
  }
});

test('быстрая проверка: якорь без подключения работает в доставке', async () => {
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    rig.engine.handleEvent('chatnav', ['https://quick.example/chat', '1', '0']);
    rig.engine.pickAnchor();
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.equal(rig.engine.state.sessionAnchors[''], SEL, 'якорь быстрой проверки под пустым ключом');
    assert.equal(rig.chat.cfg.anchorSel, SEL, 'страница знает якорь');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'подключение не тронуто');
    // Доставка уходит с этим якорем: anchorReady спрашивается с селектором сессии.
    await rig.engine.sendCustom('привет, это быстрая проверка');
    await settle();
    assert.deepEqual(rig.chat.sentTexts, ['привет, это быстрая проверка'], 'сообщение ушло без выбранного подключения');
    assert.ok(rig.chat.requests.includes('anchorReady'), 'якорь проверялся при доставке');
  } finally {
    rig.cleanup();
  }
});

test('выбор подключения завершает быструю проверку: сессионные скрытия и якорь очищаются', async () => {
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    rig.engine.handleEvent('chatnav', ['https://quick.example/chat', '1', '0']);
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.cookie-banner' });
    rig.engine.pickAnchor();
    rig.chat.emit({ t: 'picker-result', field: 'anchorSel', selector: SEL });
    await settle();
    assert.equal(rig.engine.state.sessionHides.length, 1, 'скрытие быстрой проверки на месте');
    rig.engine.updateSettings({ profileId: 'chatgpt' });
    await settle();
    assert.deepEqual(rig.engine.state.sessionHides, [], 'скрытия быстрой проверки очищены');
    assert.equal(rig.engine.state.sessionAnchors[''], undefined, 'якорь быстрой проверки очищен');
    rig.chat.hello(); // страница переехала на адрес подключения
    await settle();
    assert.equal(rig.chat.cfg.hideSelectors, '', 'странице уходит конфиг подключения без сессионного списка');
  } finally {
    rig.cleanup();
  }
});

test('предупреждение о выборе — только когда нет ни подключения, ни страницы', async () => {
  // Без подключения, но с открытой страницей инструкция уходит: быстрая проверка легальна.
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    rig.engine.handleEvent('chatnav', ['https://quick.example/chat', '1', '0']);
    await rig.engine.sendPrompt('start');
    await settle();
    assert.equal(rig.chat.sentTexts.length, 1, 'инструкция ушла на страницу быстрой проверки');
    assert.match(rig.chat.cfg.endMark, /^@@END\([a-z0-9]{6}\)$/, 'персональный маркер конца доезжает без подключения');
    // Нет ни подключения, ни страницы: доставлять некуда — одно предупреждение.
    rig.engine.state.chat.agent = false;
    rig.engine.state.chat.url = '';
    const ok = await rig.engine.sendPrompt('start');
    await settle();
    assert.equal(ok, false, 'отправка не начата');
    assert.ok(rig.engine.state.notices.some((n) => /Выберите подключение|откройте адрес/.test(n.text)), 'есть подсказка, что делать');
  } finally {
    rig.cleanup();
  }
});

test('результат пикера без подключения и без адреса страницы: предупреждение, ничего не применено', async () => {
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    rig.engine.pickAnchor({ remember: true, field: 'hideSelectors' });
    rig.chat.emit({ t: 'picker-result', field: 'hideSelectors', selector: '.x' });
    await settle();
    assert.ok(rig.engine.state.notices.some((n) => /Выберите подключение|откройте адрес/.test(n.text)), 'сохранять и применять нечего');
    assert.deepEqual(rig.engine.state.sessionHides, [], 'сессия не засорена');
  } finally {
    rig.cleanup();
  }
});

test('setAnchor из главного меню: селектор запоминается в подключении и доезжает до cfg', async () => {
  // Подменю «Якорь» под списком подключений: селектор вписан руками (Enter) — работает
  // сразу (сессия) и запоминается за подключением. Пустая строка — якорь убран.
  const rig = await createRig();
  try {
    assert.equal(await rig.engine.setAnchor(SEL), true, 'селектор применён');
    await settle();
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, SEL, 'в подключении сохранён');
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, SEL, 'и работает сразу — сессия');
    assert.equal(rig.chat.cfg?.anchorSel, SEL, 'агент получил якорь в cfg');
    const stored = JSON.parse((await rig.host.call('store.get', 'profiles'))[0]).find((p) => p.id === 'chatgpt');
    assert.equal(stored.anchorSel, SEL, 'в хранилище записан');
    assert.ok(rig.engine.state.notices.some((n) => /выбрана и запомнена/.test(n.text)), 'есть объяснение');
    assert.equal(await rig.engine.setAnchor(''), true, 'убран');
    await settle();
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'из подключения убран');
    assert.equal(rig.engine.state.sessionAnchors.chatgpt, undefined, 'сессия тоже очищена');
    assert.equal(rig.chat.cfg?.anchorSel, '', 'агент получил пустой якорь');
    assert.ok(rig.engine.state.notices.some((n) => /убрана/.test(n.text)), 'и об этом сказано');
  } finally {
    rig.cleanup();
  }
});

test('setAnchor обрезает пробелы и длину селектора', async () => {
  const rig = await createRig();
  try {
    await rig.engine.setAnchor(`  ${SEL}  `);
    await settle();
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, SEL, 'пробелы сняты');
    await rig.engine.setAnchor(`button[data-x="${'a'.repeat(400)}"]`);
    await settle();
    const saved = rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel;
    assert.ok(saved.length <= 300, `длина селектора ограничена (получено ${saved.length})`);
  } finally {
    rig.cleanup();
  }
});

test('setAnchor без подключения: якорь сессии быстрой проверки; без страницы — отказ', async () => {
  const rig = await createRig();
  try {
    rig.engine.state.settings.profileId = '';
    assert.equal(await rig.engine.setAnchor(SEL), false, 'без подключения и страницы якорь применить не к чему');
    assert.ok(rig.engine.state.notices.some((n) => /Выберите подключение|откройте адрес/.test(n.text)), 'есть подсказка');
    rig.engine.handleEvent('chatnav', ['https://quick.example/chat', '1', '0']);
    await settle();
    assert.equal(await rig.engine.setAnchor(SEL), true, 'на открытой странице быстрой проверки — работает');
    await settle();
    assert.equal(rig.engine.state.sessionAnchors[''], SEL, 'якорь быстрой проверки под пустым ключом');
    assert.equal(rig.chat.cfg?.anchorSel, SEL, 'страница знает якорь');
    assert.equal(rig.engine.state.profiles.find((p) => p.id === 'chatgpt').anchorSel, '', 'подключение не тронуто');
    await rig.engine.setAnchor('');
    await settle();
    assert.equal(rig.engine.state.sessionAnchors[''], undefined, 'убран из сессии');
    assert.equal(rig.chat.cfg?.anchorSel, '', 'страница получила пустой якорь');
  } finally {
    rig.cleanup();
  }
});
