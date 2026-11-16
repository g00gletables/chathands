// Панель ChatHands: показывает состояние движка (web/shared/engine.js) и передаёт ему
// действия пользователя. Решений здесь нет — только разметка и кнопки.
import { h, replace } from './dom.js';
import { STATUS, STEP_MARK, RUN_POLICY, POPUPS, describeAction } from './labels.js';
import { PRESETS } from '../shared/policy.js';
import { COMMANDS } from '../shared/commands.js';

const clipMiddle = (text, head = 4000, tail = 2000) => (text.length <= head + tail ? text : `${text.slice(0, head)}\n… [пропущено знаков: ${text.length - head - tail}] …\n${text.slice(-tail)}`);

/** Аргументы шага для раздела «подробности». То, что исполняется и запускается, показывается целиком. */
function argRows(step) {
  const spec = COMMANDS[step.name];
  return step.args.map((value, index) => {
    const info = spec.args[index];
    const isRef = value !== null && typeof value === 'object' && typeof value.var === 'string';
    let text = isRef ? (value.var === 'reply' ? '← результат предыдущего шага' : `← переменная «${value.var}»`) : typeof value === 'string' ? value : JSON.stringify(value);
    if (!isRef && info.type !== 'code' && !info.literal) text = clipMiddle(text);
    return h('div', { class: 'arg' }, h('span', { class: 'arg-name', text: info.name }), h('pre', { class: 'arg-value', text }));
  });
}

