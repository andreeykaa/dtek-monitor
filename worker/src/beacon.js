// Маячок: телефон у розетці сам повідомляє про світло.
// Телефон відкриває /beacon/<ключ>/on або /off при зміні живлення і раз на 5 хв (пульс).
// Без beacon_cfg — тестовий: не прив'язаний до будинку, повідомлення отримує лише адмін.
// meta: beacon_key — секретний ключ (не виводити в журнали!), beacon_sig — останній сигнал {on, since, at},
// beacon_state — що вже повідомлено {on, since, silent}. Сигнал пише запит, стан — лише cron, тож вони не перетирають одне одного.

// Маячок, прив'язаний до будинку (onBeaconHouse, beaconStep), навмисно «спить» і не є мертвим кодом.
// Вмикається лише за наявності meta beacon_cfg = {target: {street, house}, mode: "home" | "away"}; без неї маячок тестовий.
// Створює її кнопка «Я вдома» в /beacon.
// Поки що пробний режим: повідомлення бачить лише адмін, мешканці отримують Світлобот, як і раніше.
// home — головний маячок, Світлобот сусіднього будинку тихо підтверджує; away — маячок ігноруємо.

import { addrText } from "./ui.js";
import { esc, send } from "./telegram.js";
import { setMeta, getMeta, getUser } from "./db.js";
import { kyivNow, fmtLeft, scheduleAt, kyivTime, MIN, kyivMs, schedOffAt } from "./schedule.js";
import { svitloText } from "./svitlo-text.js";
import { SVITLO_FRESH_MIN, getSources, sourceFor } from "./svitlo.js";

// Скільки хвилин без сигналів — «маячок мовчить». Без зарядки Android присипляє телефон і пульс рідшає (бачили перерву 25 хв),
// але підключення зарядки телефон ловить одразу, тож тоді чекаємо довго.
const silentMin = (sig) => (sig.on ? 15 : 180);
export const BEACON_PATH = /^\/beacon\/([0-9a-f]{48})\/(on|off)$/;

export async function onBeaconAdd(env, chatId, origin) {
  let key = await getMeta(env, "beacon_key");
  const isNew = !key;
  if (isNew) {
    key = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await setMeta(env, "beacon_key", key);
  }
  // <code> — щоб посилання не відкрили випадковим дотиком: це був би справжній сигнал
  const link = (s) => `<code>${origin}/beacon/${key}/${s}</code>`;
  return send(
    env,
    chatId,
    `📡 <b>Тестовий маячок ${isNew ? "створено" : "вже створено"}</b>\nПовідомлення бачите лише ви.\n\n` +
      `Посилання для телефона (нікому не показуйте):\n\nСвітло є:\n${link("on")}\n\nСвітла немає:\n${link("off")}`
  );
}

// ago — скільки секунд тому змінилося живлення: без зв'язку (роутер вантажиться) сигнал приходить пізніше за саму подію
export async function onBeaconSignal(env, key, on, ago = null) {
  if (key !== (await getMeta(env, "beacon_key"))) return new Response("forbidden", { status: 403 });
  const now = new Date().toISOString();
  const since = /^\d{1,7}$/.test(ago ?? "") ? new Date(Date.now() - ago * 1000).toISOString() : now;
  // одним запитом: since змінюється лише разом зі станом і не буває раніше за попередній сигнал (тоді стан був ще інший)
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('beacon_sig', json_object('on', ?1, 'since', ?3, 'at', ?2)) " +
      "ON CONFLICT(key) DO UPDATE SET value = json_object('on', ?1, 'since', " +
      "CASE WHEN json_extract(meta.value, '$.on') = ?1 THEN json_extract(meta.value, '$.since') ELSE max(?3, json_extract(meta.value, '$.at')) END, 'at', ?2)"
  )
    .bind(on ? 1 : 0, now, since)
    .run();
  return new Response("ok", { headers: { "cache-control": "no-store" } });
}

const minsBetween = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)); // ISO або мс

function beaconText(on, since, dur) {
  const head = "🧪 <i>Тестовий маячок — бачите лише ви</i>\n\n";
  if (!on) return `${head}🔴 <b>Світло зникло о ${kyivTime(since)}</b>`;
  return `${head}🟢 <b>Світло з'явилося о ${kyivTime(since)}</b>\n⏱ Світла не було ${fmtLeft(dur)}`;
}

