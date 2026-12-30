// Світлобот: розбір сторінки каналу й тексти повідомлень (без бази й мережі).

import { addrText } from "./ui.js";
import { esc } from "./telegram.js";
import {
  halvesOf,
  kyivNow,
  shiftDate,
  nextDate,
  hhmm,
  untilTime,
  range,
  fmtLeft,
  fmtDur,
  kyivMs,
  MIN,
  daysHalves,
  hmMin,
} from "./schedule.js";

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
      date = shiftDate(date, -1);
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

// «за даними Світлобота …» — залежить від того, де стоїть Світлобот
const svitloSrc = (src) =>
  src.kind === "same" ? "за даними Світлобота у вашому будинку" : `за даними Світлобота на сусідньому будинку (${src.label})`;

const spanFrom = (a, b) => (a >= 48 ? `завтра ${range(a - 48, b - 48)}` : range(a, b));

// Наступне відключення після моменту (дата, хвилина): рядок для повідомлення «з'явилося»
const SVITLO_EARLY_MIN = 10; // світло дали не раніше, ніж за стільки хвилин до кінця відключення, — це «за графіком»

function nextOutageLine(lastDaysJson, date, minute) {
  const g = daysHalves(lastDaysJson, date);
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

export function svitloText(ev, sched, src, lastDaysJson = null, trial = false, emergency = false) {
  const head = trial
    ? `🧪 <i>Пробний режим (${esc(src.targets.map(addrText).join("; "))}) — так побачать мешканці:</i>\n\n`
    : "";
  const from = src.kind === "beacon" ? "у вашому будинку" : `— ${esc(svitloSrc(src))}`;
  if (!ev.on) {
    let line = "";
    if (sched?.kind === "-") line = `📅 За графіком світла не буде до ${untilTime(sched.to)} (відключення ${range(sched.from, sched.to)})`;
    else if (sched?.kind === "?") line = `📅 За графіком можливе відключення ${range(sched.from, sched.to)}`;
    else if (sched?.kind === "+") line = `📅 За графіком світло мало бути до ${untilTime(sched.to)} — це відключення поза графіком`;
    return head + `🔴 <b>Світло зникло о ${hmMin(ev.minute)} ${from}</b>` + (ev.dur != null ? `\n⏱ Світло було ${fmtDur(ev.dur)}` : "") + (line ? `\n${line}` : "");
  }
  const lines = [`🟢 <b>Світло з'явилося о ${hmMin(ev.minute)} ${from}</b>`];
  if (ev.dur != null) lines.push(`⏱ Світла не було ${fmtDur(ev.dur)}`);
  const next = lastDaysJson ? nextOutageLine(lastDaysJson, ev.date, ev.minute) : "";
  if (next) lines.push(next);
  if (emergency) lines.push(EMERGENCY_BACK_LINE);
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

const EMERGENCY_BACK_LINE = "🚨 Графіки поки не діють, світло можуть знову вимкнути"; // у «Світло з'явилося»
const EMERGENCY_FACT_LINE = "🚨 Графіки зараз не діють"; // замість рядка «за графіком»

export function factText(fact, lastDaysJson, now = new Date(), emergency = false) {
  const k = kyivNow(now);
  const when = fact.date === k.date ? hmMin(fact.minute) : `${fact.date.slice(8, 10)}.${fact.date.slice(5, 7)}, ${hmMin(fact.minute)}`;
  const lasts = fmtDur(Math.max(0, Math.floor((now - kyivMs(fact.date, fact.minute)) / MIN)));
  const title = fact.on
    ? `🟢 <b>Світло є з ${when} — ${esc(svitloSrc(fact.src))}</b>`
    : `🔴 <b>Світла немає з ${when} — ${esc(svitloSrc(fact.src))}</b>`;
  const head = `${title}\n⏱ Уже ${lasts}`;
  if (emergency) return `${head}\n${EMERGENCY_FACT_LINE}`; // що обіцяє графік — зараз неважливо
  const g = daysHalves(lastDaysJson, k.date);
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
      const yesterday = days[shiftDate(k.date, -1)];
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
