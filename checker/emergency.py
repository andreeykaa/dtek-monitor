"""Аварійний режим: графіки не діють. Вмикає адмін командою бота (worker/src/emergency.js)."""

import json

from schedule import now_status

EMERGENCY_MARK = "🚨 <b>Графіки тимчасово не діють</b>"  # перший рядок закріпленого графіка


SCHEDULE_NOTE = "🚨 <b>Екстрені відключення тривають, графік поки не діє</b>"


def schedule_note(emergency):
    """Позначка в повідомленнях із новим графіком або None. Екстрені чи ні — вирішує воркер (extreme)."""
    if not emergency:
        return None
    return SCHEDULE_NOTE if emergency.get("extreme", True) else EMERGENCY_MARK


def state_from_db(db):
    """-> (аварійний режим {at, extreme} або None, розсилка в черзі, збережений банер) — одним запитом; два останні як є або None."""
    m = {r["key"]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key IN ('emergency', 'broadcast', 'banner')")}
    return json.loads(m.get("emergency") or "null"), m.get("broadcast"), m.get("banner")


def broadcast_text(broadcast, last_days, now, warn) -> str:
    """Текст розсилки: без рядка про попередження (html_no_warn), якщо в людини вони вимкнені; для «графіки знову діють» — зі станом за графіком саме цього користувача."""
    text = broadcast["html"] if warn == 1 else broadcast.get("html_no_warn", broadcast["html"])
    st = now_status(json.loads(last_days or "{}"), now) if broadcast.get("status") else None
    return f"{text}\n\nЗараз за графіком: {st}." if st else text
