// Движок панели: принимает сообщения страницы чата, решает судьбу каждого блока,
// выполняет цепочки, спрашивает пользователя и доставляет результаты в чат.
// От окон и разметки не зависит: панель (web/panel/app.js) только показывает его состояние
// и передаёт ему действия пользователя. Поэтому всё поведение проверяется тестами в Node.js.
import { HandsError, describeError } from './errors.js';
import { scanBlocks, blockKey, looseKey } from './blocks.js';
import { parseBlock, validateChain, MAX_BLOCK_CHARS } from './chain.js';
import { COMMANDS } from './commands.js';
import { decide, needsBlockApproval } from './policy.js';
import { createPcApi } from './pcapi.js';
import { callJsApi } from './jsapi.js';
import { runChain } from './runner.js';
import { formatResult, formatFailure } from './result.js';
import { createChatLink } from './chatlink.js';
import { createMemory } from './memory.js';
import { normalizeSettings, parseSettings } from './settings.js';
import { normalizeProfiles, defaultProfiles, isChatUrl, PROFILE_DEFAULTS } from './profiles.js';
import { buildStartPrompt, buildReminderPrompt, buildPartialPrompt } from './prompt.js';

/** Сколько действует состояние «ждём ответа ИИ» после отправки сообщения. */
export const ARM_TTL = 20 * 60 * 1000;
/** Предохранитель доставки: обычная доставка заканчивается за ~2 минуты с запасом;
 * дольше — значит, завис запрос к хосту или странице, и его надо показать как отказ. */
export const DELIVER_TIMEOUT_MS = 150 * 1000;
const MAX_ENTRIES = 200;

/**
 * @param {object} deps
 * @param {{call: (op: string, ...args: any[]) => Promise<string[]>}} deps.host запросы к хосту
 * @param {{run: Function, stop: Function}} deps.sandbox песочница шагов js
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {() => void} [deps.onChange] вызывается после любого изменения состояния
 */
