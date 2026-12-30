"""Графік відключень: розбір даних ДТЕК, порівняння і тексти."""

import html
import re
from datetime import datetime, timedelta

from config import URL, KYIV

# Значення комірки години -> дві півгодини: "+" світло є, "-" немає, "?" можливо немає
HALF = {
    "yes": "++", "no": "--", "first": "-+", "second": "+-",
    "maybe": "??", "mfirst": "?+", "msecond": "+?",
}
PERIOD = {"+": ("🟢", "світло"), "-": ("🔴", "без світла"), "?": ("🟡", "можливо без світла")}
WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "нд"]
WEEKDAYS_FULL = ["понеділок", "вівторок", "середа", "четвер", "п'ятниця", "субота", "неділя"]


class PostTime(str):
    """Час поста в каналі, а не оновлення на сайті ДТЕК: під графіком пишемо «Оновлено», без «ДТЕК»."""


def day_key(ts) -> str:
    return datetime.fromtimestamp(int(ts), KYIV).date().isoformat()


def days_for(fact, group) -> dict:
    """-> {"YYYY-MM-DD": [24 значення]} для групи"""
    out = {}
    for ts, day in (fact.get("data") or {}).items():
        hours = (day or {}).get(group)
        if hours:
            out[day_key(ts)] = [hours.get(str(h)) for h in range(1, 25)]
    return out


def halves_of(hours) -> str:
    return "".join(HALF.get(v, "??") for v in hours)


def runs(halves, chars):
    res, i = [], 0
    while i < 48:
        ch, j = halves[i], i
        while j < 48 and halves[j] == ch:
            j += 1
        if ch in chars:
            res.append((i, j, ch))
        i = j
    return res


def hm(k):
    return f"{k // 2:02d}:{'30' if k % 2 else '00'}"


def dur(n):
    return f"{n / 2:g}".replace(".", ",") + " год"


def describe(hours):
    parts = [f"{hm(a)}–{hm(b)}" + (" (можливо)" if c == "?" else "")
             for a, b, c in runs(halves_of(hours), "-?")]
    return ", ".join(parts) if parts else "відключень немає"


CHANGES_MAX = 4  # більше змін — «Графік змінено повністю»


def _blocks(h):
    """Суцільні проміжки без світла (точні й можливі разом): [(a, b)]."""
    res, i = [], 0
    while i < 48:
        if h[i] in "-?":
            j = i
            while j < 48 and h[j] in "-?":
                j += 1
            res.append((i, j))
            i = j
        else:
            i += 1
    return res


def change_lines(old_hours, new_hours):
    """Що змінилось у графіку дня: (рядки, повністю) — повністю=True, якщо змін забагато чи вони заплутані."""
    o, n = halves_of(old_hours), halves_of(new_hours)
    if o == n:
        return [], False
    ob, nb = _blocks(o), _blocks(n)
    if len(ob) > 1 and not nb:  # одне скасоване відключення краще назвати з часом
        return ["➖ Скасовано всі відключення"], False
    span = lambda a, b: f"{hm(a)}–{hm(b)}"
    kind = lambda h, a, b: "?" if set(h[a:b]) == {"?"} else ("-" if set(h[a:b]) == {"-"} else "x")
    # групи проміжків, що перетинаються (старі ↔ нові)
    items = [("o", a, b) for a, b in ob] + [("n", a, b) for a, b in nb]
    groups = []
    for it in sorted(items, key=lambda x: x[1]):
        for g in groups:
            if any(it[1] < y[2] and y[1] < it[2] for y in g):
                g.append(it)
                break
        else:
            groups.append([it])
    # злиття груп, що перетнулись транзитивно
    merged = True
    while merged:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                if any(x[1] < y[2] and y[1] < x[2] for x in groups[i] for y in groups[j]):
                    groups[i] += groups.pop(j)
                    merged = True
                    break
            if merged:
                break
    lines = []
    for g in sorted(groups, key=lambda g: min(x[1] for x in g)):
        olds = sorted((a, b) for t, a, b in g if t == "o")
        news = sorted((a, b) for t, a, b in g if t == "n")
        if not olds:
            (a, b), = news
            lines.append(f"➕ Додано {'можливе ' if kind(n, a, b) == '?' else ''}відключення {span(a, b)}")
        elif not news:
            (a, b), = olds
            lines.append(f"➖ Скасовано {'можливе ' if kind(o, a, b) == '?' else ''}відключення {span(a, b)}")
        elif len(olds) == 1 and len(news) == 1:
            (oa, ob_), (na, nb_) = olds[0], news[0]
            ko, kn = kind(o, oa, ob_), kind(n, na, nb_)
            if (oa, ob_) == (na, nb_):
                if o[oa:ob_] == n[na:nb_]:
                    continue  # цей проміжок не змінився
                if ko == "?" and kn == "-":
                    lines.append(f"🔴 Можливе відключення {span(oa, ob_)} тепер точне")
                elif ko == "-" and kn == "?":
                    lines.append(f"🟡 Відключення {span(oa, ob_)} тепер лише можливе")
                else:
                    return [], True
                continue
            if ko != kn or "x" in (ko, kn):
                return [], True
            if oa == na:
                lines.append(f"⏩ Відключення {span(oa, ob_)} подовжено до {hm(nb_)}" if nb_ > ob_
                             else f"⏪ Відключення {span(oa, ob_)} скорочено до {hm(nb_)}")
            elif ob_ == nb_:
                lines.append(f"⏩ Відключення {span(oa, ob_)} почнеться раніше — о {hm(na)}" if na < oa
                             else f"⏪ Відключення {span(oa, ob_)} почнеться пізніше — о {hm(na)}")
            else:
                lines.append(f"↔️ Відключення {span(oa, ob_)} перенесено на {span(na, nb_)}")
        elif len(news) == 1 and news[0] == (olds[0][0], olds[-1][1]):
            lines.append(f"⏩ Відключення {' і '.join(span(a, b) for a, b in olds)} об'єднано в {span(*news[0])}")
        elif len(olds) == 1 and (news[0][0], news[-1][1]) == olds[0]:
            lines.append(f"⏪ Відключення {span(*olds[0])} розділено: {' і '.join(span(a, b) for a, b in news)}")
        else:
            return [], True
    if not lines or len(lines) > CHANGES_MAX:
        return [], True
    return lines, False


