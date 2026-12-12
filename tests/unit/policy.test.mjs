import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, needsBlockApproval, isSensitivePath, isExecType, isWebPageType, PRESETS, RISKS } from '../../web/shared/policy.js';

const act = (risk, extra = {}) => ({ risk, origin: 'step', ...extra });

test('ручной: без нажатия «Выполнить» не выполняется ничего', () => {
  for (const risk of RISKS) assert.equal(decide('manual', act(risk)), 'ask', risk);
  assert.equal(needsBlockApproval('manual'), true);
  assert.equal(needsBlockApproval('что-то'), true);
  assert.equal(decide('что-то', act('look')), 'ask');
});

test('нажатие «Выполнить» покрывает шаги, которые были видны', () => {
  for (const risk of RISKS) assert.equal(decide('manual', act(risk), { block: true }), 'allow', risk);
  // Действия кода js — только просмотр, чтение и изменение.
  for (const risk of ['look', 'read', 'write']) assert.equal(decide('manual', { risk, origin: 'js' }, { block: true }), 'allow', risk);
  for (const risk of ['delete', 'open', 'exec', 'url']) assert.equal(decide('manual', { risk, origin: 'js' }, { block: true }), 'ask', risk);
});

test('полуавто: просмотр и чтение сразу, изменения — после подтверждения', () => {
  assert.equal(decide('semi', act('look')), 'allow');
  assert.equal(decide('semi', act('read')), 'allow');
  for (const risk of ['write', 'delete', 'open', 'exec', 'url']) assert.equal(decide('semi', act(risk)), 'ask', risk);
  assert.equal(decide('semi', act('write'), { all: true }), 'allow');
  assert.equal(needsBlockApproval('semi'), false);
});

test('авто: изменения в папке сразу, открытие файлов и ссылки наружу всё равно спрашиваются', () => {
  for (const risk of ['look', 'read', 'write', 'delete', 'exec']) assert.equal(decide('auto', act(risk)), 'allow', risk);
  // Открыть файл — значит отдать его посторонней программе: это уже не действие «в папке».
  assert.equal(decide('auto', act('open')), 'ask');
  assert.equal(decide('auto', act('open'), { all: true }), 'allow');
  assert.equal(decide('auto', act('url')), 'ask');
  assert.equal(decide('auto', act('url'), { all: true }), 'ask');
  assert.equal(decide('manual', act('url'), { block: true }), 'allow');
  assert.equal(needsBlockApproval('auto'), false);
});

test('запуск программ: панель спрашивает первой, окно Windows — после', () => {
  assert.equal(decide('semi', act('exec')), 'ask');
  assert.equal(decide('semi', act('exec'), { all: true }), 'allow');
  // Хост настроен «с подтверждением»: панель всё равно спрашивает первой, чтобы пользователь
  // увидел команду и контекст в карточке. Хост покажет окно Windows уже после согласия панели.
  assert.equal(decide('semi', act('exec', { hostAsks: true })), 'ask');
  assert.equal(decide('auto', act('exec', { hostAsks: true })), 'ask');
  assert.equal(decide('manual', act('exec', { hostAsks: true })), 'ask');
  // «Разрешить всё в блоке» покрывает и запуск программы; панель передаёт хосту отметку
  // подтверждения, и окно Windows перед таким запуском не показывается (Б-7 ТЗ).
  assert.equal(decide('semi', act('exec', { hostAsks: true }), { all: true }), 'allow');
});

test('полное доверие: hostAsks=false, в авто — exec без вопроса панели', () => {
  // Полное доверие снимает окно Windows — значит hostAsks=false, и decide работает как без него.
  // В авто режиме exec попадает в AUTO_ALLOWED и выполняется без вопроса панели.
  assert.equal(decide('auto', act('exec', { hostAsks: false })), 'allow', 'авто + exec без hostAsks — сразу');
  // В полуавто и ручном — панель спрашивает, но Windows-окна не будет.
  assert.equal(decide('semi', act('exec', { hostAsks: false })), 'ask');
  assert.equal(decide('manual', act('exec', { hostAsks: false })), 'ask');
});

test('права администратора: запуск — только после согласия в панели, даже с полным доверием', () => {
  // Полное доверие при elevated снимает лишь окно Windows, поэтому hostAsks=false —
  // но вопрос панели обязателен в любом режиме.
  for (const preset of ['manual', 'semi', 'auto']) {
    assert.equal(decide(preset, act('exec', { elevated: true, hostAsks: false })), 'ask', preset);
    // Одобрение блока и «разрешить всё» вопрос о запуске не отменяют.
    assert.equal(decide(preset, act('exec', { elevated: true, hostAsks: false }), { all: true }), 'ask', `${preset} + всё в блоке`);
    assert.equal(decide(preset, act('exec', { elevated: true, hostAsks: false }), { block: true }), 'ask', `${preset} + выполнить блок`);
  }
  // Остальные действия при elevated ведут себя как обычно.
  assert.equal(decide('auto', act('write', { elevated: true })), 'allow');
  assert.equal(decide('auto', act('exec', { hostAsks: false })), 'allow', 'без прав администратора — как раньше');
});

test('секреты спрашиваются всегда, кроме просмотра списка', () => {
  for (const preset of Object.keys(PRESETS)) {
    for (const risk of ['read', 'write', 'delete', 'open']) {
      assert.equal(decide(preset, act(risk, { secret: true }), { block: true, all: true }), 'ask', `${preset} ${risk}`);
    }
    assert.equal(decide(preset, act('look', { secret: true }), { block: true }), 'allow', preset);
  }
});

test('какие пути считаются секретами', () => {
  for (const path of ['.env', 'app/.env.local', '.git/config', 'a/.ssh/id_rsa', 'keys/server.pem', 'x/id_ed25519.pub', '.aws/credentials', 'Secrets.yaml', 'db.kdbx', 'пароли.txt', '.npmrc', 'A/.GIT/HEAD']) {
    assert.equal(isSensitivePath(path), true, path);
  }
  for (const path of ['src/app.js', 'README.md', 'environment.ts', 'docs/git.md', 'keyboard.txt', 'config/settings.json', 'envelope.env.txt']) {
    assert.equal(isSensitivePath(path), false, path);
  }
});

test('исполняемые типы и страницы', () => {
  for (const name of ['a.exe', 'x/Run.BAT', 'b.ps1', 's.lnk', 'm.msi', 'k.reg', 'p.py', 'q.ahk', 'j.js']) assert.equal(isExecType(name), true, name);
  for (const name of ['a.txt', 'b.json', 'c.md', 'exe', 'a.exe.txt']) assert.equal(isExecType(name), false, name);
  for (const name of ['index.html', 'a/b/Page.HTM', 'x.xhtml', 'pic.svg', 'saved.mhtml', '.html', 'a\\b\\c.htm', 'feed.xml']) assert.equal(isWebPageType(name), true, name);
  for (const name of ['a.txt', 'html', 'a.html.txt', 'b.pdf']) assert.equal(isWebPageType(name), false, name);
});
