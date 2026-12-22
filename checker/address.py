"""Адреси: пошук будинку, список вулиць."""

import hashlib
import json
import re

from config import log

LATIN = str.maketrans({"a": "а", "b": "б", "v": "в", "g": "г", "e": "е", "c": "с", "k": "к", "o": "о"})


def norm_house(s):
    return re.sub(r"[\s\-]", "", str(s).lower()).translate(LATIN)


def find_house(houses: dict, house: str):
    if house in houses:
        return house
    n = norm_house(house)
    for k in houses:
        if norm_house(k) == n:
            return k
    return None


def similar_houses(houses: dict, house: str, limit=15):
    m = re.match(r"\d+", norm_house(house))
    keys = [k for k in houses if m and re.match(rf"{m.group(0)}(\D|$)", norm_house(k))]
    if not keys:
        keys = list(houses)
    return keys[:limit]


def sync_streets(db, streets):
    h = hashlib.sha256("\n".join(streets).encode()).hexdigest()
    prev = db.q("SELECT value FROM meta WHERE key = 'streets_hash'")
    if prev and prev[0]["value"] == h:
        return
    payload = json.dumps(streets, ensure_ascii=False)
    # id наявних вулиць не змінюються — кнопки в старих повідомленнях працюють
    db.q("DELETE FROM streets WHERE name NOT IN (SELECT value FROM json_each(?))", payload)
    db.q("INSERT OR IGNORE INTO streets (name) SELECT value FROM json_each(?)", payload)
    db.q("INSERT INTO meta (key, value) VALUES ('streets_hash', ?) "
         "ON CONFLICT(key) DO UPDATE SET value = excluded.value", h)
    log(f"Оновлено список вулиць: {len(streets)}")
