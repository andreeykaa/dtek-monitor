"""Налаштування з середовища, спільні сталі й журнал."""

import hashlib
import os
from datetime import datetime
from zoneinfo import ZoneInfo

URL = "https://www.dtek-kem.com.ua/ua/shutdowns"
DB_NAME = "dtek-monitor"
KYIV = ZoneInfo("Europe/Kyiv")
CF_TOKEN = os.environ.get("CLOUDFLARE_API_TOKEN", "")
CF_ACCOUNT = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
TG_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
HC_URL = os.environ.get("HEALTHCHECK_URL", "").strip()
ADMIN_ID = os.environ.get("ADMIN_CHAT_ID", "").strip()

# PAUSE_SITE=1 (задається в check.yml): сайт ДТЕК не читати, лише розсилати повідомлення адміна (/broadcast)
TRY_SITE = os.environ.get("TRY_SITE", "").strip() == "1"  # разова спроба сайту, не чекаючи годину після відмови
PAUSED = os.environ.get("PAUSE_SITE", "").strip() == "1"


def anon(chat_id) -> str:
    """Анонімна мітка користувача для журналу (журнали публічні!)."""
    return "user-" + hashlib.sha256(f"{TG_TOKEN}:{chat_id}".encode()).hexdigest()[:6]


SECRET_ENV = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "TELEGRAM_BOT_TOKEN", "HEALTHCHECK_URL", "ADMIN_CHAT_ID")


def public_env() -> dict:
    """Середовище без секретів — для браузера, який відкриває чужий сайт."""
    return {k: v for k, v in os.environ.items() if k not in SECRET_ENV}


def log(msg: str) -> None:
    print(f"[{datetime.now(KYIV):%H:%M:%S}] {msg}", flush=True)


SEND_THREADS = 8                     # паралельна розсилка
QUIET_UNTIL = 7              # з 00:00 до 07:00 — беззвучно
