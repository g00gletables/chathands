// Доставка текста в чат: дождаться, что модель ответила и сайт ждёт ввода (приметы покоя
// и кнопка-якорь при пустом поле) → вставить → проверить, что в поле оказался именно этот
// текст → отправить. Диалог — не перебивание: пока модель отвечает, в поле не вставляется
// ни символ. Каждый шаг проверяется чтением поля, ничего не делается «вслепую».
import { insertText, pressEnter } from './cdpinput.js';

const strip = (text) => String(text ?? '').replace(/[\s\u00a0\u200b\ufeff]+/g, '');
const alnum = (text) => String(text ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
const unnumbered = (text) => String(text ?? '').replace(/^[ \t]*\d{1,3}[.)][ \t]+/gm, '');

/**
 * Сколько секунд ждать «активации» якоря, когда он на месте, но не активен, а примет
 * генерации на странице нет. Покой вида «кнопка отправки постоянно видна и неактивна
 * при пустом поле» (обновлённый Qwen) — не ответ модели: после запаса доставка идёт
 * по общим приметам.
 */
export const ANCHOR_GRACE_MS = 15000;

/**
 * В поле оказался именно наш текст? Пробелы и переводы строк не в счёт. Редакторы некоторых
 * сайтов на лету превращают разметку в оформление (``` — в блок кода, «1.» в начале строки —
 * в нумерованный список), и служебные знаки из текста пропадают. Поэтому допускается и такое
 * совпадение: все буквы и цифры те же и в том же порядке (кроме номеров в начале строк), а
 * пропало не больше десятой части знаков.
 */
export function sameText(actual, expected) {
  const got = strip(actual);
  const want = strip(expected);
  if (got === want) return true;
  if (!want.length || got.length < want.length * 0.9 || got.length > want.length * 1.02) return false;
  const seen = alnum(actual);
  return seen === alnum(expected) || seen === alnum(unnumbered(expected));
}

/**
 * @param {object} deps
 * @param {{call: Function}} deps.host
 * @param {(op: string, payload?: object) => Promise<object>} deps.agent поручение сценарию страницы чата
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {(message: string) => void} [deps.log] журнал панели: на каком шаге доставка стоит.
 *   Без него ожидания молчат, и «почему ничего не отправляется» остаётся загадкой.
 */
