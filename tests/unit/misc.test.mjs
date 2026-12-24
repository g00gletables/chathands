import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProfiles, normalizeProfile, defaultProfiles, BUILTIN_PROFILES, isChatUrl } from '../../web/shared/profiles.js';
import { normalizeSettings, parseSettings, DEFAULT_SETTINGS } from '../../web/shared/settings.js';
import { createMemory } from '../../web/shared/memory.js';
import { CDP_METHODS, insertText, pressEnter } from '../../web/shared/cdpinput.js';
import { callJsApi, JS_METHODS } from '../../web/shared/jsapi.js';
import { describeError, HandsError } from '../../web/shared/errors.js';

test('подключения: встроенный список и приведение записей', () => {
  const builtin = defaultProfiles();
  assert.equal(builtin.length, BUILTIN_PROFILES.length);
  assert.ok(builtin.every((p) => isChatUrl(p.url) && p.insert === 'cdp' && p.send === 'enter' && p.quietMs === 1500));
  assert.equal(new Set(builtin.map((p) => p.id)).size, builtin.length);
  const custom = normalizeProfile({ name: '  Мой чат ', url: 'https://chat.example.org/x', insert: 'dom', send: 'click', quietMs: 5, maxChars: 9e9, inputSel: ' #prompt ', outputSel: ' .ai ', hideSelectors: ' #banner, .cookie ', userAgent: 'UA\n1' });
  assert.deepEqual([custom.name, custom.insert, custom.send, custom.quietMs, custom.hideSelectors], ['Мой чат', 'dom', 'click', 300, '#banner, .cookie']);
  assert.equal(custom.inputSel, undefined, 'селектор поля ввода убран (Раунд 54): поле ищется всегда автоматически');
  assert.equal(custom.outputSel, undefined, 'селектор ответов убран (Раунд 54): ответы парсятся по видимому тексту');
  assert.equal(custom.maxChars, undefined, 'предел длины результата больше не настройка подключения');
  assert.equal(custom.userAgent, undefined, 'строка User-Agent больше не настройка подключения');
  assert.match(custom.id, /^site-1-chat-example-org$/);
  // LMArena переехал: lmarena.ai отвечает редиректом 301 на arena.ai (проверено curl).
  assert.equal(BUILTIN_PROFILES.find((p) => p.id === 'lmarena')?.url, 'https://arena.ai/');
  for (const bad of [null, {}, { url: 'ftp://x' }, { url: 'javascript:alert(1)' }, { url: 'https://a b' }, { url: 'https://' }]) assert.equal(normalizeProfile(bad), null);
});

test('подключения: испорченный список заменяется встроенным, повторы имён разводятся', () => {
  assert.deepEqual(normalizeProfiles('мусор'), defaultProfiles());
  assert.deepEqual(normalizeProfiles([{ url: 'нет' }]), defaultProfiles());
  const list = normalizeProfiles([{ id: 'a', url: 'https://a.example/' }, { id: 'a', url: 'https://b.example/' }, { url: 'плохой' }]);
  assert.equal(list.length, 2);
  assert.notEqual(list[0].id, list[1].id);
});

test('настройки: неизвестное и испорченное заменяется значениями по умолчанию', () => {
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(parseSettings('{не json'), { ...DEFAULT_SETTINGS });
  const s = normalizeSettings({ mode: 'turbo', lang: 'en', panelWidth: 5000, maxAutoTurns: 0, popups: 'x', autoSend: false, introDone: true, profileId: '../x', extra: 1 });
  assert.deepEqual(s, { mode: 'manual', lang: 'en', profileId: 'chatgpt', panelWidth: 60, uiScale: 100, fontSize: 14, chatFontSize: 14, experimentalModes: false, interactionMode: 'tasks', dialogueIsCouncil: false, dialogueMaxTurns: 20, dialogueProfileA: 'chatgpt', dialogueProfileB: 'claude', dialoguePauseSeconds: 1, councilReplies: 2, councilRoles: false, autoClearOnProfileChange: true, profileSort: 'added', maxAutoTurns: 1, popups: 'window', proxyEnabled: false, proxyUrl: '', proxyUser: '', proxyPass: '', introDone: true });
  assert.deepEqual([normalizeSettings({ uiScale: 1, fontSize: 99 }).uiScale, normalizeSettings({ uiScale: 1, fontSize: 99 }).fontSize], [80, 20]);
  assert.deepEqual([normalizeSettings({ chatFontSize: 99 }).chatFontSize, normalizeSettings({ chatFontSize: 1 }).chatFontSize], [24, 10], 'размер шрифта диалога ограничен 10–24');
  assert.equal(normalizeSettings({ profileId: '' }).profileId, '', 'пустой profileId допускается');
  assert.equal(normalizeSettings({ profileId: 'bad/id' }).profileId, DEFAULT_SETTINGS.profileId, 'недопустимый profileId заменяется');
  assert.equal(normalizeSettings({ mode: 'auto' }).mode, 'auto');
  assert.equal(normalizeSettings({ interactionMode: 'dialogue' }).interactionMode, 'tasks', 'экспериментальный режим по умолчанию выключен');
  assert.equal(normalizeSettings({ experimentalModes: true, interactionMode: 'dialogue' }).interactionMode, 'dialogue');
  assert.deepEqual([normalizeSettings({ councilReplies: 99 }).councilReplies, normalizeSettings({ councilReplies: 3 }).councilReplies, normalizeSettings({ councilRepliesA: 9, councilRepliesB: 1 }).councilReplies], [20, 4, 10], 'число ответов чётное, 2–20; старые раздельные ключи мигрируют в общее чётное');
  assert.equal(normalizeSettings({ autoSend: false }).autoSend, undefined, 'старый переключатель автоотправки удалён из настроек');
  assert.equal(normalizeProfile({ url: 'https://example.com', send: 'none' }).send, 'enter', 'старое отключение автоотправки преобразуется в Enter');
});

