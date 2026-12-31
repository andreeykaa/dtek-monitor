"""Будинок із двома лініями (двома групами): людина сама вибирає свою (worker/src/line.js), бот не вгадує й не змінює.

meta line:<chat> = {addr: "вулиця|будинок", house, groups: [...], grp} — grp з'являється, коли людина вибрала."""

import html
import json

from schedule import describe, group_name, today_tomorrow


def lines_of(marks) -> dict:
    """{ключ meta: значення} -> {chat_id: запис}"""
    out = {}
    for k, v in marks.items():
        if k.startswith("line:"):
            try:
                out[k[5:]] = json.loads(v)
            except ValueError:
                pass
    return out


def line_for(lines, u):
    """Запис людини, якщо він про її теперішню адресу."""
    x = lines.get(str(u["chat_id"]))
    return x if x and x["addr"] == f"{u['street']}|{u['house']}" else None


def save_lines(db, new: dict):
    if new:
        rows = [{"k": f"line:{c}", "v": json.dumps(v, ensure_ascii=False)} for c, v in new.items()]
        db.q("INSERT INTO meta (key, value) SELECT json_extract(j.value, '$.k'), json_extract(j.value, '$.v') "
             "FROM json_each(?) j WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             json.dumps(rows, ensure_ascii=False))


def forget_lines(db, chat_ids):
    """Запитання не дійшло — наступна перевірка запитає знову."""
    if chat_ids:
        db.q("DELETE FROM meta WHERE key IN (SELECT 'line:' || value FROM json_each(?))", json.dumps(chat_ids))


def ask_line(street, house, groups, days_of, emergency):
    """-> (текст, кнопки). Порівняти нема з чим (графіка немає, він однаковий або не діє) — питаємо без нього."""
    today = today_tomorrow()[0][0]
    hours = [(days_of(g) or {}).get(today) for g in groups]
    head = (f"🏠 {html.escape(street)}, {html.escape(house)}\n"
            "У цьому будинку дві лінії, і світло на них вимикають у різний час. ")
    if emergency or not all(hours) or all(h == hours[0] for h in hours):
        text = head + "Якщо знаєте свою групу, виберіть її."
    else:
        text = head + "Коли сьогодні не було світла у вас?\n\n" + "\n".join(
            f"<b>Група {html.escape(group_name(g))}:</b> {describe(h)}" for g, h in zip(groups, hours))
    return text, {"inline_keyboard": [
        [{"text": f"Група {group_name(g)}", "callback_data": f"ln:{g}"} for g in groups],
        [{"text": "Не знаю", "callback_data": "ln:?"}]]}
