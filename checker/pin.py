"""Закріплений графік: одне повідомлення на користувача, тихо редагується."""

import html
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date

from config import ADMIN_ID, SEND_THREADS, log, anon
from telegram import tg_api, LIMITER
from schedule import WEEKDAYS_FULL, describe, group_name, day_html, footer_html, no_tomorrow, today_tomorrow

PIN_ALL = True  # False — лише адмін (пробний режим); True — усі активні користувачі


def pin_eligible(cid) -> bool:
    return PIN_ALL or (ADMIN_ID and str(cid) == ADMIN_ID)


def pin_body(u, days, note=None, refused=False):
    """Текст закріпленого повідомлення без рядка «Оновлено ДТЕК» (за ним вирішуємо, чи редагувати).
    На плашці вгорі чату Telegram видно лише перший рядок: звичайно — години без світла, а в аварійному режимі —
    note (позначка, що графік не діє); самі години тоді лишаються всередині."""
    (d0, _), (d1, _) = today_tomorrow()
    today = days.get(d0)
    grp = f" · група {html.escape(group_name(u['grp']))}" if u.get("grp") else ""
    addr = f"📍 {html.escape(u['street'] + ', ' + u['house'])}{grp}"
    if note:
        head = note
    else:
        dt = date.fromisoformat(d0)
        when = f"Сьогодні, {WEEKDAYS_FULL[dt.weekday()]}, {dt:%d.%m}"
        if today is None:
            what = "графік поки недоступний" if refused else "графіка немає на сайті ДТЕК"
        else:
            offs = describe(today)
            what = "відключень немає ✅" if offs == "відключень немає" else f"без світла: {offs}"
        head = f"📌 <b>{html.escape(f'{when} — {what}')}</b>"
    lines = [f"{head}\n{addr}"]
    if today is not None:
        lines.append(day_html(d0, "сьогодні", today))
        lines.append(day_html(d1, "завтра", days[d1]) if d1 in days else no_tomorrow(refused))
    elif note:
        lines.append("<i>Графік на сьогодні поки недоступний</i>" if refused
                     else "<i>Графіка на сьогодні немає на сайті ДТЕК</i>")
        if d1 in days:
            lines.append(day_html(d1, "завтра", days[d1]))
    return "\n\n".join(lines)


def pin_one(cid, body, update, state):
    """state: {"id", "body"} або None. -> новий state (або None, якщо не вдалося)."""
    text = body + "\n\n" + footer_html(update)
    if state and state.get("id"):
        chat = tg_api("getChat", {"chat_id": cid})
        pinned = ((chat.get("result") or {}).get("pinned_message") or {}).get("message_id")
        res = tg_api("editMessageText", {"chat_id": cid, "message_id": state["id"], "text": text,
                                         "parse_mode": "HTML", "link_preview_options": {"is_disabled": True}})
        if res.get("ok") or "not modified" in str(res.get("description", "")):
            if chat.get("ok") and pinned != state["id"]:  # користувач відкріпив — закріплюємо знову
                tg_api("pinChatMessage", {"chat_id": cid, "message_id": state["id"], "disable_notification": True})
            return {"id": state["id"], "body": body}
        log(f"Закріплений графік {anon(cid)}: не вдалося змінити ({res.get('description')}) — надсилаю новий")
    LIMITER.wait()
    res = tg_api("sendMessage", {"chat_id": cid, "text": text, "parse_mode": "HTML",
                                 "disable_notification": True, "link_preview_options": {"is_disabled": True}})
    if not res.get("ok"):
        log(f"Закріплений графік {anon(cid)}: не надіслано ({res.get('description')})")
        return None
    mid = res["result"]["message_id"]
    pr = tg_api("pinChatMessage", {"chat_id": cid, "message_id": mid, "disable_notification": True})
    if not pr.get("ok"):
        log(f"Закріплений графік {anon(cid)}: не закріплено ({pr.get('description')})")
    return {"id": mid, "body": body}


def pin_all(db, jobs: dict, update, note=None, refused=False):
    """jobs: {chat_id: (user_row, days)}. Оновлює лише ті закріплені, де змінився графік (або день, або аварійний режим)."""
    if not jobs:
        return 0
    states = {r["key"][4:]: json.loads(r["value"]) for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'pin:%'")}
    todo = {}
    for cid, (u, days) in jobs.items():
        body = pin_body(u, days, note, refused)
        st = states.get(str(cid))
        if not st or st.get("body") != body:
            todo[cid] = (body, st)
    if not todo:
        return 0
    with ThreadPoolExecutor(SEND_THREADS) as ex:
        res = dict(zip(todo, ex.map(lambda c: pin_one(c, todo[c][0], update, todo[c][1]), todo)))
    done = [{"k": f"pin:{c}", "v": json.dumps(st, ensure_ascii=False), "c": c} for c, st in res.items() if st]
    if done:
        # лише тим, хто ще є в базі: користувач міг натиснути /delete, поки йшла перевірка
        db.q("INSERT INTO meta (key, value) SELECT j.value->>'k', j.value->>'v' FROM json_each(?) j "
             "WHERE EXISTS (SELECT 1 FROM users WHERE chat_id = j.value->>'c') "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value", json.dumps(done, ensure_ascii=False))
    return len(done)
