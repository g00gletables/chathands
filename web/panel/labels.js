// Подписи панели.
export const STATUS = Object.freeze({
  queued: 'в очереди',
  waiting: 'ждёт решения',
  running: 'выполняется',
  done: 'выполнен',
  failed: 'ошибка',
  rejected: 'отклонён',
  invalid: 'неверный блок',
  stopped: 'остановлен',
  own: 'из вашего сообщения',
  history: 'старый блок',
  duplicate: 'повтор',
});

export const STEP_MARK = Object.freeze({ pending: '·', running: '▶', ok: '✓', error: '✗', skipped: '–' });

export const RUN_POLICY = Object.freeze({
  deny: { title: 'Выключен', hint: 'Команды run и открытие программ возвращают ИИ ошибку.' },
  ask: { title: 'С подтверждением', hint: 'Панель спрашивает первой (видна команда и контекст). Одиночное «Разрешить» оставляет окно Windows; «Выполнить» и «разрешить всё в этом блоке» идут без него.' },
  allow: { title: 'Без окна подтверждения', hint: 'Окна Windows перед запуском нет. В режиме «Авто в папке» команда из чата выполняется сразу; в «Ручном» и «Полуавто» согласие спрашивает панель.' },
});

export const POPUPS = Object.freeze({
  window: 'в отдельном окне (нужно для входа через Google и подобные службы)',
  browser: 'в обычном браузере',
  same: 'на месте страницы чата',
});

const ACTIONS = Object.freeze({
  'fs.list': 'Посмотреть список файлов',
  'fs.info': 'Посмотреть сведения о файле',
  'fs.read': 'Прочитать файл',
  'fs.write': 'Записать файл',
  'fs.append': 'Дописать в файл',
  'fs.mkdir': 'Создать папку',
  'fs.move': 'Перенести',
  'fs.copy': 'Скопировать',
  'fs.delete': 'Удалить в корзину',
  run: 'Выполнить программу',
  open: 'Открыть',
});

/** Вопрос пользователю о действии: заголовок, предмет и пояснение.
 *  ctx.runPolicy — состояние запуска программ на хосте ('deny' | 'ask' | 'allow').
 *  ctx.fullTrust — включено ли полное доверие (тогда окно Windows не показывается).
 *  ctx.elevated — ChatHands запущен с правами администратора (панель спрашивает за каждый запуск). */
export function describeAction(ask, ctx = {}) {
  const { action, origin } = ask;
  let title = ACTIONS[action.cmd] ?? action.cmd;
  if (action.cmd === 'open' && action.risk === 'url') title = action.paths.length ? 'Открыть страницу в браузере' : 'Открыть ссылку в браузере';
  if (action.cmd === 'open' && action.risk === 'exec') title = 'Открыть файл (для Windows это запуск программы)';
  const subject = action.paths.length ? action.paths.join(' → ') : action.detail;
  const notes = [];
  if (action.paths.length && action.detail) notes.push(action.detail);
  if (action.secret) notes.push('Путь похож на место, где хранят пароли и ключи.');
  if (action.risk === 'url' && !action.paths.length) notes.push('Адрес уйдёт в браузер как есть: в нём могут быть данные, которые ИИ прочитал.');
  if (action.risk === 'exec' && action.cmd === 'run') {
    notes.push(ctx.elevated ? 'Программа запустится с правами администратора и рабочей папкой не ограничена.' : 'Программа работает с вашими правами и рабочей папкой не ограничена.');
    if (ctx.runPolicy === 'ask' && !ctx.fullTrust) {
      // С правами администратора грант на блок запуски не покрывает: панель спрашивает
      // за каждый запуск, и после согласия хост показывает своё окно.
      if (ctx.elevated) notes.push('После вашего согласия хост покажет окно Windows с текстом команды — это второе подтверждение, его требует система безопасности.');
      else notes.push('После «Разрешить» хост покажет окно Windows с текстом команды — второе, независимое подтверждение. «Разрешить всё в этом блоке» снимает и его: без окна Windows пойдут запуски этого блока и следующих командных блоков — до вашего следующего сообщения в чат.');
    } else if (ctx.elevated) notes.push('Окно Windows не показывается (действует «Полное доверие»): после согласия в панели команда запускается сразу.');
  }
  if (origin === 'js') notes.push('Это действие совершает код шага js.');
  return { title, subject, notes };
}
