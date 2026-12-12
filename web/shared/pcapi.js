// Файловые действия панели: единственное место, через которое шаги цепочек и код шагов js
// добираются до хоста. Каждое действие сначала проходит «ворота» (gate) — там панель
// решает, выполнять ли его сразу, спросить пользователя или отказать.
import { HandsError } from './errors.js';
import { normalizePath } from './paths.js';
import { isSensitivePath, isExecType, isWebPageType } from './policy.js';

const stamp = (raw) => (/^\d{14}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)} ${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}` : '');
const KINDS = { f: 'file', d: 'dir', l: 'link' };
const URL_RULE = /^https?:\/\/[^\s"<>|^`\x00-\x1F\x7F]+$/i;

/**
 * @param {object} deps
 * @param {{call: (op: string, ...args: any[]) => Promise<string[]>}} deps.host
 * @param {(action: {risk:string, cmd:string, paths:string[], detail?:string, secret:boolean}) => Promise<boolean>} deps.gate
 *   отклоняет действие исключением HandsError('denied'); возвращает true, когда действие
 *   покрыто грантом на блок («Выполнить» или «разрешить всё в этом блоке»), false — когда
 *   оно разрешено правилом режима. Для запуска программ отметка идёт хосту, который по ней
 *   не показывает своё окно Windows.
 * @param {() => string} [deps.root] полный путь рабочей папки
 */
export function createPcApi({ host, gate, root = () => '' }) {
  const toRel = (path) => normalizePath(path === undefined || path === null ? '' : path, root());
  const pass = (risk, cmd, paths, detail) => gate({ risk, cmd, paths, detail, secret: paths.some(isSensitivePath) });

  const api = {
    async list(path = '.', { deep = false, limit = 2000, skip = [] } = {}) {
      const rel = toRel(path);
      await pass('look', 'fs.list', [rel]);
      const [truncated, , lines] = await host.call('fs.list', rel || '.', deep ? '1' : '0', String(limit), skip.join('|'));
      const entries = [];
      for (const line of lines.split('\n')) {
        if (!line) continue;
        const [kind, size, time, name] = line.split('\t');
        entries.push({ kind: KINDS[kind] ?? 'file', size: Number(size), mtime: stamp(time), path: rel ? `${rel}/${name}` : name });
      }
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      entries.truncated = truncated === '1';
      return entries;
    },

    async stat(path) {
      const rel = toRel(path);
      await pass('look', 'fs.info', [rel]);
      const [kind, size, time] = await host.call('fs.stat', rel || '.');
      return { kind, size: Number(size), mtime: stamp(time) };
    },

    async readInfo(path) {
      const rel = toRel(path);
      await pass('read', 'fs.read', [rel]);
      const [enc, eol, text] = await host.call('fs.read', rel);
      return { text, enc, eol };
    },

    async read(path) {
      return (await api.readInfo(path)).text;
    },

    async write(path, text, { mode = 'overwrite', enc = 'auto' } = {}) {
      const rel = toRel(path);
      if (typeof text !== 'string') throw new HandsError('bad_args', 'текст файла должен быть строкой');
      await pass('write', mode === 'append' ? 'fs.append' : 'fs.write', [rel], `${text.length} симв.`);
      const [bytes, replaced, usedEnc] = await host.call('fs.write', rel, text, mode, enc || 'auto');
      return { bytes: Number(bytes), replaced: replaced === '1', enc: usedEnc };
    },

    async append(path, text) {
      return api.write(path, text, { mode: 'append' });
    },

    async mkdir(path) {
      const rel = toRel(path);
      await pass('write', 'fs.mkdir', [rel]);
      const [created] = await host.call('fs.mkdir', rel);
      return { created: created === '1' };
    },

    async move(from, to, { replace = false } = {}) {
      const source = toRel(from);
      const dest = toRel(to);
      await pass(replace ? 'delete' : 'write', 'fs.move', [source, dest], replace ? 'с заменой' : '');
      const [kind, replaced] = await host.call('fs.move', source, dest, replace ? '1' : '0');
      return { kind, replaced: replaced === '1' };
    },

    async copy(from, to, { replace = false } = {}) {
      const source = toRel(from);
      const dest = toRel(to);
      await pass(replace ? 'delete' : 'write', 'fs.copy', [source, dest], replace ? 'с заменой' : '');
      const [kind, replaced] = await host.call('fs.copy', source, dest, replace ? '1' : '0');
      return { kind, replaced: replaced === '1' };
    },

    async remove(path) {
      const rel = toRel(path);
      await pass('delete', 'fs.delete', [rel]);
      const [kind] = await host.call('fs.delete', rel);
      return { kind };
    },

    /** Открыть файл или папку программой по умолчанию. */
    async open(path) {
      const rel = toRel(path);
      // Хост показывает окно Windows перед открытием файлов «не из короткого списка»:
      // грант на блок снимает и его (Б-7 ТЗ).
      const granted = isWebPageType(rel)
        ? await pass('url', 'open', [rel], 'страница откроется в браузере и сможет обращаться к сети')
        : await pass(isExecType(rel) ? 'exec' : 'open', 'open', [rel]);
      const [kind] = await host.call('shell.open', rel || '.', granted ? '1' : '0');
      return kind;
    },

    /** Открыть ссылку в обычном браузере. */
    async openUrl(url) {
      if (typeof url !== 'string' || url.length > 2000 || !URL_RULE.test(url)) {
        throw new HandsError('bad_url', 'нужна ссылка http(s) без пробелов и кавычек');
      }
      await gate({ risk: 'url', cmd: 'open', paths: [], detail: url, secret: false });
      await host.call('app.external', url);
    },

    /** Выполнить строку интерпретатора cmd в рабочей папке. */
    async run(command, seconds = 60) {
      if (typeof command !== 'string' || !command.trim()) throw new HandsError('bad_args', 'пустая команда');
      // Третий аргумент — отметка подтверждения панели: запуск покрыт грантом на блок,
      // и хост не показывает своё окно Windows (Б-7 ТЗ). Без гранта — '0': хост спрашивает сам.
      const granted = await gate({ risk: 'exec', cmd: 'run', paths: [], detail: command, secret: false });
      const [code, timedOut, ms, truncated, out] = await host.call('proc.run', command, String(seconds), granted ? '1' : '0');
      return { code: Number(code), timedOut: timedOut === '1', ms: Number(ms), truncated: truncated === '1', out };
    },
  };
  return Object.freeze(api);
}
