"""Світлобот: стан, який записує воркер, і звіт про роботу воркера в журнал."""

import json
from datetime import datetime

from config import KYIV, log


def worker_report(db, now):
    """Рядки в журнал GitHub про роботу воркера (Світлобот, помилки Telegram) — щоб бачити причину без запитів у базу."""
    rows = {r["key"]: r["value"] for r in db.q(
        "SELECT key, value FROM meta WHERE key IN ('svitlo_sources', 'tg_error', 'sv_queue', 'news') OR key LIKE 'svitlo_status:%'")}
    hm_ = lambda iso: datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(KYIV).strftime("%H:%M")
    age = lambda iso: (now - datetime.fromisoformat(iso.replace("Z", "+00:00"))).total_seconds() / 60
    for n, src in enumerate(json.loads(rows.get("svitlo_sources") or "[]"), 1):
        tag = f"Світлобот {n} ({'мешканцям' if src.get('live') else 'пробний'})"
        qlen = len(json.loads(rows.get("sv_queue") or "[]"))
        raw = rows.get(f"svitlo_status:{src['id']}")
        if not raw:
            log(f"{tag}: стану ще немає")
            continue
        st = json.loads(raw)
        if age(st["at"]) > 6:
            log(f"{tag}: воркер не оновлював стан з {hm_(st['at'])} — можливо, не запускається")
        elif st.get("ok"):
            sent = st.get("sent") or {}
            cnt = f" {sent.get('n', 0)} з {sent['of']}" if "of" in sent else ""
            q = f", у черзі {sent['queued']}" if sent.get("queued") else ""
            if sent.get("queued") and not qlen:  # черга вже розіслана — стан джерела про це не знає
                sent = {**sent, "ok": True, "n": sent.get("of", sent.get("n", 0))}
                cnt = f" {sent['n']} з {sent['of']} (частину — з черги)" if "of" in sent else ""
            sent_s = (f"надіслано{cnt} ✓" if sent.get("ok") else
                      f"надіслано{cnt}{q}" if sent.get("n") else
                      f"НЕ надіслано{cnt}{', повтор із черги' if sent.get('retry') or sent.get('queued') else ''}")
            same = sent.get("id") == st.get("post")
            log(f"{tag}: читання ок ({hm_(st['at'])}), останній пост №{st.get('post')} — "
                f"{'світло є' if st.get('on') else 'світла немає'} з {st.get('event')}"
                + (f", {sent_s}" if same else ", повідомлення по ньому не потрібне"))
        else:
            log(f"{tag}: не вдається прочитати канал ({st.get('fails')} раз поспіль): {st.get('reason')}")
    news = json.loads(rows.get("news") or "{}")
    for ch in ("dtek_ua", "VA_Kyiv", "Ukrenergo"):
        if ch in news:
            n = news[ch]
            log(f"Новини {ch}: " + (f"читання ок ({hm_(n['at'])}), останній допис №{n.get('id')}" if n.get("ok")
                                    else f"не вдається прочитати ({n.get('fails')} раз поспіль, {hm_(n['at'])})"))
    q = json.loads(rows.get("sv_queue") or "[]")
    if q:
        log(f"Світлобот: у черзі на надсилання {len(q)} повідомлень")
    if "tg_error" in rows:
        e = json.loads(rows["tg_error"])
        if age(e["at"]) <= 11:
            log(f"Telegram (воркер): помилка о {hm_(e['at'])} — {e.get('method')}, HTTP {e.get('status')}: {e.get('note')}")


SVITLO_FRESH_MIN = 10
SVITLO_MUTE_KB = {"inline_keyboard": [[{"text": "🔕 Не надсилати такі повідомлення", "callback_data": "sv:mute"}]]}


def svitlo_sources(db):
    """Джерела Світлобота (налаштовує воркер) разом зі станом: [{..., 'status', 'state'}]"""
    rows = {r["key"]: r["value"] for r in db.q(
        "SELECT key, value FROM meta WHERE key = 'svitlo_sources' OR key LIKE 'svitlo_status:%' OR key LIKE 'svitlo:%'")}
    out = []
    for src in json.loads(rows.get("svitlo_sources") or "[]"):
        src = dict(src)
        src["status"] = json.loads(rows.get(f"svitlo_status:{src['id']}") or "null")
        src["state"] = json.loads(rows.get(f"svitlo:{src['id']}") or "null")
        out.append(src)
    return out


def _flags(db, prefix):
    return {int(r["key"].split(":", 1)[1]) for r in db.q(
        "SELECT key FROM meta WHERE key LIKE ? AND value = '1'", prefix + "%")}


def svitlo_target(db):
    """Для знайомства нових мешканців: {(street, house): src}, muted, intro — або None, якщо джерел для мешканців немає."""
    live = [s for s in svitlo_sources(db) if s.get("live")]
    if not live:
        return None
    by_addr = {(t["street"], t["house"]): s for s in live for t in s["targets"]}
    return {"by_addr": by_addr, "muted": _flags(db, "svitlo_mute:"), "intro": _flags(db, "svitlo_intro:")}


def svitlo_fact(db, now):
    """Фактичний стан для адрес (джерела для мешканців зі свіжими даними): {(street, house): on}, muted — або None."""
    facts = {}
    for s in svitlo_sources(db):
        st, sv = s["status"], s["state"]
        if not s.get("live") or not st or not sv or not st.get("ok"):
            continue
        at = datetime.fromisoformat(st["at"].replace("Z", "+00:00"))
        if (now - at).total_seconds() > SVITLO_FRESH_MIN * 60:
            continue
        for t in s["targets"]:
            facts[(t["street"], t["house"])] = bool(sv.get("on"))
    if not facts:
        return None
    return {"by_addr": facts, "muted": _flags(db, "svitlo_mute:")}
