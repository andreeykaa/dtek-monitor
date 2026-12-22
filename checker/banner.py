"""Банер на сайті ДТЕК: екстрені відключення й аварії по місту."""

import html
import json
import re

from config import ADMIN_ID, log
from telegram import tg_send
from schedule import now_status

BANNER_TRIAL = True  # пробний режим: повідомлення бачить лише адмін, користувачам нічого не надсилається

BANNER_MODE_LABEL = {"normal": "звичайний", "emergency": "екстрені", "accident": "аварія",
                     "service": "технічні роботи на сайті", "unknown": "невідомий"}


def classify_banner(text: str) -> str:
    t = re.sub(r"\s+", " ", (text or "").lower())
    # розпізнаємо за наслідком для людей: діє графік чи ні, по всьому місту чи в окремих районах
    if re.search(r"(введен[іо]|діють|запроваджен[іо])\s+екстрені відключення", t):
        return "emergency"
    districts = "район" in t
    if districts and ("не діють" in t or "знеструмлен" in t or "без світла залиш" in t):
        return "accident"
    if "не діють" in t:
        return "emergency"  # графіки не діють, районів не названо — по всьому місту
    if "діють стабілізаційні" in t:
        return "normal"
    # технічні роботи на сайті ДТЕК — про стан графіків нічого не каже, тож режим не змінюється і нікого не турбуємо
    if re.search(r"технічні роботи|тимчасово недоступн", t):
        return "service"
    return "unknown"


def outage_kind(text: str):
    """Як ДТЕК називає відключення: «екстрені» / «аварійні» (що згадано першим) або None."""
    t = (text or "").lower()
    found = [(i, k) for k, i in (("екстрені", t.find("екстрен")), ("аварійні", t.find("аварійн"))) if i >= 0]
    return min(found)[1] if found else None


START_TITLE = {"екстрені": "🚨 Екстрені відключення по Києву", "аварійні": "🚨 Аварійні відключення по Києву",
               None: "🚨 Графіки відключень не діють"}
END_LINE = {"екстрені": "Екстрені відключення скасовано.", "аварійні": "Аварійні відключення завершено.", None: ""}


def banner_quote(text: str) -> str:
    """Суть оголошення: без «Шановні клієнти!» і кінцевого «Будь ласка, …»."""
    t = re.sub(r"[\u200b-\u200d\u2060\ufeff]", "", text or "")  # невидимі символи з сайту
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"^Шановні клієнти!\s*", "", t)
    t = re.sub(r"\s*Будь ласка,.*$", "", t)
    # щоденна фраза «… діють стабілізаційні відключення …» — не суть оголошення, якщо є щось інше
    parts = [x for x in re.split(r"(?<=[.!])\s+", t.strip()) if x]
    rest = [x for x in parts if "діють стабілізаційні" not in x.lower()]
    return " ".join(rest or parts).strip()


def banner_messages(prev_mode, mode, text, status, prev_kind=None):
    """-> [(кому: 'all'|'admin', html)]"""
    q = html.escape(banner_quote(text), quote=False)
    st = f"Зараз за графіком: {status}." if status else ""
    if mode == "unknown":
        return [("admin", f"❓ ДТЕК змінив банер на сайті, і я не розпізнав тип:\n\n«{html.escape(text)}»\n\n"
                          "Користувачам нічого не надіслано.")]
    if mode == "emergency" and prev_mode != "emergency":
        return [("all", f"<b>{START_TITLE[outage_kind(text)]}</b>\n\nДТЕК: «{q}»\n\n"
                        "Попередження за графіком на цей час вимкнено. Повідомлю, коли графіки знову діятимуть.")]
    if mode == "accident":
        return [("all", f"⚠️ <b>Аварія в мережі — за даними сайту ДТЕК</b>\n«{q}»")]
    if mode == "normal" and prev_mode == "emergency":
        body = " ".join(x for x in (END_LINE.get(prev_kind, ""), st) if x)
        return [("all", "✅ <b>Графіки знову діють</b>" + (f"\n\n{body}" if body else ""))]
    if mode == "normal" and prev_mode == "accident":
        return [("all", "✅ <b>Аварію в мережі завершено — за даними сайту ДТЕК</b>\n📅 Графіки знову діють в усіх районах")]
    return []


def banner_watch(db, banner, admin_days, now, quiet):
    if not banner:
        return
    mode = classify_banner(banner)
    log(f"Банер: {BANNER_MODE_LABEL[mode]}")
    row = db.q("SELECT value FROM meta WHERE key = 'banner_mode'")
    prev = json.loads(row[0]["value"]) if row else None
    # той самий текст пропускаємо, якщо правила його розпізнають так само, як минулого разу
    if prev and prev.get("text") == banner and prev.get("cls") == mode:
        return
    new_mode = prev["mode"] if (mode in ("unknown", "service") and prev) else (mode if mode != "service" else "normal")
    # як ДТЕК назвав відключення на початку — для повідомлення про кінець
    if mode == "emergency" and not (prev and prev.get("mode") == "emergency"):
        kind = outage_kind(banner)
    else:
        kind = ((prev or {}).get("kind") if "kind" in (prev or {}) else outage_kind((prev or {}).get("text"))) \
            if new_mode == "emergency" else None
    db.q("INSERT INTO meta (key, value) VALUES ('banner_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
         json.dumps({"mode": new_mode, "cls": mode, "kind": kind, "text": banner,
                     "at": now.isoformat(timespec="seconds")}, ensure_ascii=False))
    if prev and prev.get("text") == banner and mode == "unknown":
        return  # нерозпізнаний текст, про який уже повідомили
    if not prev:
        return  # перший запуск — лише запам'ятовуємо
    msgs = banner_messages(prev["mode"], mode, banner, now_status(admin_days, now) if admin_days else None,
                           prev["kind"] if "kind" in prev else outage_kind(prev.get("text")))
    if not msgs:
        return
    if not ADMIN_ID:
        log("Банер: ADMIN_CHAT_ID не задано — пробні повідомлення не надіслано")
        return
    for to, text in msgs:
        if to == "all" and BANNER_TRIAL:
            text = "🧪 <i>Пробний режим — так побачили б усі користувачі:</i>\n\n" + text
        st = tg_send(ADMIN_ID, text, silent=quiet)
        log(f"Банер: повідомлення адміну ({BANNER_MODE_LABEL[mode]}) — {st}")
