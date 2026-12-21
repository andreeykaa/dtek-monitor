"""
ДТЕК Монітор — перевірка графіків (запускається GitHub Actions кожні 10 хв).

1. Бере з бази Cloudflare D1 користувачів (активних і тих, чию адресу треба перевірити).
2. Відкриває сайт ДТЕК у браузері, отримує графік усіх груп і будинки потрібних вулиць.
3. Нові адреси — підтверджує (або просить ввести ще раз).
   Активні — порівнює з попереднім графіком і надсилає зміни в Telegram.
4. Оновлює список вулиць для пошуку в боті.

Змінні середовища: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, TELEGRAM_BOT_TOKEN.
"""

import hashlib
import html
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, time as dtime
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
PAUSED = os.environ.get("PAUSE_SITE", "").strip() == "1"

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


OFFER_TEXT = "💡 Можу попереджати за 30 хв до вимкнення й увімкнення світла за графіком."
OFFER_KEYBOARD = {"inline_keyboard": [[{"text": BTN_WARN_ON, "callback_data": "warn:on"}],
                                      [{"text": "Ні, дякую", "callback_data": "warn:no"}]]}

# Значення комірки години -> дві півгодини: "+" світло є, "-" немає, "?" можливо немає
HALF = {
    "yes": "++", "no": "--", "first": "-+", "second": "+-",
    "maybe": "??", "mfirst": "?+", "msecond": "+?",
}
PERIOD = {"+": ("🟢", "світло"), "-": ("🔴", "без світла"), "?": ("🟡", "можливо без світла")}
WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "нд"]
WEEKDAYS_FULL = ["понеділок", "вівторок", "середа", "четвер", "п'ятниця", "субота", "неділя"]


def anon(chat_id) -> str:
    """Анонімна мітка користувача для журналу (журнали публічні!)."""
    return "user-" + hashlib.sha256(f"{TG_TOKEN}:{chat_id}".encode()).hexdigest()[:6]


def log(msg: str) -> None:
    print(f"[{datetime.now(KYIV):%H:%M:%S}] {msg}", flush=True)


# ============================================================ HTTP / API

def http_json(url, data=None, headers=None, method=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(url, body, method=method or ("POST" if body else "GET"))
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            return json.load(e)
        except Exception:
            raise RuntimeError(f"HTTP {e.code} {url.split('?')[0]}") from None


class D1:
    def __init__(self):
        self.base = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT}/d1/database"
        self.auth = {"Authorization": f"Bearer {CF_TOKEN}"}
        res = http_json(f"{self.base}?name={DB_NAME}", headers=self.auth)
        dbs = [d for d in res.get("result") or [] if d.get("name") == DB_NAME]
        if not dbs:
            raise RuntimeError(f"База D1 '{DB_NAME}' не знайдена — спершу запустіть розгортання бота")
        self.url = f"{self.base}/{dbs[0]['uuid']}/query"

    def q(self, sql, *params):
        res = http_json(self.url, {"sql": sql, "params": list(params)}, self.auth)
        if not res.get("success"):
            raise RuntimeError(f"D1: {res.get('errors')}")
        return res["result"][0].get("results", [])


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


# ============================================================ сайт ДТЕК

FETCH_JS = r"""
async ({streets}) => {
  const meta = n => document.querySelector(`meta[name="${n}"]`)?.content;
  const ajaxUrl = meta('ajaxUrl') || '/ua/ajax';
  const csrf = meta('csrf-token');
  let fact = null, allStreets = null;
  try {
    if (typeof DisconSchedule !== 'undefined') {
      fact = DisconSchedule.fact || null;
      allStreets = DisconSchedule.streets || null;
    }
  } catch (e) {}
  if (!fact) {
    const m = document.documentElement.outerHTML
      .match(/DisconSchedule\.fact\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/);
    if (m) { try { fact = JSON.parse(m[1]); } catch (e) {} }
  }
  // текст вікна «Шановні клієнти!» (для спостереження; вільний текст, лише записуємо)
  let banner = null;
  try {
    const t = [...document.querySelectorAll('.modal, [class*="modal"], [class*="popup"], [role="dialog"]')]
      .map(e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(t => /Шановні клієнти/.test(t) && t.length > 25 && t.length < 3000)
      .sort((a, b) => b.length - a.length)[0];
    banner = t || null;
  } catch (e) {}
  if (!fact || !fact.data || !Object.keys(fact.data).length) {
    // сторінка без графіка — повертаємо діагностику, без запитів по вулицях
    let ds = null;
    try { ds = typeof DisconSchedule !== 'undefined' ? Object.keys(DisconSchedule) : null; } catch (e) {}
    return {fact: null, diag: {title: document.title, url: location.href, disconKeys: ds,
            factKeys: fact ? Object.keys(fact) : null, htmlLen: document.documentElement.outerHTML.length}};
  }
  const houses = {};
  const queue = [...streets];
  const worker = async () => { while (queue.length) { const street = queue.shift();
    const body = new URLSearchParams();
    body.append('data[0][name]', 'street');
    body.append('data[0][value]', street);
    body.append('method', 'getHomeNum');
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    try {
      const r = await fetch(ajaxUrl, {method: 'POST', body, headers, credentials: 'same-origin'});
      const text = await r.text();
      try { houses[street] = JSON.parse(text); }
      catch (e) { houses[street] = {error: `HTTP ${r.status}: ${text.slice(0, 200)}`}; }
    } catch (e) { houses[street] = {error: String(e)}; }
    await new Promise(r => setTimeout(r, 300));
  } };
  await Promise.all([worker(), worker(), worker()]);  // по 3 запити одночасно
  return {fact, allStreets, houses, banner};
}
"""


