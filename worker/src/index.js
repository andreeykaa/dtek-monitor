// ДТЕК Монітор — Telegram-бот (Cloudflare Worker).
// Веде діалог з користувачем і зберігає адреси в D1.
// Сам сайт ДТЕК перевіряє GitHub Actions (checker/check.py).

const BTN_SCHEDULE = "📅 Графік";
const BTN_ADDRESS = "📍 Змінити адресу";
const BTN_WARN_ON = "⏰ Попереджати про світло";
const BTN_WARN_OFF = "🔕 Не попереджати про світло";

// Меню під полем вводу. Кнопка попереджень показує дію, а не стан.
const BTN_NOW = "💡 Коли світло?";
const mainKeyboard = (warnOn) => ({
  keyboard: [
    [{ text: BTN_NOW }, { text: BTN_SCHEDULE }],
    [{ text: BTN_ADDRESS }],
    [{ text: warnOn ? BTN_WARN_OFF : BTN_WARN_ON }],
  ],
  resize_keyboard: true, // без is_persistent — з'являється перемикач ⊞/⌄, меню можна згорнути
});
const kbFor = (user) => mainKeyboard(user?.warn === 1);

const WARN_ON_TEXT =
  "⏰ <b>Попередження про світло увімкнено</b>\n" +
  "За 30 хв до того, як за графіком ДТЕК мають вимкнути або дати світло, я напишу вам.\n" +
  "Насправді світло можуть вимкнути чи дати раніше або пізніше — я цього не бачу, лише графік.";
const WARN_OFF_TEXT =
  "🔕 <b>Попередження про світло вимкнено</b>\n" +
  "Повідомлення про зміни графіка приходитимуть, як і раніше.";
const MAX_MATCHES = 8;

const WELCOME =
  "👋 Вас вітає <b>ДТЕК Монітор</b>!\n\n" +
  "Я стежу за графіком відключень <b>ДТЕК Київські електромережі</b> за вашою адресою " +
  "і надсилаю повідомлення, коли:\n" +
  "• змінюється графік на сьогодні;\n" +
  "• з'являється або змінюється графік на завтра.\n\n" +
  "Щоб я працював правильно, вкажіть адресу так само, як на офіційному сайті ДТЕК.";

const ASK_STREET =
  "📍 Введіть <b>лише назву вулиці</b>, без номера будинку — номер я попрошу наступним кроком.\n\n" +
  "✅ <i>Голосіївський</i>\n" +
  "❌ <i>Голосіївський 7</i>\n\n" +
  "Можна без «вул.» чи «просп.» — я запропоную точні варіанти з сайту ДТЕК.";

const HELP =
  "Що я вмію:\n" +
  `• <b>${BTN_NOW}</b> або /light — чи є зараз світло за графіком і до котрої\n` +
  `• <b>${BTN_SCHEDULE}</b> або /status — поточний графік\n` +
  `• <b>${BTN_ADDRESS}</b> або /address — вказати іншу адресу\n` +
  `• <b>${BTN_WARN_ON}</b> — попередження за 30 хв до вимкнення й увімкнення світла\n` +
  "• /stop — відписатися від сповіщень\n" +
  "• /delete — видалити всі ваші дані\n" +
  "• /feedback — написати відгук або повідомити про проблему";

// ---------------------------------------------------------------- utils

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function norm(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[’'ʼ`"«»]/g, "")
    .replace(/[^\s.]+\./g, " ") // «вул.», «просп.», «т.» тощо
    .replace(/[-–—,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchStreets(streets, query, limit = MAX_MATCHES) {
  const q = norm(query);
  if (!q) return { total: 0, items: [] };
  const words = q.split(" ");
  const raw = String(query).toLowerCase().replace(/\s+/g, " ").trim();
  const found = [];
  for (const s of streets) {
    const n = s.norm ?? norm(s.name);
    if (!words.every((w) => n.includes(w))) continue;
    const exactRaw = s.name.toLowerCase().replace(/\s+/g, " ") === raw; // «просп. Голосіївський» повністю
    const rank = exactRaw ? -1 : n === q ? 0 : n.startsWith(q) ? 1 : (" " + n).includes(" " + q) ? 2 : 3;
    found.push({ ...s, rank, len: n.length });
  }
  found.sort((a, b) => a.rank - b.rank || a.len - b.len || a.name.localeCompare(b.name, "uk"));
  return { total: found.length, items: found.slice(0, limit) };
}

// Telegram API з повторами: мережеві збої, 5xx, 429 і незрозумілі відповіді повторюємо до 3 разів.
// Остання помилка (без chat_id і тексту) зберігається в meta tg_error — її показує журнал перевірки на GitHub.
const TG_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(env, method, body) {
  let data = {};
  let status = 0;
  let note = "";
  for (let i = 1; i <= TG_ATTEMPTS; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      status = r.status;
      const raw = await r.text();
      try {
        data = JSON.parse(raw);
        note = data.description || "";
      } catch {
        data = {};
        note = `не JSON: ${raw.slice(0, 120)}`;
      }
    } catch (e) {
      status = 0;
      data = {};
      note = `мережа: ${String(e).slice(0, 120)}`;
    }
    if (data.ok) return data;
    const retryable = status === 0 || status === 429 || status >= 500 || !("ok" in data);
    console.error(`Telegram ${method}: спроба ${i}/${TG_ATTEMPTS}, HTTP ${status}, ${note}`);
    if (!retryable || i === TG_ATTEMPTS) break;
    const wait = status === 429 ? Math.min((data.parameters?.retry_after || 2) * 1000, 10000) : 1000 * i * 2;
    await sleep(wait);
  }
  try {
    await setMeta(
      env,
      "tg_error",
      JSON.stringify({ at: new Date().toISOString(), method, status, note: note.slice(0, 160) })
    );
  } catch {}
  return { ...data, ok: false, error_code: data.error_code || status };
}

const send = (env, chat_id, text, extra = {}) =>
  tg(env, "sendMessage", {
    chat_id,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });

// ---------------------------------------------------------------- db

const getUser = (env, id) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(id).first();

async function setUser(env, id, fields) {
  const keys = Object.keys(fields);
  await env.DB.prepare(
    `INSERT INTO users (chat_id, ${keys.join(", ")}) VALUES (?, ${keys.map(() => "?").join(", ")})
     ON CONFLICT(chat_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")},
     updated_at = CURRENT_TIMESTAMP`
  )
    .bind(id, ...keys.map((k) => fields[k]))
    .run();
}

let STREETS = null;
let STREETS_AT = 0;
async function loadStreets(env) {
  if (STREETS && Date.now() - STREETS_AT < 30 * 60 * 1000) return STREETS;
  const { results } = await env.DB.prepare("SELECT id, name FROM streets").all();
  STREETS = results.map((r) => ({ id: r.id, name: r.name, norm: norm(r.name) }));
  STREETS_AT = Date.now();
  return STREETS;
}

// Запустити позачергову перевірку на GitHub (щоб не чекати до 10 хв)
// Повертає HTTP-статус GitHub (204 — успіх, 0 — немає з'єднання)
async function dispatchCheck(env, reason) {
  if (!env.GH_TOKEN || !env.GH_REPO) return 0;
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/check.yml/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dtek-monitor-bot",
      },
      body: JSON.stringify({ ref: "main", inputs: { reason } }),
    });
  } catch (e) {
    console.error("GitHub dispatch: network", String(e));
    return 0;
  }
  if (r.status !== 204) console.error("GitHub dispatch:", r.status, await r.text());
  await checkTokenExpiry(env, r.headers.get("github-authentication-token-expiration"));
  return r.status;
}

const triggerCheck = async (env, reason) => (await dispatchCheck(env, reason)) === 204;

