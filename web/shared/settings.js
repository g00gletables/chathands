// Настройки панели. Испорченные или неизвестные значения заменяются значениями по умолчанию.
export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'manual', // manual | semi | auto
  lang: 'ru', // язык инструкции для ИИ: ru | en
  profileId: 'chatgpt',
  panelWidth: 35, // устаревшая настройка для миграции; фактическая ширина хранится в config.ini
  uiScale: 100, // масштаб интерфейса, проценты
  fontSize: 14, // базовый размер шрифта, пиксели
  chatFontSize: 14, // размер текста ленты диалога, пиксели
  experimentalModes: false,
  interactionMode: 'tasks', // tasks | dialogue
  dialogueProfileA: 'chatgpt',
  dialogueProfileB: 'claude',
  dialoguePauseSeconds: 1,
  dialogueIsCouncil: false, // режим Совета внутри диалога
  dialogueMaxTurns: 20, // лимит ответов для обычного диалога (Совет использует councilReplies)
  councilReplies: 2, // Совет: ответов у каждой модели — всегда чётное (2–20), роли и реплики делятся поровну
  councilRoles: false, // Совет: противоположные роли со сменой (защита «за» ↔ оппонент)
  autoClearOnProfileChange: true,
  profileSort: 'added', // сортировка подключений в списке: added — по дате добавления, name — по имени
  maxAutoTurns: 20, // сколько блоков подряд выполнять без участия пользователя
  popups: 'window', // новые окна сайта: window | browser | same
  proxyEnabled: false, // трафик встроенного браузера через HTTP-прокси (действует после перезапуска)
  proxyUrl: '', // адрес прокси: http://адрес:порт
  proxyUser: '', // логин прокси, если он их запрашивает
  proxyPass: '', // пароль прокси, если он их запрашивает
  introDone: false,
});

export function normalizeSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const number = (value, low, high, fallback) => (Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Math.round(Number(value)))) : fallback);
  // Ответов у каждой модели — чётное число (поровну между ролями); нечётное округляется вверх.
  const even = (value) => (value % 2 === 1 ? value + 1 : value);
  // Миграция со старых раздельных ключей councilRepliesA/B: берём большее и округляем до чётного.
  const legacyCouncilReplies = even(Math.min(20, Math.max(Number(source.councilRepliesA) || 0, Number(source.councilRepliesB) || 0, 2)));
  const experimentalModes = source.experimentalModes === true;
  // Прокси: адрес — http(s) без пробелов, испорченный отбрасывается. Галочка живёт своей
  // жизнью: её можно включить до заполнения адреса (поля появляются сразу), сбрасывать за
  // пользователя нельзя. Прокси «вполсилы» не случится: хост включает прокси только когда
  // галочка стоит И адрес валиден (проверка в LoadProxySettings).
  const proxyUrl = typeof source.proxyUrl === 'string' ? source.proxyUrl.trim().slice(0, 200) : '';
  const proxyUrlOk = /^https?:\/\/\S+$/.test(proxyUrl);
  return {
    mode: ['manual', 'semi', 'auto'].includes(source.mode) ? source.mode : DEFAULT_SETTINGS.mode,
    lang: source.lang === 'en' ? 'en' : 'ru',
    profileId: typeof source.profileId === 'string' && (source.profileId === '' || /^[a-z0-9-]{1,60}$/.test(source.profileId)) ? source.profileId : DEFAULT_SETTINGS.profileId,
    panelWidth: number(source.panelWidth, 20, 60, DEFAULT_SETTINGS.panelWidth),
    uiScale: number(source.uiScale, 80, 130, DEFAULT_SETTINGS.uiScale),
    fontSize: number(source.fontSize, 12, 20, DEFAULT_SETTINGS.fontSize),
    chatFontSize: number(source.chatFontSize, 10, 24, DEFAULT_SETTINGS.chatFontSize),
    experimentalModes,
    interactionMode: experimentalModes && ['tasks', 'dialogue'].includes(source.interactionMode) ? source.interactionMode : DEFAULT_SETTINGS.interactionMode,
    dialogueIsCouncil: source.dialogueIsCouncil === true,
    dialogueMaxTurns: number(source.dialogueMaxTurns, 1, 200, DEFAULT_SETTINGS.dialogueMaxTurns),
    dialogueProfileA: typeof source.dialogueProfileA === 'string' && /^[a-z0-9-]{1,40}$/.test(source.dialogueProfileA) ? source.dialogueProfileA : DEFAULT_SETTINGS.dialogueProfileA,
    dialogueProfileB: typeof source.dialogueProfileB === 'string' && /^[a-z0-9-]{1,40}$/.test(source.dialogueProfileB) ? source.dialogueProfileB : DEFAULT_SETTINGS.dialogueProfileB,
    dialoguePauseSeconds: number(source.dialoguePauseSeconds, 1, 300, DEFAULT_SETTINGS.dialoguePauseSeconds),
    councilReplies: even(number(source.councilReplies, 2, 20, legacyCouncilReplies)),
    councilRoles: source.councilRoles === true,
    autoClearOnProfileChange: source.autoClearOnProfileChange !== false,
    profileSort: source.profileSort === 'name' ? 'name' : 'added',
    maxAutoTurns: number(source.maxAutoTurns, 1, 200, DEFAULT_SETTINGS.maxAutoTurns),
    popups: ['window', 'browser', 'same'].includes(source.popups) ? source.popups : DEFAULT_SETTINGS.popups,
    proxyEnabled: source.proxyEnabled === true,
    proxyUrl: proxyUrlOk ? proxyUrl : '',
    proxyUser: typeof source.proxyUser === 'string' ? source.proxyUser.slice(0, 100) : '',
    proxyPass: typeof source.proxyPass === 'string' ? source.proxyPass.slice(0, 100) : '',
    introDone: source.introDone === true,
  };
}

/** Текст из хранилища → настройки. */
export function parseSettings(text) {
  try {
    return normalizeSettings(JSON.parse(text));
  } catch {
    return normalizeSettings(null);
  }
}