test('настройки: прокси — адрес валидируется, галочка с адресом не связана', () => {
  const ok = normalizeSettings({ proxyEnabled: true, proxyUrl: ' http://127.0.0.1:8080 ', proxyUser: 'user', proxyPass: 'пароль' });
  assert.deepEqual([ok.proxyEnabled, ok.proxyUrl, ok.proxyUser, ok.proxyPass], [true, 'http://127.0.0.1:8080', 'user', 'пароль'], 'адрес обрезается, включённая галочка с корректным адресом сохраняется');
  const ftp = normalizeSettings({ proxyEnabled: true, proxyUrl: 'ftp://x' });
  assert.deepEqual([ftp.proxyEnabled, ftp.proxyUrl], [true, ''], 'не-http адрес отбрасывается, но галочка не сбрасывается — поля остаются на виду');
  assert.equal(normalizeSettings({ proxyEnabled: true, proxyUrl: 'http://a b:8080' }).proxyUrl, '', 'пробелы в адресе не допускаются — адрес отбрасывается');
  assert.equal(normalizeSettings({ proxyEnabled: true, proxyUrl: '' }).proxyEnabled, true, 'пустой адрес не сбрасывает галочку: хост без адреса прокси не применит');
  assert.deepEqual(normalizeSettings({ proxyUrl: 'https://p.example:3128', proxyUser: 5, proxyPass: null }), { ...DEFAULT_SETTINGS, proxyUrl: 'https://p.example:3128' }, 'не-строки в логине и пароле отбрасываются, адрес без галочки сохранён, прокси выключен');
  assert.equal(normalizeSettings({ proxyEnabled: true, proxyUrl: 'https://p.example:3128', proxyUser: 'u'.repeat(150) }).proxyUser.length, 100, 'логин ограничен 100 знаками');
});

test('память блоков: помнит последние, переживает сохранение', () => {
  const memory = createMemory(3);
  for (const key of ['aaa', 'bbb', 'ccc', 'aaa', 'ddd']) memory.add(key);
  assert.deepEqual([memory.has('aaa'), memory.has('bbb'), memory.has('ccc'), memory.has('ddd')], [true, false, true, true]);
  const copy = createMemory(3);
  copy.load(`${memory.serialize()}\nплохая строка\n`);
  assert.equal(copy.size, 3);
  assert.ok(copy.has('ddd'));
  copy.load(undefined);
  assert.equal(copy.size, 0);
});

test('ввод средствами браузера: только две разрешённые команды', async () => {
  const calls = [];
  const host = { call: async (...args) => { calls.push(args); return []; } };
  await insertText(host, 'текст "с кавычками"');
  await pressEnter(host);
  assert.deepEqual(calls.map((c) => c[1]), ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
  assert.ok(calls.every((c) => c[0] === 'chat.cdp' && CDP_METHODS.includes(c[1])));
  assert.equal(JSON.parse(calls[0][2]).text, 'текст "с кавычками"');
  assert.deepEqual(calls.slice(1).map((c) => JSON.parse(c[2]).type), ['keyDown', 'keyUp']);
});

test('шлюз песочницы: только перечисленные действия и простые значения', async () => {
  const pc = Object.fromEntries(JS_METHODS.map((name) => [name, async (...args) => ({ name, args })]));
  pc.run = async () => 'запущено';
  pc.open = async () => 'открыто';
  assert.deepEqual(await callJsApi(pc, 'write', ['a.txt', 'x', { mode: 'append' }]), { name: 'write', args: ['a.txt', 'x', { mode: 'append' }] });
  for (const method of ['run', 'open', 'openUrl', 'constructor', '__proto__', 'toString', 5, null]) await assert.rejects(callJsApi(pc, method, []), { code: 'bad_args' }, String(method));
  await assert.rejects(callJsApi(pc, 'read', 'a.txt'), { code: 'bad_args' });
  await assert.rejects(callJsApi(pc, 'read', [() => 1]), { code: 'bad_args' });
  await assert.rejects(callJsApi(pc, 'read', [new Date()]), { code: 'bad_args' });
  await assert.rejects(callJsApi(pc, 'read', ['a', 'b', 'c', 'd', 'e']), { code: 'bad_args' });
  const list = Object.assign([{ path: 'a' }], { truncated: true });
  pc.list = async () => list;
  const sent = await callJsApi(pc, 'list', ['.']);
  assert.ok(Array.isArray(sent) && sent.truncated === undefined);
});

test('ошибки приводятся к коду и тексту', () => {
  assert.deepEqual(describeError(new HandsError('not_found', 'нет', { out: 'частичный вывод' })), { code: 'not_found', msg: 'нет', out: 'частичный вывод' });
  assert.deepEqual(describeError(new TypeError('x is not a function')), { code: 'internal', msg: 'x is not a function' });
  assert.deepEqual(describeError('строка'), { code: 'internal', msg: 'строка' });
});
