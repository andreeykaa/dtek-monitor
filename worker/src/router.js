// Розподіл повідомлень і натискань кнопок між модулями.

import { BTN_SCHEDULE, BTN_ADDRESS, BTN_WARN_ON, BTN_WARN_OFF, BTN_NOW, kbFor, WELCOME, HELP, addrText } from "./ui.js";
import { esc, tg, send, isAdmin } from "./telegram.js";
import { getUser, setUser, setMeta, getMeta, deleteUser, hasUserMeta } from "./db.js";
import { triggerCheck } from "./github.js";
import { askStreet, getEdit, endEdit, onEditCancel, chooseStreet, takeHint, onStreetText, onHouseText, submitHouse } from "./address.js";
import { showNow, showStatus, pendingText, setWarn, sendFeedback, onAdminReply } from "./user.js";
import { addSource, onSvitloCmd, onSourceCallback } from "./svitlo-admin.js";
import { onBeaconAdd, onBeaconCmd, setBeaconMode } from "./beacon.js";
import { isSiteSchedule, onSiteSchedule, onSiteScheduleCallback } from "./site-schedule.js";
import { onLine } from "./line.js";
import { onEmergencyCmd, onEmergencyCallback } from "./emergency.js";
import {
  broadcastHtml,
  onGroupFix,
  setGroupFix,
  onGroupFixCallback,
  onBroadcast,
  broadcastPreview,
  onRemind,
  sendReminders,
  onStats,
} from "./admin.js";

async function onPick(env, chatId, data) {
  const raw = await getMeta(env, `pick:${chatId}`);
  await setMeta(env, `pick:${chatId}`, null);
  if (data === "pk:no") return send(env, chatId, "Скасовано.");
  if (!raw) return send(env, chatId, "Вибір застарів — надішліть команду ще раз.");
  const p = JSON.parse(raw);
  const a = p.list[Number(data.slice(3))];
  if (!a) return send(env, chatId, "Вибір застарів — надішліть команду ще раз.");
  const to = { street: a[0], house: a[1] };
  if (p.purpose === "bh") {
    if (p.extra?.body) return broadcastPreview(env, chatId, p.extra.body, to);
    await setMeta(env, `adminwait:${chatId}`, JSON.stringify({ kind: "bh_text", to }));
    return send(env, chatId, `📍 <b>${esc(addrText(to))}</b>\n\nНадішліть текст повідомлення наступним повідомленням.`);
  }
  if (p.purpose === "gf") {
    await setMeta(env, `adminwait:${chatId}`, JSON.stringify({ kind: "gf_group", to }));
    return send(env, chatId, `📍 <b>${esc(addrText(to))}</b>\n\nЯку групу закріпити? Надішліть номер, напр. <code>33</code>.`);
  }
  if (p.purpose === "sv_add") {
    const draft = { ...p.extra, targets: [to] };
    await setMeta(env, `svdraft:${chatId}`, JSON.stringify(draft));
    return send(env, chatId, `📍 <b>${esc(addrText(to))}</b>\n\nДе стоїть цей Світлобот?`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🏠 У цьому будинку", callback_data: "svk:same" }],
          [{ text: "🏘 У сусідньому будинку", callback_data: "svk:near" }],
          [{ text: "Скасувати", callback_data: "svk:no" }],
        ],
      },
    });
  }
}

// Відповідь адміна текстом на запит бота (текст розсилки, адреса сусіднього Світлобота)
async function onAdminWait(env, chatId, text) {
  const raw = await getMeta(env, `adminwait:${chatId}`);
  if (!raw) return false;
  await setMeta(env, `adminwait:${chatId}`, null);
  const w = JSON.parse(raw);
  if (w.kind === "bh_text") {
    await broadcastPreview(env, chatId, text, w.to);
    return true;
  }
  if (w.kind === "gf_group") {
    await setGroupFix(env, chatId, w.to, text.trim());
    return true;
  }
  if (w.kind === "sv_label") {
    await addSource(env, chatId, { ...w.draft, kind: "near", label: text.trim() });
    return true;
  }
  return false;
}

