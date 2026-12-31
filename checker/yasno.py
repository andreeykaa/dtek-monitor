"""Запасне джерело графіків, поки сайт ДТЕК не пускає: відкрите API Yasno (усі 60 груп, сьогодні й завтра; без ключа)."""

import json
import urllib.request
from datetime import datetime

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


def read_yasno() -> dict:
    """Yasno недоступне або відповідь незрозуміла — {} (лишаються канал і графік від адміна)."""
    try:
        data = fetch_yasno()
        out = parse_yasno(data)
        if not out:
            log(f"Yasno: графіка немає ({', '.join(sorted({str((x.get('today') or {}).get('status'))[:30] for x in data.values()}))})")
        return out
    except Exception as e:
        log(f"Yasno: не прочитано ({type(e).__name__}{f': {e}' if type(e) is ValueError else ''})")
        return {}
