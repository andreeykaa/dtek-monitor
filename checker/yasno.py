"""Запасне джерело графіків, поки сайт ДТЕК не пускає: відкрите API Yasno (усі 60 груп, сьогодні й завтра; без ключа)."""

import json
import re
import urllib.parse
import urllib.request
from datetime import datetime

from address import norm_house
from channel import GROUPS, HOUR
from config import KYIV, log
from schedule import today_tomorrow

# 25 — Київ, 902 — ДТЕК Київські електромережі
YASNO_URL = "https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/25/dsos/902/planned-outages"
MARK = {"Definite": "-", "NotPlanned": "+"}


def fetch_yasno() -> dict:
    with urllib.request.urlopen(YASNO_URL, timeout=20) as r:
        return json.load(r)


def slots_to_hours(slots) -> list:
    """[{start, end, type}] у хвилинах від півночі -> 24 значення, як на сайті ДТЕК. Незрозуміле — ValueError."""
    halves = ""
    for s in sorted(slots, key=lambda s: s["start"]):
        if s["type"] not in MARK:
            raise ValueError(f"невідомий тип «{str(s['type'])[:30]}»")
        if s["start"] != len(halves) * 30 or s["end"] <= s["start"] or s["end"] % 30:
            raise ValueError("проміжки не стикуються")
        halves += MARK[s["type"]] * ((s["end"] - s["start"]) // 30)
    if len(halves) != 48:
        raise ValueError("неповна доба")
    return [HOUR[halves[i:i + 2]] for i in range(0, 48, 2)]


def parse_yasno(data) -> dict:
    """{дата: (час оновлення, {група: години})}. День беремо, лише якщо графік є для всіх 60 груп;
    екстрені відключення й очікування графіка — такого дня немає."""
    if {g.split(".")[0] for g in data if g.endswith(".1")} != GROUPS:
        raise ValueError("не всі групи")
    at = max(datetime.fromisoformat(x["updatedOn"]) for x in data.values()).astimezone(KYIV).replace(tzinfo=None, microsecond=0)
    near, days = {d for d, _ in today_tomorrow()}, {}
    for g, x in data.items():
        for part in (x.get("today"), x.get("tomorrow")):
            day = part and part["date"][:10]
            if day not in near:
                continue
            if part["status"] == "NoOutages":
                hours = ["yes"] * 24
            elif part["status"] == "ScheduleApplies":
                hours = slots_to_hours(part["slots"])
            else:
                continue
            days.setdefault(day, {})[f"GPV{g}"] = hours
    return {d: (at, groups) for d, groups in days.items() if len(groups) == len(data)}


def read_yasno():
    """{дата: (час, {група: години})}; відповіло, але графіка немає (чекають, екстрені) — {}; не відповідає — None."""
    try:
        data = fetch_yasno()
        out = parse_yasno(data)
        if not out:
            log(f"Yasno: графіка немає ({', '.join(sorted({str((x.get('today') or {}).get('status'))[:30] for x in data.values()}))})")
        return out
    except Exception as e:
        log(f"Yasno: не прочитано ({type(e).__name__}{f': {e}' if type(e) is ValueError else ''})")
        return None


# ---------- група будинку за адресою

YASNO_ADDR = "https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2/"


def fetch_yasno_addr(path, **query):
    q = urllib.parse.urlencode({"regionId": 25, "dsoId": 902, **query})
    with urllib.request.urlopen(f"{YASNO_ADDR}{path}?{q}", timeout=15) as r:
        return json.load(r)


def same_street(s) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[’ʼ`]", "'", str(s))).strip().lower()


def yasno_house(street, house):
    """-> (номер будинку, [групи]); не знайдено — груп немає; Yasno не відповідає — None. Будинок із двома лініями в Yasno —
    «7 ввод 1» і «7 ввод 2»: тоді груп дві. У журнал — нічого про адресу: він публічний."""
    try:
        streets = [s for s in fetch_yasno_addr("streets", query=street) if same_street(s["value"]) == same_street(street)]
        if len(streets) != 1:
            return house, []
        sid, want = streets[0]["id"], norm_house(house)
        loose = lambda h: re.sub(r"/(?=[^\d/])", "", norm_house(h))  # «17/А» у ДТЕК — це «17А» у Yasno
        for query in dict.fromkeys((want.upper(), re.match(r"\d*", want)[0])):  # Yasno віддає не більше 20 збігів
            found = [(re.sub(r"\s+ввод\s+\d+$", "", x["value"]), x["id"]) for x in fetch_yasno_addr("houses", streetId=sid, query=query)]
            hits = [f for f in found if norm_house(f[0]) == want] or [f for f in found if loose(f[0]) == loose(house)]
            if hits:
                break
        else:
            return house, []
        groups = []
        for _, hid in hits[:4]:
            g = fetch_yasno_addr("group", streetId=sid, houseId=hid)
            groups.append(f"GPV{int(g['group'])}.{int(g['subgroup'])}")
        exact = norm_house(hits[0][0]) == want
        return hits[0][0] if exact else house, list(dict.fromkeys(groups))
    except Exception as e:
        log(f"Yasno: адресу не перевірено ({type(e).__name__})")
        return None


def yasno_houses(street, query="") -> list:
    """Будинки вулиці (до 20), у номері яких є query, — для підказки. Не вийшло — []."""
    try:
        sid = next(s["id"] for s in fetch_yasno_addr("streets", query=street) if same_street(s["value"]) == same_street(street))
        return list(dict.fromkeys(re.sub(r"\s+ввод\s+\d+$", "", x["value"]) for x in fetch_yasno_addr("houses", streetId=sid, query=query)))
    except Exception as e:
        log(f"Yasno: список будинків не прочитано ({type(e).__name__})")
        return []
