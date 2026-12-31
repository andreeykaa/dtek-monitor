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
import re
import sys
import time
from collections import Counter
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

from config import ADMIN_ID, KYIV, CF_TOKEN, CF_ACCOUNT, TG_TOKEN, HC_URL, PAUSED, TRY_SITE, QUIET_UNTIL, log, anon
from d1 import D1, ensure_writable
from telegram import main_keyboard, send_all, tg_send
from dtek_site import fetch_site, flatten_streets, SiteRefused
from schedule import PostTime, day_key, days_for, group_name, day_html, header_html, footer_html, today_tomorrow, status_text
from channel import read_channel
from yasno import read_yasno, yasno_house, yasno_houses
from address import find_house, norm_house, similar_houses, sync_streets
from warn import OFFER_TEXT, OFFER_KEYBOARD, warnings_for
from banner import banner_watch
from broadcast import broadcast_targets, broadcast_done, broadcast_only
from svitlo import worker_report, SVITLO_MUTE_KB, svitlo_target, svitlo_fact
from emergency import state_from_db, broadcast_text, schedule_note, site_back_watch
from line import lines_of, line_for, line_group, groups_nearby, save_lines, forget_lines, ask_line
from group_fix import group_fixes, group_fix_after
from pin import pin_eligible, pin_all

REFRESH_PER_RUN = 15                 # скільки вулиць активних користувачів перепитувати за запуск
REFRESH_AFTER = timedelta(hours=12)  # як часто перевіряти, чи не змінилась група будинку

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


BLOCK_GONE = 3  # код main(): сайт не пускає або блоку графіка немає не в аварійному режимі — «сторож» має підняти тривогу


REFUSED_PAUSE = timedelta(minutes=27)  # сайт не пустив — наступна спроба за 30 хв (перевірки щодесять, із запасом)