def group_name(g):
    m = re.match(r"^GPV(\d+)\.\d+$", g or "")
    return m.group(1) if m else (g or "").replace("GPV", "")


def day_html(d_iso, label, hours, tag="", old=None):
    dt = datetime.fromisoformat(d_iso)
    lines = [f"📅 <b>{label.capitalize()}, {WEEKDAYS[dt.weekday()]} {dt:%d.%m}</b>" + (f"  {tag}" if tag else "")]
    full = False
    if old and old != hours:
        changes, full = change_lines(old, hours)
        if full:
            changes = ["🔄 Графік змінено повністю"]
        lines += changes + [""]
    h = halves_of(hours)
    if "-" not in h and "?" not in h:
        lines.append("✅ Відключень немає")
    else:
        for a, b, c in runs(h, "+-?"):
            icon, what = PERIOD[c]
            lines.append(f"{icon} <b>{hm(a)}–{hm(b)}</b> · {what} {dur(b - a)}")
        maybe = f" · можливо {dur(h.count('?'))}" if "?" in h else ""
        lines.append(f"<i>Разом: світло {dur(h.count('+'))} · без світла {dur(h.count('-'))}{maybe}</i>")
    if full:
        was = describe(old)
        lines.append("<i>Раніше відключень не було</i>" if was == "відключень немає"
                     else f"<i>Раніше без світла: {was}</i>")
    return "\n".join(lines)


def header_html(title, street, house, group):
    grp = f" · група {html.escape(group_name(group))}" if group else ""
    return f"⚡ <b>{html.escape(title, quote=False)}</b>\n📍 {html.escape(f'{street}, {house}')}{grp}"


def footer_html(update):
    upd = html.escape(update) if update else "—"
    label = "Оновлено" if isinstance(update, PostTime) else "Оновлено ДТЕК"
    return f'<i>{label}: {upd}</i> · <a href="{URL}">сайт</a>'


def today_tomorrow():
    t = datetime.now(KYIV).date()
    return ((t.isoformat(), "сьогодні"), ((t + timedelta(days=1)).isoformat(), "завтра"))


def no_tomorrow(refused=False) -> str:
    """Рядок замість графіка на завтра. Сайт не пускає — чи опубліковано, не знаємо."""
    return f"<i>Графік на завтра {'поки недоступний' if refused else 'ще не опубліковано'}</i>"


def status_text(u, days, update, note=None, refused=False):
    """note — позначка аварійного режиму під адресою; refused — сайт не пускає, тож чи є на ньому графік, невідомо."""
    blocks = []
    for d, label in today_tomorrow():
        if d in days:
            blocks.append(day_html(d, label, days[d]))
        elif label == "завтра":
            blocks.append(no_tomorrow(refused))
    if not any(d in days for d, _ in today_tomorrow()):
        blocks, note = ["Не вдається отримати графік із сайту ДТЕК. Надішлю, щойно він з'явиться." if refused
                        else "Графіків поки немає."], None
    return "\n\n".join([header_html("Графік відключень", u["street"], u["house"], u["grp"])]
                       + ([note] if note else []) + blocks + [footer_html(update)])


def now_status(days, now):
    """Стан за графіком зараз: «🟢 світло є до 17:30» / «🔴 світла немає до 21:00» або None."""
    today = now.date()
    d0, d1 = today.isoformat(), (today + timedelta(days=1)).isoformat()
    if d0 not in days:
        return None
    h = halves_of(days[d0]) + (halves_of(days[d1]) if d1 in days else "")
    k = now.hour * 2 + (now.minute >= 30)
    ch = h[k]
    what = {"+": "🟢 світло є", "-": "🔴 світла немає", "?": "🟡 можливе відключення"}.get(ch)
    if not what:
        return None
    j = k
    while j < len(h) and h[j] == ch:
        j += 1
    if j >= len(h):
        return f"{what} до кінця " + ("завтрашньої доби" if len(h) > 48 else "доби")
    if j == 48:
        return f"{what} до 24:00"
    return f"{what} до {hm(j % 48)}" + (" завтра" if j > 48 else "")
