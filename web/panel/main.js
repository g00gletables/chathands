// Запуск панели: связь с хостом, песочница, движок, показ.
import { createBridge } from './bridge.js';
import { createSandbox } from './sandbox.js';
import { startApp } from './app.js';
import { createEngine } from '../shared/engine.js';

const root = document.getElementById('app');
const webview = window.chrome?.webview;

if (!webview) {
  root.textContent = 'Эта страница — часть ChatHands и работает только внутри его окна.';
} else {
  const bridge = createBridge(webview);
  const sandbox = createSandbox({ src: '../sandbox/frame.html' });
  let app = null;
  const engine = createEngine({ host: bridge, sandbox, onChange: () => app?.render() });
  bridge.onEvent = (kind, values) => engine.handleEvent(kind, values);
  app = startApp({ engine, root });
  engine.init();
}
