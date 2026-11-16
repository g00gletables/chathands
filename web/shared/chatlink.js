// Доставка текста в чат: убедиться, что поле ввода пусто → вставить → проверить, что в
// поле оказался именно этот текст → отправить. Ничего не делается «вслепую»: каждый шаг
// проверяется чтением поля.
import { insertText, pressEnter } from './cdpinput.js';

const strip = (text) => String(text ?? '').replace(/[\s\u00a0\u200b\ufeff]+/g, '');
const alnum = (text) => String(text ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
const unnumbered = (text) => String(text ?? '').replace(/^[ \t]*\d{1,3}[.)][ \t]+/gm, '');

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
 */
export function createChatLink({ host, agent, sleep }) {
  const fail = (reason, message, extra = {}) => ({ ok: false, reason, message, ...extra });

  /**
   * @param {string} text
   * @param {{profile: object}} options
   * @returns {Promise<{ok: boolean, sent?: boolean, reason?: string, message?: string, inserted?: boolean}>}
   */
  async function deliver(text, { profile }) {
    // Одно объединённое ожидание: сайт не должен генерировать ответ И поле ввода должно
    // быть найдено. Раньше это были две отдельные проверки: сначала 90 секунд ждали, пока
    // исчезнет кнопка «остановить генерац», — но на странице, которая ещё грузится, такой
    // кнопки нет, и цикл выходил сразу. После этого prepare вызывался без ожидания и падал
    // с no_composer, потому что UI чата ещё не отрисован. Теперь оба условия в одном цикле.
    let state;
    for (let elapsed = 0; elapsed < 90000; elapsed += 500) {
      try {
        const activity = await agent('isGenerating');
        if (activity.generating) {
          if (elapsed >= 89500) return fail('generation_busy', 'сайт продолжает генерировать ответ; текст не вставлен, попробуйте позже');
          await sleep(500);
          continue;
        }
        state = await agent('prepare');
        if (state.found) break;
      } catch {
        return fail('no_agent', 'страница чата не отвечает (она ещё загружается или сайт не открыт)');
      }
      if (elapsed >= 89500) return fail('no_composer', 'поле ввода так и не появилось на странице');
      await sleep(500);
    }
    if (!state || !state.found) return fail('no_composer', 'на странице не найдено поле ввода');
    if (!state.empty) return fail('composer_busy', 'в поле ввода уже есть текст');

    // Вставка. Способ «как с клавиатуры» выполняет браузер через хост; если он не сработал
    // (поле осталось пустым), текст записывается в поле напрямую.
    let viaBrowser = false;
    if (profile.insert !== 'dom') {
      try {
        await host.call('chat.focus');
        await agent('focus');
        await insertText(host, text);
        viaBrowser = true;
      } catch {
        viaBrowser = false;
      }
    }
    try {
      if (viaBrowser) {
        await sleep(150);
        const probe = await agent('read');
        if (strip(probe.text) === '') viaBrowser = false;
      }
      if (!viaBrowser) {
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
    // Отправка: сначала основной способ, затем запасной. Повторно ничего не нажимается,
    // если поле уже опустело.
    const order = profile.send === 'click' ? ['click', 'enter'] : ['enter', 'click'];
    const attempts = [];
    for (const method of order) {
      try {
        if (method === 'enter') {
          await agent('focus');
          await pressEnter(host);
          attempts.push('Enter нажат');
        } else {
          const done = await agent('click');
          if (!done.ok) { attempts.push('кнопка отправки не найдена'); continue; }
          attempts.push('клик по кнопке');
        }
        for (let poll = 0; poll < 25; poll += 1) {
          await sleep(200);
          const now = await agent('read');
          if (strip(now.text) === '') return { ok: true, sent: true };
        }
        attempts.push(`поле не опустело после ${method === 'enter' ? 'Enter' : 'клика'}`);
      } catch (err) {
        attempts.push(`${method} — ошибка: ${String(err?.message ?? err).slice(0, 80)}`);
      }
    }
    return fail('send_failed', `текст в поле, но отправка не сработала: ${attempts.join('; ')}. Возможно, сайт сменил интерфейс — попробуйте кнопку отправки вручную или измените способ отправки в настройках профиля.`, { inserted: true });
  }

  /** Дописать текст к тому, что уже есть в поле ввода (по просьбе пользователя). */
  async function append(text) {
    try {
      const done = await agent('append', { text });
      return done.ok ? { ok: true } : fail('insert_failed', 'не удалось дописать текст в поле ввода');
    } catch {
      return fail('no_agent', 'страница чата не отвечает');
    }
  }

  return { deliver, append };
}
