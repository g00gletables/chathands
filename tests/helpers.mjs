// Общие заготовки для модульных тестов: часы, песочница, «страница чата» и движок в сборе.
import { createFakeHost } from './fake-host.mjs';
import { createEngine } from '../web/shared/engine.js';

/** Ждёт, пока отработают отложенные действия. */
export async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Часы для тестов: короткие ожидания проходят сразу, длинные — только по команде advance. */
export function createClock() {
  let offset = 0;
  let timers = [];
  return {
    now: () => 1_700_000_000_000 + offset,
    sleep(ms) {
      return new Promise((resolve) => {
        if (ms < 1000) setTimeout(resolve, 0);
        else timers.push({ at: offset + ms, resolve });
      });
    },
    async advance(ms) {
      offset += ms;
      const due = timers.filter((timer) => timer.at <= offset);
      timers = timers.filter((timer) => timer.at > offset);
      for (const timer of due) timer.resolve();
      await settle();
    },
  };
}

/** Песочница для тестов движка: код выполняется прямо в Node.js (изоляцию проверяют тесты в браузере). */
export function createFakeSandbox() {
  return {
    stopped: 0,
    async run(code, { vars, reply, call }) {
      const logs = [];
      const pc = new Proxy({}, { get: (_, method) => (...args) => call(method, args) });
      const AsyncFunction = (async () => {}).constructor;
      const value = await new AsyncFunction('pc', 'vars', 'reply', 'console', code)(pc, vars, reply, { log: (...items) => logs.push(items.join(' ')) });
      return { value, logs: logs.join('\n') };
    },
    stop() {
      this.stopped += 1;
    },
  };
}

/** Текст блока так, как его сообщает сценарий страницы: только объект JSON. */
export const blockText = (object) => JSON.stringify(object);

/**
 * «Страница чата» с нашим сценарием: отвечает на поручения панели и умеет сообщать о блоках.
 * Поведение настраивается полями: found, cdpWorks, insertWorks, enterWorks, clickWorks, transform.
 */
