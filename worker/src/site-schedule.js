// Адмін: графік, скопійований закладкою зі сторінки ДТЕК (tools/schedule-bookmarklet.js), поки сайт не пускає бота.
// Після підтвердження — meta manual_fact = {update, days: {дата: {група: [24 значення]}}}; розсилає перевірка (checker/check.py).

import { send } from "./telegram.js";
import { setMeta, getMeta } from "./db.js";
import { triggerCheck } from "./github.js";
import { halvesOf, kyivNow, kyivMs, nextDate, MIN } from "./schedule.js";

const VALUES = ["yes", "no", "first", "second", "maybe", "mfirst", "msecond"];
const BY_HALVES = Object.fromEntries(VALUES.map((v) => [halvesOf([v]), v]));
const GROUPS = Array.from({ length: 60 }, (_, i) => `GPV${i + 1}.1`);
const BAD = "Не вдалося прочитати графік. Скопіюйте його закладкою ще раз.";

export const isSiteSchedule = (text) => /^Графік ДТЕК\s*\n/.test(text);

// «31.12.2026 07:56» -> мс; незрозуміле — NaN
function updateMs(s) {
  const m = String(s).match(/^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/);
  return m ? kyivMs(`${m[3]}-${m[2]}-${m[1]}`, m[4] * 60 + Number(m[5])) : NaN;
}

// «2-9,?11:30-19:30» -> 24 значення, як на сайті ДТЕК; незрозуміле — null
function hoursOf(text) {
  const h = Array(48).fill("+");
  if (text !== "немає") {
    for (const part of text.split(",")) {
      const m = part.match(/^(\?)?(\d{1,2})(:30)?-(\d{1,2})(:30)?$/);
      if (!m) return null;
      const a = m[2] * 2 + (m[3] ? 1 : 0);
      const b = m[4] * 2 + (m[5] ? 1 : 0);
      if (a >= b || b > 48) return null;
      h.fill(m[1] ? "?" : "-", a, b);
    }
  }
  const out = Array.from({ length: 24 }, (_, i) => BY_HALVES[h[2 * i] + h[2 * i + 1]]);
  return out.every(Boolean) ? out : null;
}

// Текст закладки -> {update, days}; неповний чи пошкоджений — null
export function parseSiteSchedule(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const update = lines[1]?.match(/^Оновлено: (.+)$/)?.[1];
  if (!update || !Number.isFinite(updateMs(update))) return null;
  const days = {};
  let day = null;
  for (const line of lines.slice(2)) {
    const d = line.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (d) {
      day = days[`${d[3]}-${d[2]}-${d[1]}`] = {};
      continue;
    }
    const m = line.match(/^([\d.,]+): (.+)$/);
    const hours = m && hoursOf(m[2]);
    if (!day || !hours) return null;
    for (const g of m[1].split(",")) {
      if (!/^\d{1,2}(\.\d)?$/.test(g)) return null;
      day[`GPV${g.includes(".") ? g : `${g}.1`}`] = hours;
    }
  }
  const all = Object.values(days);
  return all.length && all.every((x) => GROUPS.every((g) => x[g])) ? { update, days } : null;
}

const short = (update) => `${update.slice(0, 5)} о ${update.slice(11)}`;
const groupsWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? "групи" : "груп");

// Що зміниться для людей. Правила ті самі, що в backup_schedules (checker/check.py): старіший графік лише додає дні,
// яких у людей немає. -> {seen: час графіка, який люди вже мають, lines: рядки про дні}
async function compare(env, s) {
  const { results } = await env.DB.prepare("SELECT DISTINCT grp, last_days FROM users WHERE state = 'active' AND grp != ''").all();
  const marks = await env.DB.prepare(
    "SELECT DISTINCT substr(last_text, instr(last_text, 'Оновлено'), 40) AS t FROM users WHERE state = 'active' AND last_text LIKE '%Оновлено%'"
  ).all();
  const seen = marks.results
    .map((r) => r.t.match(/\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}/)?.[0])
    .filter(Boolean)
    .sort((a, b) => updateMs(b) - updateMs(a))[0];
  const older = !!seen && updateMs(s.update) < updateMs(seen);
  const known = results.map((r) => [r.grp, JSON.parse(r.last_days || "{}")]);
  const today = kyivNow().date;
  const lines = [];
  let differs = false; // чи відрізняється хоч щось від графіка, який уже є в людей
  for (const d of [today, nextDate(today)]) {
    if (!s.days[d]) continue;
    const label = `${d.slice(8)}.${d.slice(5, 7)}`;
    if (!known.some(([, days]) => days[d])) {
      lines.push(`• ${label} – новий графік`);
      continue;
    }
    differs ||= known.some(([g, days]) => days[d] && s.days[d][g] && halvesOf(days[d]) !== halvesOf(s.days[d][g]));
    const changed = new Set(
      known
        .filter(([g, days]) => s.days[d][g] && (days[d] ? !older && halvesOf(days[d]) !== halvesOf(s.days[d][g]) : true))
        .map(([g]) => g)
    ).size;
    if (changed) lines.push(`• ${label} – зміни для ${changed} ${groupsWord(changed)}`);
  }
  return { seen, older: (older && differs) || !(s.days[today] || s.days[nextDate(today)]), lines };
}

export async function onSiteSchedule(env, chatId, text) {
  const s = parseSiteSchedule(text);
  // час із майбутнього заблокував би всі наступні графіки як «старіші»
  if (!s || updateMs(s.update) > Date.now() + 15 * MIN) return send(env, chatId, BAD);
  const { seen, older, lines } = await compare(env, s);
  if (!lines.length) {
    await setMeta(env, "manual_draft", null);
    if (!older) return send(env, chatId, "Цей графік у людей уже є.");
    return send(
      env,
      chatId,
      `⚠️ Цей графік старіший за той, що вже є в людей${seen ? ` (${short(seen)})` : ""}. Оновіть сторінку ДТЕК і скопіюйте ще раз.`
    );
  }
  await setMeta(env, "manual_draft", JSON.stringify(s));
  return send(env, chatId, `📋 Графік ДТЕК, оновлено ${short(s.update)}\n${lines.join("\n")}\n\nНадіслати людям?`, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📤 Надіслати", callback_data: `sf:send:${s.update}` },
          { text: "Скасувати", callback_data: "sf:no" },
        ],
      ],
    },
  });
}

export async function onSiteScheduleCallback(env, chatId, data) {
  const raw = await getMeta(env, "manual_draft");
  await setMeta(env, "manual_draft", null);
  if (data === "sf:no") return send(env, chatId, "Скасовано, людям нічого не надіслано.");
  // кнопка під старішим повідомленням не має надіслати інший графік
  if (!raw || JSON.parse(raw).update !== data.slice(8)) return send(env, chatId, BAD);
  await setMeta(env, "manual_fact", raw);
  const fast = await triggerCheck(env, "schedule");
  return send(
    env,
    chatId,
    `✅ Графік прийнято. Люди отримають його ${fast ? "за хвилину-дві" : "під час наступної перевірки (до 10 хв)"}.`
  );
}
