// Аварійний режим: графіки не діють. Вмикає й вимикає адмін (/emergency_on, /emergency_off).
// Стан — meta emergency = {at, extreme} (немає ключа — режим вимкнено; extreme — оголошено екстрені, від цього залежить
// позначка в повідомленнях із графіком; у записі без цього поля — екстрені). Його ж читає перевірка (checker/emergency.py).

import { send } from "./telegram.js";
import { getMeta, setMeta } from "./db.js";
import { triggerCheck } from "./github.js";
import { kyivTime } from "./schedule.js";
import { extremeNow } from "./news.js";

// extreme — екстрені («аварійні» в Укренерго — те саме), і так за замовчуванням; false — канали пишуть, що графіки не діють, але екстреними не називають; warn — чи ввімкнені в людини попередження за 30 хв
export const emergencyOnText = (extreme = false, warn = true) =>
  `🚨 <b>${extreme ? "У Києві діють екстрені відключення" : "Графіки відключень тимчасово не діють"}</b>\n\n` +
  `${extreme ? "Графіки зараз не діють: світло" : "Світло"} можуть вимкнути або ввімкнути будь-коли. ` +
  (warn ? "Попередження за 30 хв поки не надсилаю. " : "") +
  "Напишу, щойно графіки повернуться.";
// Те, що бачить адмін перед розсилкою
export const emergencyOnPreview = (extreme) =>
  `<i>Так побачать повідомлення всі активні користувачі:</i>\n\n${emergencyOnText(extreme)}\n\n` +
  "<i>Рядок про попередження отримають лише ті, у кого вони ввімкнені.</i>";
export const EMERGENCY_OFF_TEXT = "✅ <b>Графіки знову діють</b>"; // «Зараз за графіком: …» кожному додає перевірка
export const EMERGENCY_NOW_TEXT =
  "🚨 <b>Графіки зараз не діють</b>\nКоли дадуть світло, невідомо. Напишу, щойно графіки повернуться.";
export const EMERGENCY_MARK = "🚨 <b>Графіки тимчасово не діють</b>"; // над графіком

export const getEmergency = async (env) => JSON.parse((await getMeta(env, "emergency")) || "null");

const button = (text, data) => [{ text, callback_data: data }];
const CANCEL = button("Скасувати", "em:no");
export const onButtons = (extreme = false) => [
  button("🚨 Увімкнути й надіслати всім", `em:on:all${extreme ? ":e" : ""}`),
  button("🔕 Увімкнути без розсилки", `em:on:quiet${extreme ? ":e" : ""}`),
  CANCEL,
];
export const offButtons = () => [
  button("✅ Вимкнути й надіслати всім", "em:off:all"),
  button("🔕 Вимкнути без розсилки", "em:off:quiet"),
  CANCEL,
];

// Режим увімкнули ще до оголошення екстрених — запам'ятати, що вони є (сам режим це не вмикає)
export async function markExtreme(env) {
  const cur = await getEmergency(env);
  if (cur?.extreme === false) await setMeta(env, "emergency", JSON.stringify({ ...cur, extreme: true }));
}

export async function onEmergencyCmd(env, chatId, on) {
  const cur = await getEmergency(env);
  if (!on && !cur) return send(env, chatId, "Аварійний режим і так вимкнено.");
  const extreme = on && (await extremeNow()); // як назвали відключення канали
  const preview = on
    ? emergencyOnPreview(extreme)
    : `<i>Так побачать повідомлення всі активні користувачі:</i>\n\n${EMERGENCY_OFF_TEXT}` +
      "\n\nЗараз за графіком: <i>стан для адреси користувача</i>.";
  const rows = !on ? offButtons() : cur ? [button("📤 Надіслати всім", `em:on:all${extreme ? ":e" : ""}`), CANCEL] : onButtons(extreme);
  const head = on && cur ? `🚨 Аварійний режим уже ввімкнено (з ${kyivTime(cur.at)}).\n\n` : "";
  return send(env, chatId, head + preview, {
    reply_markup: { inline_keyboard: rows },
  });
}

export async function onEmergencyCallback(env, chatId, data) {
  if (data === "em:no") return send(env, chatId, "Скасовано.");
  const [, dir, who, extreme] = data.split(":");
  const on = dir === "on";
  const cur = await getEmergency(env);
  if (!on && !cur) return send(env, chatId, "Аварійний режим і так вимкнено."); // повторне натискання старої кнопки

  // розсилку адміна, що ще чекає в черзі, не затираємо; власну застарілу — прибираємо
  const queued = JSON.parse((await getMeta(env, "broadcast")) || "null");
  if (who === "all" && queued && !queued.emergency) {
    return send(env, chatId, "Попередня розсилка ще не пішла. Спробуйте за кілька хвилин або виберіть варіант без розсилки.");
  }
  if (on) {
    const next = cur || { at: new Date().toISOString(), extreme: false };
    await setMeta(env, "emergency", JSON.stringify(extreme ? { ...next, extreme: true } : next));
  }
  else await setMeta(env, "emergency", null);
  if (who === "all") {
    await setMeta(
      env,
      "broadcast",
      JSON.stringify({
        html: on ? emergencyOnText(!!extreme) : EMERGENCY_OFF_TEXT,
        ...(on && { html_no_warn: emergencyOnText(!!extreme, false) }), // кому який — вирішує перевірка
        to: null, admin: chatId, at: new Date().toISOString(), emergency: true, status: !on,
      })
    );
  } else if (queued?.emergency) await setMeta(env, "broadcast", null);

  const fast = await triggerCheck(env, "emergency");
  const when = fast ? "за 1–2 хвилини" : "з найближчою перевіркою (до 10 хв)";
  return send(
    env,
    chatId,
    (on
      ? `🚨 <b>Аварійний режим увімкнено.</b>\n«Коли світло?» уже показує, що графіки не діють. Попередження замовкнуть, а закріплений графік оновиться ${when}.`
      : `✅ <b>Аварійний режим вимкнено.</b>\n«Коли світло?» знову показує графік. Попередження й закріплений графік повернуться ${when}.`) +
      (who === "all" ? "\n\n⏳ Тоді ж піде й розсилка, надішлю звіт." : "\n\nКористувачам нічого не надіслано.") +
      (on ? "\n\nВимкнути — /emergency_off" : "")
  );
}
