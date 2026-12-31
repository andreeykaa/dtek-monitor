// Реєстрація адреси: пошук вулиці, номер будинку, запуск перевірки.

import { ASK_STREET, addrText, kbFor } from "./ui.js";
import { esc, send } from "./telegram.js";
import { getUser, setUser, setMeta, getMeta } from "./db.js";
import { triggerCheck } from "./github.js";
import { allowAddressRun } from "./limits.js";

const MAX_MATCHES = 8;
const STREET_MAX = 100; // довших назв немає; пошук по довгому тексту марно витрачає час воркера

export function norm(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[’'ʼ`"«»]/g, "")
    .replace(/[^\s.]+\./g, " ") // «вул.», «просп.», «т.» тощо
    .replace(/[-–—,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchStreets(streets, query, limit = MAX_MATCHES) {
  const q = norm(query);
  if (!q) return { total: 0, items: [] };
  const words = q.split(" ");
  const raw = String(query).toLowerCase().replace(/\s+/g, " ").trim();
  const found = [];
  for (const s of streets) {
    const n = s.norm ?? norm(s.name);
    if (!words.every((w) => n.includes(w))) continue;
    const exactRaw = s.name.toLowerCase().replace(/\s+/g, " ") === raw; // «просп. Перемоги» повністю
    const rank = exactRaw ? -1 : n === q ? 0 : n.startsWith(q) ? 1 : (" " + n).includes(" " + q) ? 2 : 3;
    found.push({ ...s, rank, len: n.length });
  }
  found.sort((a, b) => a.rank - b.rank || a.len - b.len || a.name.localeCompare(b.name, "uk"));
  return { total: found.length, items: found.slice(0, limit) };
}

let STREETS = null;
let STREETS_AT = 0;

async function loadStreets(env) {
  if (STREETS && Date.now() - STREETS_AT < 30 * 60 * 1000) return STREETS;
  const { results } = await env.DB.prepare("SELECT id, name FROM streets").all();
  STREETS = results.map((r) => ({ id: r.id, name: r.name, norm: norm(r.name) }));
  STREETS_AT = Date.now();
  return STREETS;
}

// Зміна адреси: поки людина не ввела нову повністю, вона лишається активною зі старою (31.12: випадковий дотик
// до кнопки мовчки зупиняв графік). meta newaddr:<chat> = {street} — на якому вона кроці; street немає — ще вводить вулицю.
export const getEdit = async (env, chatId, user) =>
  user?.state === "active" ? JSON.parse((await getMeta(env, `newaddr:${chatId}`)) || "null") : null;
const setEdit = (env, chatId, edit) => setMeta(env, `newaddr:${chatId}`, edit && JSON.stringify(edit));

export async function endEdit(env, chatId) {
  await setEdit(env, chatId, null);
  await setHint(env, chatId, null);
}

export async function onEditCancel(env, chatId) {
  const user = await getUser(env, chatId);
  if (user?.state !== "active" || !user.street || !user.house) return send(env, chatId, "Щоб змінити адресу, натисніть /address");
  await endEdit(env, chatId);
  return send(env, chatId, `Гаразд, адреса та сама: <b>${esc(addrText(user))}</b>.`, { reply_markup: kbFor(user) });
}

export async function askStreet(env, chatId, intro = "", user = null) {
  if (user?.state === "active" && user.street && user.house) {
    await setEdit(env, chatId, {});
    await setHint(env, chatId, null);
    // меню не прибираємо: Telegram не дає зробити це разом із кнопкою під повідомленням
    return send(env, chatId, `${ASK_STREET}\n\nПоки не введете нову адресу, діє стара: <b>${esc(addrText(user))}</b>.`, {
      reply_markup: { inline_keyboard: [[{ text: "Скасувати", callback_data: "ad:no" }]] },
    });
  }
  await setUser(env, chatId, { state: "awaiting_street" });
  await setHint(env, chatId, null);
  await send(env, chatId, (intro ? intro + "\n\n" : "") + ASK_STREET, {
    reply_markup: { remove_keyboard: true },
  });
}

export async function chooseStreet(env, chatId, street) {
  if (await getEdit(env, chatId, await getUser(env, chatId))) await setEdit(env, chatId, { street });
  else await setUser(env, chatId, { state: "awaiting_house", street, house: null }); // стара адреса більше не діє
  await send(
    env,
    chatId,
    `Вулиця: <b>${esc(street)}</b>\n\n🏠 Тепер введіть <b>номер будинку</b> (як на сайті ДТЕК, напр. <i>7</i>, <i>12а</i>, <i>5/2</i>).`
  );
}

// «Хрещатик 7», «вул. Садова, 7а», «Хрещатик буд. 5/2» -> {street, house}
export function splitHouse(text) {
  const m = String(text)
    .trim()
    .match(/^(.+?)[\s,]+(?:буд(?:инок)?\.?\s*|б\.\s*|№\s*)?(\d{1,4}(?:\s*-?\s*[а-яґєіїa-z])?(?:\s*[\/-]\s*\d{1,4}(?:\s*-?\s*[а-яґєіїa-z])?)?)\s*$/iu);
  if (!m || !/\p{L}/u.test(m[1])) return null;
  return { street: m[1].trim(), house: m[2].replace(/\s+/g, "").replace(/(\d)-(\p{L})$/u, "$1$2") };
}

// номер будинку, який людина вказала разом з вулицею (поки обирає вулицю)
const setHint = (env, chatId, house) => setMeta(env, `hint:${chatId}`, house);

export async function takeHint(env, chatId) {
  const house = await getMeta(env, `hint:${chatId}`);
  if (house != null) await setHint(env, chatId, null);
  return house;
}

// Лічильник «вулицю не знайдено» по днях (meta nf:YYYY-MM-DD) — лише число, без тексту від людини
async function countNotFound(env) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, '1') " +
      "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1"
  )
    .bind(`nf:${day}`)
    .run();
  await env.DB.prepare("DELETE FROM meta WHERE key LIKE 'nf:%' AND key < 'nf:' || date('now', '-30 days')").run();
}

export async function onStreetText(env, chatId, text) {
  text = [...text].slice(0, STREET_MAX).join("").trim();
  const streets = await loadStreets(env);
  // спершу шукаємо як є (бувають вулиці з цифрами: «8 Березня»),
  // не знайшли — пробуємо відокремити номер будинку в кінці
  let found = streets.length ? searchStreets(streets, text) : { total: 0, items: [] };
  let hint = null;
  if (!found.total) {
    const split = splitHouse(text);
    if (split) {
      const again = streets.length ? searchStreets(streets, split.street) : { total: 0, items: [] };
      if (again.total || !streets.length) {
        found = again;
        hint = split.house;
        text = split.street;
      }
    }
  }
  await setHint(env, chatId, hint);
  if (!streets.length) {
    // список вулиць ще не завантажено — приймаємо як є, перевірка уточнить
    return hint ? submitHouse(env, chatId, text.trim(), hint) : chooseStreet(env, chatId, text.trim());
  }
  const { total, items } = found;
  if (!total) {
    await countNotFound(env);
    return send(
      env,
      chatId,
      `😕 Не знайшов вулицю «${esc(text)}» у списку ДТЕК.\n\nСпробуйте ввести коротше — лише ключове слово (напр. <i>Хрещатик</i>), або іншу назву вулиці (стару чи нову).`
    );
  }
  const more = total > items.length ? `\n\nЗнайдено ${total} варіантів — якщо вашої немає, уточніть назву.` : "";
  const note = hint ? `\n🏠 Будинок <b>${esc(hint)}</b> — запам'ятав, вводити ще раз не треба.` : "";
  await send(env, chatId, `Оберіть вашу вулицю:${note}${more}`, {
    reply_markup: {
      inline_keyboard: items.map((s) => [{ text: s.name, callback_data: `st:${s.id}` }]),
    },
  });
}

export async function onHouseText(env, chatId, user, text) {
  const house = text.trim();
  if (!/\d/.test(house) || house.length > 20) { // буває, замість номера ще раз пишуть вулицю
    return send(env, chatId, "Введіть, будь ласка, лише номер будинку (напр. <i>7</i> або <i>12а</i>).");
  }
  return submitHouse(env, chatId, user.street, house);
}

export async function submitHouse(env, chatId, street, house) {
  // група й графік були для старої адреси
  await setUser(env, chatId, { state: "pending", street, house, grp: null, last_days: null, last_text: null });
  await setEdit(env, chatId, null);
  await setMeta(env, `line:${chatId}`, null); // дві лінії в будинку — запитаємо знову: так людина змінює групу
  await setMeta(env, `wait_told:${chatId}`, null); // ввели адресу — якщо сайт не пускає, перевірка напише знову
  const fast = (await allowAddressRun(env, chatId)) && (await triggerCheck(env, "address"));
  await send(
    env,
    chatId,
    `📍 <b>${esc(street)}, ${esc(house)}</b>\n\n⏳ Перевіряю адресу — це займе ${fast ? "1–2 хвилини" : "до 10 хвилин"}. Я напишу, щойно буде результат.`
  );
}
