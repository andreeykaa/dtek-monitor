// Адмін: розсилки, ручні групи, нагадування, статистика.

import { groupLabel, addrText } from "./ui.js";
import { esc, send } from "./telegram.js";
import { setMeta, setMetaMany, getMeta } from "./db.js";
import { triggerCheck } from "./github.js";

export const broadcastHtml = (body) => `📢 <b>ДТЕК Монітор</b>\n\n${esc(body)}`;

// Адреси з активними користувачами — кнопками; для ручної групи ще й ті, що чекають на перевірку (⏳, угорі):
// закріплена група підтверджує їх, поки сайт ДТЕК недоступний. purpose: bh (розсилка будинку) | gf (ручна група) | sv_add (Світлобот)
export async function askAddress(env, chatId, purpose, extra, title) {
  const { results } = await env.DB.prepare(
    "SELECT street, house, count(*) AS n, max(state = 'pending') AS waits FROM users " +
      "WHERE (state = 'active' OR (state = 'pending' AND ?)) AND street IS NOT NULL AND house IS NOT NULL " +
      "GROUP BY street, house ORDER BY waits DESC, n DESC, street, house LIMIT 40"
  )
    .bind(purpose === "gf" ? 1 : 0)
    .all();
  if (!results.length) return send(env, chatId, "Немає жодної адреси з активними користувачами.");
  await setMeta(env, `pick:${chatId}`, JSON.stringify({ purpose, extra, list: results.map((r) => [r.street, r.house]) }));
  return send(env, chatId, title, {
    reply_markup: {
      inline_keyboard: [
        ...results.map((r, i) => [{ text: `${r.waits ? "⏳ " : ""}${r.street}, ${r.house} — ${r.n}`, callback_data: `pk:${i}` }]),
        [{ text: "Скасувати", callback_data: "pk:no" }],
      ],
    },
  });
}

// meta group_fix: {"вулиця|будинок": "GPV33.1" | null}. null — закріплення знято, перевірка поверне групу з сайту
export async function getGroupFixes(env) {
  try {
    return JSON.parse((await getMeta(env, "group_fix")) || "{}") || {};
  } catch {
    return {};
  }
}

function parseGroup(text) {
  const m = String(text).trim().match(/^(?:гр(?:упа)?\.?\s*)?(\d{1,2})(?:\.(\d))?$/i);
  return m ? `GPV${Number(m[1])}.${m[2] || 1}` : null;
}

export async function onGroupFix(env, chatId) {
  const fixes = Object.entries(await getGroupFixes(env)).filter(([, g]) => g);
  const rows = fixes.map(([k, g], i) => [
    { text: `❌ Зняти: ${k.replace("|", ", ")} — група ${groupLabel(g)}`, callback_data: `gfx:${i}` },
  ]);
  rows.push([{ text: "➕ Закріпити групу для будинку", callback_data: "gfa" }]);
  const list = fixes.length
    ? fixes.map(([k, g]) => `• ${esc(k.replace("|", ", "))} — група <b>${esc(groupLabel(g))}</b>`).join("\n")
    : "Зараз жодної.";
  return send(
    env,
    chatId,
    `📌 <b>Ручні групи</b>\n\nДля цих будинків бот бере групу не із сайту ДТЕК, а закріплену вручну:\n${list}`,
    { reply_markup: { inline_keyboard: rows } }
  );
}

export async function setGroupFix(env, chatId, to, text) {
  const g = parseGroup(text);
  if (!g) {
    await setMeta(env, `adminwait:${chatId}`, JSON.stringify({ kind: "gf_group", to }));
    return send(env, chatId, "Не схоже на номер групи. Надішліть число, напр. <code>33</code>.");
  }
  const fixes = await getGroupFixes(env);
  fixes[`${to.street}|${to.house}`] = g;
  await setMeta(env, "group_fix", JSON.stringify(fixes));
  const fast = await triggerCheck(env, "group");
  return send(
    env,
    chatId,
    `✅ Для <b>${esc(addrText(to))}</b> закріплено групу <b>${esc(groupLabel(g))}</b>.\n\n` +
      `Мешканці отримають графік цієї групи ${fast ? "за хвилину-дві" : "під час наступної перевірки (до 10 хв)"}. ` +
      "Якщо сайт ДТЕК знову вкаже цю групу, я напишу, що закріплення можна зняти.\n\nЗняти — /group_fix"
  );
}