def read_site(db, query, pending_streets, refused_at, known_empty, now):
    """-> (дані сайту, чи сайт не пускає). Не пускає — meta site_refused = час останньої спроби: сайт чіпаємо
    раз на 30 хв і працюємо з останнім відомим графіком. known_empty (meta site_empty) — минулого разу графіка
    на сайті не було: тоді одне відкриття сторінки замість трьох."""
    nothing = {"fact": {"data": {}, "update": ""}, "gone": True}
    if refused_at and not TRY_SITE and now - datetime.fromisoformat(refused_at) < REFUSED_PAUSE:
        log("⚠️ Сайт ДТЕК не пускає — цього разу до нього не звертаємося")
        return nothing, True
    try:
        site = fetch_site(query, pending_streets, known_empty)
    except SiteRefused as e:
        log(f"⚠️ {e} — наступна спроба за 30 хв, працюємо з останнім відомим графіком")
        db.q("INSERT INTO meta (key, value) VALUES ('site_refused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             now.isoformat(timespec="seconds"))
        return nothing, True
    if refused_at:
        log("Сайт ДТЕК знову пускає")
        db.q("DELETE FROM meta WHERE key = 'site_refused'")
    empty = not site["fact"].get("data")
    if empty and not known_empty:
        db.q("INSERT INTO meta (key, value) VALUES ('site_empty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
    elif known_empty and not empty:
        db.q("DELETE FROM meta WHERE key = 'site_empty'")
    return site, False


def known_schedules(users) -> dict:
    """Останній відомий графік кожної групи — з того, що вже отримали користувачі: {група: {дата: години}}."""
    today, seen = today_tomorrow()[0][0], {}
    for u in users:
        if u["state"] == "active" and u["grp"]:
            days = {d: v for d, v in json.loads(u["last_days"] or "{}").items() if d >= today}
            if days:
                seen.setdefault(u["grp"], []).append(json.dumps(days, sort_keys=True))
    return {g: json.loads(Counter(v).most_common(1)[0][0]) for g, v in seen.items()}


ASK_AGAIN = timedelta(hours=3)  # будинку в Yasno немає або в ньому дві лінії — вдруге питаємо не раніше


def yasno_seen(raw, now) -> dict:
    """meta yasno_seen = {відбиток адреси: [коли питали, групи, будинок]} — щоб не питати Yasno про ту саму адресу щоперевірки."""
    try:
        return {k: v for k, v in json.loads(raw or "{}").items() if timedelta(0) <= now - datetime.fromisoformat(v[0]) < ASK_AGAIN}
    except Exception:
        return {}


def addr_key(u) -> str:
    return hashlib.sha256(f"{u['street']}|{u['house']}".encode()).hexdigest()[:16]


def yasno_groups(u, seen, now):
    """-> (будинок, [групи]); груп немає — не знайдено; None — Yasno не відповідає."""
    key = addr_key(u)
    if key in seen:
        return seen[key][2] if len(seen[key]) > 2 else u["house"], seen[key][1]
    found = yasno_house(u["street"], u["house"])
    if found and len(found[1]) != 1:
        seen[key] = [now.isoformat(timespec="seconds"), found[1], found[0]]
    return found


def house_without_block(u, resp, users, fixes, seen, now, lines):
    """Блоку на сайті немає: відповідь пошуку, якщо вона повна, інакше Yasno, запитання сусідові про дві лінії,
    група, закріплена адміном (/group_fix), або група сусіда з того самого будинку. Дві лінії — груп дві, вибере людина.
    None — дізнатися нема звідки, адреса чекає далі."""
    houses = (resp or {}).get("data") or {}
    key = find_house(houses, u["house"]) if houses else None
    if houses and (key is None or houses[key].get("sub_type_reason")):
        return resp
    fixed = {k.split("|", 1)[1]: {"sub_type_reason": [g]} for k, g in fixes.items() if g and k.split("|", 1)[0] == u["street"]}
    is_fixed = find_house(fixed, u["house"])
    if not is_fixed and not re.search(r"\d", u["house"]):  # замість номера — не номер: чекати нема чого, просимо ввести ще раз
        some = yasno_houses(u["street"])
        return {"data": {h: {} for h in some}} if some else None
    house, groups = yasno_groups(u, seen, now) or (None, [])
    if not groups:
        house, groups = groups_nearby(lines, u) or (None, [])
    if len(groups) > 1:
        return {"data": {house: {"sub_type_reason": groups}}}
    if is_fixed:
        return {"data": fixed}
    if groups:
        return {"data": {house: {"sub_type_reason": groups}}}
    near = {x["house"]: {"sub_type_reason": [x["grp"]]} for x in users
            if x["state"] == "active" and x["street"] == u["street"] and x["grp"]}
    return {"data": near} if near and find_house(near, u["house"]) else None


MANUAL_FACT = Path(__file__).with_name("manual_fact.json")


def manual_days() -> dict:
    """Графік, який адмін скопіював зі свого браузера (DisconSchedule.fact): {дата: (час оновлення ДТЕК, {група: години})}."""
    try:
        fact = json.loads(MANUAL_FACT.read_text(encoding="utf-8"))
        at, near = update_time(fact["update"]), {d for d, _ in today_tomorrow()}
        groups = {g for day in fact["data"].values() for g in day}
        by_group = {g: days_for(fact, g) for g in groups}
        return {d: (at, {g: days[d] for g, days in by_group.items() if d in days})
                for d in {day_key(ts) for ts in fact["data"]} & near}
    except FileNotFoundError:
        return {}
    except Exception as e:  # ручний файл ніколи не має ламати основну перевірку
        log(f"Графік, доданий вручну: помилка {type(e).__name__}: {e}")
        return {}


def pasted_days(db) -> dict:
    """Графік, який адмін скопіював закладкою й підтвердив у боті (meta manual_fact, worker/src/site-schedule.js)."""
    try:
        rows = db.q("SELECT value FROM meta WHERE key = 'manual_fact'")
        if not rows:
            return {}
        fact, near = json.loads(rows[0]["value"]), {d for d, _ in today_tomorrow()}
        at = update_time(fact["update"])
        return {d: (at, groups) for d, groups in fact["days"].items() if d in near}
    except Exception as e:  # ручний графік ніколи не має ламати основну перевірку
        log(f"Графік від адміна: помилка {type(e).__name__}")
        return {}


def newest(*sources) -> dict:
    """Для кожного дня — найновіший із графіків {дата: (час, групи)}."""
    return {d: max((s[d] for s in sources if d in s), key=lambda x: x[0]) for d in {d for s in sources for d in s}}


def update_time(text) -> datetime:
    return datetime.strptime(text, "%d.%m.%Y %H:%M")


def backup_schedules(db, users, now):
    """Сайт не пускає або графіка на ньому немає: графік із Yasno чи від адміна — що новіше для кожного дня.
    Канал — лише коли Yasno не відповідає: там відомий час допису, а не графіка, і запізнілий старий здавався б новішим.
    Старіший за графік, який люди вже мають, його не замінює — лише доповнює дні й групи,
    яких у людей немає. -> ({група: {дата: години}}, час під графіком) або (None, None)."""
    manual, days = newest(manual_days(), pasted_days(db)), read_yasno()
    other = {"з Yasno": days} if days is not None else {"із каналу": read_channel(db, now)}
    best = newest(*other.values(), manual)
    if not best:
        return None, None
    for d, (at, _) in sorted(best.items()):
        name = next((n for n, s in other.items() if s.get(d, (None,))[0] == at), "доданий вручну")
        log(f"Графік на {d}: {name}, {at:%d.%m %H:%M}")
    seen = max((t for t in (last_update([u]) for u in users) if t), key=update_time, default=None)
    seen_at = update_time(seen) if seen else datetime.min
    out = known_schedules(users)
    for d, (at, groups) in best.items():
        for g, hours in groups.items():
            days = out.setdefault(g, {})
            if at.replace(second=0) >= seen_at or d not in days:  # під графіком — час без секунд
                days[d] = hours
    at = max(at for at, _ in best.values()).replace(second=0)
    if at <= seen_at:  # той самий час — лишаємо підпис, який люди вже бачать
        return out, seen
    not_site = any(s.get(d, (None,))[0] == best[d][0] and best[d][0].replace(second=0) == at for s in other.values() for d in best)
    return out, (PostTime if not_site else str)(f"{at:%d.%m.%Y %H:%M}")


def last_update(users) -> str:
    """Час «Оновлено ДТЕК» (або «Оновлено» — із каналу) з останнього збереженого графіка (він спільний для всіх)."""
    for u in users:
        m = re.search(r"Оновлено( ДТЕК)?: (\d[^<]*)</i>", u["last_text"] or "")
        if m:
            return m[2] if m[1] else PostTime(m[2])
    return ""


def streets_to_ask(checked, users, fixes, now) -> set:
    """Які вулиці питати в ДТЕК: нові адреси + кілька найдавніше перевірених (раптом змінилась група).
    Для решти активних беремо збережену групу — графік усіх груп і так є на сторінці."""
    need = {u["street"] for u in users if u["state"] == "pending" or not u["grp"]}
    need |= {k.split("|", 1)[0] for k in fixes}  # будинки з ручною групою — щоразу звіряємо з сайтом
    stale = sorted(
        (s for s in {u["street"] for u in users if u["state"] == "active"} - need
         if s not in checked or datetime.fromisoformat(checked[s]) < now - REFRESH_AFTER),
        key=lambda s: checked.get(s, ""),
    )
    return need | set(stale[:REFRESH_PER_RUN])


def wait_text(u) -> str:
    return (f"📍 <b>{html.escape(u['street'])}, {html.escape(u['house'])}</b>\n\n"
            "⏳ Сайт ДТЕК зараз недоступний для бота, тому перевірка адреси затримується. "
            "Адресу збережено, я напишу, щойно буде результат.")


def not_found_text(u) -> str:
    """Вулиця в Yasno є, а будинку немає: можливо, помилка в номері. Вулиці теж немає — звичайне «затримується»."""
    number = re.match(r"\d*", norm_house(u["house"]))[0]
    near = [h for h in (yasno_houses(u["street"], number) if number else []) if re.match(rf"{number}(\D|$)", h)]
    some = near or yasno_houses(u["street"])
    if not some:
        return wait_text(u)
    return (f"🤔 Поки не знайшов будинок <b>{html.escape(u['house'])}</b> на {html.escape(u['street'])}.\n"
            f"{'Схожі' if near else 'Є, наприклад'}: {html.escape(', '.join(some[:15]))}\n\n"
            "Якщо серед них є ваш, введіть його номер через /address. "
            "Якщо ні, нічого не робіть: я перевірю адресу пізніше й напишу.")


def not_told(db, waiting, seen) -> dict:
    """Нові адреси, які не перевірити, бо сайт не пускає: кому про це ще не писали.
    meta wait_told:<chat> = «вулиця|будинок», а якщо Yasno відповіло, що такого будинку немає, — ще «|?» у кінці.
    -> {chat_id: (користувач, позначка)}"""
    if not waiting:
        return {}
    told = {r["key"][10:]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'wait_told:%'")}
    out = {}
    for u in waiting:
        addr, old = f"{u['street']}|{u['house']}", told.get(str(u["chat_id"]))
        mark = addr + "|?" if addr_key(u) in seen else addr
        if old != mark and old != addr + "|?":
            out[u["chat_id"]] = (u, mark)
    return out


def tell_admin_waiting(u):
    tg_send(ADMIN_ID, f"⏳ Нова адреса чекає: <b>{html.escape(u['street'])}, {html.escape(u['house'])}</b>. "
                      "У Yasno її немає. Закріпити групу: /group_fix")


def confirm_address(u, resp, days_of, update, fixes, kb, sv_target, note=None, refused=False):
    """Нова адреса: чи є такий будинок на сайті ДТЕК.
    -> (зміни для users, повідомлення, графік, чи познайомили зі Світлоботом)"""
    street, house = u["street"], u["house"]
    houses = resp.get("data") or {}
    if not houses:
        return {"state": "awaiting_street"}, [
            (f"😕 Не вдалося знайти вулицю «{html.escape(street)}» на сайті ДТЕК.\n\n"
             "Введіть назву вулиці ще раз.", None)], {}, False
    key = find_house(houses, house)
    if key is None:
        sim = ", ".join(similar_houses(houses, house))
        return {"state": "awaiting_house"}, [
            (f"😕 Будинок <b>{html.escape(house)}</b> не знайдено на {html.escape(street)}.\n\n"
             f"Є, наприклад: {html.escape(sim)}\n\nВведіть номер будинку ще раз.", None)], {}, False

    groups = houses[key].get("sub_type_reason") or []
    grp = fixes.get(f"{street}|{key}") or (groups[0] if groups else "")
    days = days_of(grp) if grp else {}
    new = {"state": "active", "house": key, "grp": grp, "last_days": json.dumps(days), "last_text": None}
    if not grp:
        return new, [(f"✅ Адресу знайдено: {html.escape(street)}, {html.escape(key)}\n\n"
                      "⚠️ Але ДТЕК не вказує для цього будинку групу відключень, "
                      "тому графік відстежити не вийде.", kb)], days, False

    row = {**u, "house": key, "grp": grp}
    new["last_text"] = status_text(row, days, update, refused=refused)  # без позначки: на кнопці «Графік» її додає воркер
    msgs = [(f"✅ <b>Адресу підтверджено!</b>\n📍 {html.escape(street)}, {html.escape(key)} · "
             f"група {html.escape(group_name(grp))}\n\n"
             "🔔 Я напишу, коли графік на сьогодні зміниться або з'явиться графік на завтра.", kb),
            (status_text(row, days, update, note, refused), kb)]
    if u["warn"] is None:  # перша реєстрація — один раз пропонуємо попередження
        msgs.append((OFFER_TEXT, OFFER_KEYBOARD))
        new["warn"] = 0
    # адреса з увімкненим Світлоботом — один раз знайомимо
    src = sv_target["by_addr"].get((street, key)) if sv_target else None
    met = bool(src and src.get("introNew") and u["chat_id"] not in sv_target["muted"]
               and u["chat_id"] not in sv_target["intro"])
    if met:
        msgs.append((src["introNew"], SVITLO_MUTE_KB))
    return new, msgs, days, met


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

    now = datetime.now(KYIV)
    fixes = group_fixes(db)
    marks = {r["key"]: r["value"] for r in db.q("SELECT key, value FROM meta WHERE key LIKE 'street:%' OR key LIKE 'line:%' OR key IN ('site_refused', 'site_empty', 'yasno_seen')")}
    refused_at, known_empty = marks.pop("site_refused", None), bool(marks.pop("site_empty", None))
    query = streets_to_ask({k[7:]: v for k, v in marks.items() if k.startswith("street:")}, users, fixes, now)
    log(f"Користувачів: {len(users)} (нових адрес: {len(pending)}), запитів вулиць до ДТЕК: {len(query)}")

    site, refused = read_site(db, query, {u["street"] for u in pending}, refused_at, known_empty, now)
    fact = site.get("fact") or {}
    if not fact:
        raise RuntimeError("На сторінці не знайдено графік (DisconSchedule.fact)")
    backup, backup_update = (None, None) if fact.get("data") else backup_schedules(db, users, now)
    on_site = bool(fact.get("data"))  # графік саме із сайту, а не із запасного джерела
    no_schedule = not fact.get("data") and not backup  # сторінка справна, але графіка ДТЕК ще не виклав
    gone = bool(site.get("gone"))
    if gone and not refused:
        log("⚠️ На сторінці ДТЕК немає блоку графіка й пошуку адреси — працюємо з останнім відомим графіком")
    elif no_schedule and not refused:
        log("Графіка на сайті ДТЕК поки немає — працюємо без нього")
    update = backup_update or fact.get("update") or last_update(users)
    houses_by_street = {s: r for s, r in (site.get("houses") or {}).items() if not r.get("error")}
    for s, r in (site.get("houses") or {}).items():
        if r.get("error"):
            code = re.match(r"HTTP \d+", r["error"])
            log(f"Помилка запиту вулиці ({code[0] if code else 'без відповіді'}, {len(r['error'])} симв.)")

    streets = flatten_streets(site.get("allStreets"))
    if streets:
        sync_streets(db, streets)
    elif not refused:
        log("⚠️ Список вулиць на сторінці не знайдено")

    emergency, bc_raw, banner_raw, was_gone = state_from_db(db)
    note = schedule_note(emergency)
    if emergency:
        log("Аварійний режим: графіки не діють — попередження вимкнено")

    known = known_schedules(users) if no_schedule else {}

    def days_of(group):
        if backup:
            return backup.get(group, {})
        return known.get(group, {}) if no_schedule else days_for(fact, group)

    outbox, updates = {}, {}
    pin_jobs = {}
    waiting = []  # нові адреси, які не перевірити, бо сайт не пускає
    lines, lines_new, asked = lines_of(marks), {}, set()  # будинки з двома лініями: вибір людей
    seen = yasno_seen(marks.get("yasno_seen"), now) if gone and pending else {}
    seen_before = dict(seen)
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

        line = line_for(lines, u)

        if u["state"] == "pending":
            if line:
                grp = line_group(line, fixes, street)
                if not grp:
                    continue  # чекаємо, поки людина вибере лінію кнопкою
                resp = {"data": {line["house"]: {"sub_type_reason": [grp]}}}
            elif gone:
                resp = house_without_block(u, resp, users, fixes, seen, now, lines)
            if resp is None:  # помилка запиту — спробуємо наступного разу
                if refused:
                    waiting.append(u)
                continue
            homes = resp.get("data") or {}
            key = find_house(homes, house) if homes else None
            groups = list(dict.fromkeys(homes[key].get("sub_type_reason") or [])) if key else []
            if len(groups) > 1:  # питаємо завжди: закріплена група може бути не для цієї лінії
                outbox[cid] = [ask_line(street, key, groups, days_of, emergency)]
                lines_new[cid] = {"addr": f"{street}|{house}", "house": key, "groups": groups}
                asked.add(cid)
                continue
            new, outbox[cid], days, met_svitlo = confirm_address(u, resp, days_of, update, {} if line else fixes, kbs[cid], sv_target, note, refused)
            upd(u, **new)
            if line:  # адреса тепер із номером, як у списку будинків
                lines_new[cid] = {**line, "addr": f"{street}|{new['house']}"}
            if new["state"] == "active":
                log(f"{anon(cid)}: адресу підтверджено ({group_name(new['grp']) or 'без групи'})")
                if new["grp"] and pin_eligible(cid):
                    pin_jobs[cid] = ({**u, "house": new["house"], "grp": new["grp"]}, days)
                if met_svitlo:
                    sv_intro_new.append(cid)
            continue

        # ---------- активний: пошук змін
        grp = u["grp"]
        site_grp = None
        if not on_site:
            resp = None  # групу уточнимо, коли буде графік: показати зміну зараз нема на чому
        if resp is not None:  # вулицю щойно перепитали — уточнюємо групу
            houses = resp.get("data") or {}
            key = find_house(houses, house)
            if key is None:
                log(f"{anon(cid)}: будинок зник зі списку ДТЕК — лишаю збережену групу")
            else:
                groups = houses[key].get("sub_type_reason") or []
                grp = groups[0] if groups else ""
                site_grp = grp
        if fixes.get(f"{street}|{house}") and not no_schedule:
            if site_grp:
                fix_site[f"{street}|{house}"] = site_grp
            grp = fixes[f"{street}|{house}"]
        if line:  # лінію вибрала сама людина: ні сайт, ні /group_fix її не змінюють
            grp = line_group(line, fixes, street) or grp
        if not grp:
            continue

        old_days = json.loads(u["last_days"] or "{}")
        # графік зник із сайту посеред дня — лишаємо останній відомий
        days = {d: v for d, v in old_days.items() if d >= today_tomorrow()[0][0]} if no_schedule else days_of(grp)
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

        text = status_text({**u, "grp": grp}, days, update, refused=refused)
        if pin_eligible(cid):
            pin_jobs[cid] = ({**u, "grp": grp}, days)
        if blocks:
            outbox[cid] = [("\n\n".join([header_html(" · ".join(titles), street, house, grp)]
                                        + ([note] if note else []) + blocks + [footer_html(update)]), kbs[cid], quiet)]
        keep = {d: v for d, v in {**old_days, **days}.items() if d >= today_tomorrow()[0][0]}
        if keep != old_days or text != u["last_text"] or grp != u["grp"]:
            upd(u, grp=grp, last_days=json.dumps(keep), last_text=text)

        # ---------- попередження за 30 хв до перемикання (якщо ввімкнено й графіки діють)
        if u["warn"] == 1 and not emergency:
            fact_on = (sv_fact["by_addr"].get((street, house))
                       if sv_fact and cid not in sv_fact["muted"] else None)
            msgs, last, skipped = warnings_for(days, now, u["warned"] or "", fact_on, changed=bool(blocks))
            if msgs:
                outbox.setdefault(cid, []).extend((text, kbs[cid], quiet) for text in msgs)
            warned_n += len(msgs)
            skipped_n += skipped
            if last != (u["warned"] or ""):
                upd(u, warned=last)

    waiting = not_told(db, waiting, seen)
    outbox.update({cid: [(not_found_text(u) if mark.endswith("|?") else wait_text(u), None)] for cid, (u, mark) in waiting.items()})

    # ---------- повідомлення адміна всім активним (/broadcast)
    broadcast = json.loads(bc_raw) if bc_raw else None
    bc_ids = [u["chat_id"] for u in broadcast_targets(broadcast, users)] if broadcast else []
    by_id = {u["chat_id"]: u for u in users}
    for cid in bc_ids:
        days_json = (updates.get(cid) or by_id[cid])["last_days"]
        outbox.setdefault(cid, []).append((broadcast_text(broadcast, days_json, now, by_id[cid]["warn"]), kbs[cid]))

    # ---------- розсилка (паралельно) і одне пакетне оновлення бази
    if outbox or pin_jobs:
        ensure_writable(db)
    save_lines(db, {c: lines_new.pop(c) for c in asked})  # до надсилання: кнопку можуть натиснути одразу
    results = send_all(outbox)
    forget_lines(db, [c for c in asked if results.get(c) != "ok"])
    if broadcast:
        broadcast_done(db, broadcast, bc_raw, bc_ids, results)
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
    save_lines(db, {c: v for c, v in lines_new.items() if results.get(c) == "ok"})
    if asked:
        log(f"Будинки з двома лініями: попросили вибрати групу {len(asked)}")
    told = [{"k": f"wait_told:{c}", "v": mark} for c, (_, mark) in waiting.items() if results.get(c) == "ok"]
    if told:
        db.q("INSERT INTO meta (key, value) SELECT json_extract(j.value, '$.k'), json_extract(j.value, '$.v') "
             "FROM json_each(?) j WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             json.dumps(told, ensure_ascii=False))
        log(f"Нові адреси чекають на сайт: написали про це {len(told)}")
        for c, (u, mark) in waiting.items():
            if ADMIN_ID and mark.endswith("|?") and results.get(c) == "ok":
                tell_admin_waiting(u)
    try:
        if on_site:
            group_fix_after(db, fixes, fix_site, houses_by_street)
    except Exception as e:
        log(f"Ручна група: помилка {type(e).__name__}: {e}")
    try:
        jobs = {c: j for c, j in pin_jobs.items() if results.get(c) in (None, "ok")}
        pinned_n = pin_all(db, jobs, update, note, refused)
        if pinned_n:
            log(f"Закріплений графік оновлено: {pinned_n}")
    except Exception as e:  # закріплене повідомлення ніколи не має ламати основну перевірку
        log(f"Закріплений графік: помилка {type(e).__name__}: {e}")
    delivered = [c for c in sv_intro_new if results.get(c) == "ok"]
    if delivered:
        db.q("INSERT INTO meta (key, value) SELECT 'svitlo_intro:' || j.value, '1' FROM json_each(?) j "
             "WHERE true ON CONFLICT(key) DO UPDATE SET value = '1'", json.dumps(delivered))
        log(f"Світлобот: знайомство новим мешканцям — {len(delivered)}")

    try:
        worker_report(db, now)
    except Exception as e:
        log(f"Звіт воркера: помилка {type(e).__name__}: {e}")

    try:
        site_back_watch(db, gone and not refused, on_site, was_gone, emergency)
    except Exception as e:
        log(f"Стан сайту: помилка {type(e).__name__}: {e}")

    try:
        if site.get("banner") or not gone:  # разом із блоком міг зникнути й банер — це не «банер прибрали»
            banner_watch(db, site.get("banner"), banner_raw, now)
    except Exception as e:  # банер ніколи не має ламати основну перевірку
        log(f"Банер: помилка {type(e).__name__}: {e}")

    if seen != seen_before:
        db.q("INSERT INTO meta (key, value) VALUES ('yasno_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", json.dumps(seen))
    if query and on_site:
        db.q("INSERT INTO meta (key, value) SELECT 'street:' || j.value, ? FROM json_each(?) AS j WHERE true "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             now.isoformat(timespec="seconds"), json.dumps(sorted(houses_by_street), ensure_ascii=False))

    ok = sum(st == "ok" for st in results.values())
    log(f"Готово за {time.monotonic() - started:.0f} с. Надіслано: {ok} користувачам "
        f"(попереджень: {warned_n}{f', пропущено за Світлоботом: {skipped_n}' if skipped_n else ''}), оновлено записів: {len(updates)}. Оновлено ДТЕК: {update}")
    return BLOCK_GONE if refused or (gone and not emergency) else 0  # в аварійному режимі ДТЕК прибирає графік навмисно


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
    sys.exit(0 if code == BLOCK_GONE else code)