export async function onBeacon(env) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM meta WHERE key IN ('beacon_sig', 'beacon_state', 'beacon_cfg', 'beacon_house', 'beacon_ans', 'emergency')"
  ).all();
  const row = Object.fromEntries(results.map((x) => [x.key, JSON.parse(x.value)]));
  const sig = row.beacon_sig;
  if (!sig) return; // телефон ще не підключали
  if (row.beacon_cfg) return onBeaconHouse(env, row); // прив'язаний до будинку
  const st = row.beacon_state || { on: sig.on, since: sig.since, silent: null };
  const before = JSON.stringify(row.beacon_state);
  const opt = kyivNow().minute < 7 * 60 ? { disable_notification: true } : {};
  const say = async (text) => !!(await send(env, env.ADMIN_CHAT_ID, text, opt)).ok; // не дійшло — повторимо наступного разу

  if (st.silent && sig.at !== st.silent) {
    if (await say(`✅ Маячок (тестовий) знову на зв'язку (перерва ${fmtLeft(minsBetween(st.silent, sig.at))}).`)) st.silent = null;
  }
  // коротке блимання між двома запусками стану не змінює — про нього не пишемо
  if (sig.on !== st.on && (await say(beaconText(sig.on, sig.since, minsBetween(st.since, sig.since))))) {
    st.on = sig.on;
    st.since = sig.since;
  }
  const quiet = minsBetween(sig.at, new Date().toISOString());
  if (!st.silent && quiet >= silentMin(sig)) {
    const was = sig.on ? "світло було" : "світла не було";
    const text = `⚠️ Маячок (тестовий) мовчить уже ${fmtLeft(quiet)}. Останній сигнал о ${kyivTime(sig.at)}: ${was}. Перевірте телефон і Wi-Fi.`;
    if (await say(text)) st.silent = sig.at;
  }
  if (JSON.stringify(st) !== before) await setMeta(env, "beacon_state", JSON.stringify(st));
}

const BH_TRIP_MIN = 3; // коротші зникнення — автоматика у квартирі
const BH_CONFIRM_MIN = 12; // чекаємо підтвердження Світлобота, потім питаємо адміна

// Один крок логіки без побічних ефектів (усі часи — мс).
// st: {on, since — що востаннє повідомлено; local — sig.since зникнення, про яке відомо, що воно лише у квартирі; ask — id запитання}
// inp: {now, mode, sig: {on, since, at}, sv: {on, since} | null, schedOff — на момент зникнення за графіком відключення, ans: {id, yes} | null,
//   emergency — графіки не діють: на графік не зважаємо й питаємо адміна вже через 3 хв}
// -> {st, act}: act = {type: "say", on, since, dur, by} | {type: "ask", kind, since, id} | null
export function beaconStep(st, { now, mode, sig, sv, schedOff, ans, emergency = false }) {
  const none = (extra) => ({ st: { ...st, ...extra }, act: null });
  const say = (on, since, by, local = null) => ({
    st: { on, since, local, ask: null },
    act: { type: "say", on, since, dur: Math.max(0, Math.round((since - st.since) / MIN)), by },
  });
  // подія Світлобота, новіша за те, що вже повідомлено
  const svNews = sv && sv.on !== st.on && sv.since > st.since;

  if (mode === "away") return sv ? { st: { on: sv.on, since: sv.since, local: null, ask: null }, act: null } : none({ ask: null });
  if (now - sig.at >= silentMin(sig) * MIN) return svNews ? say(sv.on, sv.since, "sv") : none({ ask: null });

  // запитання ставимо один раз; відповідь беремо лише на поточне
  const ask = (kind, since, onYes, onNo) => {
    const id = `${kind}${since.toString(36)}`;
    if (st.ask !== id) return { st: { ...st, ask: id }, act: { type: "ask", kind, since, id } };
    if (ans?.id !== id) return none();
    return ans.yes ? onYes() : onNo();
  };

  if (st.on) {
    if (sig.on) return none({ ask: null, local: null });
    if (st.local === sig.since) return svNews ? say(false, sv.since, "beacon") : none(); // у квартирі світла й так немає
    const off = now - sig.since;
    if (off < BH_TRIP_MIN * MIN) return none();
    // Світлобот підтвердив; якщо в нього зникло значно пізніше — спершу була автоматика, беремо його час
    if (sv && !sv.on) return say(false, sv.since > sig.since + 10 * MIN ? sv.since : sig.since, "beacon");
    const answered = st.ask && ans?.id === st.ask; // відповідь важливіша за те, що Світлобот саме недоступний
    // графік сам по собі не доказ (автоматика могла спрацювати саме в ці години) — він лише скорочує очікування, коли звіритися ні з чим
    const alone = schedOff && !emergency ? BH_TRIP_MIN : BH_CONFIRM_MIN;
    if (!sv && !answered && off >= alone * MIN) return say(false, sig.since, "beacon");
    if (!answered && off < (emergency ? BH_TRIP_MIN : BH_CONFIRM_MIN) * MIN) return none();
    return ask("off", sig.since, () => say(false, sig.since, "beacon"), () => none({ local: sig.since }));
  }

  // маячок мовчав і не бачив повернення світла — точного часу немає, беремо час останнього сигналу
  if (sig.on) return say(true, sig.since > st.since ? sig.since : sig.at, "beacon");
  if (svNews && now - sv.since >= BH_CONFIRM_MIN * MIN) {
    return ask("on", sv.since, () => say(true, sv.since, "beacon", sig.since), () => none());
  }
  return none(sv && !sv.on ? { ask: null } : {});
}

