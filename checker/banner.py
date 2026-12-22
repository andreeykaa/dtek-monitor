"""Банер на сайті ДТЕК («Шановні клієнти! …»): зберігаємо текст, розпізнає його й питає адміна воркер (worker/src/news.js)."""

import json
import re

from config import log


def banner_watch(db, banner, now):
    if not banner:
        return
    text = re.sub(r"\s+", " ", re.sub(r"[\u200b-\u200d\u2060\ufeff]", "", banner)).strip()
    row = db.q("SELECT value FROM meta WHERE key = 'banner'")
    if row and json.loads(row[0]["value"]).get("text") == text:
        return
    log(f"Банер змінився: «{text[:300]}»")
    db.q("INSERT INTO meta (key, value) VALUES ('banner', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
         json.dumps({"text": text, "at": now.isoformat(timespec="seconds")}, ensure_ascii=False))
