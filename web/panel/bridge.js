// Связь панели с хостом: запросы и ответы в проводном формате через канал сообщений WebView2.
import { HandsError } from '../shared/errors.js';
import { encodeFrame, decodeFrame } from '../shared/frames.js';

/**
 * @param {{postMessage: Function, addEventListener: Function}} webview window.chrome.webview
 * @returns {{call: (op: string, ...args: any[]) => Promise<string[]>, onEvent: (kind: string, values: string[]) => void}}
 */
export function createBridge(webview) {
  const pending = new Map();
  let seq = 0;
  const bridge = {
    onEvent: () => {},
    call(op, ...args) {
      const id = `p${(seq += 1)}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          webview.postMessage(encodeFrame([id, op, ...args]));
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });
    },
  };
  webview.addEventListener('message', (event) => {
    let fields;
    try {
      fields = decodeFrame(event.data);
    } catch {
      return;
    }
    if (fields.length < 2) return;
    if (fields[0] === '!') {
      bridge.onEvent(fields[1], fields.slice(2));
      return;
    }
    const waiter = pending.get(fields[0]);
    if (!waiter) return;
    pending.delete(fields[0]);
    if (fields[1] === 'ok') waiter.resolve(fields.slice(2));
    else waiter.reject(new HandsError(fields[2] || 'internal', fields[3] || 'ошибка программы'));
  });
  return bridge;
}
