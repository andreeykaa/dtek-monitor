// Світлобот: фактичні дані про світло для будинків.
// Джерела (meta svitlo_sources) — публічні канали Світлобота, кожен для однієї чи кількох адрес.
// Для мешканців джерело вмикає адмін (/svitlo_on); до того — пробний режим: повідомлення бачить лише адмін.
// Стан кожного джерела: meta svitlo:<id> (остання подія), svitlo_status:<id> (останнє читання), svitlo_fail:<id>.

import { addrText } from "./ui.js";
import { esc, send } from "./telegram.js";
import { setMeta, getMeta, getMetas, setMetas } from "./db.js";
import { kyivNow, kyivMs, hmMin, scheduleAt, MIN } from "./schedule.js";
import { parseSvitlo, svitloText, svitloIntro } from "./svitlo-text.js";

export const SVITLO_FRESH_MIN = 10; // скільки хвилин вважаємо фактичний стан свіжим після останнього успішного читання
export const SVITLO_CRON = "*/2 * * * *";
const SV_SEND_MAX = 40; // повідомлень за весь запуск воркера: ліміт Cloudflare — 50 запитів, решта — на канали й маячок
export const SVITLO_MUTE_KB = { inline_keyboard: [[{ text: "🔕 Не надсилати такі повідомлення", callback_data: "sv:mute" }]] };

export const getSources = async (env) => JSON.parse((await getMeta(env, "svitlo_sources")) || "[]");

export async function saveSources(env, list) {
  // знайомство для нових мешканців — готовим текстом, щоб його брала перевірка на GitHub
  const withIntro = list.map((s) => ({ ...s, introNew: svitloIntro(s, s.targets[0], true) }));
  await setMeta(env, "svitlo_sources", JSON.stringify(withIntro));
}

export const sameAddr = (a, b) => a.street === b.street && a.house === b.house;
export const sourceFor = (sources, u) => sources.find((s) => u?.street && s.targets.some((t) => sameAddr(t, u)));
const svitloMuted = async (env, chatId) => (await getMeta(env, `svitlo_mute:${chatId}`)) === "1";

// Мешканці адрес джерела, які отримують його повідомлення
export async function svitloRecipients(env, src) {
  const { results } = await env.DB.prepare(
    "SELECT u.chat_id, u.last_days FROM users u JOIN json_each(?) t " +
      "ON u.street = json_extract(t.value, '$.street') AND u.house = json_extract(t.value, '$.house') WHERE u.state = 'active' " +
      "AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'svitlo_mute:' || u.chat_id AND m.value = '1') ORDER BY t.key, u.chat_id"
  )
    .bind(JSON.stringify(src.targets))
    .all();
  return results;
}

// Фактичний стан для користувача: {on, date, minute, src} або null (немає джерела, вимкнено, відмовився, дані застарілі)
export async function svitloFact(env, user) {
  const src = sourceFor(await getSources(env), user);
  if (!src?.live || (await svitloMuted(env, user.chat_id))) return null;
  const st = JSON.parse((await getMeta(env, `svitlo_status:${src.id}`)) || "null");
  if (!st?.ok || Date.now() - Date.parse(st.at) > SVITLO_FRESH_MIN * 60000) return null;
  const sv = JSON.parse((await getMeta(env, `svitlo:${src.id}`)) || "null");
  if (!sv?.ev) return null;
  return { on: sv.on, ...sv.ev, src };
}

export async function enqueue(env, items) {
  if (!items.length) return;
  const q = JSON.parse((await getMeta(env, "sv_queue")) || "[]");
  q.push(...items);
  await setMeta(env, "sv_queue", JSON.stringify(q));
}

