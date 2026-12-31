// Адмін: джерела Світлобота (/svitlo_list, /svitlo_add, /svitlo_on, /svitlo_off, /svitlo_remove) і /svitlo мешканця.

import { kbFor, addrText } from "./ui.js";
import { esc, send, isAdmin } from "./telegram.js";
import { setMeta, setMetaMany, getMeta } from "./db.js";
import { hmMin } from "./schedule.js";
import { channelTitle, svitloIntro } from "./svitlo-text.js";
import {
  SVITLO_MUTE_KB,
  getSources,
  saveSources,
  sameAddr,
  sourceFor,
  svitloRecipients,
  enqueue,
  drainQueue,
  readChannel,
} from "./svitlo.js";
import { askAddress } from "./admin.js";

const srcLine = (s, st) =>
  `${s.live ? "🟢 для мешканців" : "🧪 пробний режим"} · <b>${esc(s.targets.map(addrText).join("; "))}</b>\n` +
  `   канал t.me/${esc(s.channel)} · ${s.kind === "same" ? "у цьому будинку" : `сусідній: ${esc(s.label)}`}` +
  (st ? `\n   ${st.ok ? "читається ✓" : `⚠️ не читається: ${esc(st.reason || "")}`}` : "");

async function sourceButtons(env, chatId, list, prefix, title) {
  if (!list.length) return send(env, chatId, "Немає відповідних джерел. Список — /svitlo_list");
  return send(env, chatId, title, {
    reply_markup: {
      inline_keyboard: [
        ...list.map((s) => [{ text: s.targets.map(addrText).join("; "), callback_data: `${prefix}:${s.id}` }]),
        [{ text: "Скасувати", callback_data: `${prefix}:-` }],
      ],
    },
  });
}

export async function addSource(env, chatId, d) {
  const sources = await getSources(env);
  if (sources.some((s) => s.targets.some((t) => sameAddr(t, d.targets[0])))) {
    return send(env, chatId, "Для цієї адреси вже є джерело. Спершу приберіть його — /svitlo_remove");
  }
  const id = sources.some((s) => s.id === d.channel) ? `${d.channel}_${Date.now() % 100000}` : d.channel;
  const src = { id, channel: d.channel, label: d.kind === "same" ? addrText(d.targets[0]) : d.label, kind: d.kind, targets: d.targets, live: false };
  await saveSources(env, [...sources, src]);
  return send(
    env,
    chatId,
    `✅ Джерело додано в пробному режимі:\n${srcLine(src)}\n\n` +
      "Коли світло зникатиме чи з'являтиметься, пробні повідомлення приходитимуть лише вам. " +
      "Увімкнути для мешканців — /svitlo_on"
  );
}

// Адмін: /svitlo_list, /svitlo_add <посилання>, /svitlo_on, /svitlo_off, /svitlo_remove.
// Користувач: /svitlo — знову отримувати повідомлення Світлобота.
export async function onSvitloCmd(env, chatId, user, cmd, text) {
  if (cmd !== "/svitlo") {
    if (!isAdmin(env, chatId)) return;
    const sources = await getSources(env);
    if (cmd === "/svitlo_list") {
      if (!sources.length) return send(env, chatId, "Джерел Світлобота немає. Додати — /svitlo_add посилання_на_канал");
      const lines = [];
      for (const s of sources) lines.push(srcLine(s, JSON.parse((await getMeta(env, `svitlo_status:${s.id}`)) || "null")));
      return send(env, chatId, `💡 <b>Джерела Світлобота</b>\n\n${lines.join("\n\n")}\n\n/svitlo_add · /svitlo_on · /svitlo_off · /svitlo_remove`);
    }
    if (cmd === "/svitlo_add") {
      const arg = text.replace(/^\/svitlo_add(@\S+)?/i, "").trim();
      const channel = (arg.match(/(?:t\.me\/(?:s\/)?|@)?([A-Za-z0-9_]{5,})\/?$/) || [])[1];
      if (!channel) {
        return send(env, chatId, "Використання: <code>/svitlo_add https://t.me/назва_каналу</code>\n\nКанал має бути публічним каналом Світлобота.");
      }
      const r = await readChannel(channel);
      if (r.reason) return send(env, chatId, `Не вдалося прочитати канал t.me/${esc(channel)}: ${esc(r.reason)}.`);
      const last = r.events[r.events.length - 1];
      const title = channelTitle(r.html || "");
      return askAddress(
        env,
        chatId,
        "sv_add",
        { channel },
        `📡 Канал: <b>${esc(title || channel)}</b>\nОстання подія: ${last.on ? "🟢 світло є" : "🔴 світла немає"} з ${last.date.slice(8, 10)}.${last.date.slice(5, 7)}, ${hmMin(last.minute)}\n\n🏠 Для якого будинку його підключити?`
      );
    }
    if (cmd === "/svitlo_on") return sourceButtons(env, chatId, sources.filter((s) => !s.live), "svon", "Для якого будинку ввімкнути Світлобот мешканцям? Вони одразу отримають знайомство.");
    if (cmd === "/svitlo_off") return sourceButtons(env, chatId, sources.filter((s) => s.live), "svoff", "Для якого будинку вимкнути (повернути в пробний режим)?");
    if (cmd === "/svitlo_remove") return sourceButtons(env, chatId, sources, "svrm", "Яке джерело прибрати?");
    return;
  }
  // /svitlo
  if (!sourceFor(await getSources(env), user)) {
    return send(env, chatId, "Для вашої адреси поки немає даних Світлобота.", { reply_markup: kbFor(user) });
  }
  await setMeta(env, `svitlo_mute:${chatId}`, null);
  return send(env, chatId, "🔔 Повідомлення Світлобота знову ввімкнено.", { reply_markup: kbFor(user) });
}