export function createFakeChat(host) {
  const stripText = (value) => String(value ?? '').replace(/[\s\u00a0\u200b\ufeff]+/g, '');
  const chat = {
    composer: '',
    found: true,
    cdpWorks: true,
    insertWorks: true,
    enterWorks: true,
    clickWorks: true,
    clickFailsFirst: 0, // сколько первых кликов по кнопке «не нашёл кнопку» (появилась не сразу)
    clickDisabled: 0, // сколько первых кликов отвечают «кнопка есть, но не активна» (сайт не зарегистрировал текст)
    keepsText: false, // как Gemini: сообщение ушло, но поле ещё держит текст
    anchorSel: '',      // селектор кнопки-якоря, переданный панели
    anchorReady: true,  // false — кнопка-якорь не активна (модель «отвечает»)
    anchorWhy: 'disabled', // причина неактивности: disabled | absent | hidden
    transform: null, // (text) => text: как сайт искажает вставленное
    sentTexts: [],
    requests: [],
    cfg: null,
    visibleBlocks: [], // тексты блоков, которые отвечает поручение sweep (снятие предохранителя)
    emit: (message) => host.fromChat(JSON.stringify(message)),
    hello: () => chat.emit({ t: 'hello', url: 'https://chat.test/' }),
    /** Тишина страницы; sealed — «маркер конца ответа уже на странице» (см. Раунд 42). */
    quiet: (partial, sealed) => chat.emit(sealed ? { t: 'quiet', sealed: true, ...(partial ? { partial } : {}) } : partial ? { t: 'quiet', partial } : { t: 'quiet' }),
    busy: () => chat.emit({ t: 'busy' }),
    /** Страница сменила разговор без перезагрузки (тихий переезд, как у GPT). */
    moved: () => chat.emit({ t: 'moved' }),
    /** ИИ написал блоки (после нашего сообщения, если не сказано иное). */
    blocks(...items) {
      chat.emit({ t: 'blocks', list: items.map((item) => (typeof item === 'string' ? { text: item, own: false, after: true } : item)) });
    },
    /** Пользователь сам отправил сообщение в чате (текст — как его видит агент: без пробелов). */
    userSends(text = 'сделай что-нибудь') {
      chat.sentTexts.push(text);
      chat.emit({ t: 'sent', text: stripText(text) });
    },
  };
  const submit = () => {
    if (!chat.composer) return;
      chat.sentTexts.push(chat.composer);
      const sentText = chat.composer;
      if (!chat.keepsText) chat.composer = '';
      chat.emit({ t: 'sent', text: stripText(sentText) });
      host.state.onChatSubmit?.(sentText);
  };
  host.state.onChatPost = (raw) => {
    const message = JSON.parse(raw);
    if (message.t === 'cfg') {
      chat.cfg = message;
      return;
    }
    if (message.t !== 'req') return;
    chat.requests.push(message.op);
    const reply = (fields) => chat.emit({ t: 're', id: message.id, ...fields });
    switch (message.op) {
      case 'isGenerating':
        reply({ generating: Boolean(chat.generating) });
        break;
      case 'anchorReady':
        // Кнопка-якорь: по умолчанию якорь не задан (has=false) — готов безусловно;
        // тесты включают chat.anchorSel и выставляют chat.anchorReady=false для «занято»,
        // chat.anchorWhy задаёт причину («disabled», «absent», «hidden»).
        if (typeof chat.onAnchorReady === 'function') chat.onAnchorReady();
        reply({ ok: true, has: Boolean(chat.anchorSel || message.sel), ready: chat.anchorReady !== false, why: chat.anchorReady === false ? (chat.anchorWhy ?? 'disabled') : 'active' });
        break;
      case 'prepare':
        if (typeof chat.onPrepare === 'function') chat.onPrepare();
        reply({ found: chat.found, empty: chat.composer === '' });
        break;
      case 'focus':
        reply({ ok: true });
        break;
      case 'insert':
        if (chat.insertWorks) chat.composer = chat.transform ? chat.transform(message.text) : message.text;
        reply({ ok: chat.insertWorks });
        break;
      case 'read':
        reply({ text: chat.composer });
        break;
      case 'click': {
        if (chat.clickDisabled > 0) {
          chat.clickDisabled -= 1;
          reply({ ok: false, why: 'disabled' });
          break;
        }
        if (chat.clickFailsFirst > 0) {
          chat.clickFailsFirst -= 1;
          reply({ ok: false });
          break;
        }
        if (chat.clickWorks) submit();
        reply({ ok: chat.clickWorks });
        break;
      }
      case 'append':
        chat.composer += (chat.composer ? '\n' : '') + message.text;
        reply({ ok: true });
        break;
      case 'sweep':
        // Снимок видимых блоков для снятия предохранителя; тесты задают список сами.
        reply({ ok: true, list: chat.visibleBlocks ?? [] });
        break;
      case 'sentCheck': {
        // Примета ушедшего сообщения: начало текста ищется среди отправленных,
        // но не в поле ввода (поле в «странице чата» живёт отдельно).
        const want = stripText(message.text ?? '');
        const sent = want.length >= 60 && chat.sentTexts.some((text) => stripText(text).includes(want.slice(0, 60)));
        reply({ ok: true, sent });
        break;
      }
      case 'armSent':
        reply({ ok: true, armed: true });
        break;
      case 'diag':
        // Снимок для «Диагностики»: форма как у OPS.diag на странице. Кнопка-якорь
        // судится по chat.anchorSel/chat.anchorReady/chat.anchorWhy, судья покоя —
        // микрофон (chat.judgeReady=false убирает его), генерация — chat.generating.
        {
          const sel = (chat.cfg && chat.cfg.anchorSel) || '';
          const picked = sel
            ? (chat.anchorWhy === 'hidden'
              ? { why: 'hidden' }
              : { why: chat.anchorReady === false ? (chat.anchorWhy ?? 'disabled') : 'active', tag: 'button', label: 'Отправить', disabled: chat.anchorReady === false, visible: true })
            : null;
          reply({
            ok: true,
            composer: { tag: 'textarea', empty: chat.composer === '', focused: true },
            generating: Boolean(chat.generating),
            anchor: sel ? { sel, matches: 1, visible: chat.anchorWhy === 'hidden' ? 0 : 1, picked } : { sel: '' },
            judge: { ready: chat.judgeReady === false ? null : { tag: 'button', label: 'Voice Input', disabled: false, visible: true }, dormant: null },
            send: { why: chat.composer ? 'ok' : 'disabled' },
            page: { chars: 1200, hasMark: false, endMark: false },
          });
        }
        break;
      default:
        reply({ ok: false });
    }
  };
  host.state.onCdp = (method, params) => {
    if (method === 'Input.insertText') {
      if (chat.cdpWorks) chat.composer += chat.transform ? chat.transform(params.text) : params.text;
    } else if (params.type === 'keyDown' && params.key === 'Enter' && chat.enterWorks) {
      submit();
    }
  };
  return chat;
}

/** Движок с моделью хоста, «страницей чата» и песочницей. */
export async function createRig({ mode = 'manual', root = true, policy = 'deny', fullTrust = false, settings = {} } = {}) {
  const host = createFakeHost({ root, policy, fullTrust });
  const clock = createClock();
  const chat = createFakeChat(host);
  const sandbox = createFakeSandbox();
  let changes = 0;
  const engine = createEngine({ host: { call: host.call }, sandbox, sleep: clock.sleep, now: clock.now, onChange: () => { changes += 1; } });
  host.state.onEvent = (kind, values) => engine.handleEvent(kind, values);
  await engine.init();
  // Тесты ожидают выбранный профиль; при запуске он пустой — ставим как было раньше.
  engine.state.settings.profileId = 'chatgpt';
  chat.hello();
  if (mode !== 'manual' || Object.keys(settings).length) await engine.updateSettings({ mode, ...settings });
  const entry = (id) => engine.state.entries.find((item) => item.id === String(id));
  return { host, engine, chat, clock, sandbox, entry, changes: () => changes, cleanup: () => host.cleanup() };
}
