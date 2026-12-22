"""Попередження за 30 хв до перемикання світла за графіком."""

from datetime import datetime, timedelta, time as dtime

from config import KYIV
from telegram import BTN_WARN_ON
from schedule import halves_of, dur

OFFER_TEXT = "💡 Можу попереджати за 30 хв до вимкнення й увімкнення світла за графіком."

OFFER_KEYBOARD = {"inline_keyboard": [[{"text": BTN_WARN_ON, "callback_data": "warn:on"}],
                                      [{"text": "Ні, дякую", "callback_data": "warn:no"}]]}
WARN_MIN, WARN_MAX = 5, 31   # надсилаємо, якщо до перемикання від 5 до ~30 хв


def dur_label(n_halves):
    return "30 хв" if n_halves == 1 else dur(n_halves)


def upcoming_switches(days, now):
    """Перемикання «світло ↔ немає» в найближчі WARN_MIN..WARN_MAX хв.
    -> [(час, новий_стан '+'/'-', індекс_кінця_періоду, всього_слотів, хвилин_до)]"""
    today = now.date()
    d0, d1 = today.isoformat(), (today + timedelta(days=1)).isoformat()
    if d0 not in days:
        return []
    h = halves_of(days[d0]) + (halves_of(days[d1]) if d1 in days else "")
    t0 = datetime.combine(today, dtime(0), tzinfo=KYIV)
    out = []
    for k in range(1, len(h)):
        a, b = h[k - 1], h[k]
        if a == b or a not in "+-" or b not in "+-":
            continue  # без зміни або «можливе» відключення
        t = t0 + timedelta(minutes=30 * k)
        mins = (t - now).total_seconds() / 60
        if not (WARN_MIN < mins <= WARN_MAX):
            continue
        j = k
        while j < len(h) and h[j] == b:
            j += 1
        out.append((t, b, j, len(h), mins))
    return out


def warn_html(t, state, end_idx, total, k, mins, changed):
    t0 = datetime.combine(t.date() if k < 48 else t.date() - timedelta(days=1), dtime(0), tzinfo=KYIV)
    today = t0.date()
    label = f"{t:%H:%M}" + (" (завтра)" if t.date() > today else "")
    title = (f"🔴 <b>{label} — вимкнення світла за графіком</b>" if state == "-"
             else f"🟢 <b>{label} — увімкнення світла за графіком</b>")
    left = max(5, 5 * round(mins / 5))
    parts = [f"Залишилось {left} хв"]
    if changed and left < 30:
        parts.append("графік щойно змінився")
    what = "світла не буде" if state == "-" else "світло буде"
    if end_idx >= total:  # до кінця відомого графіка
        horizon_day = today + timedelta(days=total // 48 - 1)
        parts.append(f"{what} до кінця " + ("завтрашньої доби" if horizon_day > t.date() else "доби"))
    else:
        end = t0 + timedelta(minutes=30 * end_idx)
        if end == datetime.combine(t.date() + timedelta(days=1), dtime(0), tzinfo=KYIV):
            end_label = "24:00"
        else:
            end_label = f"{end:%H:%M}" + (" завтра" if end.date() > t.date() else "")
        parts.append(f"{what} до {end_label} ({dur_label(end_idx - k)})")
    return f"{title}\n" + " · ".join(parts)


def warnings_for(days, now, last, fact_on, changed):
    """last — час останнього перемикання, про яке вже попередили; fact_on — чи є світло за Світлоботом (None — невідомо).
    -> (тексти, новий last, скільки пропущено за Світлоботом)"""
    msgs, skipped = [], 0
    for t, state, end_idx, total, mins in upcoming_switches(days, now):
        key = t.strftime("%Y-%m-%dT%H:%M")
        if key <= last:
            continue  # уже попереджали
        last = key
        if fact_on is not None and fact_on == (state == "+"):
            skipped += 1  # за Світлоботом це вже сталося — попередження зайве
            continue
        k = round((t - datetime.combine(now.date(), dtime(0), tzinfo=KYIV)).total_seconds() / 1800)
        msgs.append(warn_html(t, state, end_idx, total, k, mins, changed))
    return msgs, last, skipped
