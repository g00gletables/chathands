// Ввод в страницу чата средствами браузера — так, как если бы пользователь печатал.
// Хост разрешает панели только эти две команды (HandsApp.CdpMethods в src/app.ahk).
export const CDP_METHODS = Object.freeze(['Input.insertText', 'Input.dispatchKeyEvent']);

/** Вставить текст в то место страницы чата, где стоит курсор. */
export function insertText(host, text) {
  return host.call('chat.cdp', 'Input.insertText', JSON.stringify({ text }));
}

/** Нажать и отпустить Enter. */
export async function pressEnter(host) {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await host.call('chat.cdp', 'Input.dispatchKeyEvent', JSON.stringify({ type: 'keyDown', ...key, text: '\r', unmodifiedText: '\r' }));
  await host.call('chat.cdp', 'Input.dispatchKeyEvent', JSON.stringify({ type: 'keyUp', ...key }));
}