export function createChatLink({ host, agent, sleep, log = () => {} }) {
  const fail = (reason, message, extra = {}) => ({ ok: false, reason, message, ...extra });
  // Память о «вечном покое»: якорь, который однажды простоял весь запас неактивным без
  // примет генерации (обновлённый Qwen держит неактивную «отправить» при пустом поле
  // всегда), больше не держит доставку до конца сессии панели — иначе каждая отправка
  // платила бы ANCHOR_GRACE_MS заново, и отправка становилась бы «очень долгой».
  // Якорь снова стал активен — кнопка умеет сигнализировать, память снимается.
  let anchorRestDormant = false;

  // Порядок попыток отправки. «Enter» и «кнопка» — основной способ и запасной;
  // «только кнопкой» — без запасного Enter: для сайтов, где Enter вставляет перенос
  // строки или не отправляет (а старое значение «none» из забытых профилей — тоже оно).
  const sendOrder = (send) => (send === 'button' ? ['click'] : send === 'click' ? ['click', 'enter'] : ['enter', 'click']);

  /**
   * @param {string} text
   * @param {{profile: object, force?: boolean, sealed?: boolean}} options
   *   force — «Отправить только команду»: набранный пользователем текст в поле
   *   стирается (сайт получает события, как при ручном удалении), и в пустое поле
   *   вставляется команда. Без force занятое поле останавливает доставку.
   *   sealed — модель сама объявила конец ответа маркером (@@END), страница подтвердила:
   *   приметы покоя (кнопка «остановить генерац», кнопка-якорь) пропускаются — они
   *   ничего не добавляют, а на сайтах вроде обновлённого Qwen якорь после ответа
   *   подолгу не активен, и доставка стояла на нём до 15 секунд после готового ответа.
   * @returns {Promise<{ok: boolean, sent?: boolean, reason?: string, message?: string, inserted?: boolean}>}
   */
  async function deliver(text, { profile, force = false, sealed = false }) {
    // Одно объединённое ожидание ДО любых изменений на странице: сайт не должен
    // генерировать ответ, кнопка-якорь (если задана) — быть на месте и активна, поле
    // ввода — быть найдено. Раньше это были две отдельные проверки: сначала 90 секунд
    // ждали, пока исчезнет кнопка «остановить генерац», — но на странице, которая ещё
    // грузится, такой кнопки нет, и цикл выходил сразу. После этого prepare вызывался
    // без ожидания и падал с no_composer, потому что UI чата ещё не отрисован.
    // Теперь все условия в одном цикле.
    const anchorSel = typeof profile.anchorSel === 'string' ? profile.anchorSel.trim() : '';
    let state;
    const waited = new Set(); // каждый повод ожидания в журнал попадает один раз за доставку
    const note = (key, message) => { if (!waited.has(key)) { waited.add(key); log(message); } };
    for (let elapsed = 0; elapsed < 90000; elapsed += 500) {
      try {
        if (sealed) {
          // Модель сама объявила конец ответа маркером (@@END ниже нашего сообщения):
          // ждать примет покоя не нужно, проверяется только готовность поля ввода.
          note('sealed', 'доставка: маркер конца ответа уже на странице — вставляю, не дожидаясь примет покоя');
        } else {
          const activity = await agent('isGenerating');
          if (activity.generating) {
            if (elapsed >= 89500) return fail('generation_busy', 'сайт продолжает генерировать ответ; текст не вставлен, попробуйте позже');
            note('gen', 'доставка: жду, пока сайт закончит генерацию ответа');
            await sleep(500);
            continue;
          }
          // Якорь — кнопка состояния покоя при ПУСТОМ поле: на сайтах это кнопка отправки
          // или, чаще, кнопка голосового набора; какая именно — не важно, это просто
          // селектор. Ждём её ДО вставки: увидели якорь — значит, модель ответила и сайт
          // ждёт ввода, только теперь вставляем текст. Порядок «сначала вставить, потом
          // проверить» был бы перебиванием: приметы генерации сайт показывает не всегда,
          // и текст оказался бы в поле, пока модель ещё пишет. После вставки якорь уже не
          // проверяется — у кнопки этого состояния в поле с текстом другой вид или её нет
          // совсем (голосовой набор сменяется кнопкой отправки).
          // Ждём только якорь, который реально есть на странице (скрыт или не активен —
          // модель отвечает). Если селектор не находит кнопку вовсе (сайт обновился,
          // переставил разговор без перезагрузки), якорь ничего сказать не может —
          // застревать и падать из-за него нельзя: на GPT устаревший якорь молча
          // терял ответы. Дальше решают приметы генерации и готовность поля ввода.
          // Есть и третий вид покоя: кнопка ПОСТОЯННО на месте, но при пустом поле
          // не активна (обновлённый Qwen сменил голосовой набор на вечно видную
          // неактивную отправку). Примет генерации к этому моменту уже нет (они
          // проверяются выше), поэтому ждать «активации» все 90 секунд — значит молча
          // терять каждое сообщение после первого. Такой якорь ждёт свой запас и
          // дальше доставка идёт по общим приметам, как при отсутствующем якоре;
          // простой запаса запоминается на сессию (anchorRestDormant), чтобы КАЖДАЯ
          // следующая отправка не платила его заново — иначе «отправка очень долгая».
          if (anchorSel && !anchorRestDormant) {
            const anchor = await agent('anchorReady', { sel: anchorSel });
            if (anchor.ready) {
              anchorRestDormant = false; // кнопка активна — умеет сигнализировать, память о вечном покое снята
            } else if (anchor.why !== 'absent' && anchor.why !== 'invalid') {
              if (elapsed >= ANCHOR_GRACE_MS) {
                anchorRestDormant = true; // вечный покой запомнен: дальше эта сессия не платит за него заново
                note('anchor-skip', 'доставка: якорь долго не активен без примет генерации — продолжаю по общим приметам (запомнено на сессию)');
              } else {
                note('anchor', 'доставка: жду, пока кнопка-якорь станет активна (модель ещё отвечает, либо якорь выбран неверно)');
                await sleep(500);
                continue;
              }
            }
          }
        }
        state = await agent('prepare');
        if (state.found) break;
        note('composer', 'доставка: жду, пока на странице появится поле ввода');
      } catch {
        return fail('no_agent', 'страница чата не отвечает (она ещё загружается или сайт не открыт)');
      }
      if (elapsed >= 89500) return fail('no_composer', 'поле ввода так и не появилось на странице');
      await sleep(500);
    }
    if (!state || !state.found) return fail('no_composer', 'на странице не найдено поле ввода');
    if (!state.empty) {
      if (!force) return fail('composer_busy', 'в поле ввода уже есть текст');
      // «Отправить только команду»: поле очищается до вставки — набранный текст
      // удаляется целиком, проверяется чтением, и только затем идёт обычная вставка.
      let cleared = false;
      try {
        const done = await agent('insert', { text: '' });
        cleared = Boolean(done?.ok);
        if (cleared) {
          await sleep(150);
          cleared = strip((await agent('read')).text) === '';
        }
      } catch {
        cleared = false;
      }
      if (!cleared) return fail('composer_busy', 'в поле ввода уже есть текст, и очистить его не удалось');
    }

    // Вставка. Способ «как с клавиатуры» выполняет браузер через хост; текст идёт в тот
    // элемент, где фокус. Страница могла пересобрать редактор (так делает Qwen после
    // ответа) и сбросить фокус между «фокус» и «вставить», поэтому попытка повторяется:
    // фокус → вставка → проверка поля. Если так вставить не вышло, текст записывается
    // в поле напрямую.
    let viaBrowser = false;
    if (profile.insert !== 'dom') {
      for (let attempt = 0; attempt < 3 && !viaBrowser; attempt += 1) {
        try {
          await host.call('chat.focus');
          await agent('focus');
          await insertText(host, text);
          await sleep(150);
          const probe = await agent('read');
          viaBrowser = strip(probe.text) !== '';
        } catch {
          viaBrowser = false;
        }
      }
    }
    try {
      if (!viaBrowser) {
        log('доставка: вставка средствами браузера не удалась — записываю текст в поле напрямую');
        const done = await agent('insert', { text });
        if (!done.ok) return fail('insert_failed', 'не удалось вставить текст в поле ввода');
        await sleep(150);
      }
      const check = await agent('read');
      // Повторной вставки нет: если в поле оказалось что-то другое, решает пользователь.
      if (!sameText(check.text, text)) return fail('insert_mismatch', 'после вставки в поле оказался другой текст', { inserted: strip(check.text) !== '' });
    } catch {
      return fail('no_agent', 'страница чата перестала отвечать во время вставки');
    }
    // Отправка: сначала основной способ, затем запасной (кроме «только кнопкой»).
    return sendComposer(sendOrder(profile.send), text, profile);
  }

  /**
   * Нажать «Отправить» и убедиться, что сообщение ушло. Поле опустело — ушло;
   * поле ещё держит текст, но примета сообщения уже видна в разговоре (текст страницы
   * БЕЗ поля ввода) — тоже ушло: некоторые сайты (например, Gemini) несколько секунд
   * держат текст в поле после отправки, и нажатие запасного способа в это время даёт
   * дубликат — то самое двоение из боевых тестов. Только когда оба признака не сбылись,
   * пробуется запасной способ.
   * @param {string[]} order способы по порядку
   * @param {string=} expected вставленный текст (для приметы); без него берётся то, что в поле
   * @param {object=} profile подключение (нужен перепечатке: способ вставки)
   */
  async function sendComposer(order, expected, profile) {
    let current = '';
    try {
      current = String((await agent('read'))?.text ?? '');
    } catch {
      return fail('no_agent', 'страница чата не отвечает');
    }
    if (!strip(current)) return fail('composer_empty', 'поле ввода пустое — отправлять нечего');
    const primetaText = expected === undefined ? current : expected;
    // Короткому тексту приметы нет: его начало слишком часто встречается в разговоре.
    const canPrimeta = strip(primetaText).length >= 60;
    // Сайт мог не зарегистрировать вставленный текст: редактор пересобран (так делает
    // Qwen после ответа), поле занято генерацией, прямая запись игнорируется. Тогда
    // кнопка отправки остаётся неактивной (сценарий отвечает why: 'disabled'), Enter
    // ничего не делает, а текст в поле формально есть. Текст перепечатывается средствами
    // браузера — как настоящий ввод с клавиатуры, его сайт не игнорирует.
    const retype = async () => {
      const body = typeof expected === 'string' && strip(expected) ? expected : current;
      if (!strip(body)) return false;
      log('доставка: сайт не принял вставленный текст — перепечатываю средствами браузера');
      try {
        await agent('insert', { text: '' }); // очистить поле, чтобы не задвоить
        await sleep(100);
      } catch {
        // очистка не удалась — всё равно пробуем перепечатать
      }
      if (!profile || profile.insert !== 'dom') {
        try {
          await host.call('chat.focus');
          await agent('focus');
          await insertText(host, body);
          await sleep(150);
          const probe = await agent('read');
          if (strip(probe.text) !== '') return true;
        } catch {
          // средства браузера недоступны — ниже прямая запись
        }
      }
      try {
        const done = await agent('insert', { text: body });
        if (!done.ok) return false;
        await sleep(150);
        return strip(String((await agent('read'))?.text ?? '')) !== '';
      } catch {
        return false;
      }
    };
    const attempts = [];
    for (const method of order) {
      try {
        if (method === 'enter') {
          await agent('focus');
          await pressEnter(host);
          attempts.push('Enter нажат');
        } else {
          // Кнопка отправки появляется после того, как сайт зарегистрировал вставленный
          // текст (на некоторых сайтах голосовой набор сменяется кнопкой отправки не
          // сразу), — несколько попыток с паузой, прежде чем признать «кнопки нет».
          let done = { ok: false };
          let retyped = false;
          for (let attempt = 0; attempt < 5 && !done.ok; attempt += 1) {
            if (attempt) await sleep(300);
            done = await agent('click');
            // Кнопка есть, но не активна, или сайт сбросил поле: текст не зарегистрирован.
            // Один раз перепечатываем и продолжаем нажимать.
            if (!done.ok && (done.why === 'disabled' || done.why === 'empty') && !retyped) {
              retyped = true;
              if (!(await retype())) attempts.push('перепечатать не удалось');
            }
          }
          if (!done.ok) {
            attempts.push(done.why === 'disabled' ? 'кнопка отправки не активна (сайт не зарегистрировал текст)'
              : done.why === 'empty' ? 'поле опустело — сайт сбросил вставленный текст'
              : 'кнопка отправки не найдена');
            continue;
          }
          attempts.push('клик по кнопке');
        }
        for (let poll = 0; poll < 30; poll += 1) {
          await sleep(200);
          let now = '';
          try {
            now = String((await agent('read'))?.text ?? '');
          } catch {
            return fail('no_agent', 'страница чата перестала отвечать при отправке');
          }
          if (!strip(now)) return { ok: true, sent: true };
          if (canPrimeta && poll >= 1) {
            try {
              const probe = await agent('sentCheck', { text: primetaText });
              if (probe && probe.sent) return { ok: true, sent: true };
            } catch {
              // примету спросить не удалось — решает опустение поля
            }
          }
        }
        attempts.push(`поле не опустело после ${method === 'enter' ? 'Enter' : 'клика'}`);
      } catch (err) {
        attempts.push(`${method} — ошибка: ${String(err?.message ?? err).slice(0, 80)}`);
      }
    }
    return fail('send_failed', `текст в поле, но отправка не сработала: ${attempts.join('; ')}. Возможно, сайт ещё отвечает или сменил интерфейс — попробуйте отправить вручную (текст уже в поле) или измените способ отправки в настройках профиля.`, { inserted: true });
  }

  /**
   * Дописать текст к тому, что уже есть в поле ввода. С профилем — это кнопка
   * «Отправить вместе с текстом»: клик по ней и есть приказ «отправить», поэтому
   * после дописывания сообщение отправляется само. Не получилось — текст остаётся
   * в поле, отправляет пользователь.
   */
  async function append(text, { profile: profileArg } = {}) {
    try {
      const done = await agent('append', { text });
      if (!done.ok) return fail('insert_failed', 'не удалось дописать текст в поле ввода');
    } catch {
      return fail('no_agent', 'страница чата не отвечает');
    }
    await sleep(150);
    if (!profileArg) return { ok: true };
    return sendComposer(sendOrder(profileArg.send), undefined, profileArg);
  }

  return { deliver, append, sendComposer, sendOrder };
}
