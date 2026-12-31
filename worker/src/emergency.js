// Аварійний режим: графіки не діють. Вмикає й вимикає адмін (/emergency_on, /emergency_off).
// Стан — meta emergency = {at, extreme} (немає ключа — режим вимкнено; extreme — оголошено екстрені, від цього залежить
// позначка в повідомленнях із графіком; у записі без цього поля — екстрені). Його ж читає перевірка (checker/emergency.py).

import { send } from "./telegram.js";
import { getMeta, setMeta } from "./db.js";
import { triggerCheck } from "./github.js";
import { kyivNow, kyivTime } from "./schedule.js";
import { latestNews, NEWS_CHANNELS } from "./news.js";

// extreme — екстрені («аварійні» в Укренерго — те саме), і так за замовчуванням; false — канали пишуть, що графіки не діють, але екстреними не називають; warn — чи ввімкнені в людини попередження за 30 хв
// src — звідки новина: {channel, id, at} (допис), "site" (банер) або null (без рядка «За даними…»)
export const emergencyOnText = (extreme = false, warn = true, src = null) =>
  `🚨 <b>${extreme ? "У Києві діють екстрені відключення" : "Графіки відключень тимчасово не діють"}</b>\n\n` +
  `${extreme ? "Графіки зараз не діють: світло" : "Світло"} можуть вимкнути або ввімкнути будь-коли. ` +
  (warn ? "Попередження за 30 хв поки не надсилаю. " : "") +
  "Напишу, щойно графіки повернуться." +
  sourceLine(src);

function sourceLine(src) {
  if (!src) return "";
  if (src === "site") return "\n\nЗа даними сайту ДТЕК";
  const day = kyivNow(new Date(src.at)).date;
  const when = (day === kyivNow().date ? "" : `${day.slice(8)}.${day.slice(5, 7)}, `) + kyivTime(src.at);
  return `\n\nЗа даними <a href="https://t.me/${src.channel}/${src.id}">${NEWS_CHANNELS[src.channel]}</a>, ${when}`;
}
// Джерело їде в самій кнопці (до 64 байтів), щоб надіслати саме те, що адмін бачив у перегляді
const packSource = (src) =>
  !src ? "" : src === "site" ? "|site" : `|${src.channel}/${src.id}/${Math.floor(Date.parse(src.at) / 60000)}`;
function unpackSource(s) {
  if (!s || s === "site") return s || null;
  const [channel, id, min] = s.split("/");
  return NEWS_CHANNELS[channel] ? { channel, id, at: new Date(min * 60000).toISOString() } : null;
}
// Те, що бачить адмін перед розсилкою
export const emergencyOnPreview = (extreme, src) =>
  `<i>Так побачать повідомлення всі активні користувачі:</i>\n\n${emergencyOnText(extreme, true, src)}\n\n` +
  "<i>Рядок про попередження отримають лише ті, у кого вони ввімкнені.</i>";
export const EMERGENCY_OFF_TEXT = "✅ <b>Графіки знову діють</b>"; // «Зараз за графіком: …» кожному додає перевірка
export const EMERGENCY_NOW_TEXT =
  "🚨 <b>Графіки зараз не діють</b>\nКоли дадуть світло, невідомо. Напишу, щойно графіки повернуться.";
export const EMERGENCY_MARK = "🚨 <b>Графіки тимчасово не діють</b>"; // над графіком

export const getEmergency = async (env) => JSON.parse((await getMeta(env, "emergency")) || "null");

const button = (text, data) => [{ text, callback_data: data }];
const CANCEL = button("Скасувати", "em:no");
export const onButtons = (extreme = false, src = null) => [
  button("🚨 Увімкнути й надіслати всім", `em:on:all${extreme ? ":e" : ""}${packSource(src)}`),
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
  const { extreme, src } = on ? await latestNews() : {}; // як назвали відключення канали й де саме
  const preview = on
    ? emergencyOnPreview(extreme, src)
    : `<i>Так побачать повідомлення всі активні користувачі:</i>\n\n${EMERGENCY_OFF_TEXT}` +
      "\n\nЗараз за графіком: <i>стан для адреси користувача</i>.";
  const rows = !on ? offButtons() : cur ? [button("📤 Надіслати всім", `em:on:all${extreme ? ":e" : ""}${packSource(src)}`), CANCEL] : onButtons(extreme, src);
  const head = on && cur ? `🚨 Аварійний режим уже ввімкнено (з ${kyivTime(cur.at)}).\n\n` : "";
  return send(env, chatId, head + preview, {
    reply_markup: { inline_keyboard: rows },
  });
}

export async function onEmergencyCallback(env, chatId, data) {
  if (data === "em:no") return send(env, chatId, "Скасовано.");
  const [action, packed] = data.split("|");
  const [, dir, who, extreme] = action.split(":");
  const src = unpackSource(packed);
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
        html: on ? emergencyOnText(!!extreme, true, src) : EMERGENCY_OFF_TEXT,
        ...(on && { html_no_warn: emergencyOnText(!!extreme, false, src) }), // кому який — вирішує перевірка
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
