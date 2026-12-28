"""Розсилки адміна (/broadcast, /broadcast_house): текст готує воркер, надсилає перевірка."""

import json
from datetime import datetime

from config import KYIV, log
from d1 import ensure_writable
from emergency import broadcast_text
from telegram import main_keyboard, tg_send, send_all


def broadcast_targets(broadcast, users):
    """Кому розсилка: усім активним або лише за адресою (/broadcast_house)."""
    to = broadcast.get("to")
    return [u for u in users if u["state"] == "active"
            and (not to or (u["street"] == to["street"] and u["house"] == to["house"]))]


def broadcast_done(db, broadcast, raw, ids, results):
    """Розсилку надіслано: прибрати її з черги й відзвітувати адміну."""
    # лише саме цю розсилку: поки надсилали, адмін міг поставити в чергу нову
    db.q("DELETE FROM meta WHERE key = 'broadcast' AND value = ?", raw)
    ok_n = sum(results.get(c) == "ok" for c in ids)
    fail_n = len(ids) - ok_n
    tg_send(broadcast["admin"], f"✅ Розсилку надіслано: {ok_n} з {len(ids)}"
            + (f" (не доставлено: {fail_n})" if fail_n else ""))
    log(f"Розсилка адміна: {ok_n}/{len(ids)}")


def broadcast_only(db, users) -> None:
    """Режим паузи: лише повідомлення адміна всім активним, без звернення до сайту ДТЕК."""
    rows = db.q("SELECT value FROM meta WHERE key = 'broadcast'")
    if not rows:
        return
    broadcast = json.loads(rows[0]["value"])
    active = broadcast_targets(broadcast, users)
    ensure_writable(db)
    now = datetime.now(KYIV)
    results = send_all({u["chat_id"]: [(broadcast_text(broadcast, u["last_days"], now, u["warn"]), main_keyboard(u["warn"] == 1))]
                        for u in active})
    for cid, st in results.items():
        if st == "blocked":
            db.q("UPDATE users SET state = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?", cid)
    broadcast_done(db, broadcast, rows[0]["value"], [u["chat_id"] for u in active], results)
