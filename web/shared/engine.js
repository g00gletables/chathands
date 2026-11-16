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
import { normalizeProfiles, defaultProfiles } from './profiles.js';
import { buildStartPrompt, buildReminderPrompt, buildPartialPrompt } from './prompt.js';

/** Сколько действует состояние «ждём ответа ИИ» после отправки сообщения. */
export const ARM_TTL = 20 * 60 * 1000;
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
    prompts: [],
    chat: { url: '', title: '', canBack: false, canForward: false, error: '', agent: false },
    entries: [],
    conversation: { active: false, topic: '', turn: 0, transcript: [], error: '' },
    ask: null,
    running: false,
    pending: 0, // сколько результатов ждёт отправки
    unsent: null,
    partial: '',
    notices: [],
    journal: [],
  };
  const memory = createMemory();
  const conversationTabUrls = new Map();
  const ownKeys = new Set();
  const pageKeys = new Map();
  const waiters = new Map();
  let requestSeq = 0;
  let uidSeq = 0;
  let outbox = [];
  let quiet = true;
  let armedAt = 0;
  let autoTurns = 0;
  let delivering = false;
  let pumping = false;
  let abort = null;
  let askResolve = null;
  let memoryDirty = false;
  let fallbackSeq = 0;
  let dialogueRun = 0;
  let responseResolve = null;
  let responseReject = null;
  let responseQuietResolve = null;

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

  const link = createChatLink({ host, agent, sleep });

  function configureAgent() {
    const current = profile();
    if (!current) return;
    host.call('chat.post', JSON.stringify({ t: 'cfg', quietMs: current.quietMs, inputSel: current.inputSel, sendSel: current.sendSel, outputSel: current.outputSel, hideSelectors: current.hideSelectors })).catch(() => {});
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
      case 'sent':
        // Из этого окна ушло сообщение: теперь ждём ответа ИИ.
        armedAt = now();
        state.partial = '';
        if (!delivering) autoTurns = 0;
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
        if (typeof message.field === 'string' && typeof message.selector === 'string') {
          handlePickerResult(message.field, message.selector);
        }
        break;
      case 'busy':
        quiet = false;
        break;
      case 'quiet':
        quiet = true;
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

    const armed = armedAt > 0 && now() - armedAt <= ARM_TTL;
    const fresh = armed && item.after === true;
    const entry = { uid: uid(), key, id: '', status: 'history', reason: '', text, steps: [], chain: null, approved: false, allowAll: false, fresh: false, error: '' };
    try {
      entry.chain = validateChain(parseBlock(text));
      entry.id = entry.chain.id;
      entry.steps = describeSteps(entry.chain);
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

    if (item.own === true || ownKeys.has(looseKey(text))) {
      entry.status = 'own';
      entry.reason = 'Блок из вашего сообщения — сам он не выполняется.';
    } else if (memory.has(key)) {
      entry.status = 'duplicate';
      entry.reason = 'Точно такой блок уже выполнялся.';
      if (fresh) {
        // ИИ ждёт ответа: сообщаем, почему блок не выполнен.
        outbox.push(formatFailure(entry.id, 'duplicate', 'блок с точно таким содержимым уже выполнялся; чтобы выполнить ещё раз, измени id'));
      }
    } else if (!fresh) {
      entry.status = 'history';
      entry.reason = 'Блок был на странице до отправки сообщения из этого окна.';
    } else if (!entry.chain) {
      entry.fresh = true;
      entry.status = 'invalid';
      memory.add(key);
      saveMemorySoon();
      outbox.push(formatFailure(entry.id, 'bad_block', entry.error));
      journal(`блок ${entry.id || '?'}: неверный — ${entry.error}`);
    } else {
      entry.fresh = true;
      memory.add(key);
      saveMemorySoon();
      if (needsBlockApproval(state.settings.mode)) {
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
      // В сетевой папке подтверждается каждая запись/замена/удаление отдельно;
      // подтверждение всего блока не должно превращаться в разрешение на пачку операций.
      const verdict = state.hello.networkRoot && ['write', 'delete'].includes(action.risk)
        ? 'ask'
        : decide(mode, { ...action, origin, elevated: state.hello.elevated, hostAsks: state.hello.runPolicy === 'ask' && !state.hello.fullTrust }, grants);
      if (verdict === 'allow') return;
      const canAll = action.risk !== 'url' && !action.secret && !(state.hello.networkRoot && ['write', 'delete'].includes(action.risk));
      const choice = await new Promise((resolve) => {
        askResolve = resolve;
        state.ask = { uid: uid(), entryUid: entry.uid, action: { risk: action.risk, cmd: action.cmd, paths: [...action.paths], detail: action.detail ?? '', secret: Boolean(action.secret) }, origin, canAll };
        attention();
        emit();
      });
      askResolve = null;
      state.ask = null;
      emit();
      if (choice === 'approve') return;
      if (choice === 'approve-all' && canAll) {
        entry.allowAll = true;
        return;
      }
      if (choice === 'stop') throw new HandsError('stopped', 'остановлено пользователем');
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
      outbox.push(formatResult(result, { maxChars: profile().maxChars }));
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
    entry.approved = true;
    entry.allowAll = false;
    entry.status = 'queued';
    entry.reason = '';
    for (const step of entry.steps) {
      step.state = 'pending';
      step.record = null;
    }
    memory.add(entry.key);
    saveMemorySoon();
    emit();
    pump();
  }

  /** «Отклонить» на блоке, который ждёт решения: ИИ получает отказ. */
  function rejectEntry(entryUid) {
    const entry = state.entries.find((item) => item.uid === entryUid);
    if (!entry || entry.status !== 'waiting') return;
    autoTurns = 0;
    entry.status = 'rejected';
    entry.reason = 'Вы отклонили этот блок.';
    outbox.push(formatFailure(entry.id, 'rejected', 'пользователь отклонил этот блок целиком'));
    journal(`блок ${entry.id || '?'}: отклонён пользователем`);
    emit();
    armFallback();
    tryDeliver();
  }

  /** «Стоп»: прервать всё; в чат ничего не отправляется. */
  async function stop() {
    autoTurns = 0;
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
    if (delivering || pumping || !outbox.length) return;
    if (!force && (!quiet || unresolved())) return;
    const text = outbox.join('\n');
    outbox = [];
    fallbackSeq += 1;
    await sendText(text, { isResult: true });
  }

  async function sendText(text, { isResult = false } = {}) {
    if (delivering) {
      notice('error', 'Предыдущая отправка ещё не закончилась — попробуйте через пару секунд.');
      return false;
    }
    delivering = true;
    emit();
    // Блоки внутри отправляемого текста (например, образец в инструкции) — наши собственные.
    for (const block of scanBlocks(text)) {
      if (block.complete) ownKeys.add(looseKey(block.json));
    }
    let outcome;
    try {
      outcome = await link.deliver(text, { profile: profile() });
    } catch (err) {
      outcome = { ok: false, reason: 'internal', message: describeError(err).msg };
    }
    delivering = false;
    if (outcome.ok && outcome.sent) {
      armedAt = now();
      if (isResult) autoTurns += 1;
      journal(isResult ? 'результат отправлен в чат' : 'сообщение отправлено в чат');
    } else if (outcome.ok) {
      notice('info', 'Текст вставлен в поле чата — отправьте его сами.');
    } else {
      state.unsent = { text, reason: outcome.message ?? 'не удалось доставить текст', inserted: Boolean(outcome.inserted) };
      journal(`не доставлено: ${outcome.message ?? outcome.reason}`);
      attention();
    }
    emit();
    // Пока шла отправка, могли накопиться новые результаты.
    if (outbox.length && outcome.ok) armFallback();
    return Boolean(outcome.ok);
  }

  /** Не отправленный текст: отправить ещё раз. */
  async function resendUnsent() {
    if (!state.unsent) return;
    const { text } = state.unsent;
    state.unsent = null;
    emit();
    await sendText(text, { isResult: true });
  }

  /** Не отправленный текст: дописать к тому, что уже есть в поле ввода. */
  async function appendUnsent() {
    if (!state.unsent) return;
    const outcome = await link.append(state.unsent.text);
    if (outcome.ok) {
      state.unsent = null;
      notice('info', 'Текст дописан в поле чата — отправьте его сами.');
    } else {
      notice('error', outcome.message);
    }
    emit();
  }

  function dropUnsent() {
    state.unsent = null;
    emit();
  }

  function dismissNotice(noticeUid) {
    state.notices = state.notices.filter((item) => item.uid !== noticeUid);
    emit();
  }

  /** Кнопки сообщений для ИИ: start — инструкция, reminder — напоминание, partial — «блок оборван». */
  function sendPrompt(kind) {
    if (!profile()) { notice('warn', 'Сначала выберите подключение к ИИ.'); return Promise.resolve(false); }
    autoTurns = 0;
    const lang = state.settings.lang;
    const text = kind === 'reminder' ? buildReminderPrompt({ lang }) : kind === 'partial' ? buildPartialPrompt({ lang }) : buildStartPrompt({ lang, runPolicy: state.hello.runPolicy });
    if (kind === 'partial') state.partial = '';
    if (kind === 'start' && !state.settings.introDone) updateSettings({ introDone: true });
    return sendText(text);
  }

  /** Заготовка пользователя или любой другой текст. */
  function sendCustom(text) {
    autoTurns = 0;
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
    if (!samePage) {
      state.chat.agent = false;
      state.chat.error = '';
      emit();
      await host.call('chat.open', targetUrl, target.userAgent);
    } else configureAgent();
    // Агент говорит hello рано — сразу после разбора DOM, — но UI чата (поле ввода, кнопка
    // отправки) может ещё рисоваться фреймворком. Ждём не только hello, но и prepare.found:
    // это гарантирует, что поле ввода на странице появилось, до того как звать sendText.
    // Сайты часто делают редирект при загрузке (example.com/ → example.com/chat): каждый
    // редирект вызывает новый hello, который отклоняет ожидающие запросы к агенту. Если
    // checkOutput или prepare упали с no_agent — это редирект, а не ошибка: продолжаем ждать.
    for (let elapsed = 0; elapsed < 120000; elapsed += 250) {
      if (run !== dialogueRun || !state.conversation.active) throw new HandsError('stopped', 'диалог остановлен');
      if (state.chat.agent) {
        try {
          const checked = await agent('checkOutput');
          if (!checked.ok) throw new HandsError('bad_output_selector', `неверный CSS-селектор ответов в профиле «${target.name}»`);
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
      const timeout = setTimeout(() => finish(reject, new HandsError('response_timeout', 'ответ не найден за 15 минут: проверьте CSS-селектор ответов в настройках подключения')), 15 * 60 * 1000);
      responseResolve = (text) => finish(resolve, text);
      responseReject = (error) => finish(reject, error);
      // Тихий таймаут: страница затихла, но ответ не найден — предупреждаем пользователя.
      responseQuietResolve = () => {
        if (settled) return;
        quietTimer = setTimeout(() => {
          if (!settled) notice('warn', 'Страница затихла, но ответ не обнаружен. Проверьте CSS-селектор ответов в настройках подключения — возможно, он не находит элемент.');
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

    const isCouncilFinal = isCouncil && turn === state.conversation.councilDiscussionTurns;
    const useSimplified = previousFromSpeaker > 0
      && !(isCouncil && (state.settings.councilFullContext || isCouncilFinal));

    if (useSimplified && lastReply) {
      // Напоминание про маркеры обязательно: без него модель со второго своего хода
      // перестаёт оборачивать ответ, и парсинг остаётся без опоры.
      return `${lastReply.name}:\n${lastReply.text.slice(0, 100000)}\n\nВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.`;
    }

    const fullTranscript = transcript.slice(-12).map((item) => `${item.name}:\n${item.text}`).join('\n\n');
    if (isCouncil) {
      const finalTurn = turn === state.conversation.councilDiscussionTurns;
      const role = finalTurn
        ? 'Ты — председатель Совета. Сопоставь все позиции и дай итоговый ответ Совета о его склонности по теме. Ясно назови итог, причины и оставшиеся разногласия; не выдумывай голосование или единогласие.'
        : previousFromSpeaker === 0
          ? `Ты — участник ${speaker === 'A' ? '1' : '2'} Совета. Независимо оцени тему и сформулируй свою склонность: скорее поддерживаешь, возражаешь или пока не склоняешься; приведи основные причины и уверенность.`
          : `Ты — участник ${speaker === 'A' ? '1' : '2'} Совета. Продолжи свою позицию, ответь на предыдущие аргументы и уточни причины склонности.`;
      return [
        'Ты участвуешь в разовом запросе Совета двух моделей. Это обычное обсуждение, не команда для компьютера.',
        `Тема запроса Совету: ${state.conversation.topic}`,
        'Роли: Модель 1 начинает; Модель 2 даёт независимую оценку; Модель 1 подводит итог и формулирует склонность Совета.',
        `Сейчас говорит ${speaker === 'A' ? 'Модель 1' : 'Модель 2'} (${target.name}). ${role}`,
        fullTranscript ? `Предыдущие реплики Совета:\n${fullTranscript}` : '',
        'ВАЖНО: первая строка ответа — @@REPLY, последняя — @@END. Между ними — твоя реплика. Ничего вне маркеров.',
        'Не описывай автоматизацию и не выводи блоки команд ChatHands.',
      ].filter(Boolean).join('\n\n');
    }
    const role = speaker === 'A'
      ? 'Ты — Модель 1. Начни содержательный диалог по теме. Модель 2 будет отвечать тебе по очереди.'
      : 'Ты — Модель 2. Отвечай на последнее сообщение Модели 1, развивай диалог и задавай следующий вопрос.';
    return [
      'ChatHands ведёт между тобой и второй моделью последовательный диалог. Это обычное сообщение, не команда для компьютера.',
      `Тема: ${state.conversation.topic}`,
      'Роли: Модель 1 начинает; Модель 2 отвечает; далее они чередуются. Отвечай отведённую роль и обращайся к собеседнику.',
      `Сейчас говорит ${speaker === 'A' ? 'Модель 1' : 'Модель 2'} (${target.name}). ${role}`,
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
    if (!first.outputSel || !second.outputSel) {
      notice('info', 'Селектор ответов не задан — будет использован режим маркеров @@REPLY. Модели получат инструкцию оборачивать ответ в маркеры.');
    }
    const run = ++dialogueRun;
    const councilRepliesA = isCouncil ? state.settings.councilRepliesA : 1;
    const councilRepliesB = isCouncil ? state.settings.councilRepliesB : 1;
    const councilDiscussionTurns = councilRepliesA + councilRepliesB;
    const maxTurns = isCouncil ? councilDiscussionTurns + 1 : state.settings.dialogueMaxTurns;
    state.conversation = { active: true, kind: isCouncil ? 'council' : 'dialogue', topic: text, turn: 0, transcript: [], result: '', error: '', councilRepliesA, councilRepliesB, councilDiscussionTurns, maxTurns };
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
          if (isCouncil) {
            const countA = state.conversation.transcript.filter((item) => item.speaker === 'A').length;
            const countB = state.conversation.transcript.filter((item) => item.speaker === 'B').length;
            if (turn === councilDiscussionTurns) speaker = 'A';
            else if ((speaker === 'A' && countA >= councilRepliesA) || (speaker === 'B' && countB >= councilRepliesB)) speaker = speaker === 'A' ? 'B' : 'A';
          }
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

  async function updateSettings(patch) {
    const before = state.settings;
    state.settings = normalizeSettings({ ...before, ...patch });
    emit();
    await save('settings', JSON.stringify(state.settings));
    if (state.settings.panelWidth !== before.panelWidth) host.call('app.layout', String(state.settings.panelWidth)).catch(() => {});
    if (state.settings.popups !== before.popups) host.call('app.popups', state.settings.popups).catch(() => {});
    if (state.settings.profileId !== before.profileId) {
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
    if (!before || before.id !== after.id || before.url !== after.url || before.userAgent !== after.userAgent) {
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
      await host.call('chat.open', current.url, current.userAgent);
    } catch (err) {
      state.chat.error = describeError(err).msg;
      emit();
    }
  }

  function navigate(action) {
    host.call('chat.nav', action).catch((err) => notice('error', describeError(err).msg));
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
    const turns = conv.transcript.map((item) => {
      const isFinal = isCouncil && item.turn === conv.councilDiscussionTurns + 1;
      const bg = isFinal ? '#eef3ff' : item.speaker === 'A' ? '#e8f0fe' : '#fdeaea';
      const border = isFinal ? '#526f98' : item.speaker === 'A' ? '#7a9ec4' : '#c47a7a';
      return `<div style="background:${bg};border-left:3px solid ${border};border-radius:6px;padding:6px 10px;margin-bottom:4px"><div style="font-size:12px;font-weight:700;color:#667">${esc(item.name)}${isFinal ? ' · председатель' : ''}</div><pre style="margin:2px 0 0;font:14px/1.5 inherit;white-space:pre-wrap;overflow-wrap:anywhere">${esc(item.text)}</pre></div>`;
    }).join('\n');
    const resultBlock = conv.result ? `<div style="background:#eef3ff;border:2px solid #526f98;border-radius:8px;padding:10px;margin:8px 0"><div style="font-weight:700;color:#526f98">Итог Совета</div><pre style="font:14px/1.5 inherit;white-space:pre-wrap">${esc(conv.result)}</pre></div>` : '';
    const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(isCouncil ? 'Совет' : 'Диалог')} — ChatHands</title><style>body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;color:#1a1a2e;background:#f0f2f5;padding:16px;max-width:800px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}.topic{color:#667;margin-bottom:12px}</style></head><body><h1>${esc(isCouncil ? 'Запрос Совету' : 'Общение двух моделей')}</h1><div class="topic">${esc(conv.topic)}</div>${resultBlock}${turns}${conv.error ? `<div style="color:#a61b1b;margin-top:8px">${esc(conv.error)}</div>` : ''}</body></html>`;
    host.call('app.view', html).catch((err) => notice('error', describeError(err).msg));
  }

  let pickerField = '';
  function pickAnchor() {
    if (!state.chat.agent) { notice('warn', 'Сначала откройте страницу чата выбранной модели.'); return; }
    if (state.conversation.active) { notice('warn', 'Остановите диалог перед выбором кнопки-якоря.'); return; }
    if (pickerField) { notice('warn', 'Уже идёт выбор. Нажмите Esc на странице чата для отмены.'); return; }
    pickerField = 'sendSel';
    agent('pickStart', { field: 'sendSel' }).catch(() => {
      pickerField = '';
      notice('error', 'Не удалось запустить выбор — страница чата не ответила.');
      emit();
    });
    notice('info', 'Кликните кнопку отправки на странице чата. Она станет якорем — индикатором завершения ответа. Esc — отмена.');
    emit();
  }

  function handlePickerResult(field, selector) {
    pickerField = '';
    if (!selector) {
      notice('info', 'Выбор отменён.');
      emit();
      return;
    }
    const current = profile();
    if (!current) {
      notice('warn', 'Не удалось сохранить: профиль не выбран. Выберите ИИ в выпадающем списке сверху.');
      journal(`picker-result: профиль не выбран, селектор ${selector} не сохранён`);
      emit();
      return;
    }
    journal(`picker-result: field=${field} selector=${selector} profile=${current.id}`);
    const list = state.profiles.map((p) => p.id === current.id ? { ...p, [field]: selector } : p);
    saveProfiles(list).then(() => {
      notice('info', `Кнопка-якорь выбрана: ${selector}`);
      emit();
    }).catch((err) => {
      // saveProfiles может выбросить из-за openChat — но селектор уже сохранён в state.profiles.
      journal(`picker-result: сохранён, но openChat ошибся: ${describeError(err).msg}`);
      notice('info', `Кнопка-якорь выбрана: ${selector}`);
      emit();
    });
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
      // При запуске не восстанавливаем выбор ИИ из прошлой сессии — пусть будет пустым,
      // пока пользователь сам не выберет подключение.
      state.settings.profileId = '';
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
    sendPrompt,
    sendCustom,
    startDialogue,
    stopDialogue,
    clearConversation,
    sendNow: () => tryDeliver(true),
    resendUnsent,
    appendUnsent,
    dropUnsent,
    dismissNotice,
    updateSettings,
    clearEntries,
    clearBrowserData,
    saveProfiles,
    savePrompts,
    resetProfiles: () => saveProfiles(defaultProfiles()),
    navigate,
    reloadChat: openChat,
    openDevTools: () => host.call('chat.devtools').catch((err) => notice('error', describeError(err).msg)),
    chooseWorkspace,
    revealWorkspace,
    setRunPolicy,
    setFullTrust,
    pickAnchor,
    openView,
    focusChat: () => host.call('chat.focus').catch(() => {}),
  };
}
