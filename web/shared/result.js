// Ответ инструмента для ИИ: одна строка «@@PC-RESULT {json}».
export const RESULT_MARK = '@@PC-RESULT';

const STEP_LIMIT = 8000;
const HINT = 'вывод сокращён: читай файл частями (fs.read путь с_строки сколько) или обработай данные шагом js';

/**
 * Обезвреживает метку блока внутри данных: прочитанный файл или вывод программы не должен
 * стать новым блоком, когда результат появится на странице чата. Между «@@» и «PC»
 * вставляется невидимый разделитель.
 */
export function seal(text) {
  return text.replaceAll('@@PC', '@@\u200bPC');
}

const clip = (text, limit) => {
  if (text.length <= limit) return text;
  const head = Math.max(0, Math.floor(limit * 0.7));
  const tail = Math.max(0, limit - head);
  return `${text.slice(0, head)}\n…[сокращено: показано ${head + tail} из ${text.length} знаков]…\n${tail ? text.slice(-tail) : ''}`;
};

function shapeStep(step, limit) {
  if (step.skipped) return { n: step.n, skipped: true };
  const shaped = { n: step.n, ok: Boolean(step.ok) };
  if (!step.ok) {
    shaped.error = String(step.error ?? 'internal');
    shaped.msg = clip(String(step.msg ?? ''), 600);
  }
  for (const key of ['out', 'log', 'note']) {
    const value = step[key];
    if (value === undefined || value === null || value === '') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    shaped[key] = clip(text, key === 'note' ? 300 : limit);
    if (shaped[key] !== text) shaped.cut = true;
  }
  return shaped;
}

/**
 * @param {{id: string|number, ok: boolean, steps: object[]}} result
 * @param {{maxChars?: number}} [options]
 */
export function formatResult(result, { maxChars = 12000 } = {}) {
  const build = (limit) => {
    const steps = result.steps.map((step) => shapeStep(step, limit));
    const body = { id: result.id, ok: Boolean(result.ok), steps };
    if (steps.some((step) => step.cut)) body.hint = HINT;
    return `${RESULT_MARK} ${seal(JSON.stringify(body))}`;
  };
  for (let limit = STEP_LIMIT; limit >= 20; limit = Math.floor(limit / 2)) {
    const line = build(limit);
    if (line.length <= maxChars) return line;
  }
  // Не поместилось даже в самом коротком виде: остаются только отметки о шагах.
  const steps = result.steps.map((step) => (step.skipped ? { n: step.n, skipped: true } : step.ok ? { n: step.n, ok: true, cut: true } : { n: step.n, ok: false, error: String(step.error ?? 'internal') }));
  return `${RESULT_MARK} ${seal(JSON.stringify({ id: result.id, ok: Boolean(result.ok), steps, hint: `вывод не поместился в сообщение. ${HINT}` }))}`.slice(0, Math.max(maxChars, 200));
}

/** Ответ на блок, который не удалось разобрать или который пользователь отклонил. */
export function formatFailure(id, code, message) {
  return `${RESULT_MARK} ${seal(JSON.stringify({ id: id ?? '', ok: false, error: code, msg: clip(String(message), 600) }))}`;
}
