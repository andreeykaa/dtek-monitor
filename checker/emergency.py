"""Аварійний режим: графіки не діють. Вмикає адмін командою бота (worker/src/emergency.js)."""

import json

from config import ADMIN_ID, log
from schedule import now_status
from telegram import tg_send

EMERGENCY_MARK = "🚨 <b>Графіки тимчасово не діють</b>"  # перший рядок закріпленого графіка


SCHEDULE_NOTE = "🚨 <b>Екстрені відключення тривають, графік поки не діє</b>"


def schedule_note(emergency):
    """Позначка в повідомленнях із новим графіком або None. Екстрені чи ні — вирішує воркер (extreme)."""
    if not emergency:
        return None
    return SCHEDULE_NOTE if emergency.get("extreme", True) else EMERGENCY_MARK


# Лише адміну: під час аварійного режиму ДТЕК прибирає графік із сайту, а його повернення — підказка, що екстрені скінчилися
SITE_BACK_TEXT = ("ℹ️ <b>На сайті ДТЕК знову є графік</b>\n\nМожливо, екстрені відключення скінчилися. Перевірте новини ДТЕК. "
                  "Якщо графіки знову діють, вимкніть аварійний режим: /emergency_off")


def site_back_watch(db, gone, has_schedule, was_gone, emergency):
    """meta site_gone — блоку графіка на сайті немає. Повернувся разом із графіком — один раз пишемо адміну."""
    if gone and not was_gone:
        db.q("INSERT INTO meta (key, value) VALUES ('site_gone', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
    elif was_gone and has_schedule:
        db.q("DELETE FROM meta WHERE key = 'site_gone'")  # спершу запис, щоб не повторювати щоперевірки
        log("Блок графіка на сайті ДТЕК повернувся")
        if emergency and ADMIN_ID:
            tg_send(ADMIN_ID, SITE_BACK_TEXT)


def state_from_db(db):
    """-> (аварійний режим {at, extreme} або None, розсилка в черзі, збережений банер, чи зникав блок графіка) —
    одним запитом; розсилка й банер як є або None."""
    m = {r["key"]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key IN ('emergency', 'broadcast', 'banner', 'site_gone')")}
    return json.loads(m.get("emergency") or "null"), m.get("broadcast"), m.get("banner"), "site_gone" in m


def broadcast_text(broadcast, last_days, now, warn) -> str:
    """Текст розсилки: без рядка про попередження (html_no_warn), якщо в людини вони вимкнені; для «графіки знову діють» — зі станом за графіком саме цього користувача."""
    text = broadcast["html"] if warn == 1 else broadcast.get("html_no_warn", broadcast["html"])
    st = now_status(json.loads(last_days or "{}"), now) if broadcast.get("status") else None
    return f"{text}\n\nЗараз за графіком: {st}." if st else text
