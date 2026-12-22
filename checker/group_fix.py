"""Ручна група будинку (/group_fix)."""

import html
import json

from config import ADMIN_ID, log
from telegram import tg_send
from schedule import group_name


def group_fixes(db) -> dict:
    """meta group_fix: {"вулиця|будинок": "GPV33.1" або None (закріплення щойно знято)}"""
    rows = db.q("SELECT value FROM meta WHERE key = 'group_fix'")
    try:
        return json.loads(rows[0]["value"]) if rows else {}
    except Exception:
        return {}


def group_fix_after(db, fixes, fix_site, houses_by_street):
    if not fixes:
        return
    active = {k: g for k, g in fixes.items() if g}
    log(f"Ручна група: будинків {len(active)}")
    # знятим закріпленням (None) група вже повернулась із сайту — прибираємо їх, якщо вулицю прочитано
    left = {k: g for k, g in fixes.items() if g or k.split("|", 1)[0] not in houses_by_street}
    if left != fixes:
        db.q("UPDATE meta SET value = ? WHERE key = 'group_fix'", json.dumps(left, ensure_ascii=False))
    notes = {r["key"][15:]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'group_fix_note:%'")}
    for k, g in active.items():
        if fix_site.get(k) == g and notes.get(k) != g and ADMIN_ID:
            addr = k.replace("|", ", ")
            if tg_send(ADMIN_ID, f"ℹ️ Сайт ДТЕК знову вказує групу <b>{html.escape(group_name(g))}</b> для "
                                 f"<b>{html.escape(addr)}</b> — ручне закріплення можна зняти: /group_fix") == "ok":
                db.q("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                     f"group_fix_note:{k}", g)
                log("Ручна група: сайт збігся із закріпленою — повідомлено адміна")
    for k in notes:
        if not active.get(k) or (k in fix_site and fix_site[k] != active[k]):
            db.q("DELETE FROM meta WHERE key = ?", f"group_fix_note:{k}")