// GitHub повідомляє дату закінчення токена: "2026-12-13 16:15:00 +0200" або "... UTC"
export function parseGhDate(s) {
  const m = String(s || "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{2}:?\d{2})?/);
  if (!m) return null;
  const tz = !m[3] || m[3] === "UTC" ? "Z" : m[3].replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return isNaN(d) ? null : d;
}

// Попередити адміна за 7 днів до закінчення GH_DISPATCH_TOKEN (раз на добу)
async function checkTokenExpiry(env, header) {
  const exp = parseGhDate(header);
  if (!exp || !env.ADMIN_CHAT_ID) return;
  const days = Math.floor((exp - Date.now()) / 86400000);
  if (days > 7) return;
  const today = new Date().toISOString().slice(0, 10);
  const last = await env.DB.prepare("SELECT value FROM meta WHERE key = 'token_expiry_alert'").first();
  if (last?.value === today) return;
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('token_expiry_alert', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(today)
    .run();
  const [y, mo, d] = exp.toISOString().slice(0, 10).split("-");
  await send(
    env,
    env.ADMIN_CHAT_ID,
    `⏳ <b>ДТЕК Монітор:</b> токен <code>GH_DISPATCH_TOKEN</code> закінчується <b>${d}.${mo}.${y}</b>` +
      (days > 0 ? ` (через ${days} дн.)` : " (сьогодні)") +
      ".\n\nСтворіть новий токен (Actions: Read and write), оновіть секрет у GitHub і запустіть «Розгортання бота»."
  );
}

// ---------------------------------------------------------------- dialog

async function askStreet(env, chatId, intro = "") {
  await setUser(env, chatId, { state: "awaiting_street" });
  await setHint(env, chatId, null);
  await send(env, chatId, (intro ? intro + "\n\n" : "") + ASK_STREET, {
    reply_markup: { remove_keyboard: true },
  });
}

async function chooseStreet(env, chatId, street) {
  await setUser(env, chatId, { state: "awaiting_house", street });
  await send(
    env,
    chatId,
    `Вулиця: <b>${esc(street)}</b>\n\n🏠 Тепер введіть <b>номер будинку</b> (як на сайті ДТЕК, напр. <i>7</i>, <i>12а</i>, <i>5/2</i>).`
  );
}

// «Голосіївський 7», «просп. Голосіївський, 7а», «Хрещатик буд. 5/2» -> {street, house}
export function splitHouse(text) {
  const m = String(text)
    .trim()
    .match(/^(.+?)[\s,]+(?:буд(?:инок)?\.?\s*|б\.\s*|№\s*)?(\d{1,4}(?:\s*-?\s*[а-яґєіїa-z])?(?:\s*[\/-]\s*\d{1,4}(?:\s*-?\s*[а-яґєіїa-z])?)?)\s*$/iu);
  if (!m || !/\p{L}/u.test(m[1])) return null;
  return { street: m[1].trim(), house: m[2].replace(/\s+/g, "").replace(/(\d)-(\p{L})$/u, "$1$2") };
}

// номер будинку, який людина вказала разом з вулицею (поки обирає вулицю)
async function setHint(env, chatId, house) {
  const key = `hint:${chatId}`;
  if (house == null) return env.DB.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  return env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(key, house)
    .run();
}

async function takeHint(env, chatId) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(`hint:${chatId}`).first();
  if (row) await setHint(env, chatId, null);
  return row?.value ?? null;
}

// Лічильник «вулицю не знайдено» по днях (meta nf:YYYY-MM-DD) — лише число, без тексту від людини
async function countNotFound(env) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, '1') " +
      "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1"
  )
    .bind(`nf:${day}`)
    .run();
  await env.DB.prepare("DELETE FROM meta WHERE key LIKE 'nf:%' AND key < 'nf:' || date('now', '-30 days')").run();
}

async function onStreetText(env, chatId, text) {
  const streets = await loadStreets(env);
  // спершу шукаємо як є (бувають вулиці з цифрами: «8 Березня»),
  // не знайшли — пробуємо відокремити номер будинку в кінці
  let found = streets.length ? searchStreets(streets, text) : { total: 0, items: [] };
  let hint = null;
  if (!found.total) {
    const split = splitHouse(text);
    if (split) {
      const again = streets.length ? searchStreets(streets, split.street) : { total: 0, items: [] };
      if (again.total || !streets.length) {
        found = again;
        hint = split.house;
        text = split.street;
      }
    }
  }
  await setHint(env, chatId, hint);
  if (!streets.length) {
    // список вулиць ще не завантажено — приймаємо як є, перевірка уточнить
    return hint ? submitHouse(env, chatId, text.trim(), hint) : chooseStreet(env, chatId, text.trim());
  }
  const { total, items } = found;
  if (!total) {
    await countNotFound(env);
    return send(
      env,
      chatId,
      `😕 Не знайшов вулицю «${esc(text)}» у списку ДТЕК.\n\nСпробуйте ввести коротше — лише ключове слово (напр. <i>Голосіївський</i>), або іншу назву вулиці (стару чи нову).`
    );
  }
  const more = total > items.length ? `\n\nЗнайдено ${total} варіантів — якщо вашої немає, уточніть назву.` : "";
  const note = hint ? `\n🏠 Будинок <b>${esc(hint)}</b> — запам'ятав, вводити ще раз не треба.` : "";
  await send(env, chatId, `Оберіть вашу вулицю:${note}${more}`, {
    reply_markup: {
      inline_keyboard: items.map((s) => [{ text: s.name, callback_data: `st:${s.id}` }]),
    },
  });
}

async function onHouseText(env, chatId, user, text) {
  const house = text.trim();
  if (!house || house.length > 20) {
    return send(env, chatId, "Введіть, будь ласка, лише номер будинку (напр. <i>7</i> або <i>12а</i>).");
  }
  return submitHouse(env, chatId, user.street, house);
}

async function submitHouse(env, chatId, street, house) {
  await setUser(env, chatId, { state: "pending", street, house });
  const fast = await triggerCheck(env, "address");
  await send(
    env,
    chatId,
    `📍 <b>${esc(street)}, ${esc(house)}</b>\n\n⏳ Перевіряю адресу на сайті ДТЕК — це займе ${fast ? "1–2 хвилини" : "до 10 хвилин"}. Я напишу, щойно буде результат.`
  );
}

// ---------------------------------------------------------------- «Коли світло?»

const HALF = { yes: "++", no: "--", first: "-+", second: "+-", maybe: "??", mfirst: "?+", msecond: "+?" };
const halvesOf = (hours) => hours.map((v) => HALF[v] ?? "??").join("");

