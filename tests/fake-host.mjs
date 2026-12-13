// Модель хоста на Node.js: те же операции и те же ответы, что у ядра на AutoHotkey
// (src/core.ahk), но над временной папкой. На ней работают модульные тесты и тесты панели
// в браузере. Что модель не расходится с настоящим ядром, проверяет общий сценарий
// tests/vectors/host-contract.tsv: его выполняют обе стороны.
import { mkdtempSync, mkdirSync, rmSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, copyFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { HandsError } from '../web/shared/errors.js';
import { encodeFrame, decodeFrame } from '../web/shared/frames.js';
import { normalizePath } from '../web/shared/paths.js';

const OPS = {
  hello: [0, 0], 'ws.choose': [0, 0], 'ws.reveal': [0, 0], 'fs.stat': [1, 1], 'fs.list': [1, 4], 'fs.read': [1, 1],
  'fs.write': [2, 5], 'fs.mkdir': [1, 1], 'fs.move': [2, 3], 'fs.copy': [2, 3], 'fs.delete': [1, 1], 'proc.run': [1, 3],
  'proc.stop': [0, 0], 'shell.open': [1, 2], 'store.get': [1, 1], 'store.set': [2, 2], 'store.append': [2, 2], 'cfg.runPolicy': [0, 1], 'cfg.fullTrust': [0, 1],
  'chat.post': [1, 1], 'chat.cdp': [2, 2], 'chat.open': [1, 1], 'chat.nav': [1, 1], 'chat.focus': [0, 0], 'chat.devtools': [0, 0],
  'app.layout': [1, 1], 'app.popups': [1, 1], 'app.attention': [0, 0], 'app.external': [1, 1], 'app.clearprofile': [0, 0], 'app.view': [1, 1], 'app.applyproxy': [0, 0],
};
const STORE_KEYS = new Set(['settings', 'profiles', 'prompts', 'memory', 'blockStart', 'journal']);
const SAFE_OPEN = new Set('txt md log csv tsv json xml yaml yml ini pdf png jpg jpeg gif bmp webp docx xlsx pptx rtf odt ods odp html htm'.split(' '));
const VIRTUAL_ROOT = 'C:\\FakeWork';

const stamp = (date) => {
  const two = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
};
const eolOf = (text) => {
  const all = text.split('\n').length - 1;
  if (!all) return '';
  const windows = text.split('\r\n').length - 1;
  return windows * 2 >= all ? 'crlf' : 'lf';
};
const applyEol = (text, eol) => {
  if (eol === 'keep') return text;
  const unix = text.replaceAll('\r\n', '\n');
  return eol === 'crlf' ? unix.replaceAll('\n', '\r\n') : unix;
};

function decodeBytes(raw) {
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    if (raw.length % 2) throw new HandsError('binary', 'это не текстовый файл');
    const text = raw.subarray(2).toString('utf16le');
    if (text.includes('\0')) throw new HandsError('binary', 'это не текстовый файл');
    return { text, enc: 'utf-16le' };
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) throw new HandsError('unsupported_encoding', 'кодировка UTF-16 BE не поддерживается');
  if (raw.includes(0)) throw new HandsError('binary', 'это не текстовый файл (в нём есть нулевые байты)');
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    try {
      return { text: strict.decode(raw.subarray(3)), enc: 'utf-8-bom' };
    } catch {
      throw new HandsError('binary', 'файл помечен как UTF-8, но содержит неверные последовательности');
    }
  }
  try {
    return { text: strict.decode(raw), enc: 'utf-8' };
  } catch {
    return { text: raw.toString('latin1'), enc: 'cp1252' };
  }
}

function encodeText(text, enc, withBom) {
  const name = enc.toLowerCase();
  if (name === 'utf-16le' || name === 'utf-16') return Buffer.concat([withBom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, 'utf16le')]);
  if (name === 'utf-8' || name === 'utf-8-bom') {
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) throw new HandsError('encode_failed', 'оборванная пара UTF-16');
    return Buffer.concat([name === 'utf-8-bom' && withBom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(text, 'utf8')]);
  }
  if (name === 'ansi' || name === 'oem' || /^cp\d{3,5}$/.test(name)) {
    // Модель знает только однобайтовую «латиницу»: остальной текст в кодовую страницу не помещается.
    if (/[^\x00-\xff]/.test(text)) throw new HandsError('encode_failed', `этот текст нельзя записать в кодировке ${enc} без потерь`);
    return Buffer.from(text, 'latin1');
  }
  throw new HandsError('bad_encoding', `неизвестная кодировка: ${enc}`);
}

