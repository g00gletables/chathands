// Окно просмотра переписки. Читает состояние диалога из opener (панели) и рендерит его.
import { STATUS } from './labels.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = String(value);
    else if (key === 'dataset') for (const [dk, dv] of Object.entries(value)) el.dataset[dk] = String(dv);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== null && value !== undefined && value !== false) el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

function render(conv) {
  const root = document.getElementById('app');
  root.replaceChildren();
  if (!conv || !conv.transcript || !conv.transcript.length) {
    root.append(h('div', { class: 'empty', text: 'Пока нет реплик для просмотра.' }));
    return;
  }
  const isCouncil = conv.kind === 'council';
  const title = isCouncil ? 'Запрос Совету' : 'Общение двух моделей';
  root.append(
    h('h1', { text: title }),
    h('div', { class: 'topic', text: conv.topic || '' }),
  );
  if (conv.result) {
    root.append(
      h('section', { class: 'result' },
        h('h2', { text: 'Итоговая склонность Совета' }),
        h('pre', { text: conv.result })),
    );
  }
  for (const item of conv.transcript) {
    const isFinal = isCouncil && item.turn === conv.councilDiscussionTurns + 1;
    root.append(
      h('article', { class: `turn${isFinal ? ' final' : ''}` },
        h('header', {},
          h('span', { class: 'author', text: item.name }),
          isFinal ? h('span', { class: 'badge', text: 'председатель' }) : null,
          h('span', { class: 'num', text: `#${item.turn}` })),
        h('pre', { text: item.text })),
    );
  }
  if (conv.error) {
    root.append(h('div', { class: 'error', text: conv.error }));
  }
}

// Получаем состояние из opener и подписываемся на изменения.
function pull() {
  const opener = window.opener;
  if (!opener || !opener.engine) {
    document.getElementById('app').replaceChildren(h('div', { class: 'empty', text: 'Нет связи с панелью. Закройте это окно и откройте просмотр снова.' }));
    return null;
  }
  return opener.engine.state.conversation;
}

let lastSig = '';
function tick() {
  const conv = pull();
  if (!conv) return;
  const sig = JSON.stringify([conv.transcript.length, conv.result, conv.error, conv.turn, conv.kind]);
  if (sig !== lastSig) {
    lastSig = sig;
    render(conv);
  }
}

// Обновляем при изменениях в панели и по таймеру (на случай если onChange не сработал).
window.addEventListener('message', tick);
setInterval(tick, 1000);
tick();
