"""Запасне джерело графіків, поки сайт ДТЕК не пускає: публічний канал t.me/esvitlo_kyiv_ua (графік усіх 60 груп текстом)."""

import html
import re
import urllib.parse
import urllib.request
from datetime import datetime, timedelta

from config import ADMIN_ID, KYIV, log
from schedule import HALF, today_tomorrow
from telegram import tg_send

CHANNEL = "esvitlo_kyiv_ua"
PAGE = f"https://t.me/s/{CHANNEL}"
GROUPS = {str(n) for n in range(1, 61)}
HOUR = {v: k for k, v in HALF.items()}
NO_OUTAGES = re.compile(r"(відключень|відключення)\s+(немає|не\s+(буде|передбачено|плануєт\w+|застосов\w+))|без відключень", re.I)


def fetch(url) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode("utf-8", "replace")


def posts_of(page) -> dict:
    """Сторінка t.me/s/… -> {номер допису: (час, текст)}"""
    out = {}
    for part in re.split(r'(?=data-post=")', page)[1:]:
        n = re.match(r'data-post="[^"/]+/(\d+)"', part)
        when = re.search(r'<time[^>]*datetime="([^"]+)"', part)
        text = re.search(r'js-message_text[^>]*>(.*?)</div>', part, re.S)
        if n and when and text:
            plain = html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"<br\s*/?>", "\n", text[1])))
            out[int(n[1])] = (datetime.fromisoformat(when[1]).astimezone(KYIV), plain)
    return out


def hours_of(text) -> list:
    """«02:00-09:00, 23:00-24:00» -> 24 значення, як на сайті ДТЕК. Незрозуміле — ValueError."""
    halves = ["+"] * 48
    if not NO_OUTAGES.search(text):
        for part in text.strip(" .;").split(","):
            m = re.fullmatch(r"\s*(\d{1,2}):([03]0)\s*[-–—]\s*(\d{1,2}):([03]0)\s*", part)
            if not m:
                raise ValueError(f"незрозумілий час «{part.strip()[:40]}»")
            a, b = (int(m[i]) * 2 + (m[i + 1] == "30") for i in (1, 3))
            b = b or 48  # «22:00-00:00» — до кінця доби
            if not 0 <= a < b <= 48:
                raise ValueError(f"неправильний проміжок «{part.strip()}»")
            halves[a:b] = "-" * (b - a)
    return [HOUR["".join(halves[i:i + 2])] for i in range(0, 48, 2)]


def parse_post(when, text):
    """-> (дата, {група: години}); None — допис не про графік; ValueError — графік, але формат незрозумілий."""
    rows = re.findall(r"^\s*Група\s+(\d+)\s*:(.*)$", text, re.M)
    if len(rows) < 5 or not re.search(r"графік", text, re.I):
        return None
    m = re.search(r"(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)", text)
    if not m:
        raise ValueError("немає дати")
    day = datetime(int(m[3]), int(m[2]), int(m[1])).date()
    if not timedelta(0) <= day - when.date() <= timedelta(days=2):
        raise ValueError(f"дивна дата {m[0]}")
    if len(rows) != len(GROUPS) or {g for g, _ in rows} != GROUPS:
        raise ValueError(f"груп {len({g for g, _ in rows})} замість {len(GROUPS)}")
    return day.isoformat(), {f"GPV{g}.1": hours_of(t) for g, t in rows}


def read_channel(db, now) -> dict:
    """{дата: [(час поста, {група: години}), …]} — усі графіки на сьогодні й завтра за порядком. Канал недоступний — {}."""
    posts = {}
    for url in (PAGE, f"{PAGE}?q={urllib.parse.quote('Група 60')}"):  # пошук — бо графік міг зсунутися з першої сторінки
        try:
            posts.update(posts_of(fetch(url)))
        except Exception as e:
            log(f"Канал із графіками: не прочитано ({type(e).__name__})")
    out, bad = {}, None
    near = {d for d, _ in today_tomorrow()}
    for n, (when, text) in sorted(posts.items()):
        try:
            res = parse_post(when, text)
        except ValueError as e:
            if now - when < timedelta(days=1):
                bad = (n, e)
            continue
        if res and res[0] in near:
            out.setdefault(res[0], []).append((when.replace(tzinfo=None), res[1]))
    if bad:
        log(f"Канал із графіками: допис №{bad[0]} не розібрано — {bad[1]}")
        try:
            tell_admin(db, *bad)
        except Exception as e:
            log(f"Канал із графіками: адміна не повідомлено ({type(e).__name__})")
    return out


def tell_admin(db, n, why):
    """Один раз на допис (meta channel_bad): графік із нього людям не надходить."""
    seen = db.q("SELECT value FROM meta WHERE key = 'channel_bad'")
    if not ADMIN_ID or (seen and int(seen[0]["value"]) >= n):
        return
    db.q("INSERT INTO meta (key, value) VALUES ('channel_bad', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", str(n))
    tg_send(ADMIN_ID, f'⚠️ Не вдалося розібрати <a href="https://t.me/{CHANNEL}/{n}">графік із каналу єСвітло</a>: {html.escape(str(why))}.\n\n'
                      "Людям його не надіслано. Перевірте допис.")