export function createEngine({ host, sandbox, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now(), onChange = () => {} }) {
  const state = {
    ready: false,
    fatal: '',
    hello: { version: '', ahk: '', os: '', root: '', runPolicy: 'deny', dataDir: '', elevated: false, fullTrust: false },
    settings: normalizeSettings(null),
    profiles: defaultProfiles(),
    // Якоря, выбранные кликом на сессию (id подключения → селектор). В файл не пишутся:
    // за сессию сайт вряд ли изменится, а устаревший сохранённый селектор у простого
    // пользователя чинить трудно — новый выбор просто перекрывает его до конца сессии.
    // Пустой ключ — якорь быстрой проверки: страница открыта вставкой адреса, подключение
    // не выбрано (доставка читает effectiveAnchor('')).
    sessionAnchors: {},
    // Скрываемые элементы быстрой проверки: выбраны на странице, открытой вставкой адреса
    // без выбранного подключения. Действуют до конца сессии панели (и переживают
    // перезагрузку страницы — cfg доезжает по hello), в файл не пишутся.
    sessionHides: [],
    // Результат пикера для редактора подключения (кнопка «Выбрать кликом» в настройках):
    // панель переносит его в поле черновика, сохранение — за кнопкой «Сохранить».
    pickerResult: null,
    picking: '', // идёт выбор элемента на странице чата: имя поля или пусто
    prompts: [],
    chat: { url: '', title: '', canBack: false, canForward: false, error: '', agent: false },
    entries: [],
    conversation: { active: false, topic: '', turn: 0, transcript: [], error: '' },
    ask: null,
    hold: false,
    cycleStarted: false, // обмен командами начался: ИИ ответил первым блоком
    running: false,
    pending: 0, // сколько результатов ждёт отправки
    unsent: null,
    delivering: false, // идёт доставка сообщения: панель показывает статус шага
    deliverStep: '', // на каком шаге стоит доставка (ждёт генерации, якоря, поля ввода…)
    diagnosing: false, // идёт «Диагностика»: кнопка занята, повторный запуск не нужен
    partial: '',
    notices: [],
    journal: [],
  };
  const memory = createMemory();
  let blockStart = 0; // стартовый номер нумерации блоков: каждая инструкция выдаёт модельке новую тысячу (start + 1000)
  let sessionStartId = 0; // стартовый номер последней отправленной инструкции: страница по нему отличает блоки текущего обмена от прошлых (якорный приём)
  let replyToken = ''; // токен конца ответа: модель завершает ответ строкой @@END(токен), выдаётся с инструкцией
  let lastSentText = ''; // последнее отправленное сообщение (не результат) — для авто-повтора при «тихом переезде»
  const conversationTabUrls = new Map();
  const ownKeys = new Set();
  const pageKeys = new Map();
  const waiters = new Map();
  let requestSeq = 0;
  let uidSeq = 0;
  let outbox = [];
  let quiet = true;
  let markerSealed = false; // страница сообщила «маркер конца ответа на странице»: приметы покоя при доставке не ждутся
  let armedAt = 0;
  let autoTurns = 0;
  let pumping = false;
  let abort = null;
  let askResolve = null;
  let memoryDirty = false;
  let fallbackSeq = 0;
  let dialogueRun = 0;
  let responseResolve = null;
  let responseReject = null;
  let responseQuietResolve = null;
  let manualSends = 0; // сколько своих сообщений реально ушло в чат: карточки и блоки запоминают значение на момент появления — расхождение значит «устарела»
  let execGrantSends = -1; // грант на запуски текущего обмена: «разрешить всё в этом блоке» на запуске покрывает run и в следующих блоках, пока пользователь не отправит своё сообщение
  const selfSentTexts = []; // безпробельные тексты последних СВОИХ отправок — чтобы отличить их от сообщений, набранных на странице вручную
  let hold = false; // автоматика остановлена кнопкой «Остановить», в чат ничего не уходит
  let fieldWatchSeq = 0; // номер наблюдателя поля ввода: устаревший цикл завершается, когда unsent закрыт
  let pendingPatch = null; // выбор пользователя, сделанный до того, как настройки прочитались

  const emit = () => {
    state.running = pumping;
    state.pending = outbox.length;
    try {
      onChange();
    } catch {
      // показ состояния не должен ломать работу
    }
  };
  const profile = () => state.profiles.find((item) => item.id === state.settings.profileId) ?? null;
  const uid = () => `u${(uidSeq += 1)}`;

  /** Действующая кнопка-якорь подключения: выбор на сессию перекрывает запомненный. */
  function effectiveAnchor(profileId) {
    const current = state.profiles.find((item) => item.id === profileId) ?? null;
    return state.sessionAnchors[profileId] ?? current?.anchorSel ?? '';
  }

  function notice(kind, text) {
    state.notices.push({ uid: uid(), kind, text: String(text).slice(0, 600) });
    if (state.notices.length > 6) state.notices.shift();
    emit();
  }

  function journal(text) {
    const stamp = new Date(now()).toISOString().replace('T', ' ').slice(0, 19);
    const line = `${stamp} ${String(text).replace(/\s+/g, ' ').slice(0, 1000)}`;
    state.journal.push(line);
    if (state.journal.length > 300) state.journal.shift();
    host.call('store.append', 'journal', line).catch(() => {});
  }

  const attention = () => host.call('app.attention').catch(() => {});

  async function save(key, value) {
    try {
      await host.call('store.set', key, value);
    } catch (err) {
      notice('error', `Не удалось сохранить настройки: ${describeError(err).msg}`);
    }
  }

  function saveMemorySoon() {
    if (memoryDirty) return;
    memoryDirty = true;
    sleep(400).then(() => {
      memoryDirty = false;
      host.call('store.set', 'memory', memory.serialize()).catch(() => {});
      host.call('store.set', 'blockStart', String(blockStart)).catch(() => {});
    });
  }

  // ───────────── страница чата ─────────────

  /** Поручение сценарию страницы чата; ответ ожидается несколько секунд. */
  function agent(op, payload = {}) {
    const id = (requestSeq += 1);
    return new Promise((resolve, reject) => {
      waiters.set(id, { resolve, reject });
      host.call('chat.post', JSON.stringify({ t: 'req', id, op, ...payload })).catch((err) => {
        waiters.delete(id);
        reject(err);
      });
      sleep(6000).then(() => {
        if (waiters.delete(id)) reject(new HandsError('no_agent', 'страница чата не ответила'));
      });
    });
  }

  // Журнал доставки: страница-сценарий сообщает, на каком шаге она стоит (ожидание
  // генерации, якоря, поля ввода, перепечатка) — без этого «почему ничего не уходит»
  // приходилось разгадывать по молчащей панели. Текущий шаг виден и в шапке панели:
  // журнал — история, эта строка — то, что происходит прямо сейчас.
  const link = createChatLink({ host, agent, sleep, log: (message) => { state.deliverStep = message; emit(); journal(message); } });

  function configureAgent() {
    const current = profile();
    // Скрытие: сессионный список быстрой проверки плюс список выбранного подключения
    // (после выбора подключения сессионный список очищается — там обычно пусто).
    const hideSelectors = combinedHideSelectors();
    // Якорь: сессионный выбор перекрывает запомненный; для быстрой проверки —
    // сессия с пустым ключом (эффективен, только пока подключение не выбрано).
    const anchorSel = effectiveAnchor(state.settings.profileId);
    if (!current) {
      // Быстрая проверка: страница открыта вставкой адреса, подключение не выбрано.
      // Пустые селекторы = встроенное поведение сценария страницы (автопоиск поля
      // и кнопки), но сессионные скрытия и якорь доезжают до страницы.
      host.call('chat.post', JSON.stringify({ t: 'cfg', quietMs: PROFILE_DEFAULTS.quietMs, sendSel: '', anchorSel, hideSelectors, startId: sessionStartId, endMark: replyToken ? `@@END(${replyToken})` : '', endMarkRequired: Boolean(replyToken) })).catch(() => {});
      return;
    }
    // Маркер конца ответа один для всех режимов: с инструкцией — персональный с кодом
    // (тогда без него ответ не считается готовым), без неё — общий @@END (только
    // ускоритель: модель, которой его не заказывали, вправе его не писать).
    host.call('chat.post', JSON.stringify({ t: 'cfg', quietMs: current.quietMs, sendSel: current.sendSel, anchorSel, hideSelectors, startId: sessionStartId, endMark: replyToken ? `@@END(${replyToken})` : '@@END', endMarkRequired: Boolean(replyToken) })).catch(() => {});
  }

  /** Полный список скрываемых элементов для страницы: сессионный (быстрая проверка) плюс
   *  подключение. Повторы убираются: один и тот же селектор из двух источников скрывается один раз. */
  function combinedHideSelectors() {
    const list = [];
    for (const item of state.sessionHides) {
      if (item && !list.includes(item)) list.push(item);
    }
    const current = profile();
    if (current) for (const item of current.hideSelectors.split(',').map((s) => s.trim())) {
      if (item && !list.includes(item)) list.push(item);
    }
    return list.join(', ');
  }

  /** Сообщение страницы чата. Страница недоверенная: каждое поле проверяется. */
  function onChatMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message === null || typeof message !== 'object' || typeof message.t !== 'string') return;
    switch (message.t) {
      case 'hello':
        // Новая страница: всё, что на ней уже есть, — старое.
        state.chat.agent = true;
        pageKeys.clear();
        armedAt = 0;
        quiet = true;
        markerSealed = false;
        state.partial = '';
        for (const waiter of waiters.values()) waiter.reject(new HandsError('no_agent', 'страница чата перезагрузилась'));
        waiters.clear();
        configureAgent();
        emit();
        break;
      case 're': {
        const waiter = waiters.get(message.id);
        if (waiter) {
          waiters.delete(message.id);
          waiter.resolve(message);
        }
        break;
      }
      case 'sent': {
        // Из этого окна ушло сообщение: теперь ждём ответа ИИ.
        armedAt = now();
        state.partial = '';
        markerSealed = false; // новый обмен: прежний «ответ готов маркером» больше не действует
        if (!state.delivering) autoTurns = 0;
        // Чья отправка: панель сама узнаёт свои тексты (инструкция, результат) — они не
        // двигают счётчик своих сообщений и не снимают грант на запуски. А сообщение,
        // набранное пользователем на странице (или отправленное его руками), — чужое: оно
        // значит «начался новый обмен», и грант на запуски больше не действует.
        const sentText = typeof message.text === 'string' ? message.text.slice(0, 100000) : '';
        if (sentText && !selfSentTexts.includes(sentText)) {
          execGrantSends = -1;
          manualSends += 1;
        }
        break;
      }
      case 'moved':
        // Страница переставила разговор без перезагрузки (так делает GPT при переполнении
        // контекста): наше сообщение пропало с виду, ответ разобран не будет. Тот же признак
        // — адрес сменился, наше сообщение исчезло — даёт и ручной переход в другой чат той
        // же модели, и раньше на него автоматически повторялось последнее сообщение: оно
        // уезжало в чужой разговор. Теперь автоматика останавливается предохранителем, а
        // последнее сообщение ложится в карточку «Не отправлено»: «Отправить ещё раз» — если
        // разговор действительно переехал, «Убрать» — если вы просто переключили чат.
        if (!lastSentText || state.delivering || hold || state.conversation.active || state.ask) break;
        journal('чат сменился без перезагрузки страницы — останавливаюсь и жду решения');
        execGrantSends = -1; // грант на запуски был выдан для прежнего разговора
        hold = true;
        state.hold = true;
        state.unsent = { text: lastSentText, reason: 'страница сменила разговор без перезагрузки — это последнее сообщение, отправить ли его сюда', inserted: false, fieldHasText: false };
        void watchComposer();
        notice('warn', 'Страница сменила разговор без перезагрузки. Автоматика остановлена: если разговор переехал — отправьте последнее сообщение из карточки ниже и нажмите «Продолжить»; если вы просто переключили чат — «Убрать» и «Продолжить».');
        attention();
        emit();
        break;
      case 'anchorlost':
        // Примета отправленного сообщения пропала со страницы: сайт свернул или удалил
        // наше сообщение (виртуальные списки длинных разговоров). Пока приметы нет,
        // страница не может отличить свежий ответ от истории: блоки приходят как
        // «история» и сами не выполняются. Не тихий отказ — видимое предупреждение.
        journal('примета отправленного сообщения пропала со страницы — свежие блоки могут приходить как история');
        notice('warn', 'Примета последнего отправленного сообщения пропала со страницы (сайт свернул или убрал его). Автоприём ответа может не сработать: если ответ ИИ долго не появляется — обновите вкладку чата и нажмите «Продолжить».');
        emit();
        break;
      case 'scandiag':
        // Диагностика скана (Раунд 58): картина меток и блоков на странице, без действий.
        if (typeof message.text === 'string') journal(message.text);
        break;
      case 'noblock':
        // Ждём ответ, а на странице нет ни одного «@@PC», и тишина стоит дольше
        // предельного размышления: показывать ответу неоткуда — сайт его не
        // отображает (обрезал, свернул или не долистал хвост разговора). Молчащий
        // обмен без объяснения пользователь лечит вслепую перезагрузками вкладки.
        journal('ответ не найден: на странице нет ни одного блока @@PC — сайт не показывает ответ ИИ');
        notice('warn', 'Страница чата молчит, и блоков «@@PC» на ней нет. Похоже, сайт не показывает ответ ИИ: обрезал или свернул его, либо хвост разговора не долистан. Прокрутите вкладку чата вниз, разверните ответ кнопкой «Показать ещё» (если есть) или обновите вкладку.');
        emit();
        break;
      case 'truncated':
        // Последний блок начат и не закрыт, страница неподвижна: живая печать страницу
        // меняет, значит закрытия в разметке не появится — ответ обрезан или свёрнут
        // сайтом. Такой блок принят не будет, пока его не развернуть целиком.
        journal('последний блок @@PC на странице оборван: закрывающей скобки в разметке нет');
        notice('warn', 'Блок «@@PC» на странице без закрытия: похоже, сайт обрезал или свернул ответ ИИ (кнопка «Показать ещё» и т. п.). Разверните ответ целиком или обновите вкладку чата — иначе блок принят не будет.');
        emit();
        break;
      case 'response':
        if (responseResolve && typeof message.text === 'string') {
          const resolve = responseResolve;
          responseResolve = null;
          responseReject = null;
          resolve(message.text.slice(0, 100000));
        }
        break;
      case 'picker-result':
        // Результат без начатого выбора — просроченный: выбор уже отменили (Esc в панели)
        // или завершили, а страница не успела получить pickStop. Не обрабатываем.
        if (!pickerField) break;
        if (typeof message.field === 'string' && typeof message.selector === 'string') {
          handlePickerResult(message.field, message.selector);
        }
        break;
      case 'busy':
        quiet = false;
        markerSealed = false; // страница снова меняется: ответ ещё пишется
        // Ответ снова пишется: плашка «ИИ начал блок и не закончил» — про паузу,
        // а не про живой поток. При следующей тишине она придёт заново, если уместна.
        if (state.partial) {
          state.partial = '';
          emit();
        }
        break;
      case 'quiet':
        quiet = true;
        // sealed — страница увидела маркер конца ТЕКУЩЕГО ответа: доставка не будет
        // ждать ни конца генерации, ни кнопки-якоря, модель сама объявила готовность.
        markerSealed = message.sealed === true;
        state.partial = typeof message.partial === 'string' && armedAt && now() - armedAt <= ARM_TTL ? message.partial.slice(0, 200) : '';
        if (responseQuietResolve) responseQuietResolve();
        emit();
        tryDeliver();
        break;
      case 'blocks':
        if (Array.isArray(message.list)) {
          // Новый блок — значит, страница только что менялась: ждём, пока она затихнет.
          quiet = false;
          for (const item of message.list.slice(0, 50)) onBlock(item);
          emit();
          if (state.entries.some((entry) => entry.status === 'queued')) pump();
          else armFallback();
        }
        break;
      default:
        break;
    }
  }

  function describeSteps(chain) {
    return chain.steps.map((step) => ({ name: step.name, summary: COMMANDS[step.name].summary(step.args), args: step.args, state: 'pending', record: null }));
  }

  /** Блок, найденный на странице. */
  function onBlock(item) {
    if (state.conversation.active) return; // dialogue mode never executes commands from model replies
    if (item === null || typeof item !== 'object' || typeof item.text !== 'string' || item.text.length > MAX_BLOCK_CHARS) return;
    const text = item.text;
    const key = blockKey(text);
    // Один и тот же блок страница может показать снова (перерисовка) — это не новый блок.
    // Новым считается только появление ещё одного такого же: n — номер появления.
    const occurrence = Number.isInteger(item.n) && item.n > 0 ? item.n : 1;
    if ((pageKeys.get(key) ?? 0) >= occurrence) return;
    pageKeys.set(key, occurrence);

    // Вооружение без срока (Раунд 57): свежесть решает страница по номерам команд —
    // пол нумерации снимается при каждой отправке, старые блоки он отсекает сам.
    // Двадцатиминутный срок превращал долгий ответ (размышление, длинная генерация)
    // в «историю»: блок приходил, но не выполнялся — «рукочат ответ не видит».
    const armed = armedAt > 0;
    // Свежесть: обычный путь — «после приметы» (after); путь якоря — страница объявила
    // готовность кнопкой отправки, примета потеряна, а свежесть подтвердили снимок
    // страницы и нумерация инструкции (Раунд 52).
    // По метке адреса (byId, Раунд 58г): номер больше метки — свежий и без вооружения.
    const fresh = (armed || item.byId === true) && (item.after === true || item.anchor === true || item.byId === true);
    // Два ключа: точного содержимого и без пробельных знаков. Сайт при перерисовке
    // (подсветка синтаксиса, виртуальный список) может чуть менять пробелы — дедупликация
    // не должна от этого зависеть: выполненный блок второй раз не выполняется.
    const loose = looseKey(text);
    const entry = { uid: uid(), key, loose, id: '', status: 'history', reason: '', text, steps: [], chain: null, approved: false, allowAll: false, fresh: false, error: '', sentBefore: manualSends };
    try {
      entry.chain = validateChain(parseBlock(text));
      entry.id = entry.chain.id;
      entry.steps = describeSteps(entry.chain);
      // Пустой объект без id и steps — это образец записи или упоминание формата,
      // а не команда: карточку не создаём и ничего не отвечаем.
      if (entry.steps.length === 0) return;
    } catch (err) {
      entry.error = describeError(err).msg;
      const idMatch = /"id"\s*:\s*("(?:[^"\\]|\\.){0,40}"|\d{1,20})/.exec(text);
      if (idMatch) {
        try {
          entry.id = String(JSON.parse(idMatch[1]));
        } catch {
          entry.id = '';
        }
      }
    }

    const idNum = Number(entry.id);
    if (Number.isInteger(idNum) && idNum > blockStart) {
      // Номер из блока поднимает счётчик: следующая инструкция выдаст номера выше этого.
      blockStart = idNum;
      saveMemorySoon();
    }

    if (item.grace === true) {
      // Блок принят без маркера конца (простоял на странице без изменений — Раунд 49).
      // Не ошибка, но в журнал: если модель массово перестала писать маркер, это видно.
      journal(`блок ${entry.id || '?'}: принят без маркера конца — текст блока простоял на странице неизменным`);
    }

    if (item.anchor === true && item.after !== true) {
      // Принят по кнопке-якорю (Раунд 52): сайт показал готовность — кнопка отправки
      // вернулась при пустом поле, — текстовая примета потеряна, и свежесть подтвердили
      // снимок страницы на момент отправки и нумерация инструкции.
      journal(`блок ${entry.id || '?'}: принят по якорю генерации — кнопка отправки вернулась к готовности`);
    }

    if (item.own === true || ownKeys.has(loose)) {
      entry.status = 'own';
      entry.reason = 'Блок из вашего сообщения — сам он не выполняется.';
    } else if (memory.has(key) || memory.has(loose)) {
      entry.status = 'duplicate';
      entry.reason = 'Точно такой блок уже выполнялся.';
      if (fresh && !hold) {
        // ИИ ждёт ответа: сообщаем, почему блок не выполнен.
        outbox.push(formatFailure(entry.id, 'duplicate', 'блок с точно таким содержимым уже выполнялся; чтобы выполнить ещё раз, измени id'));
      }
    } else if (!fresh) {
      entry.status = 'history';
      entry.reason = 'Блок был на странице до отправки сообщения из этого окна.';
    } else if (!entry.chain) {
      entry.fresh = true;
      state.cycleStarted = true; // обмен начался: дальше кнопка «Остановить» доступна
      entry.status = 'invalid';
      memory.add(key);
      memory.add(loose);
      saveMemorySoon();
      if (hold) {
        entry.reason = 'Автоматика остановлена: блок неверный, в чат ничего не отправлено.';
      } else {
        outbox.push(formatFailure(entry.id, 'bad_block', entry.error));
        journal(`блок ${entry.id || '?'}: неверный — ${entry.error}`);
      }
    } else {
      entry.fresh = true;
      state.cycleStarted = true; // обмен начался: дальше кнопка «Остановить» доступна
      memory.add(key);
      memory.add(loose);
      saveMemorySoon();
      if (hold) {
        // «Остановить» — предохранитель: пока пользователь его не снимет, новые
        // команды от ИИ не выполняются и в чат ничего не отправляется. Блок виден
        // карточкой и ждёт ручного запуска или кнопки «Продолжить».
        entry.status = 'stopped';
        entry.reason = 'Автоматика остановлена «Стоп»: блок не выполняется и в чат ничего не отправляется. Запустите вручную или нажмите «Продолжить».';
        journal(`блок ${entry.id || '?'}: пришёл при остановленной автоматике — ждёт ручного решения`);
        notice('info', 'Пришёл новый блок от ИИ — автоматика остановлена: ничего не выполняется и не отправляется.');
      } else if (needsBlockApproval(state.settings.mode)) {
        entry.status = 'waiting';
        entry.reason = 'Ждёт вашего решения.';
        attention();
      } else if (autoTurns >= state.settings.maxAutoTurns) {
        entry.status = 'waiting';
        entry.reason = `Подряд без вашего участия выполнено блоков: ${autoTurns}. Проверьте, что всё идёт как надо.`;
        attention();
      } else {
        entry.status = 'queued';
      }
    }
    state.entries.push(entry);
    while (state.entries.length > MAX_ENTRIES) state.entries.shift();
  }

  // ───────────── подтверждения ─────────────

  function gateFor(entry, origin) {
    return async (action) => {
      if (abort?.signal.aborted) throw new HandsError('stopped', 'остановлено пользователем');
      const grants = { block: entry.approved, all: entry.allowAll };
      const mode = state.hello.networkRoot ? 'semi' : state.settings.mode;
      // Грант на запуски обмена: «разрешить всё в этом блоке» на запуске программы покрывает
      // запуски и в СЛЕДУЮЩИХ блоках. Протокол приносит каждую команду отдельным блоком
      // («написал блок — жди ответа»), поэтому грант строго в пределах блока не отличался бы
      // от одиночного «Разрешить» — и подтверждать приходилось каждый блок. Действует до
      // следующего СВОЕГО сообщения в чат (manualSends меняется) и снимается «Остановить»;
      // с правами администратора каждый запуск, как и раньше, спрашивается отдельно.
      const runGrant = action.risk === 'exec' && !action.secret && !state.hello.elevated && manualSends === execGrantSends;
      // В сетевой папке подтверждается каждая запись/замена/удаление отдельно;
      // подтверждение всего блока не должно превращаться в разрешение на пачку операций.
      const verdict = runGrant
        ? 'allow'
        : state.hello.networkRoot && ['write', 'delete'].includes(action.risk)
          ? 'ask'
          : decide(mode, { ...action, origin, elevated: state.hello.elevated, hostAsks: state.hello.runPolicy === 'ask' && !state.hello.fullTrust }, grants);
      if (verdict === 'allow') {
        // Отметка для хоста: действие покрыто грантом («Выполнить», «разрешить всё в этом
        // блоке» или грант на запуски обмена), а не правилом режима. Для запуска программ
        // хост по ней не показывает своё окно Windows — согласие уже дано в панели (Б-7 ТЗ).
        return Boolean(grants.block || grants.all || runGrant);
      }
      const canAll = action.risk !== 'url' && !action.secret && !(state.hello.networkRoot && ['write', 'delete'].includes(action.risk));
      const sentBefore = manualSends;
      const choice = await new Promise((resolve) => {
        askResolve = resolve;
        state.ask = { uid: uid(), entryUid: entry.uid, action: { risk: action.risk, cmd: action.cmd, paths: [...action.paths], detail: action.detail ?? '', secret: Boolean(action.secret) }, origin, canAll };
        attention();
        emit();
      });
      askResolve = null;
      state.ask = null;
      emit();
      // Одиночное «Разрешить» — согласие на одно действие: хост покажет своё окно Windows
      // (второе, независимое подтверждение, Б-7 ТЗ). «Разрешить всё в этом блоке» — грант
      // на блок: отметка идёт и этому действию, и всем следующим в этом блоке. Для запуска
      // программ грант шире: он покрывает запуски и в следующих блоках, пока вы не отправите
      // в чат своё сообщение (см. runGrant выше).
      if (choice === 'approve') return false;
      if (choice === 'approve-all' && canAll) {
        entry.allowAll = true;
        if (action.risk === 'exec' && !state.hello.elevated) execGrantSends = manualSends;
        return true;
      }
      if (choice === 'stop') throw new HandsError('stopped', 'остановлено пользователем');
      if (manualSends !== sentBefore) {
        // Пока карточка ждала решения, пользователь отправил ИИ своё сообщение: отказ —
        // уже не ответ на её вопрос, и ошибка отказа не должна уезжать в чат мимо него.
        // Тихая отмена шага: карточка закрывается, в чат не уходит ничего.
        notice('warn', 'Действие отменено без отправки в чат: пока карточка ждала решения, вы отправили ИИ своё сообщение.');
        journal(`блок ${entry.id || '?'}: отказ карточки после своего сообщения — в чат не отправлено`);
        throw new HandsError('stopped', 'остановлено пользователем');
      }
      journal(`блок ${entry.id || '?'}: отказано — ${action.cmd} ${action.paths.join(' ')}`);
      throw new HandsError('denied', 'пользователь не разрешил это действие');
    };
  }

  /** Ответ пользователя на вопрос: approve | approve-all | reject. */
  function answer(askUid, choice) {
    if (!state.ask || state.ask.uid !== askUid || !askResolve) return;
    autoTurns = 0;
    askResolve(choice);
  }

  // ───────────── выполнение ─────────────

  async function execute(entry) {
    entry.status = 'running';
    entry.reason = '';
    abort = new AbortController();
    const signal = abort.signal;
    const root = () => state.hello.root;
    const pc = createPcApi({ host, gate: gateFor(entry, 'step'), root });
    const pcJs = createPcApi({ host, gate: gateFor(entry, 'js'), root });
    journal(`блок ${entry.id || '?'}: выполняется (${entry.chain.steps.map((step) => step.name).join(', ')})`);
    emit();
    try {
      const result = await runChain(entry.chain, {
        pc,
        sleep,
        signal,
        runJs: (code, seconds, scope) => sandbox.run(code, { vars: scope.vars, reply: scope.reply, timeoutMs: seconds * 1000, signal, call: (method, args) => callJsApi(pcJs, method, args) }),
        onStep(index, stepState, record) {
          entry.steps[index].state = stepState;
          entry.steps[index].record = record ?? null;
          emit();
        },
      });
      entry.status = result.ok ? 'done' : 'failed';
      // Предел длины результата у formatResult свой (внутренний запасной): в настройках
      // его нет — обрезать ответ по числу, выбранному вслепую, вреднее, чем отправить
      // подлиннее; модели читают большие файлы частями.
      outbox.push(formatResult(result));
      journal(`блок ${entry.id || '?'}: ${result.ok ? 'выполнен' : `ошибка на шаге ${result.steps.find((step) => step.ok === false)?.n ?? '?'}`}`);
    } catch (err) {
      const detail = describeError(err);
      if (detail.code === 'stopped' || signal.aborted) {
        entry.status = 'stopped';
        entry.reason = 'Остановлено. В чат ничего не отправлено.';
      } else {
        entry.status = 'failed';
        entry.error = detail.msg;
        outbox.push(formatFailure(entry.id, 'internal', detail.msg));
        journal(`блок ${entry.id || '?'}: внутренняя ошибка — ${detail.msg}`);
      }
    }
    abort = null;
    emit();
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    emit();
    try {
      for (;;) {
        const entry = state.entries.find((item) => item.status === 'queued');
        if (!entry) break;
        await execute(entry);
      }
    } finally {
      pumping = false;
      emit();
    }
    armFallback();
    tryDeliver();
  }

  /** «Выполнить» на блоке. */
  function runEntry(entryUid) {
    const entry = state.entries.find((item) => item.uid === entryUid);
    if (!entry || !entry.chain || !['waiting', 'own', 'history', 'duplicate', 'stopped', 'rejected'].includes(entry.status)) return;
    if (!state.hello.root) {
      notice('error', 'Сначала выберите рабочую папку.');
      return;
    }
    autoTurns = 0;
    hold = false;
    state.hold = false;
    entry.approved = true;
    entry.allowAll = false;
    entry.status = 'queued';
    entry.reason = '';
    for (const step of entry.steps) {
      step.state = 'pending';
      step.record = null;
    }
    memory.add(entry.key);
    memory.add(entry.loose);
    saveMemorySoon();
    emit();
    pump();
  }

  /** «Отклонить» на блоке, который ждёт решения: ИИ получает отказ. */
  function rejectEntry(entryUid) {
    const entry = state.entries.find((item) => item.uid === entryUid);
    if (!entry || entry.status !== 'waiting') return;
    autoTurns = 0;
    if (manualSends !== entry.sentBefore) {
      // Пока блок ждал решения, пользователь отправил своё сообщение: отказ — не ответ
      // ИИ, и ошибка отказа не должна уезжать в чат мимо него. Тихая отмена.
      entry.status = 'stopped';
      entry.reason = 'Блок отклонён после вашего сообщения ИИ — в чат ничего не отправлено.';
      notice('warn', 'Блок отклонён без отправки в чат: пока он ждал решения, вы отправили ИИ своё сообщение.');
      journal(`блок ${entry.id || '?'}: отклонён после своего сообщения — в чат не отправлено`);
      emit();
      return;
    }
    entry.status = 'rejected';
    entry.reason = 'Вы отклонили этот блок.';
    outbox.push(formatFailure(entry.id, 'rejected', 'пользователь отклонил этот блок целиком'));
    journal(`блок ${entry.id || '?'}: отклонён пользователем`);
    emit();
    armFallback();
    tryDeliver();
  }

  /** «Остановить»: прервать всё; в чат ничего не отправляется. */
  async function stop() {
    autoTurns = 0;
    hold = true;
    state.hold = true;
    execGrantSends = -1; // грант на запуски обмена снимается остановкой
    outbox = [];
    fallbackSeq += 1;
    for (const entry of state.entries) {
      if (entry.status === 'queued' || (entry.status === 'waiting' && entry.fresh)) {
        entry.status = 'stopped';
        entry.reason = 'Остановлено. В чат ничего не отправлено.';
      }
    }
    abort?.abort();
    if (askResolve) askResolve('stop');
    try {
      sandbox.stop();
    } catch {
      // песочница могла быть не создана
    }
    journal('остановлено пользователем');
    emit();
    try {
      await host.call('proc.stop');
    } catch {
      // хост мог уже завершить программы сам
    }
  }

  /** Снять остановку: автоматика снова работает (остановленные блоки остаются ждать ручного запуска).
   * Перед снятием — зачистка: всё, что стоит на странице прямо сейчас, помечается увиденным.
   * Скан страницы в спящей вкладке тормозит, и блок, появившийся при остановленной
   * автоматике, мог остаться не замеченным — после снятия он был бы выполнен как свежий
   * ответ ИИ. Снимок закрывает эту гонку: пропущенные блоки больше не выполняются сами,
   * истинная картина возвращается в чат вашим сообщением. */
  async function resume() {
    if (!hold) return;
    journal('снятие предохранителя: помечаю блоки, видимые на странице');
    try {
      const swept = await agent('sweep');
      if (swept && Array.isArray(swept.list)) {
        let marked = 0;
        for (const text of swept.list) {
          if (typeof text !== 'string' || !text || text.length > MAX_BLOCK_CHARS) continue;
          const key = blockKey(text);
          if (memory.has(key) || memory.has(looseKey(text))) continue;
          memory.add(key);
          memory.add(looseKey(text));
          pageKeys.set(key, Infinity);
          marked += 1;
        }
        if (marked) {
          saveMemorySoon();
          journal(`снятие предохранителя: блоков на странице помечено увиденными: ${marked}`);
        }
      }
    } catch {
      // страницу проверить не удалось (перезагружается, агент не отвечает) — снимаем как обычно
      journal('снятие предохранителя: страницу проверить не удалось');
    }
    hold = false;
    state.hold = false;
    notice('info', 'Автоматика снова работает.');
    emit();
    tryDeliver();
  }

  // ───────────── доставка ─────────────

  // Если страница так и не «затихла» (на ней что-то постоянно меняется), результат
  // отправляется через 20 секунд после готовности.
  function armFallback() {
    if (!outbox.length) return;
    const mine = (fallbackSeq += 1);
    sleep(20000).then(() => {
      if (mine !== fallbackSeq || !outbox.length) return;
      quiet = true;
      tryDeliver();
    });
  }

  const unresolved = () => state.entries.some((entry) => entry.fresh && ['waiting', 'queued', 'running'].includes(entry.status));

  /** Отправить накопленные результаты одним сообщением, когда всё готово и страница затихла. */
  async function tryDeliver(force = false) {
    if (state.delivering || pumping || hold) return;
    if (!force && (!quiet || unresolved())) return;
    if (!outbox.length) return;
    const text = outbox.join('\n');
    outbox = [];
    fallbackSeq += 1;
    await sendText(text, { isResult: true, sealed: markerSealed });
  }

  // Набранный пользователем текст в поле чата — «торможение»: доставка вставляет и
  // отправляет только в пустое поле. Кнопки неотправленного текста подстраиваются:
  // пока поле занято, панель показывает «Отправить вместе с текстом» и «Отправить
  // только команду». Поле перечитывается, пока висит неотправленный текст.
  const hasContent = (text) => /[^\s\u00a0\u200b\ufeff]/.test(String(text ?? ''));
  const stripText = (text) => String(text ?? '').replace(/[\s\u00a0\u200b\ufeff]+/g, '');
  async function watchComposer() {
    const run = (fieldWatchSeq += 1);
    while (run === fieldWatchSeq && state.unsent) {
      let busy = false;
      try {
        const probe = await agent('read');
        busy = hasContent(probe.text);
      } catch {
        // страница не отвечает: считаем поле пустым, кнопки — прежние
      }
      if (state.unsent && state.unsent.fieldHasText !== busy) {
        state.unsent.fieldHasText = busy;
        emit();
      }
      await sleep(1500);
    }
  }

  async function sendText(text, { isResult = false, force = false, sealed = false } = {}) {
    if (state.delivering) {
      notice('error', 'Предыдущая отправка ещё не закончилась — попробуйте через пару секунд.');
      return false;
    }
    state.delivering = true;
    state.deliverStep = 'отправка: готовлю страницу';
    markerSealed = false; // sealed учтён в этой доставке; следующий обмен решает сам
    emit();
    // Свой текст запоминается ДО доставки: «сообщение ушло» приходит от страницы посреди
    // доставки, и к этому моменту текст уже должен числиться своим.
    selfSentTexts.push(stripText(text));
    if (selfSentTexts.length > 8) selfSentTexts.shift();
    // Блоки внутри отправляемого текста (например, образец в инструкции) — наши собственные.
    for (const block of scanBlocks(text)) {
      if (block.complete) ownKeys.add(looseKey(block.json));
    }
    let outcome;
    try {
      // Якорь отдаётся доставке вместе с профилем: сессионный выбор перекрывает запомненный.
      // force — «Отправить только команду»: занятое поле очищается, команда вставляется в пустое.
      // Предохранитель: обычная доставка заканчивается за две минуты с запасом (ожидания 90 с
      // плюс вставка и отправка). Если она не завершилась — значит, завис запрос к хосту или
      // странице: без этого предохранителя вис был бы вечным и немым («после клика тишина»).
      outcome = await Promise.race([
        link.deliver(text, { profile: { ...profile(), anchorSel: effectiveAnchor(state.settings.profileId) }, force, sealed }),
        sleep(DELIVER_TIMEOUT_MS).then(() => ({ ok: false, reason: 'delivery_timeout', message: `доставка не завершилась за ${Math.round(DELIVER_TIMEOUT_MS / 1000)} секунд — прервана предохранителем (перезапустите ChatHands, если повторится)`, inserted: false })),
      ]);
    } catch (err) {
      outcome = { ok: false, reason: 'internal', message: describeError(err).msg };
    }
    state.delivering = false;
    state.deliverStep = '';
    if (outcome.ok && outcome.sent) {
      armedAt = now();
      // Страница сама замечает отправку по опустевшему после нажатия полю, но на
      // некоторых сайтах (например, Gemini) поле опустевает позже четырёх секунд —
      // вооружаем ожидание ответа со стороны панели; если страница уже успела —
      // это поручение ничего не меняет.
      agent('armSent', { text, startId: sessionStartId }).catch(() => {});
      if (!isResult) {
        lastSentText = text; // пригодится, если страница сменит разговор без перезагрузки
        manualSends += 1; // своё сообщение ушло: карточки подтверждения, появившиеся раньше, устарели
      }
      if (isResult) autoTurns += 1;
      journal(isResult ? 'результат отправлен в чат' : 'сообщение отправлено в чат');
    } else if (outcome.ok) {
      notice('info', 'Текст вставлен в поле чата — отправьте его сами.');
    } else {
      state.unsent = { text, reason: outcome.message ?? 'не удалось доставить текст', inserted: Boolean(outcome.inserted), fieldHasText: false };
      journal(`не доставлено: ${outcome.message ?? outcome.reason}`);
      attention();
      void watchComposer(); // первый замер поля — сразу, дальше раз в полторы секунды
    }
    emit();
    // Пока шла отправка, могли накопиться новые результаты.
    if (outbox.length && outcome.ok) armFallback();
    return Boolean(outcome.ok);
  }

  /** Не отправленный текст: отправить ещё раз. Если в поле набран текст, он
   * заменяется командой (сначала поле очищается) — иначе доставка снова наткнулась
   * бы на занятое поле и не удалась. */
  async function resendUnsent() {
    if (!state.unsent) return;
    const { text, fieldHasText } = state.unsent;
    state.unsent = null;
    fieldWatchSeq += 1; // наблюдатель поля больше не нужен
    emit();
    await sendText(text, { isResult: true, force: fieldHasText === true });
  }

  /** Не отправленный текст: дописать к тому, что уже есть в поле ввода, и отправить
   * сообщение целиком (клик по кнопке «Отправить вместе с текстом» — и есть приказ
   * «отправить»). Не вышло отправить — текст остаётся в поле, отправляет пользователь. */
  async function appendUnsent() {
    if (!state.unsent) return;
    let outcome;
    try {
      outcome = await link.append(state.unsent.text, { profile: profile() });
    } catch (err) {
      outcome = { ok: false, message: describeError(err).msg };
    }
    if (!outcome.ok) {
      notice('error', outcome.message ?? 'не удалось дописать текст в поле ввода');
      emit();
      return;
    }
    state.unsent = null;
    fieldWatchSeq += 1; // наблюдатель поля больше не нужен
    if (outcome.sent) {
      // Страница может опоздать с собственным «сообщение ушло» — вооружаем ожидание ответа.
      agent('armSent', { startId: sessionStartId }).catch(() => {});
      journal('дописанный текст отправлен в чат');
    } else {
      notice('warn', 'Текст дописан в поле чата, но отправить не удалось — отправьте его сами.');
    }
    emit();
  }

  function dropUnsent() {
    state.unsent = null;
    fieldWatchSeq += 1; // наблюдатель поля больше не нужен
    emit();
  }

  // ───────────── диагностика приёма ─────────────

  // «Не гадать, а посмотреть»: пробное сообщение уходит в текущий разговор, и каждые
  // две секунды страница отчитывается, что на ней видно — кнопка-якорь, судья покоя,
  // кнопка отправки, приметы генерации, поле ввода. Хронология — в журнале, итог —
  // вердиктом: годен ли якорь, кто судит о покое, сколько длился цикл.
  const DIAG_TEXT = 'Диагностика ChatHands: ответь одним коротким сообщением — просто слово «понг», без команд и без блоков.';
  const DIAG_STEP_MS = 2000;
  const DIAG_LIMIT_MS = 120000;

  const diagLabel = (button) => (button ? String(button.label || button.tag || '').slice(0, 40) : '');
  /** Компактный ключ состояния страницы: смена ключа — строка в хронологии. */
  function diagKey(snap) {
    if (!snap) return 'страница не отвечает';
    return [
      snap.generating ? 'генерация' : 'покой',
      snap.anchor && snap.anchor.picked ? snap.anchor.picked.why : '—',
      diagLabel(snap.judge && snap.judge.ready),
      snap.send ? snap.send.why : '—',
      snap.composer && !snap.composer.empty ? 'поле с текстом' : 'поле пустое',
    ].join(' | ');
  }

  /** Вердикт по последнему снимку покоя: что с якорем, кто судит, что видно. */
  function diagVerdict(snap) {
    if (!snap) return 'страница не отвечает — обновите вкладку чата и повторите';
    const parts = [];
    const anchor = snap.anchor;
    const picked = anchor && anchor.picked;
    if (anchor && anchor.sel) {
      if (!picked || picked.why === 'absent') parts.push(`якорь «${anchor.sel}»: селектор не находит кнопку — перевыберите`);
      else if (picked.why === 'hidden') parts.push('якорь в покое спрятан — сам судить не может, приём идёт по общим приметам');
      else if (picked.why === 'disabled') parts.push(`якорь «${diagLabel(picked)}» в покое неактивен (вечный покой, как у обновлённого Qwen) — приём по нему невозможен, о покое судит кнопка у поля (учтено с 0.2.78)`);
      else parts.push(`якорь «${diagLabel(picked)}» активен в покое — годный`);
    } else parts.push('якорь не задан — приём держится на маркере конца и общих приметах');
    const ready = snap.judge && snap.judge.ready;
    if (ready) parts.push(`о покое судит кнопка «${diagLabel(ready)}»`);
    parts.push(snap.generating ? 'в покое видны приметы генерации — они держат тишину навсегда, приём стоит' : 'примет генерации в покое нет');
    if (snap.page && snap.page.endMark) parts.push('маркер конца на странице');
    return parts.join('; ');
  }

  async function runDiagnostics() {
    if (state.diagnosing) return;
    if (state.delivering) { notice('warn', 'Дождитесь конца текущей отправки: диагностика встала бы в очередь за ней.'); return; }
    if (state.conversation.active) { notice('warn', 'Во время диалога моделей диагностика не нужна: обмен идёт по своим маркерам.'); return; }
    if (state.unsent) { notice('warn', 'Сначала разберите карточку «Не отправлено»: диагностика шлёт своё пробное сообщение, и две неотправленных текста перепутаются.'); return; }
    if (!state.chat.agent) { notice('warn', 'Страница чата не открыта: диагностика смотрит на живую страницу.'); return; }
    state.diagnosing = true;
    emit();
    const sample = async () => {
      try {
        const snap = await agent('diag');
        return snap && snap.ok ? snap : null;
      } catch {
        return null; // страница перезагружается — пропускаем такт, вердикт по последнему снимку
      }
    };
    try {
      journal('диагностика: снимок покоя до отправки');
      const rest0 = await sample();
      journal(`диагностика покой: ${diagKey(rest0)}`);
      journal('диагностика: отправляю пробное сообщение в текущий разговор — ответ ИИ войдёт в его историю');
      const startedAt = now();
      void sendCustom(DIAG_TEXT).catch((err) => journal(`диагностика: отправка не удалась — ${describeError(err).msg}`));
      let sawGenerating = false;
      let answered = false;
      let last = diagKey(rest0);
      let rest = rest0;
      for (let elapsed = 0; elapsed < DIAG_LIMIT_MS; elapsed += DIAG_STEP_MS) {
        await sleep(DIAG_STEP_MS);
        const snap = await sample();
        if (snap) {
          rest = snap;
          if (snap.generating) sawGenerating = true;
          const key = diagKey(snap);
          if (key !== last) {
            last = key;
            journal(`диагностика +${Math.round((now() - startedAt) / 1000)} с: ${key}`);
          }
          // Конец обмена: генерация была видна и стихла при пустом поле — можно судить о покое.
          if (sawGenerating && !snap.generating && snap.composer && snap.composer.empty) { answered = true; break; }
        }
        // Пробное сообщение доставить не удалось (карточка «Не отправлено»): смотреть
        // дальше не на что — обмен не начался, наблюдение прекращается.
        if (state.unsent) break;
      }
      const total = Math.round((now() - startedAt) / 1000);
      const failed = Boolean(state.unsent);
      journal(`диагностика итог: ${failed ? 'пробное сообщение доставить не удалось — смотрите карточку «Не отправлено»' : answered ? `ответ получен за ${total} с` : `за ${total} с конец ответа не увиден`}; ${diagVerdict(rest)}`);
      notice('info', failed
        ? 'Диагностика: пробное сообщение доставить не удалось — смотрите карточку «Не отправлено» и хронологию в журнале.'
        : `Диагностика завершена (${total} с): ${diagVerdict(rest)}. Хронология по секундам — в журнале.`);
    } finally {
      state.diagnosing = false;
      emit();
    }
  }

  function dismissNotice(noticeUid) {
    state.notices = state.notices.filter((item) => item.uid !== noticeUid);
    emit();
  }

  /** Кнопки сообщений для ИИ: start — инструкция, reminder — напоминание, partial — «блок оборван». */
  function sendPrompt(kind) {
    // Быстрая проверка легальна: инструкция уходит на любую открытую страницу чата,
    // даже без выбранного подключения (страница открыта вставкой адреса). Предупреждение
    // — только когда нет ни подключения, ни открытой страницы: доставлять некуда.
    if (!profile() && !state.chat.agent) { notice('warn', 'Выберите подключение к ИИ или откройте адрес страницы чата (кнопка «Адрес»).'); return Promise.resolve(false); }
    autoTurns = 0;
    hold = false;
    state.hold = false;
    const lang = state.settings.lang;
    let startId;
    if (kind === 'start') {
      // Новая сессия нумерации: модели начинают с этой тысячи номеров, а не с 1 —
      // новые блоки «1» и «2» больше не совпадают по содержимому с выполненными ранее
      // (память дубликатов постоянна, ключ — точное содержимое блока вместе с id).
      blockStart += 1000;
      sessionStartId = blockStart; // страница узнает пол нумерации вместе с конфигом и с armSent
      saveMemorySoon();
      startId = blockStart;
      // Новый токен конца ответа на каждую инструкцию: маркеры прошлых сессий на той
      // же странице не считаются сигналом готовности.
      replyToken = Math.random().toString(36).slice(2, 8);
      configureAgent();
    }
    const text = kind === 'reminder' ? buildReminderPrompt({ lang, token: replyToken }) : kind === 'partial' ? buildPartialPrompt({ lang }) : buildStartPrompt({ lang, runPolicy: state.hello.runPolicy, startId, token: replyToken });
    if (kind === 'partial') state.partial = '';
    if (kind === 'start' && !state.settings.introDone) updateSettings({ introDone: true });
    return sendText(text);
  }

  /** Заготовка пользователя или любой другой текст. */
  function sendCustom(text) {
    autoTurns = 0;
    hold = false;
    state.hold = false;
    if (typeof text !== 'string' || !text.trim()) return Promise.resolve(false);
    return sendText(text.slice(0, 100000));
  }

  // ───────────── последовательный диалог двух подключений ─────────────

  async function openDialogueProfile(id, run) {
    const target = state.profiles.find((item) => item.id === id);
    if (!target) throw new HandsError('bad_profile', 'подключение для модели удалено');
    const previousId = state.settings.profileId;
    if (state.chat.agent && state.chat.url) conversationTabUrls.set(previousId, state.chat.url);
    const targetUrl = conversationTabUrls.get(target.id) || target.url;
    const samePage = state.chat.agent && (previousId === target.id || state.chat.url === targetUrl);
    state.settings.profileId = target.id;
    await save('settings', JSON.stringify(state.settings));
    // Диалог работает по паре @@REPLY … @@END без кода. Токен от последней инструкции
    // задач здесь чужой: страница, где до этого шли задачи, ещё хранит @@END(код) прошлых
    // ответов, и агент принимал бы их за конец диалоговой реплики — молча теряя ответ.
    replyToken = '';
    if (!samePage) {
      state.chat.agent = false;
      state.chat.error = '';
      emit();
      await host.call('chat.open', targetUrl);
    } else configureAgent();
    // Агент говорит hello рано — сразу после разбора DOM, — но UI чата (поле ввода, кнопка
    // отправки) может ещё рисоваться фреймворком. Ждём не только hello, но и prepare.found:
    // это гарантирует, что поле ввода на странице появилось, до того как звать sendText.
    // Сайты часто делают редирект при загрузке (example.com/ → example.com/chat): каждый
    // редирект вызывает новый hello, который отклоняет ожидающие запросы к агенту. Если
    // prepare упал с no_agent — это редирект, а не ошибка: продолжаем ждать.
    for (let elapsed = 0; elapsed < 120000; elapsed += 250) {
      if (run !== dialogueRun || !state.conversation.active) throw new HandsError('stopped', 'диалог остановлен');
      if (state.chat.agent) {
        try {
          const ready = await agent('prepare');
          if (ready.found) return target;
        } catch (err) {
          if (err.code === 'no_agent') continue; // редирект — страница перезагрузилась, пробуем снова
          throw err;
        }
      }
      await sleep(250);
    }
    throw new HandsError('no_agent', `страница ${target.name} не готова: поле ввода так и не появилось`);
  }

  function receiveDialogueResponse(run) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let quietTimer = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(quietTimer);
        responseResolve = null;
        responseReject = null;
        responseQuietResolve = null;
        callback(value);
      };
      const timeout = setTimeout(() => finish(reject, new HandsError('response_timeout', 'ответ не найден за 15 минут: проверьте якорь модели в главном меню (подменю «Якорь») и обновите вкладку чата — возможно, сайт изменился')), 15 * 60 * 1000);
      responseResolve = (text) => finish(resolve, text);
      responseReject = (error) => finish(reject, error);
      // Тихий таймаут: страница затихла, но ответ не найден — предупреждаем пользователя.
      responseQuietResolve = () => {
        if (settled) return;
        quietTimer = setTimeout(() => {
          if (!settled) notice('warn', 'Страница затихла, но ответ не обнаружен. Проверьте якорь модели в главном меню (подменю «Якорь») — возможно, он больше не находит кнопку.');
        }, 15000);
      };
      if (run !== dialogueRun || !state.conversation.active) {
        responseReject(new HandsError('stopped', 'диалог остановлен'));
      }
    });
  }

  function conversationPrompt(target, speaker, isCouncil) {
    const turn = state.conversation.turn;
    const transcript = state.conversation.transcript;
    const lastReply = transcript.length ? transcript[transcript.length - 1] : null;
    const previousFromSpeaker = transcript.filter((item) => item.speaker === speaker).length;

    // В Совете контекст всегда полный: тема, роли и все реплики на каждом ходе — это
    // спор, где каждая реплика отвечает остальным; финальный ход председателя тоже
    // полный. Упрощённая подача (только последняя реплика) осталась обычному диалогу.
    const isCouncilFinal = isCouncil && turn === state.conversation.councilDiscussionTurns;
    const useSimplified = previousFromSpeaker > 0 && !isCouncil;

    if (useSimplified && lastReply) {
      // Напоминание про маркеры обязательно: без него модель со второго своего хода
      // перестаёт оборачивать ответ, и парсинг остаётся без опоры.
      return `${lastReply.name}:\n${lastReply.text.slice(0, 100000)}\n\nВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.`;
    }

    const fullTranscript = transcript.slice(-12).map((item) => `${item.name}:\n${item.text}`).join('\n\n');
    // Имена обоих участников: модели видят, с кем говорят, и обращаются друг к другу по имени.
    const profileById = (id) => state.profiles.find((item) => item.id === id);
    const nameA = profileById(state.settings.dialogueProfileA)?.name ?? 'Модель 1';
    const nameB = profileById(state.settings.dialogueProfileB)?.name ?? 'Модель 2';
    const nameOther = speaker === 'A' ? nameB : nameA;
    if (isCouncil) {
      const roles = state.conversation.councilRoles;
      const swapAt = state.conversation.councilReplies; // граница смены ролей: половина спора
      const aDefends = turn < swapAt;
      const iDefend = (speaker === 'A') === aDefends;
      const swapped = roles && turn >= swapAt;
      const phaseTurn = Math.floor((turn - (aDefends ? 0 : swapAt)) / 2);
      const fairPlay = 'Не хвали собеседника и не соглашайся ради вежливости: согласие — только по конкретному пункту, который ты сам проверил; в остальном ищи слабые места и возражай.';
      const role = isCouncilFinal
        ? `Ты — ${target.name}, председатель Совета. Сопоставь все позиции и дай итоговый ответ Совета о его склонности по теме. Ясно назови итог, причины и оставшиеся разногласия; не выдумывай голосование или единогласие; не ищи искусственный компромисс — если одна позиция убедительнее, прямо назови её.`
        : roles
          ? iDefend
            ? phaseTurn === 0
              ? `Ты — ${target.name}, защитник позиции «за»: аргументированно поддержи её по теме и приведи сильнейшие доводы.${swapped ? ' Роли поменялись: до этого ты был оппонентом — теперь защищаешь.' : ''}`
              : `Продолжай защищать позицию «за»: ответь на возражения ${nameOther} и приведи новые доводы.`
            : phaseTurn === 0
              ? `Ты — ${target.name}, оппонент: возрази ${nameOther} — найди слабые места его позиции и приведи контраргументы.${swapped ? ' Роли поменялись: до этого ты был защитником — теперь оппонируешь.' : ''}`
              : `Продолжай в роли оппонента: разбери новые доводы защитника и выдвинь свои возражения.`
          : previousFromSpeaker === 0
            ? `Ты — ${target.name}, участник Совета. Независимо оцени тему и сформулируй свою склонность: скорее поддерживаешь, возражаешь или пока не склоняешься; приведи основные причины и уверенность.`
            : `Ты — ${target.name}, участник Совета. Продолжи свою позицию, ответь на предыдущие аргументы и уточни причины склонности.`;
      const rolesLine = roles
        ? `Формат: спор двух моделей с противоположными ролями (защита «за» ↔ оппонент) и сменой ролей на середине; ${nameA} подводит итог Совета.`
        : `Роли: ${nameA} начинает; ${nameB} даёт независимую оценку; ${nameA} подводит итог и формулирует склонность Совета.`;
      return [
        'Ты участвуешь в разовом запросе Совета двух моделей. Это обычное обсуждение, не команда для компьютера.',
        `Тема запроса Совету: ${state.conversation.topic}`,
        rolesLine,
        `Сейчас говорит ${target.name}. ${role}`,
        isCouncilFinal ? '' : fairPlay,
        fullTranscript ? `Предыдущие реплики Совета:\n${fullTranscript}` : '',
        'ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.',
        'Не описывай автоматизацию и не выводи блоки команд ChatHands.',
      ].filter(Boolean).join('\n\n');
    }
    const role = speaker === 'A'
      ? `Ты — ${target.name}. Начни содержательный диалог по теме. Собеседник — ${nameOther}: он отвечает по очереди. В первом сообщении кратко представься, дальше обращайся к собеседнику по имени.`
      : `Ты — ${target.name}. Собеседник — ${nameOther}. Отвечай на его последнее сообщение, развивай диалог и задавай следующий вопрос.`;
    return [
      'ChatHands ведёт между тобой и второй моделью последовательный диалог. Это обычное сообщение, не команда для компьютера.',
      `Тема: ${state.conversation.topic}`,
      `Роли: ${nameA} начинает; ${nameB} отвечает; далее они чередуются. Отвечай отведённую роль и обращайся к собеседнику по имени.`,
      `Сейчас говорит ${target.name}. ${role}`,
      fullTranscript ? `Предыдущие реплики:\n${fullTranscript}` : '',
      'ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.',
      'Не описывай автоматизацию и не выводи блоки команд ChatHands.',
    ].filter(Boolean).join('\n\n');
  }

  async function startConversation(topic, isCouncil) {
    if (!state.settings.experimentalModes || state.settings.interactionMode !== 'dialogue') {
      notice('warn', 'Сначала включите этот экспериментальный сценарий в настройках.');
      return false;
    }
    if (state.conversation.active) return false;
    if (state.running || state.pending > 0 || state.ask || state.unsent || state.entries.some((entry) => entry.status === 'queued' || entry.status === 'running')) {
      notice('warn', 'Сначала завершите текущие действия и разберите ожидающие вопросы или результаты.');
      return false;
    }
    const text = typeof topic === 'string' ? topic.trim().slice(0, 10000) : '';
    if (!text) {
      notice('warn', 'Сначала укажите тему диалога.');
      return false;
    }
    const first = state.profiles.find((item) => item.id === state.settings.dialogueProfileA);
    const second = state.profiles.find((item) => item.id === state.settings.dialogueProfileB);
    if (!first || !second || first.id === second.id) {
      notice('warn', 'Выберите два разных подключения для моделей.');
      return false;
    }
    // Якорь для диалога обязателен (Раунд 54): приём реплик опирается на готовность
    // страницы — кнопка состояния покоя вернулась при пустом поле. Без якоря реплика
    // искалась бы только по маркерам и таймингам, и диалог на свежих сайтах молча висел.
    const missing = [first, second].filter((item) => !effectiveAnchor(item.id));
    if (missing.length) {
      notice('warn', `Якорь обязателен: для ${missing.map((item) => `«${item.name}»`).join(' и ')} он не задан. Выберите модель в списке сверху, раскройте подменю «Якорь» и нажмите «выбрать» — кликните кнопку на странице чата, которая видна и активна при пустом поле (голосового набора или отправки).`);
      return false;
    }
    const run = ++dialogueRun;
    const councilReplies = isCouncil ? state.settings.councilReplies : 1;
    const councilRoles = isCouncil && state.settings.councilRoles;
    // Спор: у каждой модели councilReplies реплик (чётное число) — всего 2*V; у Совета ещё итог председателя.
    const councilDiscussionTurns = councilReplies * 2;
    const maxTurns = isCouncil ? councilDiscussionTurns + 1 : state.settings.dialogueMaxTurns;
    state.conversation = { active: true, kind: isCouncil ? 'council' : 'dialogue', topic: text, turn: 0, transcript: [], result: '', error: '', councilReplies, councilRoles, councilDiscussionTurns, maxTurns };
    emit();
    journal(isCouncil ? 'запрос Совета начат' : 'диалог двух моделей начат');
    (async () => {
      try {
        while (run === dialogueRun && state.conversation.active) {
          const turn = state.conversation.turn;
          if (turn >= maxTurns) {
            if (!isCouncil) notice('info', `Достигнут лимит ответов (${maxTurns}). Диалог остановлен — продолжите вручную или увеличьте лимит в настройках.`);
            break;
          }
          let speaker = turn % 2 === 0 ? 'A' : 'B';
          // Реплик у моделей поровну (councilReplies чётное), чередование строгое;
          // последний ход Совета — итог председателя (участник A).
          if (isCouncil && turn === councilDiscussionTurns) speaker = 'A';
          const target = speaker === 'A' ? first : second;
          if (turn > 0) await sleep(state.settings.dialoguePauseSeconds * 1000);
          if (run !== dialogueRun || !state.conversation.active) break;
          await openDialogueProfile(target.id, run);
          const response = receiveDialogueResponse(run);
          const sent = await sendText(conversationPrompt(target, speaker, isCouncil));
          if (!sent) throw new HandsError('dialogue_send', `не удалось отправить сообщение модели ${target.name}`);
          const answerText = (await response).trim();
          if (!answerText) throw new HandsError('empty_response', `пустой ответ модели ${speaker}`);
          state.conversation.transcript.push({ turn: turn + 1, speaker, name: target.name, text: answerText.slice(0, 100000) });
          state.conversation.turn += 1;
          if (state.conversation.transcript.length > 40) state.conversation.transcript.shift();
          journal(`${isCouncil ? 'позиция Совета' : 'ответ'} ${turn + 1}: ${target.name}`);
          if (isCouncil && state.conversation.turn >= councilDiscussionTurns + 1) {
            state.conversation.result = answerText.slice(0, 100000);
            state.conversation.active = false;
          }
          emit();
          if (isCouncil && state.conversation.turn >= councilDiscussionTurns + 1) break;
        }
      } catch (err) {
        if (run === dialogueRun && state.conversation.active) {
          state.conversation.error = describeError(err).msg;
          notice('error', `Диалог остановлен: ${state.conversation.error}`);
        }
      } finally {
        if (run === dialogueRun) {
          state.conversation.active = false;
          responseReject?.(new HandsError('stopped', 'диалог остановлен'));
          responseReject = null;
          responseResolve = null;
          responseQuietResolve = null;
          emit();
        }
      }
    })();
    return true;
  }

  async function startDialogue(topic) {
    return startConversation(topic, state.settings.dialogueIsCouncil);
  }

  function stopDialogue() {
    if (!state.conversation.active) return;
    state.conversation.active = false;
    dialogueRun += 1;
    responseReject?.(new HandsError('stopped', 'диалог остановлен'));
    responseReject = null;
    responseResolve = null;
    journal(state.conversation.kind === 'council' ? 'запрос Совета остановлен' : 'диалог двух моделей остановлен');
    emit();
  }

  function clearConversation() {
    state.conversation.transcript = [];
    state.conversation.result = '';
    state.conversation.error = '';
    state.conversation.turn = 0;
    journal('история диалога очищена');
    emit();
  }

  /** Сброс обсуждения: вкладки моделей забываются, страницы начинаются с нуля. */
  async function resetConversation() {
    if (state.conversation.active) { notice('warn', 'Сначала остановите обсуждение.'); return; }
    dialogueRun += 1;
    responseReject?.(new HandsError('stopped', 'диалог остановлен'));
    responseReject = null;
    responseResolve = null;
    responseQuietResolve = null;
    // Вкладки диалогов — сохранённые адреса бесед каждой модели. Сброс забывает их:
    // следующий обмен откроет начальные страницы, и прежний разговор сайта не
    // подтянется в новое обсуждение (модель отвечает не на то — частая жалоба).
    conversationTabUrls.clear();
    state.conversation = { active: false, kind: state.conversation.kind, topic: '', turn: 0, transcript: [], result: '', error: '', councilReplies: state.settings.councilReplies, councilRoles: state.settings.councilRoles, councilDiscussionTurns: state.settings.councilReplies * 2, maxTurns: state.settings.dialogueMaxTurns };
    journal('обсуждение сброшено: страницы моделей начнутся с начальных');
    emit();
    // Текущая страница сразу уходит на начальную: видно, что контекст обнулён,
    // а следующее открытие второй модели тоже даст свежий чат.
    await openChat();
  }

  // ───────────── настройки и окно ─────────────

  function clearEntries() {
    const count = state.entries.length;
    state.entries = [];
    emit();
    journal(`карточки очищены (${count})`);
    return count;
  }

  async function clearBrowserData() {
    if (state.running || state.pending > 0 || state.ask) {
      notice('warn', 'Сначала остановите выполнение и отправьте или решите все ожидающие результаты.');
      return false;
    }
    try {
      await host.call('app.clearprofile');
      journal('данные встроенного браузера очищены');
      notice('info', 'Данные сайтов очищены. Возможно, потребуется войти на сайты заново.');
      return true;
    } catch (err) {
      notice('error', `Не удалось очистить данные браузера: ${describeError(err).msg}`);
      return false;
    }
  }

  // Применить прокси сейчас: хост пересоздаёт страницы с новым браузерным процессом.
  // Страница чата после этого переоткрывается сама, панель перезагружается — поэтому
  // ответ операции может и не дойти: не считаем его отсутствие ошибкой.
  async function applyProxy() {
    if (state.running || state.pending > 0 || state.ask || state.conversation.active) {
      notice('error', 'Сначала дождитесь завершения текущей работы или остановите её: сейчас страницы перезагрузятся.');
      return;
    }
    notice('info', 'Применяем прокси: страницы перезагружаются…');
    try {
      await host.call('app.applyproxy');
    } catch (err) {
      notice('error', `Не удалось применить прокси: ${describeError(err).msg}`);
    }
  }

  async function updateSettings(patch) {
    const before = state.settings;
    if (!state.ready) {
      // Настройки ещё читаются: сохранять нельзя — записали бы дефолты поверх
      // сохранённых (так можно остаться без заготовок и подключений). Выбор
      // запоминается и применяется сразу после чтения настроек.
      pendingPatch = { ...(pendingPatch ?? {}), ...patch };
      state.settings = normalizeSettings({ ...before, ...patch }); // мгновенный отклик в интерфейсе
      emit();
      return;
    }
    state.settings = normalizeSettings({ ...before, ...patch });
    emit();
    await save('settings', JSON.stringify(state.settings));
    if (state.settings.panelWidth !== before.panelWidth) host.call('app.layout', String(state.settings.panelWidth)).catch(() => {});
    if (state.settings.popups !== before.popups) host.call('app.popups', state.settings.popups).catch(() => {});
    if (state.settings.profileId !== before.profileId) {
      // Выбрано настоящее подключение — сессия быстрой проверки закончилась: её скрытия
      // и якорь с пустым ключом относятся к странице, открытой вставкой адреса.
      if (state.settings.profileId) {
        state.sessionHides = [];
        const { '': quickAnchor, ...anchors } = state.sessionAnchors;
        state.sessionAnchors = anchors;
      }
      if (state.settings.autoClearOnProfileChange) clearEntries();
      openChat();
    }
  }

  async function saveProfiles(list) {
    const before = profile();
    state.profiles = normalizeProfiles(list);
    if (!state.profiles.some((item) => item.id === state.settings.profileId)) state.settings.profileId = state.profiles[0].id;
    emit();
    await save('profiles', JSON.stringify(state.profiles));
    await save('settings', JSON.stringify(state.settings));
    const after = profile();
    // Адрес текущего подключения изменился — страница чата переходит на новый.
    if (!before || before.id !== after.id || before.url !== after.url) {
      if (state.settings.autoClearOnProfileChange) clearEntries();
      await openChat();
    } else configureAgent();
  }

  async function savePrompts(list) {
    state.prompts = normalizePrompts(list);
    emit();
    await save('prompts', JSON.stringify(state.prompts));
  }

  function normalizePrompts(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 50)
      .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim())
      .map((item) => ({ title: String(item.title ?? '').trim().slice(0, 60) || item.text.trim().slice(0, 40), text: item.text.slice(0, 20000) }));
  }

  async function openChat() {
    const current = profile();
    state.chat.agent = false;
    state.chat.error = '';
    emit();
    if (!current) return;
    try {
      await host.call('chat.open', current.url);
    } catch (err) {
      state.chat.error = describeError(err).msg;
      emit();
    }
  }

  function navigate(action) {
    host.call('chat.nav', action).catch((err) => notice('error', describeError(err).msg));
  }

  /** Открыть в вкладке чата адрес из строки адреса панели (скопировать текущий,
   * заменить другим и перейти — так пробуют модели на HuggingFace и делятся сессиями). */
  async function openAddress(raw) {
    const url = String(raw ?? '').trim();
    if (!isChatUrl(url)) {
      notice('warn', 'Адрес должен начинаться с http:// или https:// и не содержать пробелов.');
      return false;
    }
    state.chat.error = '';
    emit();
    try {
      await host.call('chat.open', url);
      return true;
    } catch (err) {
      state.chat.error = describeError(err).msg;
      emit();
      return false;
    }
  }

  async function chooseWorkspace() {
    try {
      const [root, networkRoot] = await host.call('ws.choose');
      state.hello.root = root;
      state.hello.networkRoot = networkRoot === '1';
      journal(`рабочая папка: ${root}`);
    } catch (err) {
      const detail = describeError(err);
      if (detail.code !== 'cancelled') notice('error', `Эту папку выбрать нельзя: ${detail.msg}`);
    }
    emit();
  }

  function revealWorkspace() {
    host.call('ws.reveal').catch((err) => notice('error', describeError(err).msg));
  }

  async function setRunPolicy(policy) {
    try {
      const [value] = await host.call('cfg.runPolicy', policy);
      state.hello.runPolicy = value;
      journal(`запуск программ: ${value}`);
    } catch (err) {
      const detail = describeError(err);
      if (detail.code !== 'denied') notice('error', detail.msg);
    }
    emit();
  }

  async function setFullTrust(value) {
    try {
      const [result] = await host.call('cfg.fullTrust', value ? '1' : '0');
      state.hello.fullTrust = result === '1';
      journal(`полное доверие: ${state.hello.fullTrust ? 'включено' : 'выключено'}`);
    } catch (err) {
      const detail = describeError(err);
      if (detail.code !== 'denied') notice('error', detail.msg);
    }
    emit();
  }

  function openView() {
    const conv = state.conversation;
    if (!conv.transcript.length) {
      notice('warn', 'Пока нет реплик для просмотра.');
      return;
    }
    // Открываем HTML в системном браузере через хост.
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const isCouncil = conv.kind === 'council';
    // Итоговая реплика председателя — это conv.result: она уже показана блоком «Итог Совета»
    // в начале страницы, поэтому в ленте обсуждения её не дублируем.
    const turns = conv.transcript
      .filter((item) => !(isCouncil && item.turn === conv.councilDiscussionTurns + 1))
      .map((item) => {
        const bg = item.speaker === 'A' ? '#e8f0fe' : '#fdeaea';
        const border = item.speaker === 'A' ? '#7a9ec4' : '#c47a7a';
        return `<div style="background:${bg};border-left:3px solid ${border};border-radius:6px;padding:6px 10px;margin-bottom:4px"><div style="font-size:12px;font-weight:700;color:#667">${esc(item.name)}</div><pre style="margin:2px 0 0;font:14px/1.5 inherit;white-space:pre-wrap;overflow-wrap:anywhere">${esc(item.text)}</pre></div>`;
      }).join('\n');
    const resultBlock = conv.result ? `<div style="background:#eef3ff;border:2px solid #526f98;border-radius:8px;padding:10px;margin:8px 0"><div style="font-weight:700;color:#526f98">Итог Совета</div><pre style="font:14px/1.5 inherit;white-space:pre-wrap">${esc(conv.result)}</pre></div>` : '';
    const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(isCouncil ? 'Совет' : 'Диалог')} — ChatHands</title><style>body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;color:#1a1a2e;background:#f0f2f5;padding:16px;max-width:800px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}.topic{color:#667;margin-bottom:12px}</style></head><body><h1>${esc(isCouncil ? 'Запрос Совету' : 'Общение двух моделей')}</h1><div class="topic">${esc(conv.topic)}</div>${resultBlock}${turns}${conv.error ? `<div style="color:#a61b1b;margin-top:8px">${esc(conv.error)}</div>` : ''}</body></html>`;
    host.call('app.view', html).catch((err) => notice('error', describeError(err).msg));
  }

  let pickerField = '';
  let pickerMode = 'session';
  let pickerRemember = false;
  let pickerSeq = 0;
  /**
   * Выбор кнопки-якоря или скрываемого элемента кликом на странице чата.
   * @param {{mode?: 'session'|'editor', remember?: boolean, field?: 'anchorSel'|'hideSelectors'|'sendSel'}} [options]
   *   session — выбор действует до конца сессии (якорь) или запоминается в подключении
   *   (скрываемые элементы); remember=true ещё и запоминает якорь в подключении.
   *   editor — результат уходит в state.pickerResult, панель переносит его в черновик
   *   редактора; сохранение — кнопкой «Сохранить». В редакторе выбираются и скрытия,
   *   и кнопка отправки (Раунд 54: раньше выбор кнопки отправки ошибочно шёл в якорь).
   */
  function pickAnchor(options = {}) {
    const mode = options.mode === 'editor' ? 'editor' : 'session';
    const remember = options.remember === true;
    const field = options.field === 'hideSelectors' ? 'hideSelectors' : options.field === 'sendSel' ? 'sendSel' : 'anchorSel';
    if (!state.chat.agent) { notice('warn', 'Сначала откройте страницу чата: выберите подключение или вставьте адрес (кнопка «Адрес»).'); return; }
    if (state.conversation.active) { notice('warn', 'Остановите диалог перед выбором элемента.'); return; }
    if (pickerField) { notice('warn', 'Уже идёт выбор. Нажмите Esc — в панели или на странице чата — для отмены.'); return; }
    // В редакторе якорь должен выбираться на странице того сайта, что в черновике: селектор
    // с чужого сайта в сохранённом подключении не сработает. Исключение — подключение,
    // которое сейчас открыто: его страница могла переехать редиректом (lmarena.ai отвечает
    // 301 на arena.ai), и проверка origin запретила бы выбор на той самой странице, где
    // пользователь находится. Для открытого подключения текущая страница и есть страница
    // этого подключения, какой бы origin у неё ни был.
    if (mode === 'editor' && typeof options.url === 'string' && options.url.trim() && state.chat.url) {
      try {
        const sameOrigin = new URL(state.chat.url).origin === new URL(options.url.trim()).origin;
        const editingOpenProfile = typeof options.profileId === 'string' && options.profileId !== '' && options.profileId === state.settings.profileId;
        if (!sameOrigin && !editingOpenProfile) {
          notice('warn', field === 'hideSelectors'
            ? 'Откройте страницу этого подключения во встроенном браузере и выбирайте скрываемый элемент на ней: селектор должен быть со страницы того же сайта.'
            : field === 'sendSel'
              ? 'Откройте страницу этого подключения во встроенном браузере и выбирайте кнопку отправки на ней: селектор должен быть со страницы того же сайта.'
              : 'Откройте страницу этого подключения во встроенном браузере и выбирайте кнопку-якорь на ней: селектор должен быть со страницы того же сайта.');
          return;
        }
      } catch {
        // Кривой адрес черновика — проверку сделать нельзя, выбор не запрещаем.
      }
    }
    pickerField = field;
    pickerMode = mode;
    pickerRemember = remember;
    state.picking = pickerField;
    emit();
    agent('pickStart', { field: pickerField }).catch(() => {
      pickerField = '';
      state.picking = '';
      notice('error', 'Не удалось запустить выбор — страница чата не ответила.');
      emit();
    });
    notice('info', mode === 'editor'
      ? pickerField === 'hideSelectors'
        ? 'Кликните элемент, который надо скрыть на странице чата — селектор допишется в поле редактора: динамические части класса отсекаются, остаётся стабильная. Esc — отмена (в панели или на странице).'
        : pickerField === 'sendSel'
          ? 'Кликните кнопку отправки на странице чата — селектор допишется в поле редактора. Она появляется, когда в поле есть текст (на некоторых сайтах похожа на якорь, но сменяет голосовой набор только после ввода). Esc — отмена (в панели или на странице).'
          : 'Кликните кнопку-якорь на странице чата — селектор попадёт в поле редактора. Якорь — кнопка, видимая при пустом поле, когда модель молчит (обычно голосового набора, иногда отправки). Esc — отмена (в панели или на странице).'
      : pickerField === 'hideSelectors'
        ? 'Кликните элемент на странице чата, который надо скрыть, — он запомнится для этого подключения. Якорь тут ни при чём: так убирают баннеры и панели, мешающие работе. Esc — отмена (в панели или на странице).'
        : remember
          ? 'Кликните кнопку-якорь на странице чата: она станет индикатором завершения ответа и будет запомнена. Якорь — кнопка, видимая при пустом поле, когда модель молчит (обычно голосового набора, иногда отправки). Esc — отмена (в панели или на странице).'
          : 'Кликните кнопку-якорь на странице чата — она станет индикатором завершения ответа до конца сессии. Якорь — кнопка, видимая при пустом поле, когда модель молчит (обычно голосового набора, иногда отправки). Esc — отмена (в панели или на странице).');
    emit();
  }

  function handlePickerResult(field, selector) {
    pickerField = '';
    state.picking = '';
    if (!selector) {
      notice('info', 'Выбор отменён.');
      emit();
      return;
    }
    journal(`picker-result: field=${field} mode=${pickerMode} selector=${selector}`);
    if (pickerMode === 'editor') {
      // В редакторе ничего не сохраняется само: панель положит селектор в черновик,
      // и он сохранится только по «Сохранить».
      state.pickerResult = { field, selector, seq: (pickerSeq += 1) };
      notice('info', field === 'hideSelectors'
        ? 'Элемент выбран — проверьте поле в редакторе и нажмите «Сохранить».'
        : field === 'sendSel'
          ? 'Кнопка отправки выбрана — проверьте поле в редакторе и нажмите «Сохранить».'
          : 'Кнопка-якорь выбрана — проверьте поле в редакторе и нажмите «Сохранить».');
      emit();
      return;
    }
    const current = profile();
    if (!current) {
      // Подключение не выбрано — это быстрая проверка: страница открыта вставкой адреса.
      // Селекторы никуда не пропадают: скрытие и якорь действуют на этой странице до
      // конца сессии панели (в файл не пишутся). Предупреждение — только когда нет ни
      // подключения, ни открытой страницы: сохранять и применять нечего.
      if (!state.chat.url) {
        notice('warn', 'Выберите подключение к ИИ или откройте адрес страницы чата (кнопка «Адрес»): селектор должен быть с открытой страницы.');
        journal(`picker-result: нет подключения и страницы, селектор ${selector} не применён`);
        emit();
        return;
      }
      if (field === 'hideSelectors') {
        if (state.sessionHides.includes(selector)) {
          notice('info', 'Этот элемент уже скрыт на этой странице.');
          emit();
          return;
        }
        state.sessionHides = [...state.sessionHides, selector];
        configureAgent();
        notice('info', `Элемент скрывается на этой странице до конца сессии: ${selector}. Чтобы скрывать его насовсем, выберите подключение и повторите выбор — селектор запомнится за ним.`);
        emit();
        return;
      }
      state.sessionAnchors = { ...state.sessionAnchors, '': selector };
      configureAgent();
      notice('info', `Кнопка-якорь выбрана на сессию быстрой проверки: ${selector}. Чтобы запомнить её за подключением, выберите ИИ в списке сверху и повторите выбор.`);
      emit();
      return;
    }
    if (field === 'hideSelectors') {
      // Скрываемые элементы запоминаются в подключении сразу: список растёт по клику,
      // повторный выбор того же элемента его не дублирует.
      const list = current.hideSelectors ? current.hideSelectors.split(',').map((item) => item.trim()).filter(Boolean) : [];
      if (list.includes(selector)) {
        notice('info', 'Этот элемент уже скрыт на данном подключении.');
        emit();
        return;
      }
      list.push(selector);
      saveProfiles(state.profiles.map((p) => (p.id === current.id ? { ...p, hideSelectors: list.join(', ') } : p))).then(() => {
        notice('info', `Элемент будет скрываться на этом подключении: ${selector}`);
        emit();
      }).catch((err) => {
        journal(`picker-result: скрытие не сохранено: ${describeError(err).msg}`);
        notice('error', `Не удалось сохранить скрытие элемента: ${describeError(err).msg}`);
        emit();
      });
      return;
    }
    // Сначала сессия: работает сразу, даже если «Запомнить» не отмечено.
    state.sessionAnchors = { ...state.sessionAnchors, [current.id]: selector };
    const saved = pickerRemember
      ? saveProfiles(state.profiles.map((p) => p.id === current.id ? { ...p, anchorSel: selector } : p)).then(() => {
          notice('info', `Кнопка-якорь выбрана и запомнена: ${selector}`);
          emit();
        }).catch((err) => {
          // saveProfiles может выбросить из-за openChat — но селектор уже сохранён в state.profiles.
          journal(`picker-result: сохранён, но openChat ошибся: ${describeError(err).msg}`);
          notice('info', `Кнопка-якорь выбрана и запомнена: ${selector}`);
          emit();
        })
      : Promise.resolve(configureAgent()).then(() => {
          notice('info', `Кнопка-якорь выбрана на сессию: ${selector}`);
          emit();
        });
    // Проверка сразу после выбора: пользователь кликнул по кнопке, значит она была на
    // странице. Если она не видна или неактивна — выбрана «не та» кнопка (например, во
    // время генерации): предупреждаем сразу, а не при первой сбойной отправке.
    void saved.then(() => agent('anchorReady', { sel: selector }).catch(() => null)).then((anchor) => {
      if (anchor && anchor.ok && anchor.has && anchor.ready === false) {
        notice('warn', 'Выбранная кнопка сейчас не видна или не активна. Якорь должен быть кнопкой, которая видна и активна при ПУСТОМ поле, когда модель молчит (обычно кнопка голосового набора, иногда отправки): по ней видно, что модель ответила и ждёт ввода. Проверьте выбор.');
        emit();
      }
    });
  }

  /** Esc в панели: отменить начатый выбор элемента. Клавиша живёт в той странице,
   *  где фокус: выбор запускается кнопкой панели, поэтому Esc чаще всего приходит
   *  в панель, а не в страницу чата — и обработчик на странице его не видит.
   *  Отменяем сами: сбрасываем состояние, странице уходит pickStop. */
  function cancelPicker() {
    if (!pickerField) return false;
    const field = pickerField;
    agent('pickStop').catch(() => {});
    handlePickerResult(field, '');
    return true;
  }

  /** Кнопка-якорь из главного меню (подменю под списком подключений): селектор вписан
   * руками или выбран пикером, пустая строка — якорь убран. Работает сразу (сессия)
   * и запоминается в подключении; без выбранного подключения — якорь сессии быстрой
   * проверки. @returns {Promise<boolean>} применён ли селектор. */
  async function setAnchor(value) {
    const selector = typeof value === 'string' ? value.trim().slice(0, 300) : '';
    const current = profile();
    if (!current) {
      if (!state.chat.url) {
        notice('warn', 'Выберите подключение к ИИ или откройте адрес страницы чата (кнопка «Адрес»): якорь должен быть с открытой страницы.');
        return false;
      }
      const rest = { ...state.sessionAnchors };
      if (selector) rest[''] = selector;
      else delete rest[''];
      state.sessionAnchors = rest;
      configureAgent();
      notice('info', selector
        ? `Кнопка-якорь выбрана на сессию быстрой проверки: ${selector}. Чтобы запомнить её за подключением, выберите ИИ в списке сверху и повторите выбор.`
        : 'Якорь быстрой проверки убран.');
      emit();
      return true;
    }
    const rest = { ...state.sessionAnchors };
    if (selector) rest[current.id] = selector;
    else delete rest[current.id];
    state.sessionAnchors = rest;
    emit();
    try {
      await saveProfiles(state.profiles.map((p) => (p.id === current.id ? { ...p, anchorSel: selector } : p)));
    } catch (err) {
      notice('error', `Не удалось сохранить якорь: ${describeError(err).msg}`);
      emit();
      return false;
    }
    notice('info', selector
      ? `Кнопка-якорь выбрана и запомнена: ${selector}`
      : 'Кнопка-якорь убрана: приём ответа остаётся по маркеру конца из инструкции и общим приметам, но главный сигнал — якорь — теперь не задан.');
    return true;
  }

  /** События хоста. */
  function handleEvent(kind, values) {
    try {
      if (kind === 'chat') onChatMessage(values[0]);
      else if (kind === 'chatnav') {
        const url = String(values[0] ?? '');
        Object.assign(state.chat, { url, canBack: values[1] === '1', canForward: values[2] === '1' });
        const current = profile();
        try {
          if (url && current && new URL(url).origin === new URL(current.url).origin) conversationTabUrls.set(current.id, url);
        } catch {
          // Non-HTTP navigation cannot be a remembered chat conversation.
        }
      }
      else if (kind === 'chatload') {
        state.chat.error = values[0] === '1' ? '' : String(values[1] ?? 'страница не загрузилась');
        if (values[0] !== '1') state.chat.agent = false;
      } else if (kind === 'chattitle') state.chat.title = String(values[0] ?? '');
      if (kind !== 'chat') emit();
    } catch (err) {
      notice('error', `Внутренняя ошибка панели: ${describeError(err).msg}`);
    }
  }

  /** Запуск: знакомство с хостом, загрузка настроек, открытие сайта чата. */
  async function init() {
    try {
      const [version, ahk, os, root, runPolicy, dataDir, elevated, networkRoot, fullTrust] = await host.call('hello');
      state.hello = { version, ahk, os, root, runPolicy, dataDir, elevated: elevated === '1', networkRoot: networkRoot === '1', fullTrust: fullTrust === '1' };
      const read = async (key) => (await host.call('store.get', key))[0];
      state.settings = parseSettings(await read('settings'));
      const restoredProfileId = state.settings.profileId; // что было в сохранённых настройках
      if (pendingPatch) {
        // Выбор, сделанный до конца чтения, применяется поверх прочитанного — и
        // сброс «profileId = пусто» ниже его не затирает.
        state.settings = normalizeSettings({ ...state.settings, ...pendingPatch });
        pendingPatch = null;
      }
      try {
        state.profiles = normalizeProfiles(JSON.parse(await read('profiles')));
      } catch {
        state.profiles = defaultProfiles();
      }
      try {
        state.prompts = normalizePrompts(JSON.parse(await read('prompts')));
      } catch {
        state.prompts = [];
      }
      memory.load(await read('memory'));
      blockStart = Math.max(0, Math.round(Number(await read('blockStart')) || 0));
      // При запуске не восстанавливаем выбор ИИ из прошлой сессии — пусть будет пустым,
      // пока пользователь сам не выберет подключение. Выбор, который пользователь уже
      // успел сделать, пока настройки читались, не затирается: в первые мгновения после
      // запуска список подключений уже на экране, и событие смены может прилететь
      // посреди этих чтений.
      if (state.settings.profileId === restoredProfileId) state.settings.profileId = '';
      await host.call('app.popups', state.settings.popups).catch(() => {});
      state.ready = true;
      emit();
      await openChat();
    } catch (err) {
      state.fatal = `Панель не смогла связаться с программой: ${describeError(err).msg}`;
      emit();
    }
  }

  return {
    state,
    init,
    handleEvent,
    answer,
    runEntry,
    rejectEntry,
    stop,
    resume,
    sendPrompt,
    sendCustom,
    startDialogue,
    stopDialogue,
    clearConversation,
    resetConversation,
    sendNow: () => tryDeliver(true),
    resendUnsent,
    appendUnsent,
    dropUnsent,
    dismissNotice,
    updateSettings,
    applyProxy,
    clearEntries,
    clearBrowserData,
    saveProfiles,
    savePrompts,
    resetProfiles: () => saveProfiles(defaultProfiles()),
    navigate,
    openAddress,
    reloadChat: openChat,
    openDevTools: () => host.call('chat.devtools').catch((err) => notice('error', describeError(err).msg)),
    chooseWorkspace,
    revealWorkspace,
    setRunPolicy,
    setFullTrust,
    pickAnchor,
    setAnchor,
    runDiagnostics,
    cancelPicker,
    openView,
    focusChat: () => host.call('chat.focus').catch(() => {}),
  };
}