// «вул. Садова, 4» лишаємо загальним «на сусідньому будинку», «вул. …ська, 4» -> «на …ській, 4»
const atSource = (src) => {
  const m = String(src?.label || "").match(/^вул\. (\S+ськ)а, (\S+)$/);
  return m ? `на ${m[1]}ій, ${m[2]}` : "на сусідньому будинку";
};

// early — питаємо через 3 хв: що в сусідів, ще невідомо (Світлобот пише із запізненням)
export function beaconAskText(kind, since, src, early = false) {
  const at = atSource(src);
  const time = kyivTime(since);
  if (kind === "off" && early) return `⚡ <b>У вас немає світла з ${time}</b>\nСвітла немає в усьому будинку?`;
  return kind === "off"
    ? `⚡ <b>У вас немає світла з ${time}, а ${at} є</b>\nСвітла немає в усьому будинку?`
    : `⚡ <b>${at[0].toUpperCase()}${at.slice(1)} світло є з ${time}, а у вас ще немає</b>\nУ будинку вже є світло?`;
}

const BEACON_TRIAL = "🧪 Пробний режим: повідомлення маячка бачите лише ви";
const BEACON_MODE = { home: "🏠 Я вдома", away: "🧳 Я поїхав" };

// Адмін: /beacon — стан маячка і перемикач режиму
export async function onBeaconCmd(env, chatId) {
  const cfg = JSON.parse((await getMeta(env, "beacon_cfg")) || "null");
  const sig = JSON.parse((await getMeta(env, "beacon_sig")) || "null");
  const lines = [`📡 <b>Маячок: ${cfg ? esc(addrText(cfg.target)) : "тестовий"}</b>`];
  if (cfg) lines.push(`Режим: ${BEACON_MODE[cfg.mode]}`);
  if (sig) {
    const day = kyivNow(new Date(sig.at)).date;
    const date = day === kyivNow().date ? "" : `${day.slice(8)}.${day.slice(5, 7)} `;
    lines.push(`Останній сигнал ${date}о ${kyivTime(sig.at)}: ${sig.on ? "світло є" : "світла немає"}`);
  }
  if (cfg) lines.push("", BEACON_TRIAL);
  const to = cfg?.mode === "home" ? "away" : "home";
  return send(env, chatId, lines.join("\n"), {
    reply_markup: { inline_keyboard: [[{ text: BEACON_MODE[to], callback_data: `bm:${to}` }]] },
  });
}

export async function setBeaconMode(env, chatId, mode) {
  const cfg = JSON.parse((await getMeta(env, "beacon_cfg")) || "null");
  let target = cfg?.target;
  if (!cfg) {
    if (mode !== "home") return; // тестовий маячок прив'язує лише «Я вдома»
    // будинок — адреса адміна в боті (у коді її не тримаємо: репозиторій публічний)
    const me = await getUser(env, chatId);
    if (me?.state !== "active" || !me.street || !me.house) return send(env, chatId, "Спершу вкажіть адресу — /address");
    target = { street: me.street, house: me.house };
    await setMeta(env, "beacon_house", null);
  }
  await setMeta(env, "beacon_cfg", JSON.stringify({ target, mode }));
  const text =
    mode === "home"
      ? "Маячок увімкнено. Телефон має бути в розетці й підключений до Wi-Fi."
      : "Маячок вимкнено, мешканці отримують дані Світлобота. Тепер можна вимикати телефон із розетки.";
  return send(env, chatId, `${mode === "home" ? "🏠" : "🧳"} <b>Режим «${BEACON_MODE[mode].slice(3)}»</b>\n${text}\n\n${BEACON_TRIAL}`);
}

