// Ошибка с коротким кодом. Код уходит ИИ в результате шага, текст — пользователю и ИИ.
export class HandsError extends Error {
  /**
   * @param {string} code короткий устойчивый код (латиницей)
   * @param {string} message пояснение
   * @param {{out?: unknown}} [extra] частичный результат, который стоит показать ИИ вместе с ошибкой
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'HandsError';
    this.code = code;
    if (extra.out !== undefined) this.out = extra.out;
  }
}

/** Приводит любое исключение к паре «код, текст». */
export function describeError(err) {
  if (err instanceof HandsError) return { code: err.code, msg: err.message, out: err.out };
  return { code: 'internal', msg: err instanceof Error ? err.message : String(err) };
}
