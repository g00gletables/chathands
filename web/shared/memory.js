// Память об уже обработанных блоках: блок с точно таким содержимым второй раз сам не
// выполняется. Хранятся только ключи (хеши), не содержимое.
export function createMemory(limit = 4000) {
  const keys = new Map();
  return {
    has: (key) => keys.has(key),
    add(key) {
      keys.delete(key);
      keys.set(key, true);
      while (keys.size > limit) keys.delete(keys.keys().next().value);
    },
    get size() {
      return keys.size;
    },
    serialize: () => [...keys.keys()].join('\n'),
    load(text) {
      keys.clear();
      if (typeof text !== 'string') return;
      const valid = text.split('\n').filter((line) => /^[a-z0-9-]{3,60}$/.test(line));
      for (const line of valid.slice(-limit)) keys.set(line, true);
    },
  };
}