// Надсилає з черги, доки вистачає budget.left (спільний на весь запуск). -> {ok, failed, left}
export async function drainQueue(env, budget = { left: SV_SEND_MAX }) {
  const q = JSON.parse((await getMeta(env, "sv_queue")) || "[]");
  if (!q.length) return { ok: 0, failed: 0, left: 0 };
  const now = q.splice(0, budget.left);
  budget.left -= now.length;
  const retry = [];
  let ok = 0;
  let failed = 0;
  for (const m of now) {
    const res = await send(env, m.c, m.t, m.k || {});
    if (res.ok) ok++;
    else {
      const e = res.error_code || 0;
      if ((e === 0 || e === 429 || e >= 500) && (m.n || 0) < 4) retry.push({ ...m, n: (m.n || 0) + 1 });
      else failed++;
    }
  }
  const rest = [...retry, ...q];
  await setMeta(env, "sv_queue", rest.length ? JSON.stringify(rest) : null);
  return { ok, failed, left: rest.length };
}

const SVITLO_ALERT_AFTER = 5; // невдач поспіль (~10 хв) до попередження адміну

// Стан джерела для журналу перевірки на GitHub (без особистих даних: канали публічні)
const svitloStatus = (src, st) => ({
  [`svitlo_status:${src.id}`]: JSON.stringify({ at: new Date().toISOString(), live: !!src.live, ...st }),
});

// Читання одного каналу: -> {events, reason}
export async function readChannel(channel) {
  try {
    const r = await fetch(`https://t.me/s/${channel}`, { headers: { "User-Agent": "dtek-monitor-bot" } });
    if (!r.ok) return { events: [], reason: `Telegram відповідає помилкою ${r.status}` + (r.status === 429 ? " (забагато запитів)" : "") };
    const html = await r.text();
    const events = parseSvitlo(html);
    return { events, html, reason: events.length ? null : "на сторінці не знайдено повідомлень про світло — можливо, змінився формат" };
  } catch (e) {
    console.error("svitlo:", String(e));
    return { events: [], reason: "немає з'єднання з Telegram" };
  }
}

export async function onSvitlo(env) {
  if (!env.ADMIN_CHAT_ID) return;
  // спершу — те, що лишилось у черзі з минулих запусків
  const budget = { left: SV_SEND_MAX };
  await drainQueue(env, budget);
  const sources = await getSources(env);
  if (!sources.length) return;
  // Ліміт — 50 запитів до бази на запуск, тож спільне для всіх джерел читаємо одним запитом, а сторінки каналів — одночасно
  const [saved, admin, pages] = await Promise.all([
    getMetas(env, ["emergency", ...sources.flatMap((s) => [`svitlo:${s.id}`, `svitlo_fail:${s.id}`])]),
    env.DB.prepare("SELECT last_days FROM users WHERE chat_id = ?").bind(env.ADMIN_CHAT_ID).first(),
    Promise.all(sources.map((s) => readChannel(s.channel))),
  ]);
  const known = (key) => JSON.parse(saved[key] || "null");
  for (const [i, src] of sources.entries()) {
    try {
      await onSvitloSource(env, src, budget, { page: pages[i], known, admin });
    } catch (e) {
      console.error(`svitlo ${src.id}:`, e?.stack || e);
    }
  }
}