export async function onMessage(env, msg, origin) {
  if (msg.chat?.type !== "private" || typeof msg.text !== "string") return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : null;
  const user = await getUser(env, chatId);

  // відповідь адміна на переслане повідомлення-відгук
  if (isAdmin(env, chatId) && msg.reply_to_message && !cmd) {
    if (await onAdminReply(env, msg)) return;
  }

  // графік, скопійований закладкою зі сторінки ДТЕК
  if (isAdmin(env, chatId) && isSiteSchedule(text)) return onSiteSchedule(env, chatId, text);

  // відгук: «/feedback текст» одразу, або «/feedback» → наступне повідомлення
  const fbWaiting = await getMeta(env, `fbwait:${chatId}`);
  if (fbWaiting) await setMeta(env, `fbwait:${chatId}`, null);
  if (cmd === "/feedback") {
    const body = text.replace(/^\/feedback(@\S+)?/i, "").trim();
    if (body) return sendFeedback(env, chatId, user, body);
    await setMeta(env, `fbwait:${chatId}`, "1");
    return send(
      env,
      chatId,
      "💬 Напишіть одним повідомленням, що подобається, що ні або що не працює — я передам адміністратору."
    );
  }
  const isButton = [BTN_NOW, BTN_SCHEDULE, BTN_ADDRESS, BTN_WARN_ON, BTN_WARN_OFF].includes(text);
  if (fbWaiting && !cmd && !isButton) return sendFeedback(env, chatId, user, text);
  // адмін відповідає на запит бота (текст розсилки будинку, адреса сусіднього Світлобота)
  if (isAdmin(env, chatId)) {
    if (cmd) await setMeta(env, `adminwait:${chatId}`, null);
    else if (!isButton && (await onAdminWait(env, chatId, text))) return;
  }

  if (cmd === "/start") {
    if (user?.street && user?.house && (user.state === "active" || user.state === "stopped")) {
      // відписалися, не дочекавшись перевірки адреси, — перевіряємо її, інакше графік не надходив би ніколи
      if (user.state === "stopped" && !user.grp) return submitHouse(env, chatId, user.street, user.house);
      await endEdit(env, chatId);
      await setUser(env, chatId, { state: "active" });
      return send(
        env,
        chatId,
        `${user.state === "stopped" ? "🔔 Підписку відновлено!" : "Ви вже підписані."}\n📍 ${esc(user.street)}, ${esc(user.house)}\n\n${HELP}`,
        { reply_markup: kbFor(user) }
      );
    }
    return askStreet(env, chatId, WELCOME);
  }
  if (cmd === "/address" || text === BTN_ADDRESS) return askStreet(env, chatId, "", user);
  if (cmd === "/status" || text === BTN_SCHEDULE) return showStatus(env, chatId, user);
  if (cmd === "/light" || text === BTN_NOW) return showNow(env, chatId, user);
  if (text === BTN_WARN_ON || text === BTN_WARN_OFF) return setWarn(env, chatId, user, text === BTN_WARN_ON);
  if (cmd === "/stop") {
    if (user) {
      await endEdit(env, chatId);
      await setUser(env, chatId, { state: "stopped" });
    }
    return send(
      env,
      chatId,
      "🔕 Ви відписались від сповіщень.\n/start — підписатися знову.\n/delete — повністю видалити ваші дані.",
      { reply_markup: { remove_keyboard: true } }
    );
  }
  if (cmd === "/delete") {
    if (!user && !(await hasUserMeta(env, chatId))) return send(env, chatId, "Про вас нічого не збережено.");
    return send(
      env,
      chatId,
      "Видалити всі ваші дані — адресу, групу і збережений графік?\nСповіщення припиняться.",
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🗑 Так, видалити", callback_data: "del:yes" }],
            [{ text: "Скасувати", callback_data: "del:no" }],
          ],
        },
      }
    );
  }
  if (cmd === "/help") {
    return send(
      env,
      chatId,
      HELP +
        (isAdmin(env, chatId)
          ? "\n\n<b>Адмін:</b>\n• /broadcast текст — повідомлення всім активним\n" +
            "• /broadcast_house [текст] — лише одному будинку (вибір кнопками)\n" +
            "• /emergency_on, /emergency_off — графіки не діють / знову діють\n• /stats — статистика\n" +
            "• /svitlo_list — джерела Світлобота; /svitlo_add посилання — додати; /svitlo_on, /svitlo_off, /svitlo_remove\n" +
            "• /group_fix — закріпити групу для будинку вручну (якщо сайт ДТЕК вказує не ту)\n" +
            "• відповісти на відгук — Reply на повідомлення з відгуком"
          : "")
    );
  }
  if ((cmd === "/broadcast" || cmd === "/broadcast_house") && isAdmin(env, chatId)) return onBroadcast(env, chatId, text);
  if ((cmd === "/emergency_on" || cmd === "/emergency_off") && isAdmin(env, chatId)) {
    return onEmergencyCmd(env, chatId, cmd === "/emergency_on");
  }
  if (cmd === "/stats" && isAdmin(env, chatId)) return onStats(env, chatId);
  if (["/svitlo", "/svitlo_on", "/svitlo_off", "/svitlo_list", "/svitlo_add", "/svitlo_remove"].includes(cmd)) {
    return onSvitloCmd(env, chatId, user, cmd, text);
  }
  if (cmd === "/remind" && isAdmin(env, chatId)) return onRemind(env, chatId);
  if (cmd === "/group_fix" && isAdmin(env, chatId)) return onGroupFix(env, chatId);
  if (cmd === "/beacon" && isAdmin(env, chatId)) return onBeaconCmd(env, chatId);
  if (cmd === "/beacon_add" && isAdmin(env, chatId)) return onBeaconAdd(env, chatId, origin);

  if (!user) return askStreet(env, chatId, WELCOME);
  if (cmd) return send(env, chatId, HELP);

  switch (user.state) {
    case "awaiting_street":
      return onStreetText(env, chatId, text);
    case "awaiting_house":
      return onHouseText(env, chatId, user, text);
    case "pending":
      return send(env, chatId, await pendingText(env, chatId, user));
    case "stopped":
      return send(env, chatId, "Ви відписані від сповіщень. /start — підписатися знову.");
    default: {
      const edit = await getEdit(env, chatId, user); // змінює адресу
      if (edit) return edit.street ? onHouseText(env, chatId, edit, text) : onStreetText(env, chatId, text);
      return send(env, chatId, HELP, { reply_markup: kbFor(user) });
    }
  }
}