def fetch_site(streets):
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        # Спершу Google Chrome, уже встановлений на серверах GitHub (нічого не треба завантажувати),
        # інакше — Chromium від Playwright (якщо його встановив запасний крок у check.yml)
        browser = None
        for kw in ({"channel": "chrome"}, {"channel": "chromium"}, {}):
            try:
                browser = p.chromium.launch(headless=True, **kw)
                break
            except Exception as e:
                log(f"Браузер {kw.get('channel', 'типовий')} недоступний: {type(e).__name__}")
        if browser is None:
            raise RuntimeError("не вдалося запустити жоден браузер")
        ua = (f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              f"(KHTML, like Gecko) Chrome/{browser.version} Safari/537.36")
        page = browser.new_context(locale="uk-UA", timezone_id="Europe/Kyiv", user_agent=ua).new_page()
        try:
            last_err = None
            for attempt in range(3):
                try:
                    page.goto(URL, wait_until="domcontentloaded", timeout=60000)
                    page.wait_for_function(
                        "() => document.querySelector('meta[name=\"ajaxUrl\"]') || window.DisconSchedule",
                        timeout=45000,
                    )
                    page.wait_for_timeout(1500)
                    res = page.evaluate(FETCH_JS, {"streets": sorted(streets)})
                    if not res.get("fact"):
                        raise RuntimeError(f"сторінка без графіка {json.dumps(res.get('diag'), ensure_ascii=False)}")
                    return res
                except Exception as e:
                    last_err = e
                    log(f"Спроба {attempt + 1}: {str(e).splitlines()[0]}")
                    page.wait_for_timeout(10000)
            raise RuntimeError(f"Сайт ДТЕК не віддав графік після 3 спроб: {str(last_err).splitlines()[0]}")
        finally:
            browser.close()


def flatten_streets(raw) -> list:
    out = set()
    if isinstance(raw, dict):
        for v in raw.values():
            out.update(flatten_streets(v))
    elif isinstance(raw, list):
        for v in raw:
            if isinstance(v, str):
                out.add(v.strip())
            else:
                out.update(flatten_streets(v))
    return sorted(s for s in out if s)


# ============================================================ графік

def day_key(ts) -> str:
    return datetime.fromtimestamp(int(ts), KYIV).date().isoformat()


def days_for(fact, group) -> dict:
    """-> {"YYYY-MM-DD": [24 значення]} для групи"""
    out = {}
    for ts, day in (fact.get("data") or {}).items():
        hours = (day or {}).get(group)
        if hours:
            out[day_key(ts)] = [hours.get(str(h)) for h in range(1, 25)]
    return out


def halves_of(hours) -> str:
    return "".join(HALF.get(v, "??") for v in hours)


def runs(halves, chars):
    res, i = [], 0
    while i < 48:
        ch, j = halves[i], i
        while j < 48 and halves[j] == ch:
            j += 1
        if ch in chars:
            res.append((i, j, ch))
        i = j
    return res


def hm(k):
    return f"{k // 2:02d}:{'30' if k % 2 else '00'}"


def dur(n):
    return f"{n / 2:g}".replace(".", ",") + " год"


def describe(hours):
    parts = [f"{hm(a)}–{hm(b)}" + (" (можливо)" if c == "?" else "")
             for a, b, c in runs(halves_of(hours), "-?")]
    return ", ".join(parts) if parts else "відключень немає"


CHANGES_MAX = 4  # більше змін — «Графік змінено повністю»


def _blocks(h):
    """Суцільні проміжки без світла (точні й можливі разом): [(a, b)]."""
    res, i = [], 0
    while i < 48:
        if h[i] in "-?":
            j = i
            while j < 48 and h[j] in "-?":
                j += 1
            res.append((i, j))
            i = j
        else:
            i += 1
    return res


def change_lines(old_hours, new_hours):
    """Що змінилось у графіку дня: (рядки, повністю) — повністю=True, якщо змін забагато чи вони заплутані."""
    o, n = halves_of(old_hours), halves_of(new_hours)
    if o == n:
        return [], False
    ob, nb = _blocks(o), _blocks(n)
    if len(ob) > 1 and not nb:  # одне скасоване відключення краще назвати з часом
        return ["➖ Скасовано всі відключення"], False
    span = lambda a, b: f"{hm(a)}–{hm(b)}"
    kind = lambda h, a, b: "?" if set(h[a:b]) == {"?"} else ("-" if set(h[a:b]) == {"-"} else "x")
    # групи проміжків, що перетинаються (старі ↔ нові)
    items = [("o", a, b) for a, b in ob] + [("n", a, b) for a, b in nb]
    groups = []
    for it in sorted(items, key=lambda x: x[1]):
        for g in groups:
            if any(it[1] < y[2] and y[1] < it[2] for y in g):
                g.append(it)
                break
        else:
            groups.append([it])
    # злиття груп, що перетнулись транзитивно
    merged = True
    while merged:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                if any(x[1] < y[2] and y[1] < x[2] for x in groups[i] for y in groups[j]):
                    groups[i] += groups.pop(j)
                    merged = True
                    break
            if merged:
                break
    lines = []
    for g in sorted(groups, key=lambda g: min(x[1] for x in g)):
        olds = sorted((a, b) for t, a, b in g if t == "o")
        news = sorted((a, b) for t, a, b in g if t == "n")
        if not olds:
            (a, b), = news
            lines.append(f"➕ Додано {'можливе ' if kind(n, a, b) == '?' else ''}відключення {span(a, b)}")
        elif not news:
            (a, b), = olds
            lines.append(f"➖ Скасовано {'можливе ' if kind(o, a, b) == '?' else ''}відключення {span(a, b)}")
        elif len(olds) == 1 and len(news) == 1:
            (oa, ob_), (na, nb_) = olds[0], news[0]
            ko, kn = kind(o, oa, ob_), kind(n, na, nb_)
            if (oa, ob_) == (na, nb_):
                if o[oa:ob_] == n[na:nb_]:
                    continue  # цей проміжок не змінився
                if ko == "?" and kn == "-":
                    lines.append(f"🔴 Можливе відключення {span(oa, ob_)} тепер точне")
                elif ko == "-" and kn == "?":
                    lines.append(f"🟡 Відключення {span(oa, ob_)} тепер лише можливе")
                else:
                    return [], True
                continue
            if ko != kn or "x" in (ko, kn):
                return [], True
            if oa == na:
                lines.append(f"⏩ Відключення {span(oa, ob_)} подовжено до {hm(nb_)}" if nb_ > ob_
                             else f"⏪ Відключення {span(oa, ob_)} скорочено до {hm(nb_)}")
            elif ob_ == nb_:
                lines.append(f"⏩ Відключення {span(oa, ob_)} почнеться раніше — о {hm(na)}" if na < oa
                             else f"⏪ Відключення {span(oa, ob_)} почнеться пізніше — о {hm(na)}")
            else:
                lines.append(f"↔️ Відключення {span(oa, ob_)} перенесено на {span(na, nb_)}")
        elif len(news) == 1 and news[0] == (olds[0][0], olds[-1][1]):
            lines.append(f"⏩ Відключення {' і '.join(span(a, b) for a, b in olds)} об'єднано в {span(*news[0])}")
        elif len(olds) == 1 and (news[0][0], news[-1][1]) == olds[0]:
            lines.append(f"⏪ Відключення {span(*olds[0])} розділено: {' і '.join(span(a, b) for a, b in news)}")
        else:
            return [], True
    if not lines or len(lines) > CHANGES_MAX:
        return [], True
    return lines, False