async function onSvitloSource(env, src, budget, { page, known, admin }) {
  const sid = src.id;
  const prev = known(`svitlo:${sid}`);
  const { events, reason } = page;
  const fail = known(`svitlo_fail:${sid}`); // {n, since, alerted}
  const name = src.targets.map(addrText).join("; ");
  if (reason) {
    console.error(`svitlo ${sid}:`, reason);
    const cur = { n: (fail?.n || 0) + 1, since: fail?.since || new Date().toISOString(), alerted: !!fail?.alerted };
    if (!cur.alerted && cur.n >= SVITLO_ALERT_AFTER) {
      const mins = Math.round((Date.now() - Date.parse(cur.since)) / 60000);
      const res = await send(
        env,
        env.ADMIN_CHAT_ID,
        `⚠️ Не вдається прочитати канал Світлобота (${esc(name)}) вже ${mins} хв.\nПричина: ${reason}.`
      );
      cur.alerted = !!res.ok; // не доставили — спробуємо на наступному запуску
    }
    await setMetas(env, { [`svitlo_fail:${sid}`]: JSON.stringify(cur), ...svitloStatus(src, { ok: false, reason, fails: cur.n }) });
    return;
  }
  if (fail) {
    let cleared = true;
    if (fail.alerted) {
      const mins = Math.round((Date.now() - Date.parse(fail.since)) / 60000);
      cleared = !!(await send(env, env.ADMIN_CHAT_ID, `✅ Канал Світлобота (${esc(name)}) знову читається (перерва ${mins} хв).`)).ok;
    }
    if (cleared) await setMeta(env, `svitlo_fail:${sid}`, null);
  }
  const last = events[events.length - 1];
  const status = { ok: true, post: last.id, on: last.on, event: `${last.date} ${hmMin(last.minute)}` };
  if (prev && prev.id === last.id) {
    await setMetas(env, svitloStatus(src, { ...status, sent: prev.sent || null }));
    return;
  }
  const next = {
    id: last.id,
    on: last.on,
    off: last.on ? null : { date: last.date, minute: last.minute },
    ev: { date: last.date, minute: last.minute },
  };
  // стан не змінився (між опитуваннями проскочило коротке «зникло/з'явилося», про яке ми не сповіщали) —
  // зберігаємо час останньої зміни, яку бачили мешканці, а не час блимання
  if (prev && prev.on === last.on) {
    next.ev = prev.ev;
    next.off = prev.off ?? next.off;
  }
  // надсилаємо лише першого разу і лише при зміні стану
  if (prev && prev.on !== last.on) {
    const quiet = kyivNow().minute < 7 * 60;
    const opt = quiet ? { disable_notification: true } : {};
    // графіки не діють — лише факт, без рядків «за графіком»
    const emergency = known("emergency");
    // «Світло було …» рахуємо від часу, який бачили мешканці: Світлобот рахує від останнього блимання, про яке ми мовчали.
    // Після перерви в читанні каналу могли пропустити справжні відключення — тоді віримо Світлоботу
    const ev = { ...last };
    if (!last.on && prev.ev && !fail) {
      const dur = Math.round((kyivMs(last.date, last.minute) - kyivMs(prev.ev.date, prev.ev.minute)) / MIN);
      if (dur >= 0) ev.dur = dur;
    }
    const textFor = (days, trial) =>
      emergency
        ? svitloText(ev, null, src, null, trial, true)
        : svitloText(ev, scheduleAt(days, last.date, last.minute), src, days, trial);
    let items;
    if (src.live) {
      items = (await svitloRecipients(env, src)).map((u) => ({
        c: u.chat_id,
        t: textFor(u.last_days, false),
        k: { ...opt, reply_markup: SVITLO_MUTE_KB },
      }));
    } else {
      // пробний режим — лише адміну; графік — першого мешканця адреси (або адміна, якщо мешканців ще немає)
      const r = (await svitloRecipients(env, src))[0];
      const days = r?.last_days || admin?.last_days;
      items = [{ c: env.ADMIN_CHAT_ID, t: textFor(days, true), k: opt }];
    }
    await enqueue(env, items);
    const d = await drainQueue(env, budget);
    if (items.length && d.ok === 0 && d.left >= items.length) {
      // нічого не дійшло (тимчасовий збій або вичерпано межу запуску) — подію не позначаємо обробленою, черга спробує ще раз
      await setMetas(env, {
        [`svitlo:${sid}`]: JSON.stringify({ ...next, sent: { id: last.id, ok: false, of: items.length, queued: true } }),
        ...svitloStatus(src, { ...status, sent: { id: last.id, ok: false, retry: true, of: items.length } }),
      });
      return;
    }
    next.sent = { id: last.id, ok: d.left === 0 && d.failed === 0, n: d.ok, of: items.length, live: !!src.live, ...(d.left ? { queued: d.left } : {}) };
  } else {
    next.sent = prev?.sent || null;
  }
  await setMetas(env, { [`svitlo:${sid}`]: JSON.stringify(next), ...svitloStatus(src, { ...status, sent: next.sent }) });
}