export function startApp({ engine, root }) {
  const state = engine.state;
  const ui = { settings: false, openEntries: new Set(), editing: null, promptIndex: 0, copied: '', dialogueTopic: '', chatFontSize: 14 };
  const signatures = new Map();
  let scheduled = false;

  const button = (label, act, onClick, extra = {}) => h('button', { type: 'button', text: label, dataset: { act }, onclick: onClick, class: extra.class ?? 'secondary', ...extra });
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'hint', text: hint }) : null);
  const select = (options, current, onChange, extra = {}) => h('select', { onchange: (event) => onChange(event.target.value), ...extra }, options.map(([value, label]) => h('option', { value, text: label, selected: value === current })));

  // Раздел перерисовывается, только если изменилось то, что он показывает.
  function section(el, signature, build) {
    const key = JSON.stringify(signature);
    if (signatures.get(el) === key) return;
    signatures.set(el, key);
    replace(el, build());
  }

  const els = {
    top: h('header', { class: 'top' }),
    workspace: h('section', { class: 'card workspace' }),
    mode: h('section', { class: 'card mode' }),
    tools: h('section', { class: 'card tools' }),
    dialogue: h('section', { class: 'card dialogue', hidden: true }),
    alerts: h('section', { class: 'alerts' }),
    blocks: h('section', { class: 'blocks' }),
    journal: h('section', { class: 'journal' }),
    settings: h('section', { class: 'card settings', hidden: true }),
  };
  const toastStack = h('div', { class: 'toast-stack' });
  document.body.append(toastStack);
  const scheduledToasts = new Set();
  replace(root, Object.values(els));

  function copyText(text, mark) {
    const area = h('textarea', { class: 'copy-buffer', value: text });
    document.body.append(area);
    area.select();
    let done = false;
    try {
      done = document.execCommand('copy');
    } catch {
      done = false;
    }
    area.remove();
    ui.copied = done ? mark : '';
    render();
  }

  // ───────────── разделы ─────────────

  function paintTop() {
    const chat = state.chat;
    section(els.top, [state.profiles.map((p) => [p.id, p.name]), state.settings.profileId, chat, state.ready, ui.settings, state.conversation.active], () => [
      h('div', { class: 'row' },
        select([['', '— выберите —'], ...state.profiles.map((p) => [p.id, p.name])], state.settings.profileId, (id) => engine.updateSettings({ profileId: id }), { class: 'grow', title: 'Подключение', disabled: state.conversation.active, dataset: { act: 'profile' } }),
        button('◀', 'back', () => engine.navigate('back'), { title: 'Назад', disabled: state.conversation.active || !chat.canBack }),
        button('▶', 'forward', () => engine.navigate('forward'), { title: 'Вперёд', disabled: state.conversation.active || !chat.canForward }),
        button('⟳', 'reload', () => engine.navigate('reload'), { title: 'Обновить страницу чата', disabled: state.conversation.active }),
        button('⚙', 'settings', () => {
          ui.settings = !ui.settings;
          ui.editing = null;
          paintSettings(true);
          render();
        }, { title: 'Настройки', class: ui.settings ? 'pressed' : '' })),

      h('div', { class: 'url', title: chat.url, text: chat.title || chat.url || 'страница чата не открыта' }),
      chat.error ? h('div', { class: 'notice error' }, `Страница чата не загрузилась: ${chat.error}. `, button('Открыть заново', 'reopen', () => engine.reloadChat())) : null,
      !chat.error && state.ready && !chat.agent ? h('div', { class: 'hint', text: 'Страница чата загружается…' }) : null,
    ]);
  }

  function paintWorkspace() {
    section(els.workspace, [state.hello.root], () => [
      h('div', { class: 'card-title', text: 'Рабочая папка' }),
      h('div', { class: state.hello.root ? 'path' : 'path empty', title: state.hello.root, text: state.hello.root || 'не выбрана — команды ИИ выполняться не будут' }),
      h('div', { class: 'row' },
        button(state.hello.root ? 'Сменить…' : 'Выбрать…', 'choose-root', () => engine.chooseWorkspace(), { class: state.hello.root ? '' : 'primary' }),
        state.hello.root ? button('Открыть папку', 'reveal-root', () => engine.revealWorkspace()) : null),
    ]);
  }

  function paintMode() {
    const mode = state.hello.networkRoot ? 'semi' : state.settings.mode;
    const policy = state.hello.runPolicy;
    const fullTrust = state.hello.fullTrust;
    section(els.mode, [mode, policy, fullTrust, state.hello.elevated, state.hello.networkRoot], () => [
      h('div', { class: 'card-title', text: 'Режим подтверждения команд' }),
      h('div', { class: 'row modes' }, Object.entries(PRESETS).map(([id, preset]) => button(preset.title, `mode-${id}`, () => { if (!state.hello.networkRoot) engine.updateSettings({ mode: id }); }, { class: id === mode ? 'pressed' : '', disabled: state.hello.networkRoot && id === 'auto', 'aria-pressed': String(id === mode) }))),
      h('div', { class: 'hint', text: state.hello.networkRoot ? 'Сетевая папка: действует режим «Полуавто» — чтение без подтверждения, каждое изменение и удаление только после отдельного подтверждения.' : PRESETS[mode].hint }),
      h('div', { class: 'row run-policy' },
        h('span', { text: 'Запуск программ:' }),
        // Если в окне Windows ответили «Нет», правило не меняется — список возвращается к прежнему значению.
        select(Object.entries(RUN_POLICY).map(([id, item]) => [id, item.title]), policy, (value) => engine.setRunPolicy(value).then(() => {
          signatures.delete(els.mode);
          render();
        }), { dataset: { act: 'run-policy' } })),
      h('div', { class: 'hint', text: state.hello.elevated ? 'ChatHands запущен с правами администратора: команды run выполняются только с включённым «Полным доверием» (галочка в настройках) — и тогда идут с правами администратора. Панель спрашивает за каждый запуск.' : RUN_POLICY[policy]?.hint ?? '' }),
      fullTrust ? h('div', { class: 'hint', text: state.hello.elevated ? '«Полное доверие» включено (галочка в настройках): окно Windows перед запуском команды показываться не будет, панель спрашивает за каждый запуск — вы видите, что именно ИИ выполняет. Команды идут с правами администратора и рабочей папкой не ограничены.' : '«Полное доверие» включено (галочка в настройках): в режиме «Авто в папке» команды run выполняются без подтверждения — ни в панели, ни окном Windows. Программа работает с вашими правами и рабочей папкой не ограничена.' }) : null,
    ]);
  }

  function paintTools() {
    els.tools.hidden = state.settings.interactionMode !== 'tasks';
    section(els.tools, [state.settings.interactionMode, state.settings.introDone, state.prompts.map((p) => p.title), ui.promptIndex], () => [
      h('div', { class: 'row wrap' },
        button('Объяснить ИИ, как работать', 'prompt-start', () => engine.sendPrompt('start'), { class: state.settings.introDone ? '' : 'primary', title: 'Отправить в чат инструкцию: формат команд и их список' }),
        button('Напомнить формат', 'prompt-reminder', () => engine.sendPrompt('reminder'), { class: 'secondary', title: 'Короткое напоминание, если ИИ сбился' })),
      state.prompts.length ? h('div', { class: 'row' },
        select(state.prompts.map((p, index) => [String(index), p.title]), String(ui.promptIndex), (value) => {
          ui.promptIndex = Number(value);
        }, { class: 'grow', title: 'Ваши заготовки' }),
        button('Отправить', 'prompt-custom', () => engine.sendCustom(state.prompts[ui.promptIndex]?.text ?? ''), { class: 'primary' })) : null,
    ]);
  }

  function paintDialogue() {
    const conversation = state.conversation;
    const councilMode = state.settings.dialogueIsCouncil;
    els.dialogue.hidden = state.settings.interactionMode === 'tasks';
    // Сохраняем прокрутку и растянутую пользователем высоту ленты чата перед
    // перестройкой DOM: лента пересоздаётся с каждым новым сообщением, а браузер
    // держит обе вещи в состоянии конкретного элемента.
    const feed = els.dialogue.querySelector('.dialogue-feed');
    const savedScroll = feed ? feed.scrollTop : 0;
    const savedHeight = feed ? feed.style.height : '';
    const wasAtBottom = feed ? feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 20 : false;
    els.dialogue.style.setProperty('--chat-font-size', ui.chatFontSize + 'px');
    section(els.dialogue, [state.settings.interactionMode, state.settings.dialogueIsCouncil, state.settings.dialogueProfileA, state.settings.dialogueProfileB, state.settings.dialoguePauseSeconds, state.settings.dialogueMaxTurns, state.settings.councilRepliesA, state.settings.councilRepliesB, state.settings.councilFullContext, conversation.active, conversation.kind, conversation.turn, conversation.transcript.length, conversation.result, conversation.error, state.profiles.map((p) => [p.id, p.name, p.sendSel])], () => [
      h('div', { class: 'card-title', text: 'Общение двух моделей' }),
      h('div', { class: 'row wrap' },
        field(councilMode ? 'Участник 1 — формирует итог' : 'Модель 1 — начинает', select(state.profiles.map((p) => [p.id, p.name]), state.settings.dialogueProfileA, (value) => { engine.updateSettings({ dialogueProfileA: value }).then(() => { signatures.delete(els.dialogue); render(); }); }, { disabled: conversation.active, class: 'grow', dataset: { act: 'dialogue-model-a' } })),
        field(councilMode ? 'Участник 2 — независимая оценка' : 'Модель 2 — отвечает', select(state.profiles.map((p) => [p.id, p.name]), state.settings.dialogueProfileB, (value) => { engine.updateSettings({ dialogueProfileB: value }).then(() => { signatures.delete(els.dialogue); render(); }); }, { disabled: conversation.active, class: 'grow', dataset: { act: 'dialogue-model-b' } }))),
      (() => {
        const pa = state.profiles.find((p) => p.id === state.settings.dialogueProfileA);
        const pb = state.profiles.find((p) => p.id === state.settings.dialogueProfileB);
        const anchorBtn = (profile) => {
          if (!profile) return null;
          const has = Boolean(profile.sendSel);
          return button(has ? '✓ Якорь' : 'Якорь', `pick-${profile.id}`, () => { engine.updateSettings({ profileId: profile.id }).then(() => engine.pickAnchor()); }, { class: has ? 'success' : 'warning', disabled: conversation.active, title: has ? profile.sendSel : 'Нажмите и кликните кнопку отправки на странице чата — она станет якорем для определения завершения ответа', style: 'font-size:11px;padding:3px 8px' });
        };
        return h('div', { class: 'row wrap' },
          h('div', { style: 'flex:1 1 0;min-width:120px', class: 'row', style: 'gap:4px;align-items:center' }, h('span', { class: 'hint', text: pa?.name ?? '' }), anchorBtn(pa)),
          h('div', { style: 'flex:1 1 0;min-width:120px', class: 'row', style: 'gap:4px;align-items:center' }, h('span', { class: 'hint', text: pb?.name ?? '' }), anchorBtn(pb)));
      })(),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: councilMode, disabled: conversation.active, onchange: (event) => engine.updateSettings({ dialogueIsCouncil: event.target.checked }) }), h('span', { text: 'Совет (оценка двумя моделями с итоговой склонностью)' })),
      councilMode ? h('div', { class: 'row wrap' },
        h('label', { class: 'field pause-field' }, h('span', { class: 'field-label', text: 'Ответов участника 1 до общего итога' }),
          h('input', { type: 'number', min: '1', max: '10', step: '1', value: String(state.settings.councilRepliesA), disabled: conversation.active, dataset: { act: 'council-replies-a' }, onchange: (event) => engine.updateSettings({ councilRepliesA: Number(event.target.value) }) })),
        h('label', { class: 'field pause-field' }, h('span', { class: 'field-label', text: 'Ответов участника 2 до общего итога' }),
          h('input', { type: 'number', min: '1', max: '10', step: '1', value: String(state.settings.councilRepliesB), disabled: conversation.active, dataset: { act: 'council-replies-b' }, onchange: (event) => engine.updateSettings({ councilRepliesB: Number(event.target.value) }) }))) : h('label', { class: 'field pause-field' }, h('span', { class: 'field-label', text: 'Лимит ответов' }),
          h('input', { type: 'number', min: '1', max: '200', step: '1', value: String(state.settings.dialogueMaxTurns), disabled: conversation.active, dataset: { act: 'dialogue-max-turns' }, onchange: (event) => engine.updateSettings({ dialogueMaxTurns: Number(event.target.value) }) })),
      councilMode ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.settings.councilFullContext, disabled: conversation.active, onchange: (event) => engine.updateSettings({ councilFullContext: event.target.checked }) }), h('span', { text: 'Передавать полный контекст (тема + все реплики) каждый ход', title: 'Когда выключено: после первого обмена отправляется только последняя реплика с подписью автора — экономит контекст. Финальный ход председателя всегда использует полный контекст.' })) : null,
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: councilMode ? 'Тема конкретного запроса Совету' : 'Тема для общего диалога' }),
        h('textarea', { rows: 3, value: ui.dialogueTopic, disabled: conversation.active, placeholder: councilMode ? 'Введите вопрос или тему, по которой Совет определит свою склонность…' : 'Введите тему, с которой начнёт Модель 1…', dataset: { act: 'dialogue-topic' }, oninput: (event) => { ui.dialogueTopic = event.target.value; } })),
      h('div', { class: 'row wrap', style: 'align-items:center;gap:6px' },
        h('div', { class: 'row', style: 'gap:4px' },
          h('span', { class: 'hint', text: 'Пауза, с' }),
          h('input', { type: 'number', min: '1', max: '300', step: '1', value: String(state.settings.dialoguePauseSeconds), disabled: conversation.active, dataset: { act: 'dialogue-pause' }, onchange: (event) => engine.updateSettings({ dialoguePauseSeconds: Number(event.target.value) }), style: 'width:60px' })),
        conversation.active
          ? button('■ Стоп', 'dialogue-stop', () => engine.stopDialogue(), { class: 'danger' })
          : button(councilMode ? 'Запросить Совет' : 'Начать диалог', 'dialogue-start', () => {
              const topic = ui.dialogueTopic;
              if (topic.trim()) ui.dialogueTopic = '';
              engine.startDialogue(topic);
            }, { class: 'primary' }),
        conversation.transcript.length ? button('Просмотр', 'conversation-view', () => engine.openView(), { class: 'ghost' }) : null,
        conversation.transcript.length ? button('Очистить', 'conversation-clear', () => { if (confirm('Очистить историю диалога?')) engine.clearConversation(); }, { class: 'ghost' }) : null,
        conversation.transcript.length ? h('div', { class: 'chat-font-controls' },
          button('−', 'font-dec', () => { ui.chatFontSize = Math.max(10, ui.chatFontSize - 1); els.dialogue.style.setProperty('--chat-font-size', ui.chatFontSize + 'px'); const lbl = els.dialogue.querySelector('.chat-font-label'); if (lbl) lbl.textContent = String(ui.chatFontSize); }, { class: 'ghost', title: 'Меньше' }),
          h('span', { class: 'chat-font-label', text: `${ui.chatFontSize}` }),
          button('+', 'font-inc', () => { ui.chatFontSize = Math.min(24, ui.chatFontSize + 1); els.dialogue.style.setProperty('--chat-font-size', ui.chatFontSize + 'px'); const lbl = els.dialogue.querySelector('.chat-font-label'); if (lbl) lbl.textContent = String(ui.chatFontSize); }, { class: 'ghost', title: 'Больше' })) : null),
      conversation.active ? h('div', { class: 'hint', text: councilMode ? `Совет рассматривает запрос — этап ${conversation.turn + 1} из ${conversation.councilDiscussionTurns + 1}.` : `Идёт обмен репликами — следующая: Модель ${conversation.turn % 2 === 0 ? '1' : '2'}.${conversation.turn < conversation.maxTurns ? ` (лимит: ${conversation.maxTurns})` : ''}` }) : null,
      conversation.error ? h('div', { class: 'step-error', text: conversation.error }) : null,
      conversation.result ? h('div', { class: 'chat-msg final' }, h('div', { class: 'chat-author' }, h('b', { text: 'Итог Совета' })), h('div', { class: 'chat-text', text: conversation.result })) : null,
      conversation.transcript.length ? h('div', { class: 'dialogue-feed' }, conversation.transcript.slice(-30).map((item) => {
        const isFinal = councilMode && item.turn === conversation.councilDiscussionTurns + 1;
        const cls = isFinal ? 'chat-msg final' : item.speaker === 'A' ? 'chat-msg speaker-a' : 'chat-msg speaker-b';
        return h('div', { class: cls },
          h('div', { class: 'chat-author' }, h('b', { text: item.name }), isFinal ? h('span', { class: 'chat-badge', text: 'председатель' }) : null),
          h('div', { class: 'chat-text', text: item.text }));
      }))
        : h('div', { class: 'empty', text: councilMode ? 'Совет сформирует здесь свою позицию и итоговую склонность.' : 'Реплики моделей появятся здесь.' }),
      h('div', { class: 'hint', text: councilMode
        ? state.settings.councilFullContext
          ? 'Совет выполняет указанное число ответов каждого участника, затем модель 1 формулирует итоговую склонность. Каждый ход передаётся полный контекст: тема, роли и все предыдущие реплики.'
          : 'Совет выполняет указанное число ответов каждого участника, затем модель 1 формулирует итоговую склонность. После первого обмена отправляется только последняя реплика с подписью автора — экономит контекст. Финальный ход председателя всегда использует полный контекст.'
        : 'Для каждого подключения укажите CSS-селектор ответа в настройках профиля. Первый ход: полный промпт с темой и ролями. Последующие ходы: только последняя реплика с подписью автора — модели воспринимают это как обычный чат. Модель 1 начинает, затем ответы чередуются.' }),
    ]);
    // Восстанавливаем прокрутку и растянутую высоту: если был внизу — остаёмся внизу,
    // иначе — на том же месте; высота — та, которую задал пользователь перетаскиванием.
    const newFeed = els.dialogue.querySelector('.dialogue-feed');
    if (newFeed) {
      if (savedHeight) newFeed.style.height = savedHeight;
      if (wasAtBottom) newFeed.scrollTop = newFeed.scrollHeight;
      else newFeed.scrollTop = savedScroll;
    }
  }

  function askCard() {
    const ask = state.ask;
    const entry = state.entries.find((item) => item.uid === ask.entryUid);
    const info = describeAction(ask, { runPolicy: state.hello.runPolicy, fullTrust: state.hello.fullTrust, elevated: state.hello.elevated });
    return h('div', { class: 'ask', dataset: { risk: ask.action.risk } },
      h('div', { class: 'ask-head', text: `Блок ${entry?.id || 'без номера'} просит разрешения` }),
      h('div', { class: 'ask-title', text: info.title }),
      h('pre', { class: 'ask-subject', text: info.subject }),
      info.notes.map((note) => h('div', { class: 'ask-note', text: note })),
      h('div', { class: 'row wrap' },
        button('Разрешить', 'approve', () => engine.answer(ask.uid, 'approve'), { class: 'success' }),
        ask.canAll ? button('Разрешить всё в этом блоке', 'approve-all', () => engine.answer(ask.uid, 'approve-all'), { class: 'success' }) : null,
        button('Отказать', 'reject', () => engine.answer(ask.uid, 'reject'), { class: 'danger-soft' })));
  }

  function paintAlerts() {
    const busy = state.running || state.entries.some((entry) => entry.status === 'queued');
    // Toast-баннеры: всплывают вверху, новые ПОД старыми.
    // Timing: info — 2с, warn — 4с, error — 5с.
    for (const item of state.notices) {
      if (!scheduledToasts.has(item.uid)) {
        scheduledToasts.add(item.uid);
        const ms = item.kind === 'error' ? 5000 : item.kind === 'warn' ? 4000 : 2000;
        setTimeout(() => { scheduledToasts.delete(item.uid); engine.dismissNotice(item.uid); }, ms);
      }
    }
    replace(toastStack, state.notices.map((item) =>
      h('div', { class: `toast ${item.kind}` },
        h('span', { class: 'toast-text', text: item.text }),
        h('button', { class: 'toast-close', text: '×', onclick: () => { scheduledToasts.delete(item.uid); engine.dismissNotice(item.uid); } }))));
    section(els.alerts, [state.fatal, state.ask, state.unsent, state.partial, state.pending, busy, ui.copied], () => [
      state.fatal ? h('div', { class: 'notice error', text: state.fatal }) : null,
      busy ? h('div', { class: 'row' }, button('■ Стоп', 'stop', () => engine.stop(), { class: 'danger grow', title: 'Прервать выполнение. В чат ничего не отправится.' })) : null,
      state.ask ? askCard() : null,
      state.unsent ? h('div', { class: 'notice warn unsent' },
        h('div', { text: `Не отправлено в чат: ${state.unsent.reason}.` }),
        h('pre', { class: 'preview', text: clipMiddle(state.unsent.text, 300, 100) }),
        h('div', { class: 'row wrap' },
          button('Отправить ещё раз', 'unsent-send', () => engine.resendUnsent(), { class: 'primary' }),
          button('Дописать в поле', 'unsent-append', () => engine.appendUnsent()),
          button(ui.copied === 'unsent' ? 'Скопировано' : 'Скопировать', 'unsent-copy', () => copyText(state.unsent.text, 'unsent')),
          button('Убрать', 'unsent-drop', () => engine.dropUnsent(), { class: 'danger-soft' }))) : null,
      state.partial ? h('div', { class: 'notice warn partial' },
        h('div', { text: 'ИИ начал блок команд и не закончил его:' }),
        h('pre', { class: 'preview', text: `@@PC ${state.partial}…` }),
        button('Сообщить ИИ', 'prompt-partial', () => engine.sendPrompt('partial'), { class: 'primary' })) : null,
      state.pending && !busy && !state.ask ? h('div', { class: 'notice info pending' },
        h('span', { text: `Готовых результатов: ${state.pending}. Они уйдут в чат, когда ИИ закончит ответ и будут решены все его блоки.` }),
        button('Отправить сейчас', 'send-now', () => engine.sendNow(), { class: 'primary' })) : null,
    ]);
  }

  function entryCard(entry) {
    const open = ui.openEntries.has(entry.uid);
    const toggle = (event) => {
      const scrollTop = document.scrollingElement?.scrollTop ?? window.scrollY;
      if (open) ui.openEntries.delete(entry.uid);
      else ui.openEntries.add(entry.uid);
      render();
      requestAnimationFrame(() => {
        if (document.scrollingElement) document.scrollingElement.scrollTop = scrollTop;
        else window.scrollTo(0, scrollTop);
        event.currentTarget?.blur();
      });
    };
    const canRun = Boolean(entry.chain) && ['waiting', 'own', 'history', 'duplicate', 'stopped', 'rejected'].includes(entry.status);
    return h('article', { class: `entry st-${entry.status}`, dataset: { status: entry.status, id: entry.id } },
      h('div', { class: 'entry-head' },
        h('b', { text: `Блок ${entry.id || 'без номера'}` }),
        h('span', { class: 'badge', text: STATUS[entry.status] ?? entry.status }),
        button(open ? 'скрыть' : 'подробности', 'details', toggle, { class: 'ghost' })),
      entry.reason ? h('div', { class: 'reason', text: entry.reason }) : null,
      entry.error ? h('div', { class: 'step-error', text: entry.error }) : null,
      h('ol', { class: 'steps' }, entry.steps.map((step) => h('li', { class: `step s-${step.state}` },
        h('span', { class: 'mark', text: STEP_MARK[step.state] ?? '·' }),
        h('span', { class: 'summary', text: step.summary }),
        step.record && step.record.ok === false ? h('div', { class: 'step-error', text: `${step.record.error}: ${step.record.msg}` }) : null,
        open ? argRows(step) : null,
        open && step.record && typeof step.record.out === 'string' && step.record.out ? h('pre', { class: 'out', text: clipMiddle(step.record.out, 1500, 500) }) : null))),
      open && !entry.chain ? h('pre', { class: 'out', text: clipMiddle(entry.text, 1500, 500) }) : null,
      canRun ? h('div', { class: 'row wrap' },
        button(entry.status === 'waiting' ? 'Выполнить' : 'Выполнить вручную', 'run', () => engine.runEntry(entry.uid), { class: entry.status === 'waiting' ? 'primary' : '' }),
        entry.status === 'waiting' ? button('Отклонить', 'decline', () => engine.rejectEntry(entry.uid), { class: 'danger-soft' }) : null) : null);
  }

  function paintBlocks() {
    els.blocks.hidden = state.settings.interactionMode !== 'tasks';
    const shown = state.entries.slice(-40).reverse();
    section(els.blocks, [Boolean(state.hello.root), shown.length, shown.map((entry) => [entry.uid, entry.status, entry.reason, entry.error, entry.steps.map((step) => [step.state, step.record?.error]), ui.openEntries.has(entry.uid)])], () => [
      shown.length ? h('div', { class: 'row' }, button('Очистить карточки', 'clear-cards-top', () => { if (confirm('Удалить все карточки команд из панели? Выполнение уже запущенных команд не отменяется.')) engine.clearEntries(); }, { class: 'ghost' })) : null,
      shown.length ? shown.map(entryCard) : h('div', { class: 'empty', text: state.hello.root
        ? 'Блоков команд пока нет. Нажмите «Объяснить ИИ, как работать» и дайте ему задачу.'
        : 'Выберите рабочую папку, затем нажмите «Объяснить ИИ, как работать».' }),
    ]);
  }

  function paintJournal() {
    section(els.journal, [state.journal.length, state.journal.at(-1)], () => [
      h('details', {}, h('summary', { text: `Журнал (${state.journal.length})` }), h('pre', { class: 'log', text: state.journal.slice(-100).join('\n') || 'пока пусто' })),
    ]);
  }

  // Настройки перерисовываются только по явному поводу: иначе при каждом изменении состояния
  // пропадал бы текст, который пользователь печатает в полях.
  function paintSettings(force = false) {
    els.settings.hidden = !ui.settings;
    if (!ui.settings || !force) return;
    const s = state.settings;
    const repaint = () => {
      const pageScroll = document.scrollingElement?.scrollTop ?? window.scrollY;
      const settingsScroll = els.settings.scrollTop;
      paintSettings(true);
      requestAnimationFrame(() => {
        if (document.scrollingElement) document.scrollingElement.scrollTop = pageScroll;
        els.settings.scrollTop = settingsScroll;
        window.scrollTo(0, pageScroll);
      });
    };
    const number = (value, onChange, extra = {}) => h('input', { type: 'number', value: String(value), onchange: (event) => onChange(Number(event.target.value)).then(repaint), ...extra });
    const profileRow = (profile) => h('div', { class: 'row profile-row' },
      h('span', { class: 'grow', title: profile.url, text: profile.name }),
      button('Изменить', 'profile-edit', () => {
        ui.editing = { ...profile, isNew: false };
        repaint();
      }, { class: 'ghost' }),
      state.profiles.length > 1 ? button('Удалить', 'profile-delete', () => engine.saveProfiles(state.profiles.filter((item) => item.id !== profile.id)).then(repaint), { class: 'danger-soft' }) : null);
    // Сортировка списка подключений: по дате добавления (порядок создания) или по имени.
    const sortedProfiles = (sort) => [...state.profiles].sort((a, b) => (sort === 'name'
      ? a.name.localeCompare(b.name, 'ru')
      : (a.added || 0) - (b.added || 0)));

    const editor = () => {
      const draft = ui.editing;
      const input = (key, extra = {}) => h('input', { type: 'text', value: String(draft[key] ?? ''), name: key, oninput: (event) => {
        draft[key] = event.target.value;
      }, ...extra });
      const pick = (key, options) => select(options, draft[key], (value) => {
        draft[key] = value;
      }, { name: key });
      return h('div', { class: 'editor' },
        field('Название', input('name')),
        field('Адрес сайта чата', input('url', { placeholder: 'https://…' })),
        h('details', {}, h('summary', { text: 'Дополнительно' }),
          field('Селектор поля ввода', input('inputSel'), 'Пусто — поле ищется автоматически.'),
          field('Селектор кнопки отправки', input('sendSel'), 'Пусто — кнопка ищется автоматически.'),
          field('CSS-селектор ответов ИИ', input('outputSel'), 'Для режимов «Общение» и «Совет»: укажите элементы с текстом ответа.'),
          field('Скрывать элементы (CSS-селекторы)', input('hideSelectors'), 'Можно указать несколько селекторов через запятую, в одну строку. Применяется только к этому подключению.'),
          h('details', { class: 'selector-hints' }, h('summary', { text: 'Подсказки по CSS-селекторам' }),
            h('pre', { class: 'selector-help', text: [
              'По атрибуту (если нет хорошего класса или id):',
              '  [aria-label="Отправить"]      — точное совпадение',
              '  [aria-label*="Отправ"]        — содержит фрагмент (звёздочка)',
              '  [placeholder*="Спросите"]     — поле ввода с подсказкой',
              '  [data-testid*="send"]         — по тестовому идентификатору',
              '  button[type="submit"]         — кнопка с type="submit"',
              '',
              'По положению среди соседей:',
              '  .messages > div:nth-child(3)  — третий div внутри .messages',
              '  form > button:first-child     — первая кнопка внутри form',
              '  form > button:last-child      — последняя кнопка внутри form',
              '',
              'Родитель известного селектора (через :has):',
              '  div:has(> textarea)           — div, у которого прямой ребёнок textarea',
              '  form:has([contenteditable])   — form, содержащая contenteditable',
              '',
              'Потомок известного селектора:',
              '  .chat-container textarea      — любой textarea внутри .chat-container',
              '  .messages > div:last-child    — последний div внутри .messages',
              '',
              'Несколько вариантов через запятую (или):',
              '  textarea, [contenteditable="true"], [role="textbox"]',
              '',
              'CSS не умеет искать по видимому тексту элемента — только по атрибутам.',
              'Если хороших атрибутов нет, попробуйте :nth-child или :has.',
            ].join('\n') })),
          field('Как вставлять текст', pick('insert', [['cdp', 'как набор с клавиатуры (средствами браузера)'], ['dom', 'прямой записью в поле']])),
          field('Как нажимать «Отправить»', pick('send', [['enter', 'клавишей Enter'], ['click', 'кнопкой отправки']]), 'ChatHands сам отправляет вставленный текст. Если основной способ не сработает, попробует второй.'),
          field('Пауза тишины, мс', input('quietMs'), 'Сколько страница должна не меняться, чтобы считать ответ ИИ законченным (300–20000).'),
          field('Предел длины результата, знаков', input('maxChars'), '1000–200000.'),
          field('Строка User-Agent', input('userAgent'), 'Пусто — обычная.')),
        h('div', { class: 'row' },
          button('Сохранить', 'profile-save', () => {
            const { isNew, ...profile } = draft;
            const list = isNew ? [...state.profiles, profile] : state.profiles.map((item) => (item.id === profile.id ? profile : item));
            const before = state.profiles.length;
            engine.saveProfiles(list).then(() => {
              const saved = isNew ? state.profiles.length > before : state.profiles.some((item) => item.id === profile.id && item.url === profile.url.trim());
              if (saved) ui.editing = null;
              else draft.problem = 'Адрес должен начинаться с http:// или https:// и не содержать пробелов.';
              repaint();
              render();
            });
          }, { class: 'primary' }),
          button('Отмена', 'profile-cancel', () => {
            ui.editing = null;
            repaint();
          })),
        draft.problem ? h('div', { class: 'step-error', text: draft.problem }) : null);
    };

    let promptTitle = '';
    let promptText = '';
    replace(els.settings,
      h('div', { class: 'card-title', text: 'Настройки' }),
      h('div', { class: 'card-title', text: 'Внешний вид' }),
      field(`Масштаб интерфейса: ${s.uiScale}%`, h('input', { type: 'range', min: '80', max: '130', step: '5', value: String(s.uiScale), name: 'uiScale', dataset: { act: 'ui-scale' }, onchange: (event) => engine.updateSettings({ uiScale: Number(event.target.value) }).then(repaint) }), 'Изменяет общий размер элементов панели (80–130%).'),
      field(`Размер шрифта: ${s.fontSize} px`, h('input', { type: 'range', min: '12', max: '20', step: '1', value: String(s.fontSize), name: 'fontSize', dataset: { act: 'font-size' }, onchange: (event) => engine.updateSettings({ fontSize: Number(event.target.value) }).then(repaint) }), 'Базовый размер текста (12–20 px).'),
      h('div', { class: 'card-title', text: 'Экспериментальные функции' }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.experimentalModes, name: 'experimentalModes', dataset: { act: 'experimental-modes' }, onchange: (event) => {
        if (!event.target.checked) engine.stopDialogue();
        engine.updateSettings({ experimentalModes: event.target.checked, interactionMode: event.target.checked ? s.interactionMode : 'tasks' }).then(repaint);
      } }), h('span', { text: 'Показывать экспериментальные сценарии' })),
      s.experimentalModes ? h('div', { class: 'experimental-scenarios' },
        h('div', { class: 'hint', text: 'Функции пока тестируются. Выберите сценарий:' }),
        h('div', { class: 'row wrap' },
          button('Общение моделей', 'scenario-dialogue-setting', () => engine.updateSettings({ interactionMode: 'dialogue' }).then(repaint), { class: s.interactionMode === 'dialogue' ? 'pressed' : '' }))) : null,
      h('div', { class: 'card-title', text: 'Запуск программ' }),
      // Переключатель «Полного доверия» живёт в настройках, чтобы не выбиваться из общего
      // интерфейса; карточка режима при изменении перерисуется сама (fullTrust в её сигнатуре).
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.hello.fullTrust, name: 'fullTrust', dataset: { act: 'full-trust' }, onchange: (event) => engine.setFullTrust(event.target.checked).then(() => {
        repaint();
        render();
      }) }), h('span', { text: 'Полное доверие' })),
      h('div', { class: 'hint', text: state.hello.elevated
        ? 'Окно Windows перед запуском команды показываться не будет; панель при этом спрашивает за каждый запуск — вы видите, что именно ИИ выполняет. Команды идут с правами администратора и рабочей папкой не ограничены. Включение подтверждается окном Windows.'
        : 'Команды run выполняются совсем без подтверждений — ни в панели, ни окном Windows. Это действует в режиме «Авто в папке» при правиле запуска «С подтверждением»; в «Ручном» и «Полуавто» панель по-прежнему спрашивает. Включение подтверждается окном Windows.' }),
      h('div', { class: 'card-title', text: 'Данные встроенного браузера' }),
      button('Очистить кэш и данные сайтов', 'clear-browser-data', () => {
        if (state.running || state.pending > 0 || state.ask) {
          engine.clearBrowserData();
          return;
        }
        if (confirm('Очистить cookies, кэш, историю и другие данные всех сайтов? Из аккаунтов потребуется войти заново. Это нельзя отменить.')) engine.clearBrowserData();
      }, { class: 'danger-soft' }),
      h('div', { class: 'hint', text: 'Очистка затрагивает все подключения. Может потребоваться повторный вход; настройки ChatHands и рабочая папка сохранятся.' }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.autoClearOnProfileChange, name: 'autoClearOnProfileChange', onchange: (event) => engine.updateSettings({ autoClearOnProfileChange: event.target.checked }) }), h('span', { text: 'Очищать карточки при смене подключения к ИИ' })),
      field('Новые окна, которые открывает сайт', select(Object.entries(POPUPS), s.popups, (value) => engine.updateSettings({ popups: value }), { name: 'popups' })),
      field('Блоков подряд без вашего участия', number(s.maxAutoTurns, (value) => engine.updateSettings({ maxAutoTurns: value }), { min: '1', max: '200', name: 'maxAutoTurns' }), 'После этого числа следующий блок будет ждать нажатия «Выполнить».'),
      field('Язык инструкции для ИИ', select([['ru', 'русский'], ['en', 'английский']], s.lang, (value) => engine.updateSettings({ lang: value }), { name: 'lang' })),
      h('div', { class: 'card-title', text: 'Подключения' }),
      ui.editing ? editor() : [
        h('div', { class: 'row' },
          h('span', { text: 'Сортировка:' }),
          select([['added', 'по дате добавления'], ['name', 'по имени']], s.profileSort, (value) => engine.updateSettings({ profileSort: value }).then(repaint), { name: 'profileSort' })),
        sortedProfiles(s.profileSort).map(profileRow),
        h('div', { class: 'row wrap' },
          button('Добавить', 'profile-add', () => {
            ui.editing = { id: '', name: '', url: 'https://', inputSel: '', sendSel: '', outputSel: '', hideSelectors: '', insert: 'cdp', send: 'enter', quietMs: 1500, maxChars: 12000, userAgent: '', added: Date.now(), isNew: true };
            repaint();
          }, { class: 'primary' }),
          button('Вернуть стандартный список', 'profile-reset', () => engine.resetProfiles().then(repaint), { class: 'warning' })),
      ],
      h('div', { class: 'card-title', text: 'Заготовки сообщений' }),
      state.prompts.map((prompt, index) => h('div', { class: 'row profile-row' },
        h('span', { class: 'grow', title: prompt.text, text: prompt.title }),
        button('Удалить', 'prompt-delete', () => engine.savePrompts(state.prompts.filter((_, i) => i !== index)).then(repaint), { class: 'danger-soft' }))),
      field('Название', h('input', { type: 'text', name: 'promptTitle', oninput: (event) => {
        promptTitle = event.target.value;
      } })),
      field('Текст', h('textarea', { rows: 3, name: 'promptText', oninput: (event) => {
        promptText = event.target.value;
      } })),
      button('Добавить заготовку', 'prompt-add', () => {
        if (promptText.trim()) engine.savePrompts([...state.prompts, { title: promptTitle, text: promptText }]).then(repaint);
      }, { class: 'primary' }),
      h('div', { class: 'card-title', text: 'Прочее' }),
      h('div', { class: 'hint', text: `ChatHands ${state.hello.version} · AutoHotkey ${state.hello.ahk} · данные: ${state.hello.dataDir}` }));
  }

  function paint() {
    // Сохраняем прокрутку страницы перед перестройкой DOM.
    const pageScroll = document.scrollingElement?.scrollTop ?? window.scrollY;
    document.documentElement.style.setProperty('--ui-scale', String(state.settings.uiScale / 100));
    document.documentElement.style.setProperty('--base-font-size', `${state.settings.fontSize}px`);
    paintTop();
    paintWorkspace();
    paintMode();
    paintTools();
    paintDialogue();
    paintAlerts();
    paintBlocks();
    paintJournal();
    paintSettings(false);
    // Восстанавливаем прокрутку страницы.
    if (document.scrollingElement) document.scrollingElement.scrollTop = pageScroll;
    else window.scrollTo(0, pageScroll);
  }

  function render() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      try {
        paint();
      } catch (err) {
        root.append(h('div', { class: 'notice error', text: `Ошибка показа панели: ${err.message}` }));
      }
    });
  }

  render();
  return { render };
}