def group_name(g):
    m = re.match(r"^GPV(\d+)\.\d+$", g or "")
    return m.group(1) if m else (g or "").replace("GPV", "")


def day_html(d_iso, label, hours, tag="", old=None):
    dt = datetime.fromisoformat(d_iso)
    lines = [f"📅 <b>{label.capitalize()}, {WEEKDAYS[dt.weekday()]} {dt:%d.%m}</b>" + (f"  {tag}" if tag else "")]
    full = False
    if old and old != hours:
        changes, full = change_lines(old, hours)
        if full:
            changes = ["🔄 Графік змінено повністю"]
        lines += changes + [""]
    h = halves_of(hours)
    if "-" not in h and "?" not in h:
        lines.append("✅ Відключень немає")
    else:
        for a, b, c in runs(h, "+-?"):
            icon, what = PERIOD[c]
            lines.append(f"{icon} <b>{hm(a)}–{hm(b)}</b> · {what} {dur(b - a)}")
        maybe = f" · можливо {dur(h.count('?'))}" if "?" in h else ""
        lines.append(f"<i>Разом: світло {dur(h.count('+'))} · без світла {dur(h.count('-'))}{maybe}</i>")
    if full:
        was = describe(old)
        lines.append("<i>Раніше відключень не було</i>" if was == "відключень немає"
                     else f"<i>Раніше без світла: {was}</i>")
    return "\n".join(lines)


def header_html(title, street, house, group):
    grp = f" · група {html.escape(group_name(group))}" if group else ""
    return f"⚡ <b>{title}</b>\n📍 {html.escape(f'{street}, {house}')}{grp}"


def footer_html(update):
    upd = html.escape(update) if update else "—"
    return f'<i>Оновлено ДТЕК: {upd}</i> · <a href="{URL}">сайт</a>'


def today_tomorrow():
    t = datetime.now(KYIV).date()
    return ((t.isoformat(), "сьогодні"), ((t + timedelta(days=1)).isoformat(), "завтра"))


def status_text(u, days, update):
    blocks = []
    for d, label in today_tomorrow():
        if d in days:
            blocks.append(day_html(d, label, days[d]))
        elif label == "завтра":
            blocks.append("<i>Графік на завтра ще не опубліковано</i>")
    if not any(d in days for d, _ in today_tomorrow()):
        blocks = ["Графіків поки немає."]
    return "\n\n".join([header_html("Графік відключень", u["street"], u["house"], u["grp"])]
                       + blocks + [footer_html(update)])


# ============================================================ адреси

LATIN = str.maketrans({"a": "а", "b": "б", "v": "в", "g": "г", "e": "е", "c": "с", "k": "к", "o": "о"})


def norm_house(s):
    return re.sub(r"[\s\-]", "", str(s).lower()).translate(LATIN)


def find_house(houses: dict, house: str):
    if house in houses:
        return house
    n = norm_house(house)
    for k in houses:
        if norm_house(k) == n:
            return k
    return None


def similar_houses(houses: dict, house: str, limit=15):
    m = re.match(r"\d+", norm_house(house))
    keys = [k for k in houses if m and re.match(rf"{m.group(0)}(\D|$)", norm_house(k))]
    if not keys:
        keys = list(houses)
    return keys[:limit]


# ============================================================ швидкодія

REFRESH_PER_RUN = 15                 # скільки вулиць активних користувачів перепитувати за запуск
REFRESH_AFTER = timedelta(hours=12)  # як часто перевіряти, чи не змінилась група будинку
SEND_THREADS = 8                     # паралельна розсилка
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


# Одне оновлення бази на багато користувачів (json_each), з перевіркою,
# що користувач не змінив адресу, поки йшла перевірка.
UPDATE_SQL = """
UPDATE users SET
  state = j.value->>'state', house = j.value->>'house', grp = j.value->>'grp',
  last_days = j.value->>'last_days', last_text = j.value->>'last_text',
  warn = COALESCE(users.warn, j.value->>'warn'),   -- бот міг змінити налаштування під час перевірки
  warned = j.value->>'warned',
  updated_at = CURRENT_TIMESTAMP
FROM json_each(?) AS j
WHERE users.chat_id = j.value->>'chat_id'
  AND users.state = j.value->>'old_state'
  AND users.street = j.value->>'street'
  AND users.house = j.value->>'old_house'
"""