async function onBeaconHouse(env, row) {
  const { target, mode } = row.beacon_cfg;
  const now = Date.now();
  const sig = { on: !!row.beacon_sig.on, since: Date.parse(row.beacon_sig.since), at: Date.parse(row.beacon_sig.at) };
  const src = sourceFor(await getSources(env), target);
  let sv = null;
  if (src) {
    const { results } = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN (?, ?)")
      .bind(`svitlo:${src.id}`, `svitlo_status:${src.id}`)
      .all();
    const m = Object.fromEntries(results.map((x) => [x.key, JSON.parse(x.value)]));
    const cur = m[`svitlo:${src.id}`];
    const status = m[`svitlo_status:${src.id}`];
    if (cur?.ev && status?.ok && now - Date.parse(status.at) <= SVITLO_FRESH_MIN * MIN) {
      sv = { on: !!cur.on, since: kyivMs(cur.ev.date, cur.ev.minute) };
    }
  }
  const days =
    (await env.DB.prepare("SELECT last_days FROM users WHERE state = 'active' AND street = ? AND house = ? AND last_days IS NOT NULL LIMIT 1")
      .bind(target.street, target.house)
      .first())?.last_days || null;

  const saved = row.beacon_house;
  const { silent = null, ...st } = saved || { on: sig.on, since: sig.since, local: null, ask: null };
  const opt = kyivNow().minute < 7 * 60 ? { disable_notification: true } : {};
  const say = async (text, extra = {}) => !!(await send(env, env.ADMIN_CHAT_ID, text, { ...opt, ...extra })).ok;
  let next = { ...st };
  let quiet = silent; // час останнього сигналу, про мовчання після якого вже попередили

  if (mode === "away") quiet = null;
  else if (quiet && sig.at !== quiet) {
    if (await say(`✅ Маячок (${esc(addrText(target))}) знову на зв'язку (перерва ${fmtLeft(minsBetween(quiet, sig.at))}).`)) quiet = null;
  } else if (!quiet && now - sig.at >= silentMin(sig) * MIN) {
    const text =
      `⚠️ Маячок (${esc(addrText(target))}) мовчить уже ${fmtLeft(minsBetween(sig.at, now))}. ` +
      `Останній сигнал о ${kyivTime(sig.at)}: ${sig.on ? "світло було" : "світла не було"}. Перевірте телефон і Wi-Fi.`;
    if (await say(text)) quiet = sig.at;
  }

  const step = beaconStep(st, { now, mode, sig, sv, schedOff: schedOffAt(days, sig.since), ans: row.beacon_ans || null, emergency: !!row.emergency });
  const act = step.act;
  let done = true;
  if (act?.type === "say") {
    const k = kyivNow(new Date(act.since));
    const ev = { on: act.on, date: k.date, minute: k.minute, dur: act.dur };
    const from = act.by === "sv" ? src : { kind: "beacon", targets: [target] };
    const to = { ...from, targets: [target] };
    // графіки не діють — лише факт, без рядків «за графіком»
    done = await say(
      row.emergency ? svitloText(ev, null, to, null, true, true) : svitloText(ev, scheduleAt(days, k.date, k.minute), to, days, true)
    );
  } else if (act?.type === "ask") {
    const btn = (text, a) => [{ text, callback_data: `bh:${a}:${act.id}` }];
    const no = act.kind === "off" ? "Ні, лише в мене" : "Ні, ще немає";
    done = await say(beaconAskText(act.kind, act.since, src, now - act.since < BH_CONFIRM_MIN * MIN), {
      reply_markup: { inline_keyboard: [btn("Так, повідомити всіх", "yes"), btn(no, "no")] },
    });
  }
  if (done) next = step.st; // не дійшло — повторимо на наступному запуску
  const value = JSON.stringify({ ...next, silent: quiet });
  if (value !== JSON.stringify(saved)) await setMeta(env, "beacon_house", value);
}
