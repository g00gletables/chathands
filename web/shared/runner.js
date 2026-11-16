// Выполнение проверенной цепочки: шаги строго по порядку, подстановка значений только
// целым аргументом, остановка на первой ошибке (или продолжение при onError: continue).
import { HandsError, describeError } from './errors.js';
import { COMMANDS, isRef } from './commands.js';
import { coerceArg } from './chain.js';

const stopped = () => new HandsError('stopped', 'остановлено пользователем');

/**
 * @param {{id: string, onError: string, steps: Array<{name: string, args: unknown[]}>}} chain
 * @param {object} env
 * @param {object} env.pc файловые действия (createPcApi)
 * @param {(code: string, seconds: number, scope: {vars: object, reply: string}) => Promise<{value: unknown, logs: string}>} env.runJs
 * @param {(ms: number) => Promise<void>} env.sleep
 * @param {AbortSignal} [env.signal]
 * @param {(index: number, state: 'running'|'ok'|'error'|'skipped', detail?: object) => void} [env.onStep]
 * @returns {Promise<{id: string, ok: boolean, steps: object[]}>}
 */
export async function runChain(chain, env) {
  const vars = Object.create(null);
  let reply = '';
  let failed = false;
  const steps = [];
  for (let index = 0; index < chain.steps.length; index += 1) {
    const step = chain.steps[index];
    const n = index + 1;
    if (env.signal?.aborted) throw stopped();
    if (failed && chain.onError !== 'continue') {
      steps.push({ n, skipped: true });
      env.onStep?.(index, 'skipped');
      continue;
    }
    env.onStep?.(index, 'running');
    const spec = COMMANDS[step.name];
    try {
      const args = step.args.map((value, position) => {
        const argSpec = spec.args[position];
        if (!isRef(value)) return value;
        // Повторная защита: то, что исполняется и запускается, из переменной не берётся.
        if (argSpec.literal) throw new HandsError('bad_args', `аргумент «${argSpec.name}» нельзя брать из переменной`);
        if (value.var !== 'reply' && !Object.hasOwn(vars, value.var)) throw new HandsError('bad_args', `переменная «${value.var}» не задана`);
        return coerceArg(argSpec, value.var === 'reply' ? reply : vars[value.var]);
      });
      const scope = { vars, reply };
      const done = await spec.run({
        pc: env.pc,
        vars,
        reply,
        sleep: (ms) => abortable(env.sleep(ms), env.signal),
        runJs: (code, seconds) => env.runJs(code, seconds, scope),
      }, args);
      if (env.signal?.aborted) throw stopped();
      reply = typeof done.out === 'string' ? done.out : '';
      const record = { n, ok: true, out: done.out, note: done.note, log: done.log };
      steps.push(record);
      env.onStep?.(index, 'ok', record);
    } catch (err) {
      if (env.signal?.aborted || (err instanceof HandsError && err.code === 'stopped')) throw stopped();
      const detail = describeError(err);
      failed = true;
      reply = '';
      const record = { n, ok: false, error: detail.code, msg: detail.msg, out: detail.out };
      steps.push(record);
      env.onStep?.(index, 'error', record);
    }
  }
  return { id: chain.id, ok: !failed, steps };
}

function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stopped());
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
