// Обмеження частоти: потік повідомлень від одного чату і запуски перевірки після введення адреси.

import { getMeta, setMeta } from "./db.js";

const FLOOD_MAX = 20; // повідомлень і натискань від одного чату за хвилину; більше — мовчки пропускаємо
const FLOOD_MS = 60_000;
const RUNS_MS = 10 * 60_000;
const RUNS_USER = 3; // позачергових перевірок за 10 хв для однієї людини
const RUNS_ALL = 20; // і для всіх разом; решту адрес підхопить перевірка за розкладом

// Лічильник у пам'яті воркера: запитів до бази не додає
const seen = new Map(); // chat_id -> {from, n}

export function isFlood(chatId, now = Date.now()) {
  if (seen.size > 5000) seen.clear();
  const s = seen.get(chatId);
  if (!s || now - s.from >= FLOOD_MS) {
    seen.set(chatId, { from: now, n: 1 });
    return false;
  }
  return ++s.n > FLOOD_MAX;
}

export const resetFlood = () => seen.clear();

// Чи можна зараз запустити позачергову перевірку адреси (і одразу врахувати цей запуск)
export async function allowAddressRun(env, chatId, now = Date.now()) {
  const keys = [`runs:${chatId}`, "runs"];
  const [mine, all] = await Promise.all(
    keys.map(async (k) => JSON.parse((await getMeta(env, k)) || "[]").filter((t) => now - t < RUNS_MS))
  );
  if (mine.length >= RUNS_USER || all.length >= RUNS_ALL) return false;
  await setMeta(env, keys[0], JSON.stringify([...mine, now]));
  await setMeta(env, keys[1], JSON.stringify([...all, now]));
  return true;
}