export function kyivNow(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

function nextDate(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// слот = півгодина від півночі сьогодні (0..95)
const hhmm = (i) => `${String(Math.floor((i % 48) / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;
const atTime = (i) => (i >= 48 ? `завтра о ${hhmm(i)}` : `о ${hhmm(i)}`); // подія: «о 18:00», «завтра о 00:00»
const untilTime = (i) => (i === 48 ? "24:00" : `${hhmm(i)}${i > 48 ? " завтра" : ""}`); // кінець: «до 24:00»
const fromTime = (i) => (i >= 48 ? `завтра з ${hhmm(i)}` : `з ${hhmm(i)}`);
const range = (a, b) =>
  b === 48 ? `${hhmm(a)}–24:00` : `${hhmm(a)}–${hhmm(b)}${b > 48 ? " завтра" : ""}`;

export const fmtLeft = (min) => {
  const h = Math.floor(min / 60), m = min % 60;
  return [h && `${h} год`, m && `${m} хв`].filter(Boolean).join(" ") || "менше хвилини";
};
const fmtLen = (halves) => (halves === 1 ? "30 хв" : `${String(halves / 2).replace(".", ",")} год`);

const STATE = {
  "+": { icon: "🟢", now: "світло є", next: "світло" },
  "-": { icon: "🔴", now: "світла немає", next: "без світла" },
  "?": { icon: "🟡", now: "можливе відключення", next: "можливе відключення" },
};

// Відповідь на «Коли світло?» за збереженим графіком (last_days)
export function whenLight(lastDaysJson, now = new Date()) {
  const { date, minute } = kyivNow(now);
  const days = JSON.parse(lastDaysJson || "{}");
  if (!days[date]) return "Графіка на сьогодні поки немає.";
  const tomorrow = days[nextDate(date)];
  const h = halvesOf(days[date]) + (tomorrow ? halvesOf(tomorrow) : "");
  const slot = Math.floor(minute / 30);
  const cur = h[slot];
  let j = slot;
  while (j < h.length && h[j] === cur) j++;

  const lines = [`${STATE[cur].icon} <b>Зараз за графіком ${STATE[cur].now}</b>`];
  const noTomorrow = tomorrow ? "" : "\n<i>Графік на завтра ще не опубліковано</i>";
  if (j >= h.length) {
    const till = tomorrow ? "до кінця завтрашньої доби" : "до кінця доби";
    lines.push(cur === "+" ? `Відключень за графіком ${till} немає` : `За графіком — ${till}`);
    return lines.join("\n") + noTomorrow;
  }
  const left = fmtLeft(j * 30 - minute);
  lines.push(cur === "-" ? `Дадуть ${atTime(j)} — через ${left}` : `До ${untilTime(j)} — ще ${left}`);
  let k = j;
  while (k < h.length && h[k] === h[j]) k++;
  const nxt = STATE[h[j]];
  lines.push(
    k >= h.length
      ? `Далі: ${nxt.icon} ${nxt.next} ${fromTime(j)} і до кінця доби`
      : `Далі: ${nxt.icon} ${nxt.next} ${range(j, k)} (${fmtLen(k - j)})`
  );
  return lines.join("\n") + (k >= h.length ? noTomorrow : "");
}

async function showNow(env, chatId, user) {
  if (!user || user.state !== "active") return showStatus(env, chatId, user);
  const fact = await svitloFact(env, user);
  const text = fact ? factText(fact, user.last_days) : whenLight(user.last_days);
  return send(env, chatId, text, { reply_markup: kbFor(user) });
}


async function showStatus(env, chatId, user) {
  if (!user || user.state === "awaiting_street" || user.state === "awaiting_house") {
    return send(env, chatId, "Спершу вкажіть адресу — /address");
  }
  if (user.state === "pending") {
    return send(env, chatId, "⏳ Адреса ще перевіряється, зачекайте трохи.");
  }
  if (user.state === "stopped") {
    return send(env, chatId, "Ви відписані від сповіщень. /start — підписатися знову.");
  }
  if (!user.last_text) {
    return send(env, chatId, "Графік ще не отримано — спробуйте за кілька хвилин.", {
      reply_markup: kbFor(user),
    });
  }
  return send(env, chatId, user.last_text, { reply_markup: kbFor(user) });
}

// ---------------------------------------------------------------- розсилка (лише адмін)

const isAdmin = (env, chatId) => !!env.ADMIN_CHAT_ID && String(chatId) === String(env.ADMIN_CHAT_ID);
export const broadcastHtml = (body) => `📢 <b>ДТЕК Монітор</b>\n\n${esc(body)}`;

async function setMeta(env, key, value) {
  if (value == null) return env.DB.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  return env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(key, value)
    .run();
}

// ---------------------------------------------------------------- адмін: вибір будинку кнопками

// Адреси з активними користувачами — кнопками. purpose: bh (розсилка будинку) | sv_add (Світлобот)
async function askAddress(env, chatId, purpose, extra, title) {
  const { results } = await env.DB.prepare(
    "SELECT street, house, count(*) AS n FROM users WHERE state = 'active' AND street IS NOT NULL AND house IS NOT NULL " +
      "GROUP BY street, house ORDER BY n DESC, street, house LIMIT 40"
  ).all();
  if (!results.length) return send(env, chatId, "Немає жодної адреси з активними користувачами.");
  await setMeta(env, `pick:${chatId}`, JSON.stringify({ purpose, extra, list: results.map((r) => [r.street, r.house]) }));
  return send(env, chatId, title, {
    reply_markup: {
      inline_keyboard: [
        ...results.map((r, i) => [{ text: `${r.street}, ${r.house} — ${r.n}`, callback_data: `pk:${i}` }]),
        [{ text: "Скасувати", callback_data: "pk:no" }],
      ],
    },
  });
}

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

// ---------------------------------------------------------------- адмін: ручна група будинку

// meta group_fix: {"вулиця|будинок": "GPV33.1" | null}. null — закріплення знято, перевірка поверне групу з сайту
async function getGroupFixes(env) {
  try {
    return JSON.parse((await getMeta(env, "group_fix")) || "{}") || {};
  } catch {
    return {};
  }
}

export function parseGroup(text) {
  const m = String(text).trim().match(/^(?:гр(?:упа)?\.?\s*)?(\d{1,2})(?:\.(\d))?$/i);
  return m ? `GPV${Number(m[1])}.${m[2] || 1}` : null;
}

async function onGroupFix(env, chatId) {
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

async function setGroupFix(env, chatId, to, text) {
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

async function onGroupFixCallback(env, chatId, data) {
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

// ---------------------------------------------------------------- адмін: розсилка

// /broadcast — усім активним; /broadcast_house [текст] — вибрати будинок кнопками
async function onBroadcast(env, chatId, text) {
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

async function broadcastPreview(env, chatId, body, to) {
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

// ---------------------------------------------------------------- адмін: джерела Світлобота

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

async function addSource(env, chatId, d) {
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
async function onSvitloCmd(env, chatId, user, cmd, text) {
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
async function onSourceCallback(env, chatId, data) {
  const [prefix, id] = data.split(":");
  if (prefix === "svk") {
    const raw = await getMeta(env, `svdraft:${chatId}`);
    await setMeta(env, `svdraft:${chatId}`, null);
    if (id === "no") return send(env, chatId, "Скасовано.");
    if (!raw) return send(env, chatId, "Вибір застарів — надішліть /svitlo_add ще раз.");
    const draft = JSON.parse(raw);
    if (id === "same") return addSource(env, chatId, { ...draft, kind: "same" });
    await setMeta(env, `adminwait:${chatId}`, JSON.stringify({ kind: "sv_label", draft }));
    return send(env, chatId, "Надішліть адресу будинку, де стоїть Світлобот, так, як її бачитимуть мешканці. Наприклад: <code>вул. Голосіївська, 4</code>");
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
    const items = rec.map((u) => {
      const t = src.targets.find(() => true);
      return { c: u.chat_id, t: svitloIntro(src, t), k: { reply_markup: SVITLO_MUTE_KB } };
    });
    // мешканці, які вже отримали знайомство, не отримають знайомство для нових
    for (const u of rec) await setMeta(env, `svitlo_intro:${u.chat_id}`, "1");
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

// ---------------------------------------------------------------- нагадування тим, хто покинув реєстрацію (адмін)

const REMIND_MAX = 40; // ліміт запитів воркера за один виклик — решта наступного разу
const REMIND_WHO =
  "FROM users u WHERE u.state IN ('awaiting_street', 'awaiting_house') " +
  "AND u.updated_at < datetime('now', '-1 day') " +
  "AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'remind:' || u.chat_id)";

export const remindText = (user) =>
  user.state === "awaiting_house" && user.street
    ? `👋 Ви не завершили налаштування.\n\nНадішліть номер будинку на вулиці ${esc(user.street)} — і бот повідомлятиме, коли зміниться графік відключень або з'явиться графік на завтра.`
    : "👋 Ви не завершили налаштування.\n\nЗалишилось вказати адресу. Надішліть назву вулиці — і бот повідомлятиме про зміни графіка відключень.";

async function onRemind(env, chatId) {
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

async function sendReminders(env, chatId) {
  const { results } = await env.DB.prepare(`SELECT u.chat_id, u.state, u.street ${REMIND_WHO} LIMIT ${REMIND_MAX}`).all();
  let ok = 0;
  let blocked = 0;
  for (const u of results) {
    const res = await send(env, u.chat_id, remindText(u));
    // позначаємо лише доставлені й заблоковані — інші спробуємо наступного разу
    if (res.ok || res.error_code === 403) await setMeta(env, `remind:${u.chat_id}`, new Date().toISOString());
    if (res.ok) ok++;
    else if (res.error_code === 403) {
      blocked++;
      await setUser(env, u.chat_id, { state: "stopped" });
    }
  }
  const failed = results.length - ok - blocked;
  return send(
    env,
    chatId,
    `✅ Нагадування надіслано: ${ok}` +
      (blocked ? `\n🚫 Заблокували бота: ${blocked} (позначив як відписаних)` : "") +
      (failed ? `\n⚠️ Не вдалося надіслати: ${failed}` : "")
  );
}

// ---------------------------------------------------------------- попередження за 30 хв

async function setWarn(env, chatId, user, on) {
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

// ---------------------------------------------------------------- статистика (адмін)

export const groupLabel = (g) => String(g || "").replace(/^GPV(\d+)\.\d+$/, "$1").replace(/^GPV/, "");

async function onStats(env, chatId) {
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

// ---------------------------------------------------------------- відгуки

const FEEDBACK_MAX = 2000;

async function getMeta(env, key) {
  return (await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first())?.value ?? null;
}

async function sendFeedback(env, chatId, user, body) {
  if (!env.ADMIN_CHAT_ID) return send(env, chatId, "Наразі відгуки недоступні.");
  if (body.length > FEEDBACK_MAX) {
    return send(env, chatId, `Задовге повідомлення: ${body.length} символів (максимум ${FEEDBACK_MAX}).`);
  }
  const last = Number(await getMeta(env, `fblast:${chatId}`)) || 0;
  if (Date.now() - last < 30_000) return send(env, chatId, "Зачекайте трохи перед наступним повідомленням 🙏");
  const addr = user?.street ? `📍 ${esc(user.street)}${user.house ? ", " + esc(user.house) : ""}` : "📍 адреса не вказана";
  const grp = user?.grp ? ` · група ${esc(groupLabel(user.grp))}` : "";
  const res = await send(
    env,
    env.ADMIN_CHAT_ID,
    `💬 <b>Відгук</b>\n${addr}${grp}\n\n${esc(body)}\n\n<i>Щоб відповісти — зробіть Reply на це повідомлення.</i>`
  );
  if (!res?.ok) return send(env, chatId, "Не вдалося передати повідомлення, спробуйте пізніше.");
  await setMeta(env, `fbmsg:${res.result.message_id}`, String(chatId));
  await setMeta(env, `fblast:${chatId}`, String(Date.now()));
  return send(env, chatId, "✅ Дякую! Ваше повідомлення передано.");
}

async function onAdminReply(env, msg) {
  const target = await getMeta(env, `fbmsg:${msg.reply_to_message.message_id}`);
  if (!target) return false; // це не відповідь на відгук
  const res = await send(env, target, `💬 <b>Відповідь адміністратора</b>\n\n${esc(msg.text)}`);
  await send(env, msg.chat.id, res?.ok ? "✅ Відповідь надіслано." : "⚠️ Не вдалося надіслати — можливо, користувач заблокував бота.");
  return true;
}

async function onMessage(env, msg, origin) {
  if (msg.chat?.type !== "private" || typeof msg.text !== "string") return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : null;
  const user = await getUser(env, chatId);

  // відповідь адміна на переслане повідомлення-відгук
  if (isAdmin(env, chatId) && msg.reply_to_message && !cmd) {
    if (await onAdminReply(env, msg)) return;
  }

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
  if (cmd === "/address" || text === BTN_ADDRESS) return askStreet(env, chatId);
  if (cmd === "/status" || text === BTN_SCHEDULE) return showStatus(env, chatId, user);
  if (cmd === "/light" || text === BTN_NOW) return showNow(env, chatId, user);
  if (text === BTN_WARN_ON || text === BTN_WARN_OFF) return setWarn(env, chatId, user, text === BTN_WARN_ON);
  if (cmd === "/stop") {
    if (user) await setUser(env, chatId, { state: "stopped" });
    return send(
      env,
      chatId,
      "🔕 Ви відписались від сповіщень.\n/start — підписатися знову.\n/delete — повністю видалити ваші дані.",
      { reply_markup: { remove_keyboard: true } }
    );
  }
  if (cmd === "/delete") {
    if (!user) return send(env, chatId, "Про вас нічого не збережено.");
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
            "• /broadcast_house [текст] — лише одному будинку (вибір кнопками)\n• /stats — статистика\n" +
            "• /svitlo_list — джерела Світлобота; /svitlo_add посилання — додати; /svitlo_on, /svitlo_off, /svitlo_remove\n" +
            "• /group_fix — закріпити групу для будинку вручну (якщо сайт ДТЕК вказує не ту)\n" +
            "• відповісти на відгук — Reply на повідомлення з відгуком"
          : "")
    );
  }
  if ((cmd === "/broadcast" || cmd === "/broadcast_house") && isAdmin(env, chatId)) return onBroadcast(env, chatId, text);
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
      return send(env, chatId, "⏳ Адреса ще перевіряється, зачекайте трохи.");
    case "stopped":
      return send(env, chatId, "Ви відписані від сповіщень. /start — підписатися знову.");
    default:
      return send(env, chatId, HELP, { reply_markup: kbFor(user) });
  }
}

async function onCallback(env, cb) {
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
    await setMeta(env, `svitlo_mute:${chatId}`, "1");
    return send(env, chatId, "🔕 Добре, повідомлення Світлобота більше не надходитимуть. Повернути — /svitlo");
  }

  if ((data === "bc:send" || data === "bc:no") && isAdmin(env, chatId)) {
    await clearButtons();
    const draft = await env.DB.prepare("SELECT value FROM meta WHERE key = 'broadcast_draft'").first();
    await setMeta(env, "broadcast_draft", null);
    if (data === "bc:no") return send(env, chatId, "Розсилку скасовано.");
    if (!draft) return send(env, chatId, "Чернетку не знайдено — надішліть /broadcast ще раз.");
    let d;
    try {
      d = JSON.parse(draft.value);
    } catch {
      d = { body: draft.value, to: null }; // чернетка старого формату
    }
    if (typeof d !== "object" || d === null || !d.body) d = { body: draft.value, to: null };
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

  if (data === "warn:on" || data === "warn:no") {
    await clearButtons();
    if (data === "warn:no") return; // «Ні, дякую» — без відповіді
    return setWarn(env, chatId, await getUser(env, chatId), true);
  }

  if (data === "del:yes") {
    await env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(chatId).run();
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
  if (!user || user.state !== "awaiting_street") {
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

// ---------------------------------------------------------------- розклад

// Cloudflare Cron (wrangler.toml) кожні 10 хв запускає перевірку на GitHub.
// Розклад GitHub Actions ненадійний, тож запускаємо самі.
const DISPATCH_ALERT_AFTER = 2; // попереджати лише після стількох невдач поспіль (~20 хв)

const hmKyiv = (iso) => {
  const m = kyivNow(new Date(iso)).minute;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

export function dispatchAlertText(status, sinceIso) {
  if (status === 401 || status === 403 || status === 404) {
    return (
      `⚠️ <b>ДТЕК Монітор:</b> GitHub не приймає токен <code>GH_DISPATCH_TOKEN</code> (помилка ${status}) — ` +
      "перевірки графіка не запускаються.\n\n" +
      "Створіть новий токен (Actions: Read and write), оновіть секрет у GitHub і запустіть «Розгортання бота»."
    );
  }
  const what = status ? `помилка ${status}` : "немає з'єднання";
  return (
    `⚠️ <b>ДТЕК Монітор:</b> збій GitHub (${what}), перевірки не запускаються з ${hmKyiv(sinceIso)}. ` +
    "Робити нічого не потрібно — повідомлю, коли відновляться."
  );
}

async function onSchedule(env) {
  const status = await dispatchCheck(env, "cron");
  const fail = JSON.parse((await getMeta(env, "dispatch_fail")) || "null"); // {n, since, alerted}
  if (status === 204) {
    if (!fail) return;
    await setMeta(env, "dispatch_fail", null);
    if (fail.alerted && env.ADMIN_CHAT_ID) {
      const mins = Math.round((Date.now() - Date.parse(fail.since)) / 60000);
      await send(env, env.ADMIN_CHAT_ID, `✅ Перевірки графіка знову запускаються (перерва ${mins} хв).`);
    }
    return;
  }
  const cur = { n: (fail?.n || 0) + 1, since: fail?.since || new Date().toISOString(), alerted: !!fail?.alerted };
  if (!cur.alerted && cur.n >= DISPATCH_ALERT_AFTER && env.ADMIN_CHAT_ID) {
    await send(env, env.ADMIN_CHAT_ID, dispatchAlertText(status, cur.since));
    cur.alerted = true;
  }
  await setMeta(env, "dispatch_fail", JSON.stringify(cur));
}

// ---------------------------------------------------------------- Світлобот: фактичні дані про світло для будинків
// Джерела (meta svitlo_sources) — публічні канали Світлобота, кожен для однієї чи кількох адрес.
// Для мешканців джерело вмикає адмін (/svitlo_on); до того — пробний режим: повідомлення бачить лише адмін.
// Стан кожного джерела: meta svitlo:<id> (остання подія), svitlo_status:<id> (останнє читання), svitlo_fail:<id>.

// Перше джерело (до переходу на кілька джерел воно було вшите в код)
const LEGACY_SOURCE = {
  id: "svitlobot_Zrazkivska4",
  channel: "svitlobot_Zrazkivska4",
  label: "вул. Зразківська, 4",
  kind: "near", // near — Світлобот на сусідньому будинку; same — у тому ж будинку
  checked: true, // кілька днів порівнювали з адресою — про це йдеться в знайомстві
  targets: [{ street: "просп. Зразківський", house: "7" }],
};
const SVITLO_FRESH_MIN = 10; // скільки хвилин вважаємо фактичний стан свіжим після останнього успішного читання
export const SVITLO_CRON = "*/2 * * * *";
const SV_SEND_BATCH = 30; // повідомлень за один запуск воркера (ліміт Cloudflare — 50 запитів), решта — у черзі

// -> останні події [{id, on, minute, date, dur}] (за порядком на сторінці)
export function parseSvitlo(html) {
  const events = [];
  for (const chunk of html.split('class="tgme_widget_message_wrap').slice(1)) {
    const id = (chunk.match(/data-post="[^"/]+\/(\d+)"/) || [])[1];
    const dt = (chunk.match(/<time[^>]*datetime="([^"]+)"/) || [])[1];
    const text = chunk.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").replace(/&#39;|&apos;/g, "'");
    const m = text.match(/(🔴|🟢)\s*(\d{1,2}):(\d{2})\s*Світло\s+(зникло|з['’ʼ]явилося)/);
    if (!id || !dt || !m) continue;
    const post = kyivNow(new Date(dt));
    let minute = Number(m[2]) * 60 + Number(m[3]);
    let date = post.date;
    if (minute > post.minute + 5) {
      // подія до півночі, а пост — після
      const d = new Date(`${date}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      date = d.toISOString().slice(0, 10);
    }
    const dm = text.match(/було\s+(?:(\d+)\s*д\S*)?\s*(?:(\d+)\s*год)?\s*(?:(\d+)\s*хв)?/);
    const dur =
      dm && (dm[1] || dm[2] || dm[3]) ? Number(dm[1] || 0) * 1440 + Number(dm[2] || 0) * 60 + Number(dm[3] || 0) : null;
    events.push({ id: Number(id), on: m[1] === "🟢", minute, date, dur });
  }
  return events;
}

// Назва каналу зі сторінки t.me/s/… (для /svitlo_add)
export function channelTitle(html) {
  const m = html.match(/<meta property="og:title" content="([^"]*)"/);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'") : "";
}

const hmMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// Що казав графік у момент події: {kind: '-'|'?'|'+', from, to} (слоти від півночі дня події)
export function scheduleAt(lastDaysJson, date, minute) {
  const days = JSON.parse(lastDaysJson || "{}");
  if (!days[date]) return null;
  const tomorrow = days[nextDate(date)];
  const h = halvesOf(days[date]) + (tomorrow ? halvesOf(tomorrow) : "");
  let slot = Math.floor(minute / 30);
  if (h[slot] === "+" && h[slot + 1] && h[slot + 1] !== "+" && minute % 30 >= 20) slot++; // за кілька хв до початку
  const kind = h[slot];
  let a = slot, b = slot;
  while (a > 0 && h[a - 1] === kind) a--;
  while (b < h.length && h[b] === kind) b++;
  return { kind, from: a, to: b };
}

// «за даними Світлобота …» — залежить від того, де стоїть Світлобот
export const svitloSrc = (src = LEGACY_SOURCE) =>
  src.kind === "same" ? "за даними Світлобота у вашому будинку" : `за даними Світлобота на сусідньому будинку (${src.label})`;
const spanFrom = (a, b) => (a >= 48 ? `завтра ${range(a - 48, b - 48)}` : range(a, b));

// Графік дня (+ завтра, якщо є) як рядок півгодинних слотів
function svitloHalves(lastDaysJson, date) {
  const days = JSON.parse(lastDaysJson || "{}");
  if (!days[date]) return null;
  const tomorrow = days[nextDate(date)];
  return { h: halvesOf(days[date]) + (tomorrow ? halvesOf(tomorrow) : ""), tomorrow: !!tomorrow };
}

// Наступне відключення після моменту (дата, хвилина): рядок для повідомлення «з'явилося»
const SVITLO_EARLY_MIN = 10; // світло дали не раніше, ніж за стільки хвилин до кінця відключення, — це «за графіком»
export function nextOutageLine(lastDaysJson, date, minute) {
  const g = svitloHalves(lastDaysJson, date);
  if (!g) return "";
  const cur = Math.floor(minute / 30);
  let i = cur + 1;
  if (g.h[cur] === "-") {
    let b = cur;
    while (b < g.h.length && g.h[b] === "-") b++;
    // світло дали посеред відключення за графіком; за ≤10 хв до кінця — вважаємо, що за графіком
    if (b * 30 - minute > SVITLO_EARLY_MIN)
      return `📅 За графіком відключення до ${untilTime(b)} — світло дали раніше, можуть знову вимкнути`;
    i = b;
  }
  while (i < g.h.length && g.h[i] !== "-") i++;
  if (i >= g.h.length) {
    return g.tomorrow ? "📅 До кінця завтрашнього дня відключень за графіком немає" : "📅 Сьогодні відключень за графіком більше немає";
  }
  let j = i;
  while (j < g.h.length && g.h[j] === "-") j++;
  return `📅 Наступне відключення за графіком: ${spanFrom(i, j)}`;
}

const addrText = (t) => `${t.street}, ${t.house}`;

export function svitloText(ev, sched, offSched, trial = false, lastDaysJson = null, src = LEGACY_SOURCE) {
  const head = trial
    ? `🧪 <i>Пробний режим (${esc(src.targets.map(addrText).join("; "))}) — так побачать мешканці:</i>\n\n`
    : "";
  const from = src.kind === "beacon" ? "у вашому будинку" : `— ${esc(svitloSrc(src))}`;
  if (!ev.on) {
    let line = "";
    if (sched?.kind === "-") line = `📅 За графіком світла не буде до ${untilTime(sched.to)} (відключення ${range(sched.from, sched.to)})`;
    else if (sched?.kind === "?") line = `📅 За графіком можливе відключення ${range(sched.from, sched.to)}`;
    else if (sched?.kind === "+") line = `📅 За графіком світло мало бути до ${untilTime(sched.to)} — це відключення поза графіком`;
    return head + `🔴 <b>Світло зникло о ${hmMin(ev.minute)} ${from}</b>` + (line ? `\n${line}` : "");
  }
  const lines = [`🟢 <b>Світло з'явилося о ${hmMin(ev.minute)} ${from}</b>`];
  if (ev.dur != null) lines.push(`⏱ Світла не було ${fmtLeft(ev.dur)}`);
  const next = lastDaysJson ? nextOutageLine(lastDaysJson, ev.date, ev.minute) : "";
  if (next) lines.push(next);
  return head + lines.join("\n");
}

// Знайомство: forNew — для нового мешканця (після реєстрації), інакше — для тих, хто вже користується ботом
export function svitloIntro(src, target, forNew = false) {
  const title = forNew
    ? "💡 <b>Для вашого будинку є фактичні дані про світло</b>"
    : `💡 <b>Нове для мешканців ${esc(addrText(target))}</b>`;
  const lead = forNew
    ? "Бот повідомлятиме, коли світло в будинку реально зникає і з'являється — а не лише за графіком."
    : "Бот тепер повідомлятиме, коли світло в будинку реально зникає і з'являється — а не лише за графіком.";
  let where;
  if (src.kind === "same") {
    where = "Звідки дані: у вашому будинку працює Світлобот — пристрій, який автоматично фіксує наявність світла.";
  } else {
    where =
      `Звідки дані: поруч, на ${esc(src.label)}, працює Світлобот — пристрій, який автоматично фіксує наявність світла.` +
      (src.checked
        ? forNew
          ? " Кілька днів ми порівнювали його дані з вашим будинком: світло там зникає і з'являється одночасно, з різницею в 1–2 хвилини."
          : " Кілька днів ми порівнювали його дані з нашим будинком: світло там зникає і з'являється одночасно з нами, з різницею в 1–2 хвилини."
        : "");
  }
  const risk =
    src.kind === "same"
      ? "• якщо пристрій Світлобота вимкнеться чи втратить інтернет, повідомлення може бути хибним;"
      : "• це дані сусіднього будинку — якщо там виникне окрема аварія або зламається пристрій, повідомлення може бути хибним;";
  return (
    `${title}\n\n${lead}\n\n${where}\n\n` +
    "Що варто знати:\n" +
    "• функція працює в тестовому режимі, тож можливі неточності;\n" +
    "• повідомлення приходять із запізненням до кількох хвилин;\n" +
    `${risk}\n` +
    "• вночі (00:00–07:00) повідомлення приходять без звуку;\n" +
    "• якщо вимкнете ці повідомлення кнопкою нижче, повернути їх можна командою /svitlo."
  );
}
// для сумісності (знайомство першого джерела)
export const SVITLO_INTRO = svitloIntro(LEGACY_SOURCE, LEGACY_SOURCE.targets[0]);
const SVITLO_MUTE_KB = { inline_keyboard: [[{ text: "🔕 Не надсилати такі повідомлення", callback_data: "sv:mute" }]] };

// ---- джерела

async function getSources(env) {
  const raw = await getMeta(env, "svitlo_sources");
  if (raw) return JSON.parse(raw);
  // перехід зі старого формату (одне джерело, ключі без id)
  const src = { ...LEGACY_SOURCE, live: (await getMeta(env, "svitlo_live")) === "1" };
  for (const k of ["svitlo", "svitlo_status", "svitlo_fail"]) {
    const v = await getMeta(env, k);
    if (v) await setMeta(env, `${k}:${src.id}`, v);
  }
  await saveSources(env, [src]);
  return [src];
}
async function saveSources(env, list) {
  // знайомство для нових мешканців — готовим текстом, щоб його брала перевірка на GitHub
  const withIntro = list.map((s) => ({ ...s, introNew: svitloIntro(s, s.targets[0], true) }));
  await setMeta(env, "svitlo_sources", JSON.stringify(withIntro));
}
const sameAddr = (a, b) => a.street === b.street && a.house === b.house;
const sourceFor = (sources, u) => sources.find((s) => u?.street && s.targets.some((t) => sameAddr(t, u)));

const svitloMuted = async (env, chatId) => (await getMeta(env, `svitlo_mute:${chatId}`)) === "1";

// Мешканці адрес джерела, які отримують його повідомлення
async function svitloRecipients(env, src) {
  const all = [];
  for (const t of src.targets) {
    const { results } = await env.DB.prepare(
      "SELECT u.chat_id, u.last_days FROM users u WHERE u.state = 'active' AND u.street = ? AND u.house = ? " +
        "AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'svitlo_mute:' || u.chat_id AND m.value = '1')"
    )
      .bind(t.street, t.house)
      .all();
    all.push(...results);
  }
  return all;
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

// ---- черга повідомлень (щоб не впертися в ліміт запитів Cloudflare)

async function enqueue(env, items) {
  if (!items.length) return;
  const q = JSON.parse((await getMeta(env, "sv_queue")) || "[]");
  q.push(...items);
  await setMeta(env, "sv_queue", JSON.stringify(q));
}

// Надсилає з черги до `budget` повідомлень. -> {ok, failed, left}
async function drainQueue(env, budget = SV_SEND_BATCH) {
  const q = JSON.parse((await getMeta(env, "sv_queue")) || "[]");
  if (!q.length) return { ok: 0, failed: 0, left: 0 };
  const now = q.splice(0, budget);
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

export function factText(fact, lastDaysJson, now = new Date()) {
  const k = kyivNow(now);
  const when = fact.date === k.date ? hmMin(fact.minute) : `${fact.date.slice(8, 10)}.${fact.date.slice(5, 7)}, ${hmMin(fact.minute)}`;
  const head = fact.on
    ? `🟢 <b>Світло є з ${when} — ${esc(svitloSrc(fact.src))}</b>`
    : `🔴 <b>Світла немає з ${when} — ${esc(svitloSrc(fact.src))}</b>`;
  const g = svitloHalves(lastDaysJson, k.date);
  if (!g) return head;
  const i = Math.floor(k.minute / 30);
  const ch = g.h[i];
  let a = i, b = i;
  while (a > 0 && g.h[a - 1] === ch) a--;
  while (b < g.h.length && g.h[b] === ch) b++;
  const left = fmtLeft(b * 30 - k.minute);
  const end = b >= g.h.length;
  let line;
  if (ch === "?") line = `📅 За графіком можливе відключення до ${untilTime(b)}`;
  else if (fact.on && ch === "+")
    line = end ? "📅 За графіком світло до кінця доби" : `📅 За графіком вимкнуть о ${hhmm(b)}${b > 48 ? " завтра" : ""} — через ${left}`;
  else if (!fact.on && ch === "-")
    line = end ? "📅 За графіком світла не буде до кінця доби" : `📅 За графіком дадуть о ${hhmm(b)}${b > 48 ? " завтра" : ""} — через ${left}`;
  else if (fact.on && ch === "-") {
    // початок відключення може бути ще вчора — дивимось і вчорашній графік
    if (a === 0) {
      const days = JSON.parse(lastDaysJson || "{}");
      const y = new Date(`${k.date}T12:00:00Z`);
      y.setUTCDate(y.getUTCDate() - 1);
      const yesterday = days[y.toISOString().slice(0, 10)];
      if (yesterday) {
        const yh = halvesOf(yesterday);
        while (a > -48 && yh[48 + a - 1] === "-") a--;
      }
    }
    // світло з'явилося вже після початку відключення за графіком — його дали раніше; інакше відключення запізнюється
    const factAbs =
      fact.date === k.date ? fact.minute : nextDate(fact.date) === k.date ? fact.minute - 1440 : -Infinity;
    const returnedEarly = factAbs >= a * 30;
    const cross = a < 0 || b > 48;
    const from = a < 0 ? `${hhmm(a + 48)} учора` : `${hhmm(a)}${cross ? " сьогодні" : ""}`;
    const to = b > 48 ? `${hhmm(b)} завтра` : `${b === 48 ? "24:00" : hhmm(b)}${cross && b < 48 ? " сьогодні" : ""}`;
    if (returnedEarly && b * 30 - factAbs <= SVITLO_EARLY_MIN) {
      // дали щонайбільше за 10 хв до кінця відключення — за графіком: показуємо наступне відключення
      let c = b;
      while (c < g.h.length && g.h[c] !== "-") c++;
      return `${head}\n` + (c >= g.h.length
        ? "📅 За графіком світло до кінця доби"
        : `📅 За графіком вимкнуть о ${hhmm(c)}${c > 48 ? " завтра" : ""} — через ${fmtLeft(c * 30 - k.minute)}`);
    }
    line = returnedEarly
      ? `📅 За графіком відключення до ${untilTime(b)} — світло дали раніше, можуть знову вимкнути`
      : `📅 За графіком відключення з ${from} до ${to}, але світло поки не вимикали — можуть вимкнути будь-якої миті`;
  }
  else line = `📅 За графіком світло мало бути до ${untilTime(b)} — це відключення поза графіком`;
  return `${head}\n${line}`;
}


const SVITLO_ALERT_AFTER = 5; // невдач поспіль (~10 хв) до попередження адміну

// Стан джерела для журналу перевірки на GitHub (без особистих даних: канали публічні)
const svitloStatus = (env, src, st) =>
  setMeta(env, `svitlo_status:${src.id}`, JSON.stringify({ at: new Date().toISOString(), live: !!src.live, ...st }));

// Читання одного каналу: -> {events, reason}
async function readChannel(channel) {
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

async function onSvitlo(env) {
  if (!env.ADMIN_CHAT_ID) return;
  // спершу — те, що лишилось у черзі з минулих запусків
  await drainQueue(env);
  for (const src of await getSources(env)) {
    try {
      await onSvitloSource(env, src);
    } catch (e) {
      console.error(`svitlo ${src.id}:`, e?.stack || e);
    }
  }
}

async function onSvitloSource(env, src) {
  const sid = src.id;
  const prev = JSON.parse((await getMeta(env, `svitlo:${sid}`)) || "null");
  const { events, reason } = await readChannel(src.channel);
  const fail = JSON.parse((await getMeta(env, `svitlo_fail:${sid}`)) || "null"); // {n, since, alerted}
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
    await setMeta(env, `svitlo_fail:${sid}`, JSON.stringify(cur));
    await svitloStatus(env, src, { ok: false, reason, fails: cur.n });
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
    if (!prev.ev) {
      await setMeta(env, `svitlo:${sid}`, JSON.stringify({ ...prev, on: last.on, ev: { date: last.date, minute: last.minute } }));
    }
    await svitloStatus(env, src, { ...status, sent: prev.sent || null });
    return;
  }
  const admin = await env.DB.prepare("SELECT last_days FROM users WHERE chat_id = ?").bind(env.ADMIN_CHAT_ID).first();
  const next = {
    id: last.id,
    on: last.on,
    off: last.on ? null : { date: last.date, minute: last.minute },
    ev: { date: last.date, minute: last.minute },
  };
  // стан не змінився (між опитуваннями проскочило коротке «зникло/з'явилося», про яке ми не сповіщали) —
  // зберігаємо час останньої зміни, яку бачили мешканці, а не час блимання
  if (prev && prev.on === last.on && prev.ev) {
    next.ev = prev.ev;
    next.off = prev.off ?? next.off;
  }
  // надсилаємо лише першого разу і лише при зміні стану
  if (prev && prev.on !== last.on) {
    const quiet = kyivNow().minute < 7 * 60;
    const opt = quiet ? { disable_notification: true } : {};
    let items;
    if (src.live) {
      items = (await svitloRecipients(env, src)).map((u) => ({
        c: u.chat_id,
        t: svitloText(last, scheduleAt(u.last_days, last.date, last.minute), null, false, u.last_days, src),
        k: { ...opt, reply_markup: SVITLO_MUTE_KB },
      }));
    } else {
      // пробний режим — лише адміну; графік — першого мешканця адреси (або адміна, якщо мешканців ще немає)
      const r = (await svitloRecipients(env, src))[0];
      const days = r?.last_days || admin?.last_days;
      items = [{ c: env.ADMIN_CHAT_ID, t: svitloText(last, scheduleAt(days, last.date, last.minute), null, true, days, src), k: opt }];
    }
    await enqueue(env, items);
    const d = await drainQueue(env);
    if (items.length && d.ok === 0 && d.left >= items.length) {
      // нічого не дійшло через тимчасовий збій — подію не позначаємо обробленою, черга спробує ще раз
      await svitloStatus(env, src, { ...status, sent: { id: last.id, ok: false, retry: true, of: items.length } });
      await setMeta(env, `svitlo:${sid}`, JSON.stringify({ ...next, sent: { id: last.id, ok: false, of: items.length, queued: true } }));
      return;
    }
    next.sent = { id: last.id, ok: d.left === 0 && d.failed === 0, n: d.ok, of: items.length, live: !!src.live, ...(d.left ? { queued: d.left } : {}) };
  } else {
    next.sent = prev?.sent || null;
  }
  await setMeta(env, `svitlo:${sid}`, JSON.stringify(next));
  await svitloStatus(env, src, { ...status, sent: next.sent });
}

// ---------------------------------------------------------------- маячок: телефон у розетці сам повідомляє про світло
// Телефон відкриває /beacon/<ключ>/on або /off при зміні живлення і раз на 5 хв (пульс).
// Поки що тестовий: не прив'язаний до будинку, повідомлення отримує лише адмін.
// meta: beacon_key — секретний ключ (не виводити в журнали!), beacon_sig — останній сигнал {on, since, at},
// beacon_state — що вже повідомлено {on, since, silent}. Сигнал пише запит, стан — лише cron, тож вони не перетирають одне одного.

const BEACON_SILENT_MIN = 15; // скільки хвилин без сигналів — «маячок мовчить»
const BEACON_PATH = /^\/beacon\/([0-9a-f]{48})\/(on|off)$/;

async function onBeaconAdd(env, chatId, origin) {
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

async function onBeaconSignal(env, key, on) {
  if (key !== (await getMeta(env, "beacon_key"))) return new Response("forbidden", { status: 403 });
  const now = new Date().toISOString();
  // одним запитом: since змінюється лише разом зі станом
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('beacon_sig', json_object('on', ?1, 'since', ?2, 'at', ?2)) " +
      "ON CONFLICT(key) DO UPDATE SET value = json_object('on', ?1, 'since', " +
      "CASE WHEN json_extract(meta.value, '$.on') = ?1 THEN json_extract(meta.value, '$.since') ELSE ?2 END, 'at', ?2)"
  )
    .bind(on ? 1 : 0, now)
    .run();
  return new Response("ok", { headers: { "cache-control": "no-store" } });
}

const minsBetween = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)); // ISO або мс
const kyivTime = (iso) => hmMin(kyivNow(new Date(iso)).minute);

export function beaconText(on, since, dur) {
  const head = "🧪 <i>Тестовий маячок — бачите лише ви</i>\n\n";
  if (!on) return `${head}🔴 <b>Світло зникло о ${kyivTime(since)}</b>`;
  return `${head}🟢 <b>Світло з'явилося о ${kyivTime(since)}</b>\n⏱ Світла не було ${fmtLeft(dur)}`;
}

async function onBeacon(env) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM meta WHERE key IN ('beacon_sig', 'beacon_state', 'beacon_cfg', 'beacon_house', 'beacon_ans')"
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
  if (!st.silent && quiet >= BEACON_SILENT_MIN) {
    const was = sig.on ? "світло було" : "світла не було";
    const text = `⚠️ Маячок (тестовий) мовчить уже ${fmtLeft(quiet)}. Останній сигнал о ${kyivTime(sig.at)}: ${was}. Перевірте телефон і Wi-Fi.`;
    if (await say(text)) st.silent = sig.at;
  }
  if (JSON.stringify(st) !== before) await setMeta(env, "beacon_state", JSON.stringify(st));
}

// ---------------------------------------------------------------- маячок, прив'язаний до будинку
// Вмикається лише за наявності meta beacon_cfg = {target: {street, house}, mode: "home" | "away"}; без неї маячок тестовий.
// Створює її кнопка «Я вдома» в /beacon.
// Поки що пробний режим: повідомлення бачить лише адмін, мешканці отримують Світлобот, як і раніше.
// home — головний маячок, Світлобот сусіднього будинку тихо підтверджує; away — маячок ігноруємо.

const BH_TRIP_MIN = 3; // коротші зникнення — автоматика у квартирі
const BH_CONFIRM_MIN = 12; // поза графіком чекаємо підтвердження Світлобота, потім питаємо адміна
const MIN = 60000;

// Один крок логіки без побічних ефектів (усі часи — мс).
// st: {on, since — що востаннє повідомлено; local — sig.since зникнення, про яке відомо, що воно лише у квартирі; ask — id запитання}
// inp: {now, mode, sig: {on, since, at}, sv: {on, since} | null, schedOff — на момент зникнення за графіком відключення, ans: {id, yes} | null}
// -> {st, act}: act = {type: "say", on, since, dur, by} | {type: "ask", kind, since, id} | null
export function beaconStep(st, { now, mode, sig, sv, schedOff, ans }) {
  const none = (extra) => ({ st: { ...st, ...extra }, act: null });
  const say = (on, since, by, local = null) => ({
    st: { on, since, local, ask: null },
    act: { type: "say", on, since, dur: Math.max(0, Math.round((since - st.since) / MIN)), by },
  });
  // подія Світлобота, новіша за те, що вже повідомлено
  const svNews = sv && sv.on !== st.on && sv.since > st.since;

  if (mode === "away") return sv ? { st: { on: sv.on, since: sv.since, local: null, ask: null }, act: null } : none({ ask: null });
  if (now - sig.at >= BEACON_SILENT_MIN * MIN) return svNews ? say(sv.on, sv.since, "sv") : none({ ask: null });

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
    if (schedOff) return say(false, sig.since, "beacon");
    // Світлобот підтвердив; якщо в нього зникло значно пізніше — спершу була автоматика, беремо його час
    if (sv && !sv.on) return say(false, sv.since > sig.since + 10 * MIN ? sv.since : sig.since, "beacon");
    if (off < BH_CONFIRM_MIN * MIN) return none();
    if (!sv) return say(false, sig.since, "beacon");
    return ask("off", sig.since, () => say(false, sig.since, "beacon"), () => none({ local: sig.since }));
  }

  // маячок мовчав і не бачив повернення світла — точного часу немає, беремо час останнього сигналу
  if (sig.on) return say(true, sig.since > st.since ? sig.since : sig.at, "beacon");
  if (svNews && now - sv.since >= BH_CONFIRM_MIN * MIN) {
    return ask("on", sv.since, () => say(true, sv.since, "beacon", sig.since), () => none());
  }
  return none(sv && !sv.on ? { ask: null } : {});
}

// Київські дата й хвилина -> мс (хвилинна точність)
export function kyivMs(date, minute) {
  const guess = Date.parse(`${date}T00:00:00Z`) + minute * MIN;
  const k = kyivNow(new Date(guess));
  const local = Date.parse(`${k.date}T00:00:00Z`) + k.minute * MIN;
  return guess - (local - guess);
}

// Чи за графіком відключення в цей момент (±10 хв)
export function schedOffAt(lastDaysJson, ms) {
  return [-10, 0, 10].some((d) => {
    const k = kyivNow(new Date(ms + d * MIN));
    return scheduleAt(lastDaysJson, k.date, k.minute)?.kind === "-";
  });
}

const AT_SOURCE = { svitlobot_Zrazkivska4: "на Зразківській, 4" };

export function beaconAskText(kind, since, src) {
  const at = AT_SOURCE[src?.id] || "на сусідньому будинку";
  const time = kyivTime(since);
  return kind === "off"
    ? `⚡ <b>У вас немає світла з ${time}, а ${at} є</b>\nСвітла немає в усьому будинку?`
    : `⚡ <b>${at[0].toUpperCase()}${at.slice(1)} світло є з ${time}, а у вас ще немає</b>\nУ будинку вже є світло?`;
}

const BEACON_TRIAL = "🧪 Пробний режим: повідомлення маячка бачите лише ви";
const BEACON_MODE = { home: "🏠 Я вдома", away: "🧳 Я поїхав" };

// Адмін: /beacon — стан маячка і перемикач режиму
async function onBeaconCmd(env, chatId) {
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

async function setBeaconMode(env, chatId, mode) {
  const cfg = JSON.parse((await getMeta(env, "beacon_cfg")) || "null");
  if (!cfg) {
    if (mode !== "home") return; // тестовий маячок прив'язує лише «Я вдома»
    await setMeta(env, "beacon_house", null);
  }
  await setMeta(env, "beacon_cfg", JSON.stringify({ target: cfg?.target || LEGACY_SOURCE.targets[0], mode }));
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
  } else if (!quiet && now - sig.at >= BEACON_SILENT_MIN * MIN) {
    const text =
      `⚠️ Маячок (${esc(addrText(target))}) мовчить уже ${fmtLeft(minsBetween(sig.at, now))}. ` +
      `Останній сигнал о ${kyivTime(sig.at)}: ${sig.on ? "світло було" : "світла не було"}. Перевірте телефон і Wi-Fi.`;
    if (await say(text)) quiet = sig.at;
  }

  const step = beaconStep(st, { now, mode, sig, sv, schedOff: schedOffAt(days, sig.since), ans: row.beacon_ans || null });
  const act = step.act;
  let done = true;
  if (act?.type === "say") {
    const k = kyivNow(new Date(act.since));
    const ev = { on: act.on, date: k.date, minute: k.minute, dur: act.dur };
    const from = act.by === "sv" ? src : { kind: "beacon", targets: [target] };
    done = await say(svitloText({ ...ev }, scheduleAt(days, k.date, k.minute), null, true, days, { ...from, targets: [target] }));
  } else if (act?.type === "ask") {
    const btn = (text, a) => [{ text, callback_data: `bh:${a}:${act.id}` }];
    const no = act.kind === "off" ? "Ні, лише в мене" : "Ні, ще немає";
    done = await say(beaconAskText(act.kind, act.since, src), {
      reply_markup: { inline_keyboard: [btn("Так, повідомити всіх", "yes"), btn(no, "no")] },
    });
  }
  if (done) next = step.st; // не дійшло — повторимо на наступному запуску
  const value = JSON.stringify({ ...next, silent: quiet });
  if (value !== JSON.stringify(saved)) await setMeta(env, "beacon_house", value);
}

// ---------------------------------------------------------------- entry

export default {
  async scheduled(event, env, ctx) {
    if (event?.cron === SVITLO_CRON) {
      ctx.waitUntil(
        onSvitlo(env)
          .catch((e) => console.error("svitlo error:", e?.stack || e))
          .then(() => env.ADMIN_CHAT_ID && onBeacon(env))
          .catch((e) => console.error("beacon error:", e?.stack || e))
      );
      return;
    }
    ctx.waitUntil(onSchedule(env).catch((e) => console.error("schedule error:", e?.stack || e)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/telegram") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      const job = update.message
        ? onMessage(env, update.message, url.origin)
        : update.callback_query
          ? onCallback(env, update.callback_query)
          : null;
      if (job) ctx.waitUntil(job.catch((e) => console.error("handler error:", e?.stack || e)));
      return new Response("ok");
    }
    const beacon = url.pathname.match(BEACON_PATH);
    if (beacon && ["GET", "POST"].includes(request.method)) return onBeaconSignal(env, beacon[1], beacon[2] === "on");
    return new Response("ДТЕК Монітор працює", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