def apply_updates(db, updates: list):
    chunk, size = [], 0
    for u in updates + [None]:
        n = len(json.dumps(u, ensure_ascii=False).encode()) if u else 0
        if chunk and (u is None or size + n > 700_000):
            db.q(UPDATE_SQL, json.dumps(chunk, ensure_ascii=False))
            chunk, size = [], 0
        if u:
            chunk.append(u)
            size += n


def sync_streets(db, streets):
    h = hashlib.sha256("\n".join(streets).encode()).hexdigest()
    prev = db.q("SELECT value FROM meta WHERE key = 'streets_hash'")
    if prev and prev[0]["value"] == h:
        return
    payload = json.dumps(streets, ensure_ascii=False)
    # id наявних вулиць не змінюються — кнопки в старих повідомленнях працюють
    db.q("DELETE FROM streets WHERE name NOT IN (SELECT value FROM json_each(?))", payload)
    db.q("INSERT OR IGNORE INTO streets (name) SELECT value FROM json_each(?)", payload)
    db.q("INSERT INTO meta (key, value) VALUES ('streets_hash', ?) "
         "ON CONFLICT(key) DO UPDATE SET value = excluded.value", h)
    log(f"Оновлено список вулиць: {len(streets)}")


# ============================================================ попередження за 30 хв

WARN_MIN, WARN_MAX = 5, 31   # надсилаємо, якщо до перемикання від 5 до ~30 хв
QUIET_UNTIL = 7              # з 00:00 до 07:00 — беззвучно


def dur_label(n_halves):
    return "30 хв" if n_halves == 1 else dur(n_halves)


def upcoming_switches(days, now):
    """Перемикання «світло ↔ немає» в найближчі WARN_MIN..WARN_MAX хв.
    -> [(час, новий_стан '+'/'-', індекс_кінця_періоду, всього_слотів, хвилин_до)]"""
    today = now.date()
    d0, d1 = today.isoformat(), (today + timedelta(days=1)).isoformat()
    if d0 not in days:
        return []
    h = halves_of(days[d0]) + (halves_of(days[d1]) if d1 in days else "")
    t0 = datetime.combine(today, dtime(0), tzinfo=KYIV)
    out = []
    for k in range(1, len(h)):
        a, b = h[k - 1], h[k]
        if a == b or a not in "+-" or b not in "+-":
            continue  # без зміни або «можливе» відключення
        t = t0 + timedelta(minutes=30 * k)
        mins = (t - now).total_seconds() / 60
        if not (WARN_MIN < mins <= WARN_MAX):
            continue
        j = k
        while j < len(h) and h[j] == b:
            j += 1
        out.append((t, b, j, len(h), mins))
    return out