// Кнопки адміна для джерел: svon / svoff / svrm / svk (де стоїть Світлобот при додаванні)
export async function onSourceCallback(env, chatId, data) {
  const [prefix, id] = data.split(":");
  if (prefix === "svk") {
    const raw = await getMeta(env, `svdraft:${chatId}`);
    await setMeta(env, `svdraft:${chatId}`, null);
    if (id === "no") return send(env, chatId, "Скасовано.");
    if (!raw) return send(env, chatId, "Вибір застарів — надішліть /svitlo_add ще раз.");
    const draft = JSON.parse(raw);
    if (id === "same") return addSource(env, chatId, { ...draft, kind: "same" });
    await setMeta(env, `adminwait:${chatId}`, JSON.stringify({ kind: "sv_label", draft }));
    return send(env, chatId, "Надішліть адресу будинку, де стоїть Світлобот, так, як її бачитимуть мешканці. Наприклад: <code>вул. Садова, 4</code>");
  }
  if (id === "-") return send(env, chatId, "Скасовано.");
  const sources = await getSources(env);
  const src = sources.find((s) => s.id === id);
  if (!src) return send(env, chatId, "Джерело не знайдено — /svitlo_list");
  if (prefix === "svrm") {
    await saveSources(env, sources.filter((s) => s.id !== id));
    for (const k of ["svitlo", "svitlo_status", "svitlo_fail"]) await setMeta(env, `${k}:${id}`, null);
    return send(env, chatId, `🗑 Джерело для ${esc(src.targets.map(addrText).join("; "))} прибрано.`);
  }
  if (prefix === "svoff") {
    src.live = false;
    await saveSources(env, sources);
    return send(env, chatId, `⏸ Світлобот для ${esc(src.targets.map(addrText).join("; "))} вимкнено. Повідомлення знову приходять лише вам, у пробному режимі.`);
  }
  if (prefix === "svon") {
    src.live = true;
    await saveSources(env, sources);
    const rec = await svitloRecipients(env, src);
    const items = rec.map((u) => ({ c: u.chat_id, t: svitloIntro(src, src.targets[0]), k: { reply_markup: SVITLO_MUTE_KB } }));
    // мешканці, які вже отримали знайомство, не отримають знайомство для нових
    await setMetaMany(env, "svitlo_intro", rec.map((u) => u.chat_id), "1");
    await enqueue(env, items);
    const d = await drainQueue(env);
    return send(
      env,
      chatId,
      `✅ Світлобот увімкнено для мешканців ${esc(src.targets.map(addrText).join("; "))}.\n` +
        `Знайомство надіслано: ${d.ok} з ${items.length}` +
        (d.left ? ` (решта — протягом кількох хвилин)` : "") +
        "."
    );
  }
}
