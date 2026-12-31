// Команди мешканця: «Коли світло?», графік, попередження за 30 хв, відгуки.

import { mainKeyboard, kbFor, WARN_ON_TEXT, WARN_OFF_TEXT, groupLabel } from "./ui.js";
import { esc, send } from "./telegram.js";
import { setUser, setMeta, getMeta } from "./db.js";
import { whenLight } from "./schedule.js";
import { factText } from "./svitlo-text.js";
import { getEmergency, EMERGENCY_NOW_TEXT, EMERGENCY_MARK } from "./emergency.js";
import { svitloFact } from "./svitlo.js";
import { openLine } from "./line.js";

export async function showNow(env, chatId, user) {
  if (!user || user.state !== "active") return showStatus(env, chatId, user);
  const fact = await svitloFact(env, user);
  const emergency = await getEmergency(env);
  let text;
  if (fact) text = factText(fact, user.last_days, new Date(), !!emergency);
  else text = emergency ? EMERGENCY_NOW_TEXT : whenLight(user.last_days, new Date(), !!(await getMeta(env, "site_refused")));
  return send(env, chatId, text, { reply_markup: kbFor(user) });
}

// Адреса ще не підтверджена. Сайт ДТЕК не пускає перевірку (meta site_refused) — чекати, можливо, доведеться довго
export async function pendingText(env, chatId, user) {
  if (await openLine(env, chatId, user)) return "Виберіть, будь ласка, групу кнопкою вище.";
  return (await getMeta(env, "site_refused"))
    ? "⏳ Адреса ще чекає на перевірку: сайт ДТЕК зараз недоступний для бота. Я напишу, щойно її перевірю."
    : "⏳ Адреса ще перевіряється, зачекайте трохи.";
}

export async function showStatus(env, chatId, user) {
  if (!user || user.state === "awaiting_street" || user.state === "awaiting_house") {
    return send(env, chatId, "Спершу вкажіть адресу — /address");
  }
  if (user.state === "pending") {
    return send(env, chatId, await pendingText(env, chatId, user));
  }
  if (user.state === "stopped") {
    return send(env, chatId, "Ви відписані від сповіщень. /start — підписатися знову.");
  }
  if (!user.last_text) {
    return send(env, chatId, "Графік ще не отримано — спробуйте за кілька хвилин.", {
      reply_markup: kbFor(user),
    });
  }
  const mark = (await getEmergency(env)) ? `${EMERGENCY_MARK}\n\n` : "";
  return send(env, chatId, mark + user.last_text, { reply_markup: kbFor(user) });
}

export async function setWarn(env, chatId, user, on) {
  if (!user || user.state !== "active") return send(env, chatId, "Спершу вкажіть адресу — /address");
  if ((user.warn === 1) === on) {
    return send(
      env,
      chatId,
      on ? "⏰ Попередження про світло вже увімкнено." : "🔕 Попередження про світло вже вимкнено.",
      { reply_markup: mainKeyboard(on) }
    );
  }
  await setUser(env, chatId, { warn: on ? 1 : 0 });
  return send(env, chatId, on ? WARN_ON_TEXT : WARN_OFF_TEXT, { reply_markup: mainKeyboard(on) });
}

const FEEDBACK_MAX = 2000;
const FEEDBACK_GAP = 30_000;

// Пауза між відгуками. Одним запитом і до надсилання — щоб одночасні повідомлення її не обходили
const claimFeedback = async (env, chatId, now = Date.now()) =>
  !!(await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value " +
      "WHERE CAST(meta.value AS INTEGER) <= ?3 RETURNING key"
  )
    .bind(`fblast:${chatId}`, String(now), now - FEEDBACK_GAP)
    .first());

export async function sendFeedback(env, chatId, user, body) {
  if (!env.ADMIN_CHAT_ID) return send(env, chatId, "Наразі відгуки недоступні.");
  if (body.length > FEEDBACK_MAX) {
    return send(env, chatId, `Задовге повідомлення: ${body.length} символів (максимум ${FEEDBACK_MAX}).`);
  }
  if (!(await claimFeedback(env, chatId))) return send(env, chatId, "Зачекайте трохи перед наступним повідомленням 🙏");
  const addr = user?.street ? `📍 ${esc(user.street)}${user.house ? ", " + esc(user.house) : ""}` : "📍 адреса не вказана";
  const grp = user?.grp ? ` · група ${esc(groupLabel(user.grp))}` : "";
  const res = await send(
    env,
    env.ADMIN_CHAT_ID,
    `💬 <b>Відгук</b>\n${addr}${grp}\n\n${esc(body)}\n\n<i>Щоб відповісти — зробіть Reply на це повідомлення.</i>`
  );
  if (!res?.ok) {
    await setMeta(env, `fblast:${chatId}`, null);
    return send(env, chatId, "Не вдалося передати повідомлення, спробуйте пізніше.");
  }
  await setMeta(env, `fbmsg:${res.result.message_id}`, String(chatId));
  return send(env, chatId, "✅ Дякую! Ваше повідомлення передано.");
}

export async function onAdminReply(env, msg) {
  const target = await getMeta(env, `fbmsg:${msg.reply_to_message.message_id}`);
  if (!target) return false; // це не відповідь на відгук
  const res = await send(env, target, `💬 <b>Відповідь адміністратора</b>\n\n${esc(msg.text)}`);
  await send(env, msg.chat.id, res?.ok ? "✅ Відповідь надіслано." : "⚠️ Не вдалося надіслати — можливо, користувач заблокував бота.");
  return true;
}
