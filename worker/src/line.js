// Будинок із двома лініями: людина вибирає свою групу кнопкою (питає перевірка — checker/line.py).
// meta line:<chat> = {addr: "вулиця|будинок", house, groups: [...], grp, unsure}: grp — вибрала, unsure — «Не знаю»

import { send } from "./telegram.js";
import { getUser, getMeta, setMeta } from "./db.js";
import { groupLabel } from "./ui.js";
import { getGroupFixes } from "./admin.js";
import { triggerCheck } from "./github.js";
import { allowAddressRun } from "./limits.js";

// Запитання, на яке людина ще не відповіла (про її теперішню адресу), або null
export async function openLine(env, chatId, user) {
  if (user?.state !== "pending") return null;
  const x = JSON.parse((await getMeta(env, `line:${chatId}`)) || "null");
  return x && !x.grp && !x.unsure && x.addr === `${user.street}|${user.house}` ? x : null;
}

export async function onLine(env, chatId, data) {
  const user = await getUser(env, chatId);
  const x = await openLine(env, chatId, user);
  const picked = data.slice(3);
  if (!x || (picked !== "?" && !x.groups.includes(picked))) {
    return send(env, chatId, "Щоб змінити адресу, натисніть /address");
  }
  await setMeta(env, `line:${chatId}`, JSON.stringify({ ...x, ...(picked === "?" ? { unsure: true } : { grp: picked }) }));
  const fast = (await allowAddressRun(env, chatId)) && (await triggerCheck(env, "address"));
  if (picked === "?") {
    // закріплена адміном група, а без неї перша — так само вирішує перевірка (line_group)
    const grp = (await getGroupFixes(env))[`${user.street}|${x.house}`] || x.groups[0];
    return send(
      env,
      chatId,
      `Поки візьму групу ${groupLabel(grp)}. Якщо світло вимикатимуть не за графіком, змініть групу через /address.`
    );
  }
  return send(
    env,
    chatId,
    `👍 Група ${groupLabel(picked)}. Графік надійде ${fast ? "за хвилину-дві" : "під час наступної перевірки (до 10 хв)"}.`
  );
}
