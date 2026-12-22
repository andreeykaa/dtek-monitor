"""Банер на сайті ДТЕК («Шановні клієнти! …»): зберігаємо текст, розпізнає його й питає адміна воркер (worker/src/news.js)."""

import json
import re

from config import log


def banner_watch(db, banner, saved, now):
    """saved — meta banner, як є в базі, або None."""
    # банера немає — теж стан: той самий текст, що з'явиться згодом, буде новиною
    text = re.sub(r"\s+", " ", re.sub(r"[\u200b-\u200d\u2060\ufeff]", "", banner or "")).strip()
    if text == (json.loads(saved)["text"] if saved else ""):
        return
    log(f"Банер змінився: «{text[:300]}»" if text else "Банера на сайті немає")
    db.q("INSERT INTO meta (key, value) VALUES ('banner', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
         json.dumps({"text": text, "at": now.isoformat(timespec="seconds")}, ensure_ascii=False))