export async function onCallback(env, cb) {
  const chatId = cb.message?.chat?.id;
  const data = cb.data || "";
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (!chatId) return;
  const clearButtons = () =>
    tg(env, "editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: cb.message.message_id,
      reply_markup: { inline_keyboard: [] },
    });

  if (data.startsWith("pk:") && isAdmin(env, chatId)) {
    await clearButtons();
    return onPick(env, chatId, data);
  }
  if ((data === "gfa" || data.startsWith("gfx:")) && isAdmin(env, chatId)) {
    await clearButtons();
    return onGroupFixCallback(env, chatId, data);
  }
  if (data.startsWith("sf:") && isAdmin(env, chatId)) {
    await clearButtons();
    return onSiteScheduleCallback(env, chatId, data);
  }
  if (/^em:(no|(on|off):(all|quiet)|on:(all|quiet):e)(\|(site|\w+\/\d+\/\d+))?$/.test(data) && isAdmin(env, chatId)) {
    await clearButtons();
    return onEmergencyCallback(env, chatId, data);
  }
  if (/^sv(k|on|off|rm):/.test(data) && isAdmin(env, chatId)) {
    await clearButtons();
    return onSourceCallback(env, chatId, data);
  }
  if ((data === "bm:home" || data === "bm:away") && isAdmin(env, chatId)) {
    await clearButtons();
    return setBeaconMode(env, chatId, data.slice(3));
  }
  if (data.startsWith("bh:") && isAdmin(env, chatId)) {
    // відповідь на запитання маячка; врахує її найближчий запуск cron
    const [, answer, id] = data.split(":");
    await setMeta(env, "beacon_ans", JSON.stringify({ id, yes: answer === "yes" }));
    return clearButtons();
  }
  if (data === "sv:mute") {
    await clearButtons();
    if (await getUser(env, chatId)) await setMeta(env, `svitlo_mute:${chatId}`, "1"); // після /delete нічого не зберігаємо
    return send(env, chatId, "🔕 Добре, повідомлення Світлобота більше не надходитимуть. Повернути — /svitlo");
  }

  if ((data === "bc:send" || data === "bc:no") && isAdmin(env, chatId)) {
    await clearButtons();
    const draft = await getMeta(env, "broadcast_draft");
    await setMeta(env, "broadcast_draft", null);
    if (data === "bc:no") return send(env, chatId, "Розсилку скасовано.");
    if (!draft) return send(env, chatId, "Чернетку не знайдено — надішліть /broadcast ще раз.");
    const d = JSON.parse(draft);
    await setMeta(
      env,
      "broadcast",
      JSON.stringify({ html: broadcastHtml(d.body), to: d.to || null, admin: chatId, at: new Date().toISOString() })
    );
    const fast = await triggerCheck(env, "broadcast");
    return send(
      env,
      chatId,
      `⏳ Розсилку поставлено в чергу — піде ${fast ? "за 1–2 хвилини" : "з найближчою перевіркою (до 10 хв)"}. Надішлю звіт.`
    );
  }

  if ((data === "rm:send" || data === "rm:no") && isAdmin(env, chatId)) {
    await clearButtons();
    if (data === "rm:no") return send(env, chatId, "Нагадування скасовано.");
    return sendReminders(env, chatId);
  }

  if (data === "ad:no") {
    await clearButtons();
    return onEditCancel(env, chatId);
  }

  if (data.startsWith("ln:")) {
    await clearButtons();
    return onLine(env, chatId, data);
  }

  if (data === "warn:on" || data === "warn:no") {
    await clearButtons();
    if (data === "warn:no") return; // «Ні, дякую» — без відповіді
    return setWarn(env, chatId, await getUser(env, chatId), true);
  }

  if (data === "del:yes") {
    await deleteUser(env, chatId);
    await clearButtons();
    return send(env, chatId, "🗑 Ваші дані видалено.\nЯкщо захочете повернутися — /start.", {
      reply_markup: { remove_keyboard: true },
    });
  }
  if (data === "del:no") {
    await clearButtons();
    return send(env, chatId, "Гаразд, нічого не видалено.");
  }
  if (!data.startsWith("st:")) return;

  const user = await getUser(env, chatId);
  const edit = await getEdit(env, chatId, user);
  if (user?.state !== "awaiting_street" && !(edit && !edit.street)) {
    return send(env, chatId, "Щоб змінити адресу, натисніть /address");
  }
  const row = await env.DB.prepare("SELECT name FROM streets WHERE id = ?")
    .bind(Number(data.slice(3)))
    .first();
  if (!row) return send(env, chatId, "Список вулиць оновився — введіть назву ще раз.");

  await clearButtons();
  const hint = await takeHint(env, chatId);
  return hint ? submitHouse(env, chatId, row.name, hint) : chooseStreet(env, chatId, row.name);
}