/**
 * @param {{root?: boolean, policy?: string}} [options] root: false — рабочая папка не выбрана
 */
export function createFakeHost(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'chathands-fake-'));
  const ws = join(home, 'ws');
  const data = join(home, 'data');
  const trash = join(home, 'trash');
  for (const dir of [ws, data, trash, join(data, 'store')]) mkdirSync(dir, { recursive: true });

  const state = {
    home, ws, data, trash,
    root: options.root === false ? '' : VIRTUAL_ROOT,
    networkRoot: Boolean(options.networkRoot),
    policy: options.policy ?? 'deny',
    fullTrust: options.fullTrust === true,
    elevated: false,
    pick: '', // что «выберет пользователь» в диалоге выбора папки
    confirms: [], // заранее заданные ответы на вопросы Windows
    asked: [],
    opened: [],
    external: [],
    posted: [], // сообщения для страницы чата
    cdp: [],
    navigated: [],
    layout: [],
    browserDataClears: 0,
    popups: [],
    attention: 0,
    applyProxy: 0,
    chatUrl: '',
    runs: new Set(),
    /** Замена запуска программ: (команда, секунд) → {code, out, timedOut?, ms?, truncated?} или обещание. */
    runHandler: null,
    /** Обработчики операций окна: тесты подставляют свои. */
    onChatPost: null,
    onCdp: null,
    onEvent: null, // (kind, values) — события для панели
  };

  const confirm = (title, question) => {
    state.asked.push(`${title}\n${question}`);
    return state.confirms.length ? state.confirms.shift() : false;
  };

  function resolve(input, allowRoot = true) {
    if (!state.root) throw new HandsError('no_workspace', 'рабочая папка не выбрана');
    const rel = normalizePath(input, state.root);
    if (rel === '') {
      if (!allowRoot) throw new HandsError('root_not_allowed', 'эта операция не применяется к самой рабочей папке');
      return ws;
    }
    if (state.root.length + 1 + rel.length > 248) throw new HandsError('path_too_long', 'слишком длинный путь');
    let probe = ws;
    for (const seg of rel.split('/')) {
      probe = join(probe, seg);
      if (existsSync(probe) && lstatSync(probe).isSymbolicLink()) throw new HandsError('link_in_path', `в пути есть ссылка или точка соединения: ${seg}`);
    }
    return join(ws, ...rel.split('/'));
  }
  const relOf = (full) => full.slice(ws.length + 1).split('\\').join('/');
  const kindOf = (full) => {
    let info;
    try {
      info = lstatSync(full);
    } catch {
      return 'none';
    }
    if (info.isSymbolicLink()) return 'link';
    return info.isDirectory() ? 'dir' : 'file';
  };
  const mustExist = (full) => {
    const kind = kindOf(full);
    if (kind === 'none') throw new HandsError('not_found', `не найдено: ${relOf(full)}`);
    return kind;
  };
  const guardLinks = (folder) => {
    for (const name of readdirSync(folder)) {
      const entry = join(folder, name);
      const info = lstatSync(entry);
      if (info.isSymbolicLink()) throw new HandsError('link_inside', `внутри папки есть ссылка или точка соединения: ${relOf(entry)}`);
      if (info.isDirectory()) guardLinks(entry);
    }
  };
  const recycle = (full) => {
    renameSync(full, join(trash, `${Date.now()}-${Math.floor(Math.random() * 1e6)}-${basename(full)}`));
  };
  const copyTree = (source, dest) => {
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(source)) {
      const from = join(source, name);
      if (lstatSync(from).isDirectory()) copyTree(from, join(dest, name));
      else copyFileSync(from, join(dest, name));
    }
  };
  const readDecoded = (full) => {
    const raw = readFileSync(full);
    return raw.length ? decodeBytes(raw) : { text: '', enc: 'utf-8' };
  };
  const checkRun = () => {
    if (state.policy === 'deny') throw new HandsError('run_disabled', 'запуск программ выключен. Пользователь может включить его в настройках ChatHands');
    if (!state.root) throw new HandsError('no_workspace', 'рабочая папка не выбрана');
    if (state.elevated && !state.fullTrust) throw new HandsError('run_disabled', 'ChatHands запущен с правами администратора — команды run доступны только с включённым «Полным доверием»');
  };
  /** Согласие хоста на запуск. trusted='1' — панель уже подтвердила запуск грантом на блок
   *  («Выполнить» или «разрешить всё в этом блоке»): окно Windows не показывается (Б-7 ТЗ). */
  const requireRun = (question, trusted) => {
    checkRun();
    if (state.policy === 'ask' && !state.fullTrust && trusted !== '1' && !confirm('ChatHands — запуск программы', question)) throw new HandsError('denied', 'пользователь не разрешил запуск');
  };
  const storePath = (key) => {
    if (!STORE_KEYS.has(key)) throw new HandsError('bad_args', 'неизвестный раздел хранилища');
    return join(data, 'store', `${key}.txt`);
  };

  const isInside = (child, parent) => { const norm = (p) => p.toLowerCase().split('\\').join('/'); return norm(child).startsWith(`${norm(parent)}/`); };

  function prepareTransfer(a, copying) {
    const source = resolve(a[0], false);
    const dest = resolve(a[1], false);
    const kind = mustExist(source);
    if (copying && kind === 'dir') guardLinks(source);
    if (source.toLowerCase() === dest.toLowerCase()) throw new HandsError('same_path', 'источник и назначение совпадают');
    if (isInside(dest, source)) throw new HandsError('bad_target', 'нельзя переносить папку внутрь самой себя');
    const destKind = kindOf(dest);
    let replaced = 0;
    if (destKind !== 'none') {
      if (!(a[2] === '1' || a[2] === 'true')) throw new HandsError('exists', `назначение уже существует: ${relOf(dest)}`);
      if (isInside(source, dest)) throw new HandsError('bad_target', 'назначение содержит источник');
      if (destKind === 'dir') guardLinks(dest);
      recycle(dest);
      replaced = 1;
    }
    mkdirSync(dirname(dest), { recursive: true });
    return { source, dest, kind, replaced };
  }

  const core = {
    hello: () => ['0.2.71', 'fake', 'fake-os', state.root, state.policy, 'C:\\FakeData', state.elevated ? 1 : 0, state.networkRoot ? 1 : 0, state.fullTrust ? 1 : 0],
    'ws.choose'() {
      if (!state.pick) throw new HandsError('cancelled', 'папка не выбрана');
      if (!/^[a-z]:\\[^\\]/i.test(state.pick) || /^[a-z]:\\(windows|program files|users)(\\|$)/i.test(state.pick)) throw new HandsError('bad_root', 'системная папка рабочей папкой быть не может');
      state.root = state.pick;
      return [state.root, state.networkRoot ? 1 : 0];
    },
    'ws.reveal'() {
      if (!state.root) throw new HandsError('no_workspace', 'рабочая папка не выбрана');
      state.opened.push('.');
      return [];
    },
    'fs.stat'(a) {
      const full = resolve(a[0]);
      const kind = kindOf(full);
      if (kind === 'none') return ['none', 0, ''];
      const info = statSync(full);
      return [kind, kind === 'file' ? info.size : 0, stamp(info.mtime)];
    },
    'fs.list'(a) {
      const full = resolve(a[0]);
      if (mustExist(full) !== 'dir') throw new HandsError('not_dir', `это не папка: ${relOf(full)}`);
      const deep = a[1] === '1' || a[1] === 'true';
      const limit = /^\d{1,6}$/.test(a[2] ?? '') ? Math.min(Math.max(Number(a[2]), 1), 5000) : 5000;
      const skip = new Set((a[3] ?? '').split('|').filter(Boolean).map((name) => name.toLowerCase()));
      let count = 0;
      let truncated = 0;
      let out = '';
      const walk = (folder, prefix, depth) => {
        const subfolders = [];
        for (const name of readdirSync(folder)) {
          if (count >= limit) {
            truncated = 1;
            return;
          }
          const entry = join(folder, name);
          const info = lstatSync(entry);
          const isLink = info.isSymbolicLink();
          const isDir = info.isDirectory();
          count += 1;
          out += `${isLink ? 'l' : isDir ? 'd' : 'f'}\t${isDir || isLink ? 0 : info.size}\t${stamp(info.mtime)}\t${prefix}${name}\n`;
          if (isDir && deep && depth < 12 && !skip.has(name.toLowerCase())) subfolders.push(name);
        }
        for (const name of subfolders) {
          if (truncated) return;
          walk(join(folder, name), `${prefix}${name}/`, depth + 1);
        }
      };
      walk(full, '', 0);
      return [truncated, count, out];
    },
    'fs.read'(a) {
      const full = resolve(a[0], false);
      if (mustExist(full) !== 'file') throw new HandsError('not_file', `это не файл: ${relOf(full)}`);
      const decoded = readDecoded(full);
      return [decoded.enc, eolOf(decoded.text), decoded.text.replaceAll('\r\n', '\n')];
    },
    'fs.write'(a) {
      const full = resolve(a[0], false);
      const content = a[1];
      const mode = a[2] ?? 'overwrite';
      let enc = a[3] ?? 'auto';
      let eol = a[4] ?? 'auto';
      if (!['create', 'overwrite', 'append'].includes(mode)) throw new HandsError('bad_args', 'режим записи: create, overwrite или append');
      if (!['auto', 'crlf', 'lf', 'keep'].includes(eol)) throw new HandsError('bad_args', 'переводы строк: auto, crlf, lf или keep');
      const kind = kindOf(full);
      if (kind === 'dir' || kind === 'link') throw new HandsError('not_file', 'по этому пути находится папка или ссылка');
      const exists = kind === 'file';
      if (exists && mode === 'create') throw new HandsError('exists', `файл уже существует: ${relOf(full)}`);
      const appending = exists && mode === 'append' && statSync(full).size > 0;
      let oldEnc = '';
      let oldEol = '';
      if (exists && (enc === 'auto' || eol === 'auto' || appending)) {
        try {
          const old = readDecoded(full);
          oldEnc = old.enc;
          oldEol = eolOf(old.text);
        } catch (err) {
          if (appending) throw err;
        }
      }
      if (enc === 'auto') enc = oldEnc || 'utf-8';
      if (eol === 'auto') eol = oldEol || 'crlf';
      const bytes = encodeText(applyEol(content, eol), enc, !appending);
      mkdirSync(dirname(full), { recursive: true });
      let replaced = 0;
      if (appending) appendFileSync(full, bytes);
      else {
        if (exists) {
          recycle(full);
          replaced = 1;
        }
        writeFileSync(full, bytes);
      }
      return [statSync(full).size, replaced, enc];
    },
    'fs.mkdir'(a) {
      const full = resolve(a[0], false);
      const kind = kindOf(full);
      if (kind === 'dir') return [0];
      if (kind !== 'none') throw new HandsError('exists', `по этому пути уже есть файл: ${relOf(full)}`);
      mkdirSync(full, { recursive: true });
      return [1];
    },
    'fs.move'(a) {
      const plan = prepareTransfer(a, false);
      renameSync(plan.source, plan.dest);
      return [plan.kind, plan.replaced];
    },
    'fs.copy'(a) {
      const plan = prepareTransfer(a, true);
      if (plan.kind === 'dir') copyTree(plan.source, plan.dest);
      else copyFileSync(plan.source, plan.dest);
      return [plan.kind, plan.replaced];
    },
    'fs.delete'(a) {
      const full = resolve(a[0], false);
      const kind = mustExist(full);
      if (kind === 'dir') guardLinks(full);
      recycle(full);
      return [kind];
    },
    'proc.run'(a) {
      const command = a[0];
      let seconds = 60;
      if (a.length >= 2) {
        if (!/^\d{1,6}$/.test(a[1])) throw new HandsError('bad_args', 'время ожидания должно быть числом секунд');
        seconds = Number(a[1]);
      }
      const trusted = a.length >= 3 ? a[2] : '0';
      if (trusted !== '0' && trusted !== '1') throw new HandsError('bad_args', 'отметка подтверждения панели: 0 или 1');
      checkRun();
      if (!command.trim()) throw new HandsError('bad_args', 'пустая команда');
      if (/[\x00-\x08\x0A-\x1F]/.test(command)) throw new HandsError('bad_args', 'команда должна быть одной строкой');
      if (command.length > 7000) throw new HandsError('bad_args', 'слишком длинная команда');
      requireRun(`Команда:\n\n${command}`, trusted);
      const outcome = state.runHandler ? state.runHandler(command, seconds) : { code: 0, out: '' };
      const shape = (r) => [r.code ?? 0, r.timedOut ? 1 : 0, r.ms ?? 10, r.truncated ? 1 : 0, r.out ?? ''];
      if (outcome && typeof outcome.then === 'function') {
        return new Promise((done, fail) => {
          const run = { fail };
          state.runs.add(run);
          outcome.then((r) => {
            if (state.runs.delete(run)) done(shape(r));
          }, (err) => {
            if (state.runs.delete(run)) fail(err);
          });
        });
      }
      return shape(outcome);
    },
    'proc.stop'() {
      const count = state.runs.size;
      for (const run of state.runs) run.fail(new HandsError('stopped', 'остановлено пользователем'));
      state.runs.clear();
      return [count];
    },
    'shell.open'(a) {
      const full = resolve(a[0]);
      const trusted = a.length >= 2 ? a[1] : '0';
      if (trusted !== '0' && trusted !== '1') throw new HandsError('bad_args', 'отметка подтверждения панели: 0 или 1');
      const kind = mustExist(full);
      if (kind === 'link') throw new HandsError('link_in_path', 'ссылки не открываются');
      const name = basename(full);
      const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
      if (kind === 'file' && !SAFE_OPEN.has(ext)) requireRun(`Открыть файл (для Windows это запуск программы):\n\n${relOf(full)}`, trusted);
      state.opened.push(relOf(full) || '.');
      return [kind];
    },
    'store.get'(a) {
      const path = storePath(a[0]);
      return [existsSync(path) ? readFileSync(path, 'utf8') : ''];
    },
    'store.set'(a) {
      const path = storePath(a[0]);
      if (a[0] === 'journal') throw new HandsError('bad_args', 'журнал только дополняется');
      writeFileSync(path, a[1], 'utf8');
      return [];
    },
    'store.append'(a) {
      if (a[0] !== 'journal') throw new HandsError('bad_args', 'дополнять можно только журнал');
      appendFileSync(storePath(a[0]), `${a[1].slice(0, 20000).replace(/[\r\n]+/g, ' ')}\n`, 'utf8');
      return [];
    },
    'cfg.runPolicy'(a) {
      if (a.length >= 1) {
        const rank = { deny: 0, ask: 1, allow: 2 };
        const wanted = a[0];
        if (!Object.hasOwn(rank, wanted)) throw new HandsError('bad_args', 'правило запуска: deny, ask или allow');
        if (rank[wanted] > 0 && state.elevated) throw new HandsError('run_disabled', 'ChatHands запущен с правами администратора');
        if (rank[wanted] > rank[state.policy] && !confirm('ChatHands — запуск программ', wanted)) throw new HandsError('denied', 'правило запуска не изменено');
        state.policy = wanted;
      }
      return [state.policy, state.elevated ? 1 : 0];
    },
    'cfg.fullTrust'(a) {
      if (a.length >= 1) {
        const wanted = a[0];
        if (wanted !== '0' && wanted !== '1') throw new HandsError('bad_args', 'полное доверие: 0 или 1');
        if (wanted === '1' && state.elevated) throw new HandsError('run_disabled', 'ChatHands запущен с правами администратора');
        if (wanted === '1' && !state.fullTrust && !confirm('ChatHands — полное доверие', wanted)) throw new HandsError('denied', 'полное доверие не включено');
        state.fullTrust = wanted === '1';
      }
      return [state.fullTrust ? 1 : 0, state.elevated ? 1 : 0];
    },
    // ── операции окна ──
    'chat.post'(a) {
      state.posted.push(a[0]);
      state.onChatPost?.(a[0]);
      return [];
    },
    'chat.cdp'(a) {
      if (!['Input.insertText', 'Input.dispatchKeyEvent'].includes(a[0])) throw new HandsError('bad_args', `команда браузера не разрешена: ${a[0]}`);
      if (!a[1].startsWith('{')) throw new HandsError('bad_args', 'неверные параметры команды браузера');
      state.cdp.push([a[0], a[1]]);
      return state.onCdp ? Promise.resolve(state.onCdp(a[0], JSON.parse(a[1]))).then(() => []) : [];
    },
    'chat.open'(a) {
      if (!/^https?:\/\/[^\s"<>]+$/i.test(a[0])) throw new HandsError('bad_url', 'нужен адрес страницы, начинающийся с http:// или https://');
      state.chatUrl = a[0];
      state.navigated.push(['open', a[0], a[1] ?? '']);
      state.onChatOpen?.(a[0]);
      return [];
    },
    'chat.nav'(a) {
      if (!['back', 'forward', 'reload'].includes(a[0])) throw new HandsError('bad_args', `неизвестное действие: ${a[0]}`);
      state.navigated.push([a[0]]);
      return [];
    },
    'chat.focus': () => [],
    'chat.devtools': () => [],
    'app.layout'(a) {
      if (!/^\d{1,5}$/.test(a[0])) throw new HandsError('bad_args', 'процент ширины панели должен быть числом');
      const width = Math.min(Math.max(Number(a[0]), 20), 60);
      state.layout.push(width);
      return [width];
    },
    'app.clearprofile'() {
      state.browserDataClears += 1;
      return [];
    },
    'app.popups'(a) {
      if (!['window', 'browser', 'same'].includes(a[0])) throw new HandsError('bad_args', `неизвестный режим новых окон: ${a[0]}`);
      state.popups.push(a[0]);
      return [];
    },
    'app.attention'() {
      state.attention += 1;
      return [];
    },
    'app.external'(a) {
      if (a[0].length > 2000 || !/^https?:\/\/[^\s"<>|^`\x00-\x1F\x7F]+$/i.test(a[0])) throw new HandsError('bad_url', 'нужна ссылка http(s) без пробелов');
      state.external.push(a[0]);
      return [];
    },
    'app.view'(a) {
      if (a[0].length > 1048576) throw new HandsError('too_large', 'слишком большой HTML');
      state.viewHtml = a[0];
      return [];
    },
    'app.applyproxy'() {
      state.applyProxy += 1;
      return [];
    },
  };

  /** Запрос: значения ответа либо исключение HandsError. */
  async function call(op, ...args) {
    const a = args.map((value) => (typeof value === 'boolean' ? (value ? '1' : '0') : String(value)));
    if (!Object.hasOwn(OPS, op)) throw new HandsError('unknown_op', `неизвестная операция: ${String(op).slice(0, 60)}`);
    if (a.length < OPS[op][0] || a.length > OPS[op][1]) throw new HandsError('bad_args', `неверное число аргументов для ${op}`);
    const values = await core[op](a);
    return values.map(String);
  }

  /** Запрос в проводном формате → ответ в проводном формате (как у настоящего хоста). */
  async function handleFrame(packed) {
    let fields;
    try {
      fields = decodeFrame(packed);
    } catch {
      return null;
    }
    if (fields.length < 2 || !/^[A-Za-z0-9_-]{1,24}$/.test(fields[0])) return null;
    const [id, op, ...args] = fields;
    try {
      return encodeFrame([id, 'ok', ...(await call(op, ...args))]);
    } catch (err) {
      return encodeFrame([id, 'err', err instanceof HandsError ? err.code : 'internal', err.message]);
    }
  }

  /** Сообщение страницы чата → событие для панели (как HandsCore.RelayChat). */
  function fromChat(text) {
    state.onEvent?.('chat', [text]);
  }

  return { call, handleFrame, fromChat, state, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
