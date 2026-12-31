// Будинок із двома лініями: людина вибирає свою групу кнопкою (питає перевірка — checker/line.py).
// meta line:<chat> = {addr: "вулиця|будинок", house, groups: [...], grp}

import { send } from "./telegram.js";
import { getUser, getMeta, setMeta } from "./db.js";
import { groupLabel } from "./ui.js";
import { triggerCheck } from "./github.js";
import { allowAddressRun } from "./limits.js";

// Запитання, на яке людина ще не відповіла (про її теперішню адресу), або null
export async function openLine(env, chatId, user) {
  if (user?.state !== "pending") return null;
  const x = JSON.parse((await getMeta(env, `line:${chatId}`)) || "null");
  return x && !x.grp && x.addr === `${user.street}|${user.house}` ? x : null;
}

export async function onLine(env, chatId, data) {
  const x = await openLine(env, chatId, await getUser(env, chatId));
  const picked = data.slice(3);
  if (!x || (picked !== "?" && !x.groups.includes(picked))) {
    return send(env, chatId, "Щоб змінити адресу, натисніть /address");
  }
  const grp = picked === "?" ? x.groups[0] : picked;
  await setMeta(env, `line:${chatId}`, JSON.stringify({ ...x, grp }));
  const fast = (await allowAddressRun(env, chatId)) && (await triggerCheck(env, "address"));
  if (picked === "?") {
    return send(
      env,
      chatId,
      `Поки візьму групу ${groupLabel(grp)}. Якщо світло вимикатимуть не за графіком, змініть групу через /address.`
    );
  }
  return send(
    env,
    chatId,
    `👍 Група ${groupLabel(grp)}. Графік надійде ${fast ? "за хвилину-дві" : "під час наступної перевірки (до 10 хв)"}.`
  );
}
