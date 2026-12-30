// Київський час і графік відключень (last_days): півгодинні слоти, підписи часу, «Коли світло?».

const HALF = { yes: "++", no: "--", first: "-+", second: "+-", maybe: "??", mfirst: "?+", msecond: "+?" };
export const halvesOf = (hours) => hours.map((v) => HALF[v] ?? "??").join("");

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

export function shiftDate(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const nextDate = (iso) => shiftDate(iso, 1);

// слот = півгодина від півночі сьогодні (0..95)
export const hhmm = (i) => `${String(Math.floor((i % 48) / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;

const atTime = (i) => (i >= 48 ? `завтра о ${hhmm(i)}` : `о ${hhmm(i)}`); // подія: «о 18:00», «завтра о 00:00»
export const untilTime = (i) => (i === 48 ? "24:00" : `${hhmm(i)}${i > 48 ? " завтра" : ""}`); // кінець: «до 24:00»
const fromTime = (i) => (i >= 48 ? `завтра з ${hhmm(i)}` : `з ${hhmm(i)}`);

export const range = (a, b) =>
  b === 48 ? `${hhmm(a)}–24:00` : `${hhmm(a)}–${hhmm(b)}${b > 48 ? " завтра" : ""}`;

export const fmtLeft = (min) => {
  const h = Math.floor(min / 60), m = min % 60;
  return [h && `${h} год`, m && `${m} хв`].filter(Boolean).join(" ") || "менше хвилини";
};

// Скільки триває чи тривало: понад добу — з днями («1 д 2 год 17 хв»)
export const fmtDur = (min) => {
  const d = Math.floor(min / 1440), rest = min % 1440;
  return d ? `${d} д${rest ? ` ${fmtLeft(rest)}` : ""}` : fmtLeft(rest);
};

const fmtLen = (halves) => (halves === 1 ? "30 хв" : `${String(halves / 2).replace(".", ",")} год`);

const STATE = {
  "+": { icon: "🟢", now: "світло є", next: "світло" },
  "-": { icon: "🔴", now: "світла немає", next: "без світла" },
  "?": { icon: "🟡", now: "можливе відключення", next: "можливе відключення" },
};

// Графік дня (+ завтра, якщо є) як рядок півгодинних слотів
export function daysHalves(lastDaysJson, date) {
  const days = JSON.parse(lastDaysJson || "{}");
  if (!days[date]) return null;
  const tomorrow = days[nextDate(date)];
  return { h: halvesOf(days[date]) + (tomorrow ? halvesOf(tomorrow) : ""), tomorrow: !!tomorrow };
}

// Відповідь на «Коли світло?» за збереженим графіком (last_days)
// refused — сайт ДТЕК не пускає перевірку (meta site_refused): чи є графік на завтра, не знаємо
export function whenLight(lastDaysJson, now = new Date(), refused = false) {
  const { date, minute } = kyivNow(now);
  const g = daysHalves(lastDaysJson, date);
  if (!g) return "Графіка на сьогодні поки немає.";
  const { h, tomorrow } = g;
  const slot = Math.floor(minute / 30);
  const cur = h[slot];
  let j = slot;
  while (j < h.length && h[j] === cur) j++;

  const lines = [`${STATE[cur].icon} <b>Зараз за графіком ${STATE[cur].now}</b>`];
  const noTomorrow = tomorrow ? "" : `\n<i>Графік на завтра ${refused ? "поки недоступний" : "ще не опубліковано"}</i>`;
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

export const hmMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// Що казав графік у момент події: {kind: '-'|'?'|'+', from, to} (слоти від півночі дня події)
export function scheduleAt(lastDaysJson, date, minute) {
  const h = daysHalves(lastDaysJson, date)?.h;
  if (!h) return null;
  let slot = Math.floor(minute / 30);
  if (h[slot] === "+" && h[slot + 1] && h[slot + 1] !== "+" && minute % 30 >= 20) slot++; // за кілька хв до початку
  const kind = h[slot];
  let a = slot, b = slot;
  while (a > 0 && h[a - 1] === kind) a--;
  while (b < h.length && h[b] === kind) b++;
  return { kind, from: a, to: b };
}

export const kyivTime = (iso) => hmMin(kyivNow(new Date(iso)).minute);
export const MIN = 60000;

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
