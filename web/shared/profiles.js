// Подключения: сохранённые адреса сайтов чатов и их настройки.

/** Встроенный список — только названия и адреса. */
export const BUILTIN_PROFILES = Object.freeze([
  ['chatgpt', 'ChatGPT', 'https://chatgpt.com/'],
  ['claude', 'Claude', 'https://claude.ai/'],
  ['gemini', 'Gemini', 'https://gemini.google.com/'],
  ['deepseek', 'DeepSeek', 'https://chat.deepseek.com/'],
  ['qwen', 'Qwen', 'https://chat.qwen.ai/'],
  ['kimi', 'Kimi', 'https://www.kimi.com/'],
  ['grok', 'Grok', 'https://grok.com/'],
  ['mistral', 'Le Chat (Mistral)', 'https://chat.mistral.ai/'],
  ['copilot', 'Copilot', 'https://copilot.microsoft.com/'],
  ['perplexity', 'Perplexity', 'https://www.perplexity.ai/'],
  // LMArena переехал на arena.ai: старый адрес lmarena.ai отвечает редиректом 301.
  ['lmarena', 'LMArena', 'https://arena.ai/'],
  ['alice', 'Алиса', 'https://alice.yandex.ru/'],
  ['z', 'Z', 'https://chat.z.ai/'],
].map(([id, name, url]) => Object.freeze({ id, name, url })));

export const PROFILE_DEFAULTS = Object.freeze({
  inputSel: '', // селектор поля ввода; пусто — искать автоматически
  sendSel: '', // селектор кнопки отправки; пусто — искать автоматически
  anchorSel: '', // селектор кнопки-якоря (индикатор конца ответа); пусто — следить без якоря
  outputSel: '', // селектор сообщения-ответа; пусто — текст ответа не читается
  hideSelectors: '', // CSS-селекторы элементов, которые нужно скрывать (через запятую)
  insert: 'cdp', // cdp — средствами браузера, как набор с клавиатуры; dom — прямой записью в поле
  send: 'enter', // enter | click | button — кнопка без запасного Enter
  quietMs: 1500, // пауза тишины: сколько страница должна не меняться, чтобы считать ответ ИИ законченным
});

const clamp = (value, low, high, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(high, Math.max(low, Math.round(number))) : fallback;
};
const text = (value, limit) => (typeof value === 'string' ? value.trim().slice(0, limit) : '');
const URL_RULE = /^https?:\/\/[^\s"<>\x00-\x1F\x7F]+$/i;

/** Адрес годится для подключения. */
export function isChatUrl(url) {
  return typeof url === 'string' && url.length <= 2000 && URL_RULE.test(url);
}

/** Приводит запись к правильному виду; null — запись непригодна (нет адреса). */
export function normalizeProfile(raw, index = 0) {
  if (raw === null || typeof raw !== 'object') return null;
  const url = text(raw.url, 2000);
  if (!isChatUrl(url)) return null;
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  const id = /^[a-z0-9-]{1,40}$/.test(raw.id ?? '') ? raw.id : `site-${index + 1}-${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 24)}`;
  const added = Number(raw.added);
  return {
    id,
    name: text(raw.name, 60) || host,
    url,
    // Дата добавления в миллисекундах; 0 — встроенные подключения и записи, созданные раньше,
    // чем появилось поле: в сортировке по дате они идут первыми, как в исходном порядке списка.
    added: Number.isFinite(added) && added > 0 ? Math.min(Math.round(added), 8640000000000000) : 0,
    inputSel: text(raw.inputSel, 300),
    sendSel: text(raw.sendSel, 300),
    anchorSel: text(raw.anchorSel, 300),
    outputSel: text(raw.outputSel, 300),
    hideSelectors: text(raw.hideSelectors, 2000),
    insert: raw.insert === 'dom' ? 'dom' : 'cdp',
    send: ['enter', 'click', 'button'].includes(raw.send) ? raw.send : 'enter',
    quietMs: clamp(raw.quietMs, 300, 20000, PROFILE_DEFAULTS.quietMs),
  };
}

/** Встроенный список в полном виде. */
export function defaultProfiles() {
  return BUILTIN_PROFILES.map((item, index) => normalizeProfile(item, index));
}

/** Список из хранилища → правильный список; пустой или испорченный — встроенный. */
export function normalizeProfiles(list) {
  if (!Array.isArray(list)) return defaultProfiles();
  const seen = new Set();
  const out = [];
  list.slice(0, 100).forEach((raw, index) => {
    const profile = normalizeProfile(raw, index);
    if (!profile) return;
    while (seen.has(profile.id)) profile.id = `${profile.id.slice(0, 36)}-${out.length + 1}`;
    seen.add(profile.id);
    out.push(profile);
  });
  return out.length ? out : defaultProfiles();
}
