"""Аварійний режим: графіки не діють. Вмикає адмін командою бота (worker/src/emergency.js)."""

import json

from schedule import now_status

EMERGENCY_MARK = "🚨 <b>Графіки тимчасово не діють</b>"  # перший рядок закріпленого графіка


def state_from_db(db):
    """-> (чи ввімкнено режим, розсилка в черзі, збережений банер) — одним запитом; два останні як є або None."""
    m = {r["key"]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key IN ('emergency', 'broadcast', 'banner')")}
    return "emergency" in m, m.get("broadcast"), m.get("banner")


def broadcast_text(broadcast, last_days, now) -> str:
    """Текст розсилки; для «графіки знову діють» — зі станом за графіком саме цього користувача."""
    text = broadcast["html"]
    st = now_status(json.loads(last_days or "{}"), now) if broadcast.get("status") else None
    return f"{text}\n\nЗараз за графіком: {st}." if st else text