def warn_html(t, state, end_idx, total, k, mins, changed):
    t0 = datetime.combine(t.date() if k < 48 else t.date() - timedelta(days=1), dtime(0), tzinfo=KYIV)
    today = t0.date()
    label = f"{t:%H:%M}" + (" (завтра)" if t.date() > today else "")
    title = (f"🔴 <b>{label} — вимкнення світла за графіком</b>" if state == "-"
             else f"🟢 <b>{label} — увімкнення світла за графіком</b>")
    left = max(5, 5 * round(mins / 5))
    parts = [f"Залишилось {left} хв"]
    if changed and left < 30:
        parts.append("графік щойно змінився")
    what = "світла не буде" if state == "-" else "світло буде"
    if end_idx >= total:  # до кінця відомого графіка
        horizon_day = today + timedelta(days=total // 48 - 1)
        parts.append(f"{what} до кінця " + ("завтрашньої доби" if horizon_day > t.date() else "доби"))
    else:
        end = t0 + timedelta(minutes=30 * end_idx)
        if end == datetime.combine(t.date() + timedelta(days=1), dtime(0), tzinfo=KYIV):
            end_label = "24:00"
        else:
            end_label = f"{end:%H:%M}" + (" завтра" if end.date() > t.date() else "")
        parts.append(f"{what} до {end_label} ({dur_label(end_idx - k)})")
    return f"{title}\n" + " · ".join(parts)


# ============================================================ тихе спостереження (етап 1)

OBSERVE = False  # тихе спостереження за полями ДТЕК (етап 1) — вимкнено 10.12.2026; зібраний журнал outage_log лишається в базі
OBS_FIELDS = ("type", "sub_type", "start_date", "end_date")


HOUSE_WATCH = False  # спостереження за групами будинку адміна (вимкнено 08.12; функція лишається для повторного ввімкнення)


def house_watch(db, users, houses_by_street, quiet):
    """Лише для адміна: групи його будинку і позначка ДТЕК «складна схема» (поле cek) — повідомляє про зміни."""
    adm = next((u for u in users if str(u["chat_id"]) == ADMIN_ID and u["state"] == "active"), None)
    if not adm:
        return
    resp = houses_by_street.get(adm["street"])
    houses = (resp or {}).get("data") or {}
    key = find_house(houses, adm["house"]) if houses else None
    if key is None:
        return
    h = houses[key]
    cur = {"groups": [group_name(g) for g in (h.get("sub_type_reason") or [])], "cek": h.get("cek") or None}
    row = db.q("SELECT value FROM meta WHERE key = 'house_watch'")
    prev = json.loads(row[0]["value"]) if row else None
    if prev == cur:
        return
    db.q("INSERT INTO meta (key, value) VALUES ('house_watch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
         json.dumps(cur, ensure_ascii=False))
    gr = lambda x: ", ".join(x["groups"]) or "немає"
    ck = lambda x: f"є ({html.escape(str(x['cek']))})" if x["cek"] else "немає"
    addr = f"📍 {html.escape(adm['street'])}, {html.escape(key)}"
    if prev is None:
        text = (f"🏠 <b>Стежу за даними ДТЕК про ваш будинок</b>\n{addr}\n\n"
                f"Групи будинку: {gr(cur)}\nПозначка «складна схема»: {ck(cur)}")
    else:
        lines = []
        if prev.get("groups") != cur["groups"]:
            lines.append(f"Групи будинку: {gr(prev)} → <b>{gr(cur)}</b>")
        if prev.get("cek") != cur["cek"]:
            lines.append(f"Позначка «складна схема»: {ck(prev)} → <b>{ck(cur)}</b>")
        text = f"🏠 <b>Дані ДТЕК про ваш будинок змінились</b>\n{addr}\n\n" + "\n".join(lines)
    tg_send(ADMIN_ID, text, silent=quiet)
    log("Будинок адміна: дані ДТЕК змінились — повідомлено")


def observe(db, users, houses_by_street, banner, now):
    """Записує в outage_log лише зміни стану для будинків активних користувачів і зміни банера."""
    at = now.isoformat(timespec="seconds")
    cur = {}
    for u in users:
        if u["state"] != "active":
            continue
        resp = houses_by_street.get(u["street"])
        houses = (resp or {}).get("data") or {}
        key = find_house(houses, u["house"]) if houses else None
        if key is None:
            continue
        h = houses[key]
        fields = {f: (h.get(f) or "") for f in OBS_FIELDS}
        cur[(u["street"], key)] = (fields, (resp or {}).get("updateTimestamp") or "")

    old = {(r["street"], r["house"]): r["sig"] for r in db.q("SELECT street, house, sig FROM outage_state")}
    changes = []
    for (street, house), (fields, upd) in cur.items():
        sig = "|".join(fields[f] for f in OBS_FIELDS)
        if old.get((street, house)) != sig:
            changes.append({"street": street, "house": house, "sig": sig, "upd": upd, **fields})

    prev_banner = db.q("SELECT value FROM meta WHERE key = 'obs_banner'")
    banner_changed = bool(banner) and (not prev_banner or prev_banner[0]["value"] != banner)

    if changes:
        payload = json.dumps(changes, ensure_ascii=False)
        db.q("INSERT INTO outage_log (at, street, house, type, sub_type, start_date, end_date, dtek_upd) "
             "SELECT ?, j.value->>'street', j.value->>'house', j.value->>'type', j.value->>'sub_type', "
             "j.value->>'start_date', j.value->>'end_date', j.value->>'upd' FROM json_each(?) AS j", at, payload)
        db.q("INSERT INTO outage_state (street, house, sig, since) "
             "SELECT j.value->>'street', j.value->>'house', j.value->>'sig', ? FROM json_each(?) AS j WHERE true "
             "ON CONFLICT(street, house) DO UPDATE SET sig = excluded.sig, since = excluded.since", at, payload)
    if banner_changed:
        db.q("INSERT INTO outage_log (at, street, house, sub_type) VALUES (?, '*', '', ?)", at, banner)
        db.q("INSERT INTO meta (key, value) VALUES ('obs_banner', ?) "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value", banner)

    active = sum(1 for f, _ in cur.values() if f["type"] or f["sub_type"])
    # у публічний журнал — лише лічильники, без адрес
    log(f"Спостереження: будинків {len(cur)}, з відключенням зараз: {active}, змін: {len(changes)}"
        + (", банер змінився" if banner_changed else ""))


# ============================================================ основне

# ============================================================ банер ДТЕК (екстрені / аварії по місту)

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


def now_status(days, now):
    """Стан за графіком зараз: «🟢 світло є до 17:30» / «🔴 світла немає до 21:00» або None."""
    today = now.date()
    d0, d1 = today.isoformat(), (today + timedelta(days=1)).isoformat()
    if d0 not in days:
        return None
    h = halves_of(days[d0]) + (halves_of(days[d1]) if d1 in days else "")
    k = now.hour * 2 + (now.minute >= 30)
    ch = h[k]
    what = {"+": "🟢 світло є", "-": "🔴 світла немає", "?": "🟡 можливе відключення"}.get(ch)
    if not what:
        return None
    j = k
    while j < len(h) and h[j] == ch:
        j += 1
    if j >= len(h):
        return f"{what} до кінця " + ("завтрашньої доби" if len(h) > 48 else "доби")
    if j == 48:
        return f"{what} до 24:00"
    return f"{what} до {hm(j % 48)}" + (" завтра" if j > 48 else "")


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


def broadcast_targets(broadcast, users):
    """Кому розсилка: усім активним або лише за адресою (/broadcast_house)."""
    to = broadcast.get("to")
    return [u for u in users if u["state"] == "active"
            and (not to or (u["street"] == to["street"] and u["house"] == to["house"]))]


def broadcast_only(db, users) -> None:
    """Режим паузи: лише повідомлення адміна всім активним, без звернення до сайту ДТЕК."""
    rows = db.q("SELECT value FROM meta WHERE key = 'broadcast'")
    if not rows:
        return
    broadcast = json.loads(rows[0]["value"])
    active = broadcast_targets(broadcast, users)
    results = send_all({u["chat_id"]: [(broadcast["html"], main_keyboard(u["warn"] == 1))] for u in active})
    db.q("DELETE FROM meta WHERE key = 'broadcast'")
    for cid, st in results.items():
        if st == "blocked":
            db.q("UPDATE users SET state = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?", cid)
    ok_n = sum(st == "ok" for st in results.values())
    fail_n = len(active) - ok_n
    tg_send(broadcast["admin"], f"✅ Розсилку надіслано: {ok_n} з {len(active)}"
            + (f" (не доставлено: {fail_n})" if fail_n else ""))
    log(f"Розсилка адміна: {ok_n}/{len(active)}")


def worker_report(db, now):
    """Рядки в журнал GitHub про роботу воркера (Світлобот, помилки Telegram) — щоб бачити причину без запитів у базу."""
    rows = {r["key"]: r["value"] for r in db.q(
        "SELECT key, value FROM meta WHERE key IN ('svitlo_sources', 'tg_error', 'sv_queue') OR key LIKE 'svitlo_status:%'")}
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


# ============================================================ ручна група будинку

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


# ============================================================ закріплений графік

PIN_ALL = True  # False — лише адмін (пробний режим); True — усі активні користувачі


def pin_eligible(cid) -> bool:
    return PIN_ALL or (ADMIN_ID and str(cid) == ADMIN_ID)


def pin_body(u, days):
    """Текст закріпленого повідомлення без рядка «Оновлено ДТЕК» (за ним вирішуємо, чи редагувати)."""
    (d0, _), (d1, _) = today_tomorrow()
    today = days.get(d0)
    dt = date.fromisoformat(d0)
    when = f"Сьогодні, {WEEKDAYS_FULL[dt.weekday()]}, {dt:%d.%m}"
    if today is None:
        head = f"{when} — графіка немає на сайті ДТЕК"
    else:
        offs = describe(today)
        head = f"{when} — відключень немає ✅" if offs == "відключень немає" else f"{when} — без світла: {offs}"
    grp = f" · група {html.escape(group_name(u['grp']))}" if u.get("grp") else ""
    lines = [f"📌 <b>{html.escape(head)}</b>\n📍 {html.escape(u['street'] + ', ' + u['house'])}{grp}"]
    if today is not None:
        lines.append(day_html(d0, "сьогодні", today))
        lines.append(day_html(d1, "завтра", days[d1]) if d1 in days
                     else "<i>Графік на завтра ще не опубліковано</i>")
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


def pin_all(db, jobs: dict, update):
    """jobs: {chat_id: (user_row, days)}. Оновлює лише ті закріплені, де змінився графік (або день)."""
    if not jobs:
        return 0
    states = {r["key"][4:]: json.loads(r["value"]) for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'pin:%'")}
    todo = {}
    for cid, (u, days) in jobs.items():
        body = pin_body(u, days)
        st = states.get(str(cid))
        if not st or st.get("body") != body:
            todo[cid] = (body, st)
    if not todo:
        return 0
    with ThreadPoolExecutor(SEND_THREADS) as ex:
        res = dict(zip(todo, ex.map(lambda c: pin_one(c, todo[c][0], update, todo[c][1]), todo)))
    done = [{"k": f"pin:{c}", "v": json.dumps(st, ensure_ascii=False)} for c, st in res.items() if st]
    if done:
        db.q("INSERT INTO meta (key, value) SELECT j.value->>'k', j.value->>'v' FROM json_each(?) j WHERE true "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value", json.dumps(done, ensure_ascii=False))
    return len(done)


def main() -> int:
    missing = [n for n, v in (("CLOUDFLARE_API_TOKEN", CF_TOKEN), ("CLOUDFLARE_ACCOUNT_ID", CF_ACCOUNT),
                              ("TELEGRAM_BOT_TOKEN", TG_TOKEN)) if not v]
    if missing:
        log(f"Не задано секрети: {', '.join(missing)}")
        return 1

    started = time.monotonic()
    db = D1()
    users = db.q("SELECT chat_id, state, street, house, grp, last_days, last_text, warn, warned FROM users "
                 "WHERE state IN ('active', 'pending') AND street IS NOT NULL AND house IS NOT NULL")
    pending = [u for u in users if u["state"] == "pending"]
    if PAUSED:
        log("Перевірку графіків призупинено (PAUSE_SITE=1) — сайт ДТЕК не читаю, лише розсилка адміна")
        broadcast_only(db, users)
        return 0

    try:
        sv_target = svitlo_target(db) if pending else None
    except Exception as e:
        sv_target = None
        log(f"Світлобот: помилка читання налаштувань {type(e).__name__}: {e}")
    sv_intro_new = []

    # Які вулиці питати в ДТЕК: нові адреси + кілька найдавніше перевірених (раптом змінилась група).
    # Для решти активних беремо збережену групу — графік усіх груп і так є на сторінці.
    now = datetime.now(KYIV)
    checked = {r["key"][7:]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'street:%'")}
    need = {u["street"] for u in pending} | {u["street"] for u in users if u["state"] == "active" and not u["grp"]}
    fixes = group_fixes(db)
    need |= {k.split("|", 1)[0] for k in fixes}  # будинки з ручною групою — щоразу звіряємо з сайтом
    stale = sorted(
        (s for s in {u["street"] for u in users if u["state"] == "active"} - need
         if s not in checked or datetime.fromisoformat(checked[s]) < now - REFRESH_AFTER),
        key=lambda s: checked.get(s, ""),
    )
    query = need | set(stale[:REFRESH_PER_RUN])
    if OBSERVE:  # спостереження: щоразу питаємо всі вулиці активних користувачів
        query |= {u["street"] for u in users if u["state"] == "active"}
    log(f"Користувачів: {len(users)} (нових адрес: {len(pending)}), запитів вулиць до ДТЕК: {len(query)}")

    site = fetch_site(query)
    fact = site.get("fact") or {}
    if not fact.get("data"):
        raise RuntimeError("На сторінці не знайдено графік (DisconSchedule.fact)")
    update = fact.get("update", "")
    houses_by_street = {s: r for s, r in (site.get("houses") or {}).items() if not r.get("error")}
    for s, r in (site.get("houses") or {}).items():
        if r.get("error"):
            log(f"Помилка запиту вулиці ({len(r['error'])} симв.)")

    streets = flatten_streets(site.get("allStreets"))
    if streets:
        sync_streets(db, streets)
    else:
        log("⚠️ Список вулиць на сторінці не знайдено")

    outbox, updates = {}, {}
    pin_jobs = {}
    fix_site = {}  # адреса з ручною групою -> група, яку зараз вказує сайт

    def upd(u, **new):
        row = updates.get(u["chat_id"]) or {
            "chat_id": u["chat_id"], "old_state": u["state"], "street": u["street"], "old_house": u["house"],
            "state": u["state"], "house": u["house"], "grp": u["grp"],
            "last_days": u["last_days"], "last_text": u["last_text"],
            "warn": u["warn"], "warned": u["warned"]}
        row.update(new)
        updates[u["chat_id"]] = row

    kbs = {u["chat_id"]: main_keyboard(u["warn"] == 1) for u in users}
    quiet = now.hour < QUIET_UNTIL
    warned_n = 0
    skipped_n = 0
    try:
        sv_fact = svitlo_fact(db, now)
    except Exception as e:
        sv_fact = None
        log(f"Світлобот: помилка читання стану {type(e).__name__}: {e}")

    for u in users:
        cid, street, house = u["chat_id"], u["street"], u["house"]
        resp = houses_by_street.get(street)
        houses = (resp or {}).get("data") or {}

        # ---------- нова адреса: перевірка
        if u["state"] == "pending":
            if resp is None:
                continue  # помилка запиту — спробуємо наступного разу
            if not houses:
                upd(u, state="awaiting_street")
                outbox[cid] = [(f"😕 Не вдалося знайти вулицю «{html.escape(street)}» на сайті ДТЕК.\n\n"
                                "Введіть назву вулиці ще раз.", None)]
                continue
            key = find_house(houses, house)
            if key is None:
                upd(u, state="awaiting_house")
                sim = ", ".join(similar_houses(houses, house))
                outbox[cid] = [(f"😕 Будинок <b>{html.escape(house)}</b> не знайдено на {html.escape(street)}.\n\n"
                                f"Є, наприклад: {html.escape(sim)}\n\nВведіть номер будинку ще раз.", None)]
                continue
            groups = houses[key].get("sub_type_reason") or []
            grp = fixes.get(f"{street}|{key}") or (groups[0] if groups else "")
            days = days_for(fact, grp) if grp else {}
            text = status_text({**u, "house": key, "grp": grp}, days, update)
            if grp:
                intro = (f"✅ <b>Адресу підтверджено!</b>\n📍 {html.escape(street)}, {html.escape(key)} · "
                         f"група {html.escape(group_name(grp))}\n\n"
                         "🔔 Я напишу, коли графік на сьогодні зміниться або з'явиться графік на завтра.")
                outbox[cid] = [(intro, kbs[cid]), (text, kbs[cid])]
                if u["warn"] is None:  # перша реєстрація — один раз пропонуємо попередження
                    outbox[cid].append((OFFER_TEXT, OFFER_KEYBOARD))
                # адреса з увімкненим Світлоботом — один раз знайомимо
                sv_src = sv_target["by_addr"].get((street, key)) if sv_target else None
                if (sv_src and sv_src.get("introNew") and cid not in sv_target["muted"]
                        and cid not in sv_target["intro"]):
                    outbox[cid].append((sv_src["introNew"], SVITLO_MUTE_KB))
                    sv_intro_new.append(cid)
            else:
                outbox[cid] = [(f"✅ Адресу знайдено: {html.escape(street)}, {html.escape(key)}\n\n"
                                "⚠️ Але ДТЕК не вказує для цього будинку групу відключень, "
                                "тому графік відстежити не вийде.", kbs[cid])]
            if grp and pin_eligible(cid):
                pin_jobs[cid] = ({**u, "house": key, "grp": grp}, days)
            upd(u, state="active", house=key, grp=grp, last_days=json.dumps(days),
                last_text=text if grp else None,
                warn=(0 if u["warn"] is None and grp else u["warn"]))
            log(f"{anon(cid)}: адресу підтверджено ({group_name(grp) or 'без групи'})")
            continue

        # ---------- активний: пошук змін
        grp = u["grp"]
        site_grp = None
        if resp is not None:  # вулицю щойно перепитали — уточнюємо групу
            key = find_house(houses, house)
            if key is None:
                log(f"{anon(cid)}: будинок зник зі списку ДТЕК — лишаю збережену групу")
            else:
                groups = houses[key].get("sub_type_reason") or []
                grp = groups[0] if groups else ""
                site_grp = grp
        if fixes.get(f"{street}|{house}"):
            if site_grp:
                fix_site[f"{street}|{house}"] = site_grp
            grp = fixes[f"{street}|{house}"]
        if not grp:
            continue

        days = days_for(fact, grp)
        old_days = json.loads(u["last_days"] or "{}")
        blocks, titles = [], []
        for d, label in today_tomorrow():
            new, old = days.get(d), old_days.get(d)
            if new is None:
                continue
            if old is None:
                blocks.append(day_html(d, label, new, tag="🆕"))
                titles.append(f"З'явився графік на {label}")
            elif old != new:
                blocks.append(day_html(d, label, new, tag="🔄", old=old))
                titles.append(f"Змінився графік на {label}")
        if u["grp"] and grp != u["grp"]:
            titles = [f"Змінилась група ({group_name(u['grp'])} → {group_name(grp)})"]
            blocks = [day_html(d, label, days[d]) for d, label in today_tomorrow() if d in days]

        text = status_text({**u, "grp": grp}, days, update)
        if pin_eligible(cid):
            pin_jobs[cid] = ({**u, "grp": grp}, days)
        if blocks:
            outbox[cid] = [("\n\n".join([header_html(" · ".join(titles), street, house, grp)]
                                        + blocks + [footer_html(update)]), kbs[cid])]
        keep = {d: v for d, v in {**old_days, **days}.items() if d >= today_tomorrow()[0][0]}
        if keep != old_days or text != u["last_text"] or grp != u["grp"]:
            upd(u, grp=grp, last_days=json.dumps(keep), last_text=text)

        # ---------- попередження за 30 хв до перемикання (якщо ввімкнено)
        if u["warn"] == 1:
            last = u["warned"] or ""
            fact_on = (sv_fact["by_addr"].get((u["street"], u["house"]))
                       if sv_fact and cid not in sv_fact["muted"] else None)
            for t, state, end_idx, total, mins in upcoming_switches(days, now):
                key = t.strftime("%Y-%m-%dT%H:%M")
                if key <= last:
                    continue  # уже попереджали
                if fact_on is not None and fact_on == (state == "+"):
                    last = key  # за Світлоботом це вже сталося — попередження зайве
                    skipped_n += 1
                    continue
                k = round((t - datetime.combine(now.date(), dtime(0), tzinfo=KYIV)).total_seconds() / 1800)
                outbox.setdefault(cid, []).append(
                    (warn_html(t, state, end_idx, total, k, mins, changed=bool(blocks)), kbs[cid], quiet))
                last = key
                warned_n += 1
            if last != (u["warned"] or ""):
                upd(u, warned=last)

    # ---------- повідомлення адміна всім активним (/broadcast)
    bc_rows = db.q("SELECT value FROM meta WHERE key = 'broadcast'")
    broadcast = json.loads(bc_rows[0]["value"]) if bc_rows else None
    bc_ids = [u["chat_id"] for u in broadcast_targets(broadcast, users)] if broadcast else []
    for cid in bc_ids:
        outbox.setdefault(cid, []).append((broadcast["html"], kbs[cid]))

    # ---------- розсилка (паралельно) і одне пакетне оновлення бази
    results = send_all(outbox)
    if broadcast:
        db.q("DELETE FROM meta WHERE key = 'broadcast'")
        ok_n = sum(results.get(c) == "ok" for c in bc_ids)
        fail_n = len(bc_ids) - ok_n
        tg_send(broadcast["admin"], f"✅ Розсилку надіслано: {ok_n} з {len(bc_ids)}"
                + (f" (не доставлено: {fail_n})" if fail_n else ""))
        log(f"Розсилка адміна: {ok_n}/{len(bc_ids)}")
    for cid, st in results.items():
        if st == "error" and cid in updates:
            # не доставили — не запам'ятовуємо зміни, щоб наступна перевірка надіслала ще раз
            updates.pop(cid)
            log(f"{anon(cid)}: не доставлено — повторю наступного разу")
        if st == "blocked":
            u = next(x for x in users if x["chat_id"] == cid)
            upd(u, state="stopped")
            log(f"{anon(cid)}: заблокував бота — відписано")
    apply_updates(db, list(updates.values()))
    try:
        group_fix_after(db, fixes, fix_site, houses_by_street)
    except Exception as e:
        log(f"Ручна група: помилка {type(e).__name__}: {e}")
    try:
        jobs = {c: j for c, j in pin_jobs.items() if results.get(c) in (None, "ok")}
        pinned_n = pin_all(db, jobs, update)
        if pinned_n:
            log(f"Закріплений графік оновлено: {pinned_n}")
    except Exception as e:  # закріплене повідомлення ніколи не має ламати основну перевірку
        log(f"Закріплений графік: помилка {type(e).__name__}: {e}")
    delivered = [c for c in sv_intro_new if results.get(c) == "ok"]
    if delivered:
        db.q("INSERT INTO meta (key, value) SELECT 'svitlo_intro:' || j.value, '1' FROM json_each(?) j "
             "WHERE true ON CONFLICT(key) DO UPDATE SET value = '1'", json.dumps(delivered))
        log(f"Світлобот: знайомство новим мешканцям — {len(delivered)}")

    if OBSERVE:
        try:
            observe(db, users, houses_by_street, site.get("banner"), now)
            if HOUSE_WATCH:
                house_watch(db, users, houses_by_street, quiet)
        except Exception as e:  # спостереження ніколи не має ламати основну перевірку
            log(f"Спостереження: помилка {type(e).__name__}: {e}")

    try:
        worker_report(db, now)
    except Exception as e:
        log(f"Звіт воркера: помилка {type(e).__name__}: {e}")

    try:
        adm = next((x for x in users if str(x["chat_id"]) == ADMIN_ID and x["state"] == "active"), None)
        adm_days = (updates.get(adm["chat_id"]) or adm)["last_days"] if adm else None
        banner_watch(db, site.get("banner"), json.loads(adm_days) if adm_days else None, now, quiet)
    except Exception as e:  # банер ніколи не має ламати основну перевірку
        log(f"Банер: помилка {type(e).__name__}: {e}")

    if query:
        db.q("INSERT INTO meta (key, value) SELECT 'street:' || j.value, ? FROM json_each(?) AS j WHERE true "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             now.isoformat(timespec="seconds"), json.dumps(sorted(houses_by_street), ensure_ascii=False))

    ok = sum(st == "ok" for st in results.values())
    log(f"Готово за {time.monotonic() - started:.0f} с. Надіслано: {ok} користувачам "
        f"(попереджень: {warned_n}{f', пропущено за Світлоботом: {skipped_n}' if skipped_n else ''}), оновлено записів: {len(updates)}. Оновлено ДТЕК: {update}")
    return 0


def hc_ping(suffix="", body=""):
    """«Сторож» healthchecks.io: відмітка після кожної перевірки (або /fail з причиною)."""
    if not HC_URL:
        return
    try:
        req = urllib.request.Request(HC_URL.rstrip("/") + suffix, data=body.encode()[:5000] or None,
                                     method="POST")
        urllib.request.urlopen(req, timeout=10).close()
    except Exception as e:
        log(f"Сторож не відповів: {type(e).__name__}")


if __name__ == "__main__":
    # Разову помилку лише записуємо у «сторожа» (/log) — тривогу він підніме сам,
    # якщо вдалих перевірок не буде довше Period + Grace (30 хв).
    try:
        code = main()
    except Exception as e:
        hc_ping("/log", f"{type(e).__name__}: {e}")
        raise
    if not PAUSED:  # на паузі «сторожа» не відмічаємо — перевірок графіка насправді немає
        hc_ping("" if code == 0 else "/log")
    sys.exit(code)