export async function onGroupFixCallback(env, chatId, data) {
  if (data === "gfa") return askAddress(env, chatId, "gf", null, "🏠 Для якого будинку закріпити групу?");
  const fixes = await getGroupFixes(env);
  const k = Object.entries(fixes).filter(([, g]) => g)[Number(data.slice(4))]?.[0];
  if (!k) return send(env, chatId, "Список змінився — надішліть /group_fix ще раз.");
  fixes[k] = null;
  await setMeta(env, "group_fix", JSON.stringify(fixes));
  const fast = await triggerCheck(env, "group");
  return send(
    env,
    chatId,
    `✅ Закріплення для <b>${esc(k.replace("|", ", "))}</b> знято. Бот поверне групу із сайту ДТЕК ` +
      `${fast ? "за хвилину-дві" : "під час наступної перевірки (до 10 хв)"}.`
  );
}

// /broadcast — усім активним; /broadcast_house [текст] — вибрати будинок кнопками
export async function onBroadcast(env, chatId, text) {
  const house = /^\/broadcast_house/i.test(text);
  const body = text.replace(/^\/broadcast(_house)?(@\S+)?/i, "").trim();
  if (house) {
    if (body.length > 3500) return send(env, chatId, `Задовгий текст: ${body.length} символів (максимум 3500).`);
    return askAddress(env, chatId, "bh", body ? { body } : null, "🏠 Якому будинку надіслати повідомлення?");
  }
  if (!body) {
    return send(
      env,
      chatId,
      "Використання: <code>/broadcast текст повідомлення</code>\n\nТекст можна писати в кілька рядків. Перед відправкою я покажу, як він виглядатиме.\n\n" +
        "Щоб надіслати лише одному будинку — /broadcast_house"
    );
  }
  return broadcastPreview(env, chatId, body, null);
}

export async function broadcastPreview(env, chatId, body, to) {
  if (body.length > 3500) return send(env, chatId, `Задовгий текст: ${body.length} символів (максимум 3500).`);
  let n;
  if (to) {
    ({ n } = await env.DB.prepare("SELECT count(*) AS n FROM users WHERE state = 'active' AND street = ? AND house = ?")
      .bind(to.street, to.house)
      .first());
  } else {
    ({ n } = await env.DB.prepare("SELECT count(*) AS n FROM users WHERE state = 'active'").first());
  }
  await setMeta(env, "broadcast_draft", JSON.stringify({ body, to }));
  const who = to ? `${n} активних користувачів з адресою ${esc(to.street)}, ${esc(to.house)}` : `${n} активних користувачів`;
  return send(env, chatId, `<i>Так побачать повідомлення ${who}:</i>\n\n${broadcastHtml(body)}`, {
    reply_markup: {
      inline_keyboard: [
        [{ text: `📤 Надіслати (${n})`, callback_data: "bc:send" }],
        [{ text: "Скасувати", callback_data: "bc:no" }],
      ],
    },
  });
}

const REMIND_MAX = 40; // ліміт запитів воркера за один виклик — решта наступного разу

const REMIND_WHO =
  "FROM users u WHERE u.state IN ('awaiting_street', 'awaiting_house') " +
  "AND u.updated_at < datetime('now', '-1 day') " +
  "AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'remind:' || u.chat_id)";

const remindText = (user) =>
  user.state === "awaiting_house" && user.street
    ? `👋 Ви не завершили налаштування.\n\nНадішліть номер будинку на вулиці ${esc(user.street)} — і бот повідомлятиме, коли зміниться графік відключень або з'явиться графік на завтра.`
    : "👋 Ви не завершили налаштування.\n\nЗалишилось вказати адресу. Надішліть назву вулиці — і бот повідомлятиме про зміни графіка відключень.";

