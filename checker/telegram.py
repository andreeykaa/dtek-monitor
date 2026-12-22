"""Telegram Bot API: надсилання з повторами, паралельна розсилка в межах ліміту, меню."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from config import TG_TOKEN, SEND_THREADS, log, anon
from d1 import http_json

BTN_WARN_ON = "⏰ Попереджати про світло"
BTN_WARN_OFF = "🔕 Не попереджати про світло"


def main_keyboard(warn_on: bool) -> dict:
    """Меню під полем вводу; кнопка попереджень показує дію, а не стан."""
    return {
        "keyboard": [[{"text": "💡 Коли світло?"}, {"text": "📅 Графік"}],
                     [{"text": "📍 Змінити адресу"}],
                     [{"text": BTN_WARN_OFF if warn_on else BTN_WARN_ON}]],
        "resize_keyboard": True,  # без is_persistent — меню можна згорнути (⊞/⌄)
    }


def tg_send(chat_id, text, keyboard=None, silent=False) -> str:
    """keyboard: dict (reply_markup) або None. -> 'ok' | 'blocked' | 'error'"""
    payload = {
        "chat_id": chat_id, "text": text, "parse_mode": "HTML",
        "link_preview_options": {"is_disabled": True},
    }
    if isinstance(keyboard, dict):
        payload["reply_markup"] = keyboard
    if silent:
        payload["disable_notification"] = True
    for attempt in range(4):
        try:
            res = http_json(f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage", payload)
        except Exception as e:  # обрив з'єднання, таймаут тощо — повторюємо
            log(f"Telegram {anon(chat_id)}: мережева помилка ({type(e).__name__}), спроба {attempt + 1}")
            time.sleep(2 * (attempt + 1))
            continue
        if res.get("ok"):
            return "ok"
        code = res.get("error_code")
        if code == 429:
            time.sleep((res.get("parameters") or {}).get("retry_after", 3) + 1)
            continue
        if code == 403 or "chat not found" in str(res.get("description", "")):
            return "blocked"
        log(f"Telegram {anon(chat_id)}: {res.get('description')}")
        return "error"
    return "error"


def tg_api(method, payload) -> dict:
    """Довільний виклик Bot API з повторами при мережевих збоях / 429 / 5xx. -> відповідь Telegram."""
    res = {"ok": False, "description": "no response"}
    for attempt in range(3):
        try:
            res = http_json(f"https://api.telegram.org/bot{TG_TOKEN}/{method}", payload)
        except Exception as e:
            res = {"ok": False, "description": f"network {type(e).__name__}"}
            time.sleep(2 * (attempt + 1))
            continue
        code = res.get("error_code")
        if code == 429:
            time.sleep((res.get("parameters") or {}).get("retry_after", 3) + 1)
            continue
        if code and code >= 500:
            time.sleep(2 * (attempt + 1))
            continue
        return res
    return res


SEND_RATE = 25                       # повідомлень/с (ліміт Telegram ~30)


class RateLimiter:
    def __init__(self, per_sec):
        self.gap, self.next, self.lock = 1 / per_sec, 0.0, threading.Lock()

    def wait(self):
        with self.lock:
            now = time.monotonic()
            t = max(now, self.next)
            self.next = t + self.gap
        if t > now:
            time.sleep(t - now)


LIMITER = RateLimiter(SEND_RATE)


def send_user(cid, msgs):
    for text, keyboard, *rest in msgs:
        LIMITER.wait()
        st = tg_send(cid, text, keyboard, silent=bool(rest and rest[0]))
        if st != "ok":
            return st
    return "ok"


def send_all(outbox: dict) -> dict:
    """outbox: {chat_id: [(text, keyboard[, silent]), ...]} -> {chat_id: 'ok'|'blocked'|'error'}"""
    if not outbox:
        return {}
    with ThreadPoolExecutor(SEND_THREADS) as ex:
        return dict(zip(outbox, ex.map(lambda c: send_user(c, outbox[c]), outbox)))
