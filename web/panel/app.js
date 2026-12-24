// Панель ChatHands: показывает состояние движка (web/shared/engine.js) и передаёт ему
// действия пользователя. Решений здесь нет — только разметка и кнопки.
import { h, replace } from './dom.js';
import { STATUS, STEP_MARK, RUN_POLICY, POPUPS, describeAction } from './labels.js';
import { PRESETS } from '../shared/policy.js';
import { COMMANDS } from '../shared/commands.js';

const clipMiddle = (text, head = 4000, tail = 2000) => (text.length <= head + tail ? text : `${text.slice(0, head)}\n… [пропущено знаков: ${text.length - head - tail}] …\n${text.slice(-tail)}`);

// Справка «кружочка с "?"» о кнопке-якоре: открывается из карточки «Общение двух моделей».
const ANCHOR_HELP = [
  'Кнопка-якорь — это кнопка на странице чата, по которой ChatHands видит, что модель закончила отвечать и ждёт ввода. Это кнопка состояния покоя при ПУСТОМ поле: чаще всего кнопка голосового набора (микрофон), на некоторых сайтах — кнопка отправки. Пока модель отвечает, такой кнопки на месте нет или она не активна.',
  '',
  'Якорь — ЕДИНСТВЕННЫЙ главный сигнал приёма ответа (Раунд 54): страница сама постоянно проверяет кнопку, и как только та объявила готовность при пустом поле, ответ разбирается немедленно — ищется блок команды с новым номером (номера растут от старта инструкции), и он выполняется. Запасные сигналы — маркер конца из инструкции (@@END — модель сама сообщает о конце) и спасение на застое: они включаются, только когда якорь не может судить (сайт не меняет состояние кнопки, например обновлённый Qwen).',
  '',
  'Если селектор якоря не находит кнопку (сайт обновился, переставил разговор), приём не умирает: судить начинают кнопки у поля ввода (микрофон или отправка при пустом поле).',
  '',
  'Как выбрать: выберите модель в списке сверху и раскройте подменю «Якорь» (строка под списком, как строка адреса) — нажмите «выбрать» и кликните на странице чата кнопку, которая видна и активна, когда поле пусто и модель молчит (голосового набора или отправки). Пикер сам поднимается от иконки к самой кнопке и понимает aria-label («Отправить») — обычные надписи берутся, сгенерированные классы отсекаются. Селектор можно вписать и руками — Enter запоминает его за подключением. В карточке «Общение двух моделей» у каждого участника есть своя кнопка «Якорь».',
  '',
  'Якорь обязателен для диалога моделей: без него диалог не стартует. Для режима задач якорь настоятельно рекомендуется: без него приём опирается только на маркер конца и тайминги. Якорь сохраняется в настройках подключения насовсем — повторный выбор перезаписывает его (при сбоях просто перевыберите). Действующий селектор виден в самом подменю рядом с кнопкой выбора.',
].join('\n');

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
  const signatures = new Map();
  let scheduled = false;
  let lastAskUid = ''; // последняя карточка подтверждения, к которой мы прокручивали страницу

  const button = (label, act, onClick, extra = {}) => h('button', { type: 'button', text: label, dataset: { act }, onclick: onClick, class: extra.class ?? 'secondary', ...extra });
  // Подсказка поля не занимает места на экране: она прячется в кружочек «?» рядом с названием.
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, h('span', { text: label }), hint ? helpDot(label, hint) : null), control);
  const select = (options, current, onChange, extra = {}) => h('select', { onchange: (event) => onChange(event.target.value), ...extra }, options.map(([value, label]) => h('option', { value, text: label, selected: value === current })));
  // Кружочек «?» со справкой: маленькая круглая кнопка, открывающая модальное окно.
  const helpDot = (title, text) => button('?', 'help', () => askInfo(title, text), { class: 'help-dot', title: 'Справка' });
  const ui = { settings: false, openEntries: new Set(), editing: null, promptIndex: 0, promptDraft: { index: -1, title: '', text: '' }, copied: '', dialogueTopic: '', pickerSeen: 0, urlEdit: false, anchorEdit: false, proxyProblem: '' };
  let urlBox = null; // строка адреса, пока она открыта: «Перейти» берёт текст из неё
  let anchorBox = null; // подменю якоря, пока оно открыто: Enter запоминает селектор за подключением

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

  // Своя модалка вместо системного confirm(): системное окно могло уезжать за правый край панели.
  function askConfirm(text, onYes) {
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    const backdrop = h('div', { class: 'modal-backdrop', onclick: (event) => { if (event.target === backdrop) close(); } },
      h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
        h('div', { class: 'modal-text', text }),
        h('div', { class: 'row wrap center' },
          button('Да', 'confirm-yes', () => { close(); onYes(); }, { class: 'primary' }),
          button('Отмена', 'confirm-no', close, { class: '' }))));
    document.addEventListener('keydown', onKey);
    document.body.append(backdrop);
  }
  // Справка: то же модальное окно, но с одним «Понятно».
  function askInfo(title, text) {
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    const backdrop = h('div', { class: 'modal-backdrop', onclick: (event) => { if (event.target === backdrop) close(); } },
      h('div', { class: 'modal help-modal', role: 'dialog', 'aria-modal': 'true' },
        h('div', { class: 'modal-title', text: title }),
        h('div', { class: 'modal-text help-text', text }),
        h('div', { class: 'row center' }, button('Понятно', 'help-close', close, { class: 'primary' }))));
    document.addEventListener('keydown', onKey);
    document.body.append(backdrop);
  }
  replace(root, Object.values(els));

  // Настройки стоят в самом низу страницы: если пользователь прокрутил страницу так,
  // что открытый блок настроек ушёл целиком под нижний край экрана, — они его больше
  // не интересуют. Закрываем при прокрутке вверх: вниз настройки открывают прокруткой
  // к ним, и такое движение закрывать нельзя.
  let lastScrollY = 0;
  window.addEventListener('scroll', () => {
    const y = document.scrollingElement ? document.scrollingElement.scrollTop : window.scrollY;
    const wentUp = y < lastScrollY;
    lastScrollY = y;
    if (!ui.settings || !wentUp) return;
    if (els.settings.getBoundingClientRect().top > window.innerHeight) {
      ui.settings = false;
      ui.editing = null;
      paintSettings(true);
      render();
    }
  }, { passive: true });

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

  // Esc в панели отменяет выбор элемента (якорь, скрытие): выбор запускается кнопкой панели,
  // поэтому клавиатурный фокус почти всегда стоит в панели — страница чата свой Esc не видит.
  // Слушаем на захвате, чтобы перехватить Esc раньше закрывающихся диалогов: пока идёт
  // выбор, Esc означает «отменить выбор»; когда выбора нет, cancelPicker возвращает false
  // и Esc работает как раньше (закрывает диалоги, строку адреса).
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !engine.cancelPicker()) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  // ───────────── разделы ─────────────

  // Строка адреса: кнопка слева от адреса раскрывает поле с адресом текущей страницы —
  // можно скопировать или заменить другим адресом и перейти (Enter или «Перейти»).
  // Так пробуют модели на HuggingFace, не добавляя их в список, и открывают «сессии».
  function goAddress(value) {
    engine.openAddress(value).then((ok) => {
      if (ok) ui.urlEdit = false;
      render();
    });
  }

  function paintTop() {
    const chat = state.chat;
    const selected = state.profiles.find((p) => p.id === state.settings.profileId) ?? null;
    // Действующий якорь выбранного подключения: сессионный выбор перекрывает запомненный.
    const anchorSel = (selected && (state.sessionAnchors[selected.id] ?? selected.anchorSel)) || '';
    section(els.top, [state.profiles.map((p) => [p.id, p.name, p.anchorSel]), state.settings.profileId, chat, state.ready, ui.settings, state.conversation.active, state.picking, ui.urlEdit, ui.anchorEdit, state.delivering, state.deliverStep, state.diagnosing], () => [
      h('div', { class: 'row' },
        select([['', '— выберите —'], ...state.profiles.map((p) => [p.id, p.name])], state.settings.profileId, (id) => engine.updateSettings({ profileId: id }), { class: 'grow', title: 'Подключение', disabled: state.conversation.active, dataset: { act: 'profile' } }),
        // Скрытие элементов страницы — из шапки, как раньше кнопка якоря: клик по мешающему
        // элементу запоминает его селектор в подключении. Место отнимается у списка
        // подключений, который и так растёт на всю свободную ширину.
        button('Скрыть', 'hide-element', () => engine.pickAnchor({ remember: true, field: 'hideSelectors' }), { title: 'Скрыть элемент на странице чата: нажмите и кликните то, что мешает (баннер, панель), — он запомнится и будет скрыт для этого подключения. Если подключение не выбрано (страница открыта вставкой адреса), скрытие действует до конца сессии. Полный список — в настройках подключения, поле «Скрывать элементы». Esc — отмена (в панели или на странице чата).', class: state.picking === 'hideSelectors' ? 'pressed top-fixed' : 'top-fixed', disabled: state.conversation.active }),
        button('◀', 'back', () => engine.navigate('back'), { title: 'Назад', disabled: state.conversation.active || !chat.canBack }),
        button('▶', 'forward', () => engine.navigate('forward'), { title: 'Вперёд', disabled: state.conversation.active || !chat.canForward }),
        button('⚙', 'settings', () => {
          ui.settings = !ui.settings;
          ui.editing = null;
          paintSettings(true);
          render();
        }, { title: 'Настройки', class: ui.settings ? 'pressed' : '' })),

      // Подменю якоря выбранной модели — как строка адреса: раскрывается кнопкой,
      // селектор виден целиком, выбирается кликом по странице или вписывается руками.
      // Приём ответов опирается на якорь в первую очередь: он нужен на всех сайтах,
      // поэтому сидит в главном меню, а не в глубине настроек.
      selected && ui.anchorEdit
        ? h('div', { class: 'row' },
            button('Якорь', 'anchor-edit', () => { ui.anchorEdit = false; render(); }, { class: 'pressed top-fixed', title: 'Скрыть подменю кнопки-якоря', disabled: state.conversation.active }),
            anchorBox = h('input', { type: 'text', class: 'grow url-input', value: anchorSel, placeholder: 'CSS-селектор кнопки-якоря', name: 'anchor-input', 'aria-label': 'Кнопка-якорь: селектор', title: 'Кнопка состояния покоя при пустом поле (микрофон или отправка): по ней приём видит, что модель ответила и ждёт ввода. Введите селектор и нажмите Enter — он запомнится за подключением; очистите поле и нажмите Enter — якорь убран.', onkeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); engine.setAnchor(anchorBox.value).then(render); } else if (event.key === 'Escape') { ui.anchorEdit = false; render(); } } }),
            button('выбрать', 'anchor-pick', () => engine.pickAnchor({ remember: true }), { class: 'secondary top-fixed', title: 'Кликните на странице чата кнопку, видимую и активную при пустом поле, когда модель молчит (микрофон или отправка), — селектор запомнится за подключением. Esc — отмена (в панели или на странице).', disabled: state.conversation.active }),
            button('диагностика', 'diag', () => engine.runDiagnostics(), { class: 'secondary top-fixed', title: 'Диагностика приёма: в текущий разговор уйдёт пробное сообщение, а панель каждые две секунды запишет в журнал, что на странице видно — якорь, судья покоя, кнопка отправки, приметы генерации, поле ввода. Итог — вердиктом: годен ли якорь и кто судит о покое. Не запускайте при ждущей доставке и не отправляйте сообщений вручную, пока идёт.', disabled: state.diagnosing || state.conversation.active }))
        : selected
          ? h('div', { class: 'row' },
              button('Якорь', 'anchor-edit', () => { ui.anchorEdit = true; render(); }, { class: 'top-fixed', title: 'Кнопка-якорь для этого подключения — главная примета приёма ответа: кнопка, видимая и активная при пустом поле (микрофон или отправка). Раскрыть подменю: выбрать кликом по странице или вписать селектор.', disabled: state.conversation.active }),
              h('div', { class: 'url grow', title: anchorSel, text: anchorSel ? `✓ ${anchorSel}` : 'не задан — якорь главный сигнал приёма ответа: раскройте и нажмите «выбрать»' }))
          : null,

      ui.urlEdit
        ? h('div', { class: 'row' },
            button('Адрес', 'url-edit', () => { ui.urlEdit = false; render(); }, { class: 'pressed top-fixed', title: 'Скрыть строку адреса', disabled: state.conversation.active }),
            urlBox = h('input', { type: 'text', class: 'grow url-input', value: chat.url, placeholder: 'https://…', name: 'chat-url', 'aria-label': 'Адрес страницы чата', title: 'Адрес текущей страницы: можно скопировать или заменить другим и перейти. Копия «сессии» рукочата — просто адрес этой страницы.', onkeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); goAddress(urlBox.value); } else if (event.key === 'Escape') { ui.urlEdit = false; render(); } } }),
            button('Перейти', 'url-go', () => goAddress(urlBox.value), { class: 'primary top-fixed', title: 'Открыть этот адрес в вкладке чата (Enter в поле — то же самое)' }))
        : h('div', { class: 'row' },
            button('Адрес', 'url-edit', () => { ui.urlEdit = true; render(); }, { class: 'top-fixed', title: 'Показать адрес страницы: скопируйте его или замените другим и перейдите. Так можно быстро попробовать модель на HuggingFace, не добавляя её в список подключений, или обменяться адресом «сессии». Esc — скрыть.', disabled: state.conversation.active }),
            h('div', { class: 'url grow', title: chat.url, text: chat.title || chat.url || 'страница чата не открыта' })),
      // Живой статус доставки: на каком шаге стоит отправка прямо сейчас (ждёт конца
      // генерации, якоря, поля ввода, перепечатывает текст). Без неё «почему ничего
      // не уходит» приходилось разгадывать по молчащей панели.
      state.delivering ? h('div', { class: 'hint deliver-live', text: state.deliverStep || 'отправка…' }) : null,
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

  // Кнопка постановки якоря у каждого участника в карточке диалога (в настройках якорь
  // выбирается кнопкой рядом с полем «Кнопка-якорь»). Селектор виден в самом поле;
  // состояние — по цвету кнопки и галочке «✓». Тултипов нет — пояснения в справке.
  // Якорь всегда сохраняется в настройках подключения (повторный выбор перезаписывает);
  // выбор на сессию перекрывает запомненный.
  function anchorButton(profile, { disabled = false, small = false, header = false, act } = {}) {
    if (!profile) return null;
    const session = state.sessionAnchors[profile.id] ?? '';
    const selector = session || profile.anchorSel;
    return button(selector ? '✓ Якорь' : 'Якорь', act ?? `pick-${profile.id}`, () => { engine.updateSettings({ profileId: profile.id }).then(() => engine.pickAnchor({ remember: true })); }, { class: `${selector ? 'success' : 'anchor-unset'}${header ? ' top-fixed' : ''}`, disabled, style: small ? 'font-size:11px;padding:3px 8px' : '' });
  }

  function paintMode() {
    const mode = state.hello.networkRoot ? 'semi' : state.settings.mode;
    const policy = state.hello.runPolicy;
    const fullTrust = state.hello.fullTrust;
    section(els.mode, [mode, policy, fullTrust, state.hello.elevated, state.hello.networkRoot], () => [
      h('div', { class: 'card-title' },
        h('span', { text: 'Режим подтверждения команд' }),
        helpDot('Режим подтверждения команд', state.hello.networkRoot
          ? 'Сетевая папка: действует режим «Полуавто» — чтение без подтверждения, каждое изменение и удаление только после отдельного подтверждения.'
          : PRESETS[mode].hint)),
      h('div', { class: 'row modes' }, Object.entries(PRESETS).map(([id, preset]) => button(preset.title, `mode-${id}`, () => { if (!state.hello.networkRoot) engine.updateSettings({ mode: id }); }, { class: id === mode ? 'pressed' : '', disabled: state.hello.networkRoot && id === 'auto', 'aria-pressed': String(id === mode) }))),
      h('div', { class: 'row run-policy' },
        h('span', { text: 'Запуск программ:' }),
        // Если в окне Windows ответили «Нет», правило не меняется — список возвращается к прежнему значению.
        select(Object.entries(RUN_POLICY).map(([id, item]) => [id, item.title]), policy, (value) => engine.setRunPolicy(value).then(() => {
          signatures.delete(els.mode);
          render();
        }), { dataset: { act: 'run-policy' } }),
        helpDot('Запуск программ', (state.hello.elevated ? 'ChatHands запущен с правами администратора: команды run выполняются только с включённым «Полным доверием» (галочка в настройках) — и тогда идут с правами администратора. Панель спрашивает за каждый запуск. ' : '') + (RUN_POLICY[policy]?.hint ?? ''))),
      fullTrust ? h('div', { class: 'row', style: 'gap:4px;align-items:center' },
        h('span', { class: 'hint', text: state.hello.elevated ? '«Полное доверие» включено: команды run идут с правами администратора.' : '«Полное доверие» включено: команды run без подтверждений в «Авто».' }),
        helpDot('Полное доверие', state.hello.elevated
          ? '«Полное доверие» включено (галочка в настройках): окно Windows перед запуском команды показываться не будет, панель спрашивает за каждый запуск — вы видите, что именно ИИ выполняет. Команды идут с правами администратора и рабочей папкой не ограничены.'
          : '«Полное доверие» включено (галочка в настройках): в режиме «Авто» команды run выполняются без подтверждения — ни в панели, ни окном Windows. Программа работает с вашими правами и рабочей папкой не ограничена.')) : null,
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
    els.dialogue.style.setProperty('--chat-font-size', state.settings.chatFontSize + 'px');
    section(els.dialogue, [state.settings.interactionMode, state.settings.dialogueIsCouncil, state.settings.dialogueProfileA, state.settings.dialogueProfileB, state.settings.dialoguePauseSeconds, state.settings.dialogueMaxTurns, state.settings.councilReplies, state.settings.councilRoles, state.settings.chatFontSize, conversation.active, conversation.kind, conversation.turn, conversation.transcript.length, conversation.result, conversation.error, state.sessionAnchors, state.profiles.map((p) => [p.id, p.name, p.anchorSel])], () => [
      h('div', { class: 'card-title' },
        h('span', { text: 'Общение двух моделей' }),
        helpDot('Общение двух моделей: как это работает', councilMode
          ? `Совет: каждая модель отвечает указанное число раз (чётное), затем первая формулирует итоговую склонность.${state.settings.councilRoles ? ' Включены противоположные роли: модели спорят «за» и «против», на середине спора роли меняются — каждая проверяет и чужую точку зрения.' : ''} Каждый ход передаётся полный контекст: тема, роли и все предыдущие реплики. Кнопка «Сброс» начинает обсуждение с нуля: страницы моделей открываются заново, и старый разговор сайта не подтягивается в новый запрос; без сброса модели продолжают прежние беседы.`
          : 'Каждой модели нужен якорь (кнопка «Якорь» рядом со списком или подменю в главном меню): по нему панель видит, что модель закончила ответ и ждёт ввода — без якоря диалог не стартует. Реплики передаются по маркерам @@REPLY/@@END из инструкции. Первый ход: полный промпт с темой и ролями. Последующие ходы: только последняя реплика с подписью автора — модели воспринимают это как обычный чат.')),
      (() => {
        const pa = state.profiles.find((p) => p.id === state.settings.dialogueProfileA);
        const pb = state.profiles.find((p) => p.id === state.settings.dialogueProfileB);
        // Модель и её якорь — один цельный блок: селект фиксированной ширины, кнопка
        // жёстко справа. При узкой панели блоки переносятся только целиком, поэтому
        // кнопки не разъезжаются, а ширина списков не зависит от имени модели.
        const modelUnit = (label, key, act, profile) => h('div', { class: 'dialogue-model' },
          h('span', { class: 'field-label', text: label }),
          h('div', { class: 'row' },
            select(state.profiles.map((p) => [p.id, p.name]), state.settings[key], (value) => { engine.updateSettings({ [key]: value }).then(() => { signatures.delete(els.dialogue); render(); }); }, { disabled: conversation.active, class: 'dialogue-model-select', dataset: { act } }),
            anchorButton(profile, { disabled: conversation.active, small: true })));
        return h('div', { class: 'row wrap dialogue-models' },
          modelUnit(councilMode ? 'Участник 1 — формирует итог' : 'Модель 1 — начинает', 'dialogueProfileA', 'dialogue-model-a', pa),
          modelUnit(councilMode ? 'Участник 2 — независимая оценка' : 'Модель 2 — отвечает', 'dialogueProfileB', 'dialogue-model-b', pb),
          helpDot('Кнопка-якорь: что это и зачем', ANCHOR_HELP));
      })(),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: councilMode, disabled: conversation.active, onchange: (event) => engine.updateSettings({ dialogueIsCouncil: event.target.checked }) }), h('span', { text: 'Совет (оценка двумя моделями с итоговой склонностью)' })),
      councilMode ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.settings.councilRoles, disabled: conversation.active, onchange: (event) => engine.updateSettings({ councilRoles: event.target.checked }) }), h('span', { text: 'Противоположные роли со сменой (защита ↔ оппонент)', title: 'Спор вместо свободных оценок: первая модель защищает позицию «за», вторая возражает; на середине спора роли меняются — каждая модель проверяет и чужую точку зрения. Реплики делятся поровну между ролями, в конце — итог председателя.' })) : null,
      councilMode ? h('div', { class: 'field pause-field' },
        h('span', { class: 'field-label', text: 'Ответов каждой модели', title: 'Всегда чётное: реплики делятся поровну между моделями, а при ролях — между «за» и «против». Минимум 2 — один круг ролей у каждой модели, затем итог.' }),
        h('div', { class: 'row' },
          button('−', 'council-replies-dec', () => engine.updateSettings({ councilReplies: state.settings.councilReplies - 2 }), { title: 'Меньше ответов (минимум 2)', disabled: conversation.active || state.settings.councilReplies <= 2 }),
          h('span', { class: 'stepper-value', text: String(state.settings.councilReplies) }),
          button('+', 'council-replies-inc', () => engine.updateSettings({ councilReplies: state.settings.councilReplies + 2 }), { title: 'Больше ответов (максимум 20)', disabled: conversation.active || state.settings.councilReplies >= 20 }))) : h('label', { class: 'field pause-field' }, h('span', { class: 'field-label', text: 'Лимит ответов' }),
          h('input', { type: 'number', min: '1', max: '200', step: '1', value: String(state.settings.dialogueMaxTurns), disabled: conversation.active, dataset: { act: 'dialogue-max-turns' }, onchange: (event) => engine.updateSettings({ dialogueMaxTurns: Number(event.target.value) }) })),
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: councilMode ? 'Тема конкретного запроса Совету' : 'Тема для общего диалога' }),
        h('textarea', { rows: 3, value: ui.dialogueTopic, disabled: conversation.active, placeholder: councilMode ? 'Введите вопрос или тему, по которой Совет определит свою склонность…' : `Введите тему, с которой начнёт ${state.profiles.find((p) => p.id === state.settings.dialogueProfileA)?.name ?? 'модель'}…`, dataset: { act: 'dialogue-topic' }, oninput: (event) => { ui.dialogueTopic = event.target.value; } })),
      h('div', { class: 'row wrap', style: 'align-items:center;gap:4px' },
        h('div', { class: 'row pause-line', style: 'gap:8px;flex:0 0 auto' },
          h('span', { class: 'hint', style: 'white-space:nowrap', text: 'Пауза, с' }),
          h('input', { class: 'pause-input', type: 'number', min: '1', max: '300', step: '1', value: String(state.settings.dialoguePauseSeconds), disabled: conversation.active, dataset: { act: 'dialogue-pause' }, onchange: (event) => engine.updateSettings({ dialoguePauseSeconds: Number(event.target.value) }), style: 'width:60px' })),
        conversation.active
          ? button('■ Остановить', 'dialogue-stop', () => engine.stopDialogue(), { class: 'danger' })
          : button(councilMode ? 'Запросить Совет' : 'Начать диалог', 'dialogue-start', () => {
              const topic = ui.dialogueTopic;
              if (topic.trim()) ui.dialogueTopic = '';
              engine.startDialogue(topic);
            }, { class: 'primary' }),
        councilMode && !conversation.active ? button('Сброс', 'council-reset', () => {
          askConfirm('Сбросить Совет? Страницы моделей откроются заново, прежние беседы и вкладки будут забыты — следующий запрос пойдёт без прошлого контекста.', () => engine.resetConversation());
        }, { class: 'ghost', title: 'Начальные страницы моделей: старый разговор сайта не подтянется в новый запрос. Без сброса модели продолжают свои прежние беседы — прошлое обсуждение можно продолжить.' }) : null,
        conversation.transcript.length ? button('Просмотр', 'conversation-view', () => engine.openView(), { class: 'ghost' }) : null,
        conversation.transcript.length ? button('Очистить', 'conversation-clear', () => { askConfirm('Очистить историю диалога?', () => engine.clearConversation()); }, { class: 'ghost' }) : null,
        conversation.transcript.length ? h('div', { class: 'chat-font-controls' },
          button('−', 'font-dec', () => engine.updateSettings({ chatFontSize: Math.max(10, state.settings.chatFontSize - 1) }), { class: 'ghost', title: 'Меньше' }),
          h('span', { class: 'chat-font-label', text: `${state.settings.chatFontSize}` }),
          button('+', 'font-inc', () => engine.updateSettings({ chatFontSize: Math.min(24, state.settings.chatFontSize + 1) }), { class: 'ghost', title: 'Больше' })) : null),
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
      h('div', { class: 'ask-desc' },
        h('code', { text: ask.action.cmd }),
        COMMANDS[ask.action.cmd] && COMMANDS[ask.action.cmd].ru.length <= 60 ? ` — ` + COMMANDS[ask.action.cmd].ru : ''),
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
    section(els.alerts, [state.fatal, state.ask, state.unsent, state.unsent?.fieldHasText, state.partial, state.pending, busy, ui.copied, state.hold], () => [
      state.fatal ? h('div', { class: 'notice error', text: state.fatal }) : null,
      state.settings.interactionMode !== 'tasks' && busy
        ? // В режиме задач «Остановить» стоит в строке с карточками; здесь кнопка остаётся
          // запасной — на случай, если автоматика затянулась, пока открыт режим диалога.
          h('div', { class: 'row' }, button('■ Остановить', 'stop', () => engine.stop(), { class: 'danger', title: 'Прервать выполнение. В чат ничего не отправится.' })) : null,
      state.hold ? h('div', { class: 'notice warn hold' },
        h('div', { text: 'Автоматика остановлена «Стоп» — предохранитель: новые команды от ИИ не выполняются, в чат ничего не отправляется. Снимается кнопкой «Продолжить» у карточек, своим сообщением ИИ или ручным запуском блока.' }),
        // В режиме диалога карточек не видно — «Продолжить» остаётся здесь. В режиме
        // задач кнопка стоит в строке с «Очистить карточки», над самими карточками.
        state.settings.interactionMode !== 'tasks'
          ? h('div', { class: 'row' }, button('Продолжить', 'resume', () => engine.resume(), { class: 'primary' }))
          : null) : null,
      state.ask ? askCard() : null,
      state.unsent ? h('div', { class: 'notice warn unsent' },
        h('div', { text: `Не отправлено в чат: ${state.unsent.reason}.` }),
        h('pre', { class: 'preview', text: clipMiddle(state.unsent.text, 300, 100) }),
        // Текст в поле чата — «торможение»: при занятом поле кнопки меняют имена,
        // чтобы было видно, что произойдёт с набранным текстом.
        h('div', { class: 'row wrap' },
          state.unsent.fieldHasText
            ? button('Отправить только команду', 'unsent-send', () => engine.resendUnsent(), { class: 'primary', title: 'Очистит поле чата (набранный текст будет удалён), вставит команду и отправит её' })
            : button('Отправить ещё раз', 'unsent-send', () => engine.resendUnsent(), { class: 'primary', title: 'Отправить этот текст в чат' }),
          state.unsent.fieldHasText
            ? button('Отправить вместе с текстом', 'unsent-append', () => engine.appendUnsent(), { title: 'Допишет команду после вашего текста и отправит сообщение целиком; если отправить не удастся, текст останется в поле — отправьте его сами' })
            : button('Дописать в поле', 'unsent-append', () => engine.appendUnsent(), { title: 'Вставит этот текст в поле чата — отправьте его сами' }),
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
        COMMANDS[step.name]?.ru ? h('div', { class: 'step-help', text: COMMANDS[step.name].ru }) : null,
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
    // Кнопки предохранителя стоят над карточками, в одну строку с «Очистить карточки»:
    // «Продолжить» появляется вместе с остановленными карточками, «■ Остановить» —
    // как только обмен командами начался. Обычные кнопки, каждая своего размера.
    const stoppedCount = state.entries.filter((entry) => entry.status === 'stopped').length;
    const stopVisible = !state.hold && (state.cycleStarted || state.running || state.entries.some((entry) => entry.status === 'queued'));
    section(els.blocks, [Boolean(state.hello.root), shown.length, stoppedCount, state.hold, stopVisible, shown.map((entry) => [entry.uid, entry.status, entry.reason, entry.error, entry.steps.map((step) => [step.state, step.record?.error]), ui.openEntries.has(entry.uid)])], () => [
      shown.length || state.hold || stopVisible ? h('div', { class: 'row center clear-cards' },
        state.hold ? button(`Продолжить${stoppedCount ? ` (${stoppedCount})` : ''}`, 'resume', () => engine.resume(), { class: 'primary', title: 'Снять предохранитель: автоматика снова работает. Всё, что уже стоит на странице, помечается увиденным — пропущенный в спящей вкладке блок не выполнится сам. Остановленные карточки ждут ручного запуска.' }) : null,
        stopVisible ? button('■ Остановить', 'stop', () => engine.stop(), { class: 'danger', title: 'Предохранитель: прервать выполнение и ничего не отправлять. Пока не нажать «Продолжить», новые команды от ИИ не выполняются и ничего не отправляется — блоки ждут на карточках. Подготовленный ответ не пропадёт.' }) : null,
        shown.length ? button('Очистить карточки', 'clear-cards-top', () => askConfirm('Удалить все карточки команд из панели? Выполнение уже запущенных команд не отменяется.', () => engine.clearEntries()), { class: '' }) : null) : null,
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

  // Перерисовка открытых настроек с сохранением прокрутки страницы и самого раздела.
  function repaintSettings() {
    const pageScroll = document.scrollingElement?.scrollTop ?? window.scrollY;
    const settingsScroll = els.settings.scrollTop;
    paintSettings(true);
    requestAnimationFrame(() => {
      if (document.scrollingElement) document.scrollingElement.scrollTop = pageScroll;
      els.settings.scrollTop = settingsScroll;
      window.scrollTo(0, pageScroll);
    });
  }

  // Настройки перерисовываются только по явному поводу: иначе при каждом изменении состояния
  // пропадал бы текст, который пользователь печатает в полях.
  function paintSettings(force = false) {
    els.settings.hidden = !ui.settings;
    // Результат пикера (выбор элемента на странице чата) — повод перерисовать настройки
    // и без явного force: селектор дописывается в черновик, не затирая набранный текст.
    if (ui.settings && state.pickerResult && state.pickerResult.seq !== ui.pickerSeen) force = true;
    if (!ui.settings || !force) return;
    const s = state.settings;
    const repaint = repaintSettings;
    const number = (value, onChange, extra = {}) => h('input', { type: 'number', value: String(value), onchange: (event) => onChange(Number(event.target.value)).then(repaint), ...extra });
    // Прокси: галочка и адрес независимы — галочку можно включить до заполнения адреса,
    // поля появляются сразу с подсказкой. Не сохраняется только испорченный непустой
    // адрес (нормализация его всё равно отбросила бы) — панель объясняет это текстом.
    // Без валидного адреса прокси не заработает и так: хост его не применит.
    const saveProxy = (patch) => {
      const next = { ...state.settings, ...patch };
      const url = (next.proxyUrl ?? '').trim();
      if (url !== '' && !/^https?:\/\/\S+$/.test(url)) {
        ui.proxyProblem = 'Адрес прокси должен начинаться с http:// или https:// (например, http://127.0.0.1:8080) и не содержать пробелов — такой адрес не сохраняется.';
      } else {
        ui.proxyProblem = '';
      }
      engine.updateSettings(patch).then(repaint);
    };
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
      // Результат пикера (кнопка рядом с полем) кладётся в черновик один раз — по номеру выбора.
      if (state.pickerResult && state.pickerResult.seq !== ui.pickerSeen) {
        const picked = state.pickerResult;
        ui.pickerSeen = picked.seq;
        if (picked.field === 'hideSelectors') draft.hideSelectors = draft.hideSelectors ? `${draft.hideSelectors}, ${picked.selector}` : picked.selector;
        else if (picked.field === 'sendSel') draft.sendSel = picked.selector;
      }
      const editorPick = (pickField) => button('выбрать', `editor-pick-${pickField}`, () => engine.pickAnchor({ mode: 'editor', field: pickField, url: draft.url, profileId: draft.isNew ? '' : draft.id }), { class: 'secondary' });
      const input = (key, extra = {}) => h('input', { type: 'text', value: String(draft[key] ?? ''), name: key, oninput: (event) => {
        draft[key] = event.target.value;
      }, ...extra });
      const pick = (key, options) => select(options, draft[key], (value) => {
        draft[key] = value;
      }, { name: key });
      const saveRow = h('div', { class: 'row' },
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
        }));
      // Новое подключение — короткая форма: достаточно названия и адреса, тонкие настройки
      // делаются потом кнопкой «Изменить». У существующего подключения форма полная:
      // все поля видны сразу, скрытие — рядом с кнопкой выбора.
      if (draft.isNew) {
        return h('div', { class: 'editor' },
          field('Название', input('name')),
          field('Адрес сайта чата', input('url', { placeholder: 'https://…' })),
          h('div', { class: 'hint', text: 'Этого достаточно: поле ввода и кнопка отправки найдутся сами. Остальное — после сохранения: кнопка «Изменить» у подключения откроет полную форму со скрытием элементов; якорь — в главном меню, подменю «Якорь» под списком подключений.' }),
          saveRow,
          draft.problem ? h('div', { class: 'step-error', text: draft.problem }) : null);
      }
      return h('div', { class: 'editor' },
        field('Название', input('name')),
        field('Адрес сайта чата', input('url', { placeholder: 'https://…' })),
        // Скрытие элементов («наш uBlock») выбирается кликом по странице чата — кнопка
        // выбора прикреплена к полю. Якорь — в главном меню: подменю «Якорь» под
        // списком подключений. Усилителей больше нет (Раунд 54): поле ввода и кнопка
        // отправки ищутся автоматически, ответы парсятся по видимому тексту.
        field('Скрывать элементы (CSS-селекторы)', h('div', { class: 'field-inline' }, input('hideSelectors'), editorPick('hideSelectors')), 'Несколько селекторов через запятую, в одну строку; применяется только к этому подключению. Кнопка «выбрать» дописывает селектор элемента, кликнутого на странице чата: динамические части класса отсекаются, остаётся стабильная. Тот же выбор есть в шапке панели — кнопка «Скрыть».'),
        field('Как вставлять текст', pick('insert', [['cdp', 'как набор с клавиатуры (средствами браузера)'], ['dom', 'прямой записью в поле']])),
        field('Как нажимать «Отправить»', pick('send', [['enter', 'клавишей Enter (запасная — кнопка)'], ['click', 'кнопкой отправки (запасной — Enter)'], ['button', 'только кнопкой, без запасного Enter']]), 'ChatHands сам отправляет вставленный текст. «Enter» и «кнопкой отправки» — основной способ; не сработал — пробуется запасной. «Только кнопкой» — для сайтов, где Enter вставляет перенос строки или не отправляет.'),
        field('Кнопка отправки (CSS-селектор)', h('div', { class: 'field-inline' }, input('sendSel'), editorPick('sendSel')), 'Уточнение для автопоиска: нажмите «выбрать» и кликните на странице чата кнопку отправки — она появляется, когда в поле есть текст (на некоторых сайтах она похожа на кнопку-якорь, но сменяет голосовой набор только после ввода). Пусто — кнопка ищется рядом с полем ввода автоматически.'),
        field('Пауза тишины, мс', input('quietMs'), 'Сколько страница должна не меняться, чтобы считать ответ ИИ законченным (300–20000).'),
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
        saveRow,
        draft.problem ? h('div', { class: 'step-error', text: draft.problem }) : null);
    };

    // Текст под полями прокси: либо ответ на испорченный адрес из saveProxy, либо
    // постоянное напоминание, пока прокси включён без корректного адреса.
    const proxyNote = ui.proxyProblem || (s.proxyEnabled && !/^https?:\/\/\S+$/.test((s.proxyUrl ?? '').trim())
      ? 'Прокси включён, но адрес пуст — впишите его в поле «Адрес прокси» (например, http://127.0.0.1:8080), иначе браузер пойдёт в интернет напрямую.'
      : '');

    replace(els.settings,
      h('div', { class: 'card-title', text: 'Настройки' }),
      h('div', { class: 'card-title', text: 'Внешний вид' }),
      field(`Масштаб интерфейса: ${s.uiScale}%`, h('input', { type: 'range', min: '80', max: '130', step: '5', value: String(s.uiScale), name: 'uiScale', dataset: { act: 'ui-scale' }, onchange: (event) => engine.updateSettings({ uiScale: Number(event.target.value) }).then(repaint) }), 'Изменяет общий размер элементов панели (80–130%).'),
      field(`Размер шрифта: ${s.fontSize} px`, h('input', { type: 'range', min: '12', max: '20', step: '1', value: String(s.fontSize), name: 'fontSize', dataset: { act: 'font-size' }, onchange: (event) => engine.updateSettings({ fontSize: Number(event.target.value) }).then(repaint) }), 'Базовый размер текста (12–20 px).'),
      h('div', { class: 'card-title' },
        h('span', { text: 'Экспериментальные функции' }),
        helpDot('Экспериментальные функции', 'Функции пока тестируются. Включите галочку и выберите сценарий кнопкой ниже — «Общение моделей». Снятие галочки возвращает обычный режим задач и останавливает идущий диалог.')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.experimentalModes, name: 'experimentalModes', dataset: { act: 'experimental-modes' }, onchange: (event) => {
        if (!event.target.checked) engine.stopDialogue();
        engine.updateSettings({ experimentalModes: event.target.checked, interactionMode: event.target.checked ? s.interactionMode : 'tasks' }).then(repaint);
      } }), h('span', { text: 'Показывать экспериментальные сценарии' })),
      s.experimentalModes ? h('div', { class: 'experimental-scenarios' },
        h('div', { class: 'row wrap' },
          button('Общение моделей', 'scenario-dialogue-setting', () => engine.updateSettings({ interactionMode: 'dialogue' }).then(repaint), { class: s.interactionMode === 'dialogue' ? 'pressed' : '' }))) : null,
      h('div', { class: 'card-title', text: 'Запуск программ' }),
      // Переключатель «Полного доверия» живёт в настройках, чтобы не выбиваться из общего
      // интерфейса; карточка режима при изменении перерисуется сама (fullTrust в её сигнатуре).
      // Подробности о том, что именно меняет «Полное доверие», спрятаны в кружочке «?».
      h('div', { class: 'row', style: 'gap:6px;align-items:center' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.hello.fullTrust, name: 'fullTrust', dataset: { act: 'full-trust' }, onchange: (event) => engine.setFullTrust(event.target.checked).then(() => {
          repaint();
          render();
        }) }), h('span', { text: 'Полное доверие' })),
        helpDot('Полное доверие', state.hello.elevated
          ? 'Окно Windows перед запуском команды показываться не будет; панель при этом спрашивает за каждый запуск — вы видите, что именно ИИ выполняет. Команды идут с правами администратора и рабочей папкой не ограничены. Включение подтверждается окном Windows.'
          : 'Команды run выполняются совсем без подтверждений — ни в панели, ни окном Windows. Это действует в режиме «Авто» при правиле запуска «С подтверждением»; в «Ручном» и «Полуавто» панель по-прежнему спрашивает. Включение подтверждается окном Windows.')),
      h('div', { class: 'card-title' },
        h('span', { text: 'Данные встроенного браузера' }),
        helpDot('Данные встроенного браузера', 'Кэш и данные сайтов очищаются сразу для всех подключений. Может потребоваться повторный вход в аккаунты; настройки ChatHands и рабочая папка сохраняются. Кнопка ниже стирает cookies, кэш, историю и другие данные всех сайтов — это нельзя отменить.')),
      button('Очистить кэш и данные сайтов', 'clear-browser-data', () => {
        if (state.running || state.pending > 0 || state.ask) {
          engine.clearBrowserData();
          return;
        }
        askConfirm('Очистить cookies, кэш, историю и другие данные всех сайтов? Из аккаунтов потребуется войти заново. Это нельзя отменить.', () => engine.clearBrowserData());
      }, { class: 'danger-soft' }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.autoClearOnProfileChange, name: 'autoClearOnProfileChange', onchange: (event) => engine.updateSettings({ autoClearOnProfileChange: event.target.checked }) }), h('span', { text: 'Очищать карточки при смене подключения к ИИ' })),
      field('Новые окна, которые открывает сайт', select(Object.entries(POPUPS), s.popups, (value) => engine.updateSettings({ popups: value }), { name: 'popups' })),
      field('Блоков подряд без вашего участия', number(s.maxAutoTurns, (value) => engine.updateSettings({ maxAutoTurns: value }), { min: '1', max: '200', name: 'maxAutoTurns' }), 'После этого числа следующий блок будет ждать нажатия «Выполнить».'),
      field('Язык инструкции для ИИ', select([['ru', 'русский'], ['en', 'английский']], s.lang, (value) => engine.updateSettings({ lang: value }), { name: 'lang' })),
      h('div', { class: 'card-title' },
        h('span', { text: 'Прокси' }),
        helpDot('Прокси', 'Встроенный браузер ходит в интернет через указанный HTTP-прокси: и страницы чатов, и всё, что сайты открывают сами. Панель и локальные файлы работают мимо прокси всегда. Галочку можно включить сразу — поля появятся, адрес впишете следом. Если прокси запрашивает логин и пароль, они подставляются сами, без окна запроса. Изменения вступают в силу по кнопке «Применить»: страницы перезагружаются, перезапуск ChatHands не нужен.')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.proxyEnabled, name: 'proxyEnabled', onchange: (event) => saveProxy({ proxyEnabled: event.target.checked }) }), h('span', { text: 'Использовать HTTP-прокси' })),
      h('div', { class: 'row' },
        button('Применить', 'proxy-apply', () => engine.applyProxy(), { title: 'Пересоздаёт страницы с новыми настройками прокси. Перезапуск ChatHands не нужен.' }),
        h('span', { class: 'hint', text: 'Страницы перезагрузятся: чат откроется заново, панель обновится. Перезапуск ChatHands не нужен.' })),
      s.proxyEnabled ? [
        field('Адрес прокси', h('input', { type: 'text', name: 'proxyUrl', value: s.proxyUrl, placeholder: 'http://адрес:порт', onchange: (event) => saveProxy({ proxyUrl: event.target.value }) }), 'Например: http://127.0.0.1:8080. Логин и пароль в адрес вписывать не нужно — для них есть отдельные поля.'),
        field('Логин прокси', h('input', { type: 'text', name: 'proxyUser', value: s.proxyUser, onchange: (event) => saveProxy({ proxyUser: event.target.value }) }), 'Пусто, если прокси не запрашивает логин.'),
        field('Пароль прокси', h('input', { type: 'password', name: 'proxyPass', value: s.proxyPass, onchange: (event) => saveProxy({ proxyPass: event.target.value }) }), 'Хранится вместе с остальными настройками в папке данных, как и входы на сайты.'),
        proxyNote ? h('div', { class: 'step-error', text: proxyNote }) : null,
      ] : null,
      h('div', { class: 'card-title', text: 'Подключения' }),
      ui.editing ? editor() : [
        h('div', { class: 'row' },
          h('span', { text: 'Сортировка:' }),
          select([['added', 'по дате добавления'], ['name', 'по имени']], s.profileSort, (value) => engine.updateSettings({ profileSort: value }).then(repaint), { name: 'profileSort' })),
        sortedProfiles(s.profileSort).map(profileRow),
        h('div', { class: 'row wrap' },
          button('Добавить', 'profile-add', () => {
            ui.editing = { id: '', name: '', url: 'https://', sendSel: '', anchorSel: '', hideSelectors: '', insert: 'cdp', send: 'enter', quietMs: 1500, added: Date.now(), isNew: true };
            repaint();
          }, { class: 'primary' }),
          button('Вернуть стандартный список', 'profile-reset', () => engine.resetProfiles().then(repaint), { class: 'warning' })),
      ],
      h('div', { class: 'card-title', text: 'Заготовки сообщений' }),
      // Правка существующей заготовки: та же форма, что у добавления, но с предзаполненными
      // полями; черновик живёт в ui, поэтому перерисовка набранный текст не теряет.
      state.prompts.map((prompt, index) => h('div', { class: 'row profile-row' },
        h('span', { class: 'grow', title: prompt.text, text: prompt.title }),
        button('Изменить', 'prompt-edit', () => {
          ui.promptDraft = { index, title: prompt.title, text: prompt.text };
          repaint();
        }, { class: 'ghost' }),
        button('Удалить', 'prompt-delete', () => engine.savePrompts(state.prompts.filter((_, i) => i !== index)).then(repaint), { class: 'danger-soft' }))),
      ui.promptDraft.index >= 0 ? h('div', { class: 'hint', text: `Правка заготовки «${ui.promptDraft.title || 'без названия'}».` }) : null,
      field('Название', h('input', { type: 'text', name: 'promptTitle', value: ui.promptDraft.title, oninput: (event) => {
        ui.promptDraft.title = event.target.value;
      } })),
      field('Текст', h('textarea', { rows: 3, name: 'promptText', value: ui.promptDraft.text, oninput: (event) => {
        ui.promptDraft.text = event.target.value;
      } })),
      h('div', { class: 'row' },
        button(ui.promptDraft.index >= 0 ? 'Сохранить заготовку' : 'Добавить заготовку', 'prompt-save', () => {
          const text = ui.promptDraft.text.trim();
          if (!text) return;
          const item = { title: ui.promptDraft.title.trim(), text };
          const list = [...state.prompts];
          if (ui.promptDraft.index >= 0 && ui.promptDraft.index < list.length) list[ui.promptDraft.index] = item;
          else list.push(item);
          engine.savePrompts(list).then(() => {
            ui.promptDraft = { index: -1, title: '', text: '' };
            repaint();
          });
        }, { class: 'primary' }),
        ui.promptDraft.index >= 0 ? button('Отмена', 'prompt-cancel', () => {
          ui.promptDraft = { index: -1, title: '', text: '' };
          repaint();
        }, { class: 'ghost' }) : null),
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
    // Новая карточка подтверждения: показываем её, а не прежнее место страницы.
    // Вставка карточки сдвигает содержимое, из-за чего восстановленная прокрутка
    // уезжает наверх мимо вопроса — прокручиваем к карточке, когда она не видна целиком.
    if ((state.ask?.uid ?? '') !== lastAskUid) {
      lastAskUid = state.ask?.uid ?? '';
      const askEl = root.querySelector('.ask');
      if (askEl) {
        const rect = askEl.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) askEl.scrollIntoView({ block: 'center' });
      }
    }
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