export async function onRemind(env, chatId) {
  const r = await env.DB.prepare(
    `SELECT count(*) AS n, sum(u.state = 'awaiting_street') AS st, sum(u.state = 'awaiting_house') AS hs ${REMIND_WHO}`
  ).first();
  if (!r.n) return send(env, chatId, "Нікому нагадувати: усі, хто покинув реєстрацію, вже отримали нагадування.");
  const batch = Math.min(r.n, REMIND_MAX);
  const note = r.n > REMIND_MAX ? `\nЗа раз надішлю ${REMIND_MAX}, решту — наступною командою.` : "";
  return send(
    env,
    chatId,
    `Нагадування отримають <b>${r.n}</b> — ті, хто покинув реєстрацію понад добу тому ` +
      `(на вулиці: ${r.st || 0}, на будинку: ${r.hs || 0}). Кожен отримає його лише раз.${note}\n\n` +
      `<i>Так виглядатиме:</i>\n\n${remindText({ state: "awaiting_street" })}`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: `📤 Надіслати (${batch})`, callback_data: "rm:send" }],
          [{ text: "Скасувати", callback_data: "rm:no" }],
        ],
      },
    }
  );
}

export async function sendReminders(env, chatId) {
  const { results } = await env.DB.prepare(`SELECT u.chat_id, u.state, u.street ${REMIND_WHO} LIMIT ${REMIND_MAX}`).all();
  let ok = 0;
  const done = [];
  const gone = [];
  for (const u of results) {
    const res = await send(env, u.chat_id, remindText(u));
    // позначаємо лише доставлені й заблоковані — інші спробуємо наступного разу
    if (res.ok || res.error_code === 403) done.push(u.chat_id);
    if (res.ok) ok++;
    else if (res.error_code === 403) gone.push(u.chat_id);
  }
  // записи — по одному запиту на всіх: ліміт D1 — 50 запитів на запуск воркера
  await setMetaMany(env, "remind", done, new Date().toISOString());
  if (gone.length) {
    await env.DB.prepare("UPDATE users SET state = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE chat_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(gone))
      .run();
  }
  const blocked = gone.length;
  const failed = results.length - ok - blocked;
  return send(
    env,
    chatId,
    `✅ Нагадування надіслано: ${ok}` +
      (blocked ? `\n🚫 Заблокували бота: ${blocked} (позначив як відписаних)` : "") +
      (failed ? `\n⚠️ Не вдалося надіслати: ${failed}` : "")
  );
}

export async function onStats(env, chatId) {
  const one = (sql) => env.DB.prepare(sql).first();
  const { results } = await env.DB.prepare("SELECT state, count(*) AS n FROM users GROUP BY state").all();
  const by = Object.fromEntries(results.map((r) => [r.state, r.n]));
  const total = results.reduce((a, r) => a + r.n, 0);
  // хто нічого не робив понад добу — покинув реєстрацію
  const reg = await one(
    "SELECT sum(updated_at >= datetime('now', '-1 day')) AS fresh, sum(updated_at < datetime('now', '-1 day')) AS old " +
      "FROM users WHERE state IN ('awaiting_street', 'awaiting_house', 'pending')"
  );
  const notFound = (
    await one("SELECT sum(CAST(value AS INTEGER)) AS n FROM meta WHERE key LIKE 'nf:%' AND key >= 'nf:' || date('now', '-6 days')")
  ).n;
  const warnOn = (await one("SELECT count(*) AS n FROM users WHERE state = 'active' AND warn = 1")).n;
  const new7 = (await one("SELECT count(*) AS n FROM users WHERE created_at >= datetime('now', '-7 days')")).n;
  const streets = (await one("SELECT count(DISTINCT street) AS n FROM users WHERE state = 'active'")).n;
  const lines = [
    "📊 <b>Статистика</b>",
    `👥 Усього: ${total}`,
    `✅ Активні: ${by.active || 0} · ⏰ з попередженнями: ${warnOn}`,
    `📝 Реєструються: ${reg.fresh || 0} · покинули реєстрацію: ${reg.old || 0}`,
    `😕 Не знайдено вулицю за 7 днів: ${notFound || 0}`,
    `🔕 Відписані: ${by.stopped || 0}`,
    `🆕 Нові за 7 днів: ${new7}`,
    `📍 Різних вулиць: ${streets}`,
  ];
  return send(env, chatId, lines.join("\n"));
}
