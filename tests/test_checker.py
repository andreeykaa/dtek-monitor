"""
Тести перевірки графіка (checker/check.py).
Запуск: python -m unittest discover -s tests -v

Сайт ДТЕК, Telegram і базу D1 замінено заглушками (D1 — SQLite у пам'яті),
час «заморожено», щоб перевіряти попередження за 30 хв.
"""

import json
import os
import re
import sqlite3
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "checker"))
os.environ.update(CLOUDFLARE_API_TOKEN="x", CLOUDFLARE_ACCOUNT_ID="x", TELEGRAM_BOT_TOKEN="x", HEALTHCHECK_URL="")
import check  # noqa: E402

# Bot API для закріпленого графіка — заглушка за замовчуванням (жодних мережевих запитів у тестах)
TG_CALLS = []


def fake_tg_api(method, payload):
    TG_CALLS.append((method, payload))
    if method == "sendMessage":
        return {"ok": True, "result": {"message_id": 100 + len(TG_CALLS)}}
    if method == "getChat":
        return {"ok": True, "result": {"pinned_message": {"message_id": FAKE_PINNED[0]}}}
    return {"ok": True, "result": True}


FAKE_PINNED = [None]
check.tg_api = fake_tg_api

K = check.KYIV
DAY = datetime(2026, 11, 17, tzinfo=K)  # вівторок
SCHEMA = (ROOT / "worker" / "schema.sql").read_text(encoding="utf-8")

# сьогодні: світло до 13:00, 13–18 немає, 18–22 є, 22–24 немає
TODAY = ["yes"] * 13 + ["no"] * 5 + ["yes"] * 4 + ["no"] * 2


def plain(text):
    return re.sub(r"<[^>]+>", "", text).replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")


class FrozenDT(datetime):
    NOW = DAY

    @classmethod
    def now(cls, tz=None):
        return cls.NOW


class CheckerTest(unittest.TestCase):
    def setUp(self):
        self.con = sqlite3.connect(":memory:", check_same_thread=False)
        self.con.row_factory = sqlite3.Row
        self.con.executescript(SCHEMA)
        con = self.con

        class FakeD1:
            def q(self, sql, *p):
                cur = con.execute(sql, p)
                con.commit()
                return [dict(r) for r in cur.fetchall()] if cur.description else []

        self.sent = []
        self.fail_for = {}   # chat_id -> 'blocked' | 'error'
        self.today, self.tomorrow = TODAY, None
        self.houses = {"7": {"sub_type_reason": ["GPV33.1"]}}
        self.banner = None

        def fake_send(cid, text, keyboard=None, silent=False):
            self.sent.append({"cid": cid, "text": plain(text), "kb": keyboard, "silent": silent})
            return self.fail_for.get(cid, "ok")

        def fake_site(streets):
            ts0, ts1 = int(DAY.timestamp()), int((DAY + timedelta(days=1)).timestamp())
            data = {str(ts0): {"GPV33.1": {str(i + 1): v for i, v in enumerate(self.today)},
                               "GPV1.1": {str(i + 1): v for i, v in enumerate(["yes"] * 24)}}}
            if self.tomorrow:
                data[str(ts1)] = {"GPV33.1": {str(i + 1): v for i, v in enumerate(self.tomorrow)}}
            return {"fact": {"data": data, "update": "17.11.2026 10:00"},
                    "allStreets": ["просп. Зразківський", "вул. Хрещатик"],
                    "houses": {s: {"data": self.houses, "updateTimestamp": "12:48 20.11.2026"} for s in streets},
                    "banner": self.banner}

        self.patches = {"D1": check.D1, "tg_send": check.tg_send, "fetch_site": check.fetch_site,
                        "datetime": check.datetime, "log": check.log}
        check.D1, check.tg_send, check.fetch_site = FakeD1, fake_send, fake_site
        check.datetime, check.log = FrozenDT, (lambda m: None)
        self.patches["LIMITER"] = check.LIMITER
        check.LIMITER = check.RateLimiter(100_000)  # у тестах без ліміту Telegram

    def tearDown(self):
        for k, v in self.patches.items():
            setattr(check, k, v)
        self.con.close()

    # ---------------------------------------------------------------- helpers

    def add(self, cid, state="active", warn=0, days=None, house="7", warned=None):
        last = json.dumps({DAY.date().isoformat(): days or TODAY}) if state == "active" else None
        self.con.execute(
            "INSERT INTO users (chat_id, state, street, house, grp, last_days, warn, warned) VALUES (?,?,?,?,?,?,?,?)",
            (cid, state, "просп. Зразківський", house, "GPV33.1" if state == "active" else None, last, warn, warned))
        self.con.commit()

    def run_at(self, h, m, s=30):
        FrozenDT.NOW = DAY + timedelta(hours=h, minutes=m, seconds=s)
        self.sent.clear()
        self.assertEqual(check.main(), 0)
        return self.sent

    def row(self, cid):
        return dict(self.con.execute("SELECT * FROM users WHERE chat_id = ?", (cid,)).fetchone())

    def texts(self, cid=None):
        return [m["text"] for m in self.sent if cid is None or m["cid"] == cid]

    # ---------------------------------------------------------------- адреси

    def test_confirm_address_and_offer(self):
        self.add(1, state="pending", warn=None)
        sent = self.run_at(9, 0)
        self.assertIn("Адресу підтверджено", sent[0]["text"])
        self.assertIn("група 33", sent[0]["text"])
        self.assertIn("Можу попереджати", sent[-1]["text"])
        self.assertEqual([r[0]["text"] for r in sent[-1]["kb"]["inline_keyboard"]],
                         ["⏰ Попереджати про світло", "Ні, дякую"])
        self.assertEqual(self.row(1)["state"], "active")
        self.assertEqual(self.row(1)["warn"], 0)
        # повторне підтвердження (зміна адреси) — без пропозиції
        self.con.execute("UPDATE users SET state = 'pending' WHERE chat_id = 1")
        self.con.commit()
        self.run_at(9, 10)
        self.assertIn("Адресу підтверджено", self.texts(1)[0])
        self.assertFalse(any("Можу попереджати" in t for t in self.texts()))

    def _svitlo_live(self, muted=()):
        at = DAY.astimezone(timezone.utc).isoformat()
        rows = [("svitlo_sources", json.dumps([{"id": "h4", "channel": "h4", "kind": "near", "label": "вул. Зразківська, 4", "live": True,
                         "targets": [{"street": "просп. Зразківський", "house": "7"}],
                         "introNew": "💡 <b>Для вашого будинку є фактичні дані про світло</b>\\n\\nна вул. Зразківська, 4"}])),
                ("svitlo_status:h4", json.dumps({"at": at, "ok": True}))]
        rows += [(f"svitlo_mute:{c}", "1") for c in muted]
        self.con.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", rows)
        self.con.commit()

    def test_svitlo_intro_for_new_resident(self):
        self.add(1, state="pending", warn=None)
        self.add(2, state="pending", house="9")      # інша адреса
        self.add(3, state="pending", warn=None)
        self._svitlo_live(muted=[3])                 # 3 раніше відмовився
        sent = self.run_at(9, 0)
        t1 = self.texts(1)
        self.assertIn("Для вашого будинку є фактичні дані про світло", t1[-1])
        self.assertIn("на вул. Зразківська, 4", t1[-1])
        self.assertIn("Можу попереджати", t1[-2])     # знайомство — після пропозиції попереджень
        kb = [m for m in sent if m["cid"] == 1][-1]["kb"]
        self.assertEqual(kb["inline_keyboard"][0][0]["callback_data"], "sv:mute")
        self.assertFalse(any("фактичні дані" in t for t in self.texts(2) + self.texts(3)))
        # повторне підтвердження адреси — знайомство вже було
        self.con.execute("UPDATE users SET state = 'pending' WHERE chat_id = 1")
        self.con.commit()
        self.run_at(9, 10)
        self.assertFalse(any("фактичні дані" in t for t in self.texts(1)))

    def test_no_svitlo_intro_when_not_live(self):
        self.add(1, state="pending", warn=None)
        self.run_at(9, 0)
        self.assertFalse(any("фактичні дані" in t for t in self.texts(1)))

    def test_house_not_found(self):
        self.add(1, state="pending", house="99")
        self.run_at(9, 0)
        self.assertIn("не знайдено", self.texts(1)[0])
        self.assertEqual(self.row(1)["state"], "awaiting_house")

    def test_house_number_variants(self):
        self.houses = {"7-А": {"sub_type_reason": ["GPV33.1"]}}
        self.add(1, state="pending", house="7а")
        self.run_at(9, 0)
        self.assertEqual(self.row(1)["house"], "7-А")

    # ---------------------------------------------------------------- графік

    def test_no_changes_no_messages(self):
        self.add(1)
        self.assertEqual(self.run_at(9, 0), [])

    def test_schedule_change_and_tomorrow(self):
        self.add(1)
        self.today = ["yes"] * 14 + ["no"] * 4 + ["yes"] * 4 + ["no"] * 2
        self.run_at(9, 0)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        self.assertIn("🔄\n⏪ Відключення 13:00–18:00 почнеться пізніше — о 14:00\n\n🟢", self.texts(1)[0])
        self.assertNotIn("Раніше без світла", self.texts(1)[0])
        self.tomorrow = ["yes"] * 24
        self.run_at(9, 10)
        self.assertIn("З'явився графік на завтра", self.texts(1)[0])
        self.assertEqual(self.run_at(9, 20), [])  # без дублів

    # ---------------------------------------------------------------- попередження

    def test_warnings_full_day(self):
        self.add(1, warn=1)
        self.add(2, warn=0)
        got = []
        for h in range(12, 24):
            for m in range(0, 60, 10):
                for msg in self.run_at(h, m):
                    self.assertEqual(msg["cid"], 1)  # користувач без попереджень нічого не отримує
                    got.append((f"{h:02d}:{m:02d}", msg["text"]))
        self.assertEqual([t for t, _ in got], ["12:30", "17:30", "21:30"])
        self.assertEqual(got[0][1], "🔴 13:00 — вимкнення світла за графіком\n"
                                    "Залишилось 30 хв · світла не буде до 18:00 (5 год)")
        self.assertEqual(got[1][1], "🟢 18:00 — увімкнення світла за графіком\n"
                                    "Залишилось 30 хв · світло буде до 22:00 (4 год)")
        self.assertIn("світла не буде до кінця доби", got[2][1])

    def _svitlo(self, on, live=True, muted=(), mins_ago=1, at_h=12, at_m=30):
        at = (DAY + timedelta(hours=at_h, minutes=at_m - mins_ago)).astimezone(timezone.utc).isoformat()
        rows = [("svitlo_sources", json.dumps([{"id": "h4", "channel": "h4", "kind": "near", "label": "вул. Зразківська, 4", "live": live,
                         "targets": [{"street": "просп. Зразківський", "house": "7"}],
                         "introNew": "💡 <b>Для вашого будинку є фактичні дані про світло</b>\\n\\nна вул. Зразківська, 4"}])),
                ("svitlo_status:h4", json.dumps({"at": at, "ok": True})),
                ("svitlo:h4", json.dumps({"id": 1, "on": on}))]
        rows += [(f"svitlo_mute:{c}", "1") for c in muted]
        self.con.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", rows)
        self.con.commit()

    def test_svitlo_skips_warning_if_already_happened(self):
        self.add(1, warn=1)
        self.add(2, warn=1)
        self._svitlo(on=False, muted=[2])          # світла вже немає; користувач 2 відмовився від Світлобота
        self.run_at(12, 30)
        self.assertEqual(self.texts(1), [])        # «вимкнення о 13:00» вже сталося — не надсилаємо
        self.assertIn("13:00 — вимкнення", self.texts(2)[0])
        self.assertEqual(self.run_at(12, 40), [])  # і пізніше теж не надсилаємо

    def test_svitlo_does_not_skip_if_not_live_or_stale(self):
        self.add(1, warn=1)
        self._svitlo(on=False, live=False)
        self.run_at(12, 30)
        self.assertIn("13:00 — вимкнення", self.texts(1)[0])

    def test_svitlo_stale_data_ignored(self):
        self.add(1, warn=1)
        self._svitlo(on=False, mins_ago=30)
        self.run_at(12, 30)
        self.assertIn("13:00 — вимкнення", self.texts(1)[0])

    def test_missed_check_and_no_duplicates(self):
        self.add(1, warn=1)
        self.run_at(12, 40)
        self.assertIn("Залишилось 20 хв", self.texts(1)[0])
        self.assertEqual(self.run_at(12, 41), [])
        self.assertEqual(self.run_at(12, 50), [])

    def test_too_late(self):
        self.add(1, warn=1)
        self.assertEqual(self.run_at(12, 56), [])

    def test_schedule_changed_shortly_before(self):
        self.add(1, warn=1, days=["yes"] * 14 + ["no"] * 4 + ["yes"] * 4 + ["no"] * 2)
        self.run_at(12, 50)
        t = self.texts(1)
        self.assertIn("Змінився графік", t[0])
        self.assertIn("Залишилось 10 хв · графік щойно змінився", t[1])

    def test_half_hours_and_short_window(self):
        self.today = ["yes"] * 13 + ["first"] + ["no"] * 4 + ["second"] + ["no"] * 5
        self.add(1, warn=1, days=self.today)
        self.run_at(17, 30)
        self.assertIn("світло буде до 18:30 (30 хв)", self.texts(1)[0])

    def test_midnight(self):
        self.tomorrow = ["no", "no"] + ["yes"] * 22
        self.add(1, warn=1)
        self.con.execute("UPDATE users SET last_days = ? WHERE chat_id = 1", (json.dumps(
            {DAY.date().isoformat(): TODAY, (DAY + timedelta(days=1)).date().isoformat(): self.tomorrow}),))
        self.con.commit()
        self.run_at(21, 30)
        self.assertIn("світла не буде до 02:00 завтра (4 год)", self.texts(1)[0])

    def test_switch_at_midnight(self):
        self.today, self.tomorrow = ["yes"] * 20 + ["no"] * 4, ["yes"] * 24
        self.add(1, warn=1, days=self.today)
        self.con.execute("UPDATE users SET last_days = ? WHERE chat_id = 1", (json.dumps(
            {DAY.date().isoformat(): self.today, (DAY + timedelta(days=1)).date().isoformat(): self.tomorrow}),))
        self.con.commit()
        self.run_at(23, 30)
        self.assertTrue(self.texts(1)[0].startswith("🟢 00:00 (завтра) — увімкнення"))

    def test_quiet_night(self):
        self.today = ["no", "no"] + ["yes"] * 5 + ["no"] + ["yes"] * 16
        self.add(1, warn=1, days=self.today)
        self.run_at(1, 30)
        self.assertTrue(self.sent[0]["silent"])
        self.run_at(7, 30)
        self.assertFalse(self.sent[0]["silent"])

    def test_keyboard_reflects_setting(self):
        self.add(1, warn=1)
        self.add(2, warn=0)
        self.today = ["yes"] * 14 + ["no"] * 4 + ["yes"] * 4 + ["no"] * 2
        self.run_at(9, 0)
        kb = {m["cid"]: m["kb"]["keyboard"][-1][0]["text"] for m in self.sent}
        self.assertEqual(kb, {1: "🔕 Не попереджати про світло", 2: "⏰ Попереджати про світло"})

    # ---------------------------------------------------------------- доставка

    def test_undelivered_retried_next_time(self):
        self.add(1, warn=1)
        self.fail_for[1] = "error"
        self.run_at(12, 30)
        self.assertIsNone(self.row(1)["warned"])
        self.fail_for.clear()
        self.run_at(12, 40)
        self.assertIn("Залишилось 20 хв", self.texts(1)[0])

    def test_blocked_user_unsubscribed(self):
        self.add(1)
        self.fail_for[1] = "blocked"
        self.today = ["yes"] * 24
        self.run_at(9, 0)
        self.assertEqual(self.row(1)["state"], "stopped")

    def test_telegram_network_errors_retried(self):
        calls = []

        def flaky(url, data=None, headers=None, method=None):
            calls.append(1)
            if len(calls) < 3:
                raise ConnectionResetError(104, "Connection reset by peer")
            return {"ok": True}

        orig_http, orig_sleep = check.http_json, check.time.sleep
        check.http_json, check.time.sleep = flaky, (lambda s: None)
        try:
            self.assertEqual(self.patches["tg_send"](1, "x"), "ok")
            self.assertEqual(len(calls), 3)
        finally:
            check.http_json, check.time.sleep = orig_http, orig_sleep

    # ---------------------------------------------------------------- розсилка

    def test_broadcast(self):
        self.add(42)
        self.add(1)
        self.con.execute("INSERT INTO users (chat_id, state) VALUES (3, 'stopped')")
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)",
                         (json.dumps({"html": "📢 Тест", "admin": 42}),))
        self.con.commit()
        self.run_at(9, 0)
        self.assertEqual(sorted(m["cid"] for m in self.sent if m["text"] == "📢 Тест"), [1, 42])
        self.assertIn("Розсилку надіслано: 2 з 2", self.texts(42)[-1])
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'broadcast'").fetchone()[0], 0)

    def test_broadcast_house(self):
        self.add(42)
        self.add(1)
        self.add(2, house="9")
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)",
                         (json.dumps({"html": "🏠 Сусідам", "admin": 42,
                                      "to": {"street": "просп. Зразківський", "house": "7"}}),))
        self.con.commit()
        self.run_at(9, 0)
        self.assertEqual(sorted(m["cid"] for m in self.sent if m["text"] == "🏠 Сусідам"), [1, 42])
        self.assertIn("Розсилку надіслано: 2 з 2", self.texts(42)[-1])

    # ---------------------------------------------------------------- навантаження

    def test_many_users_few_db_queries(self):
        for i in range(300):
            self.add(1000 + i, warn=i % 2)
        calls = []
        orig = check.D1.q

        def counting(self_, sql, *p):
            calls.append(sql)
            return orig(self_, sql, *p)

        check.D1.q = counting
        self.tomorrow = ["yes"] * 24
        self.run_at(12, 30)
        self.assertLessEqual(len(calls), 15)  # +спостереження (стан, журнал, банер)
        self.assertEqual(len(self.sent), 300 + 150)  # графік на завтра всім + попередження половині

    # ---------------------------------------------------------------- тихе спостереження

    def obs(self):
        return [dict(r) for r in self.con.execute(
            "SELECT street, house, type, sub_type, start_date, end_date FROM outage_log ORDER BY id")]

    def test_observation_off_by_default(self):
        self.add(1)
        self.run_at(11, 0)
        self.assertEqual(self.obs(), [])

    def test_observation_logs_only_changes_and_sends_nothing(self):
        self.patches["OBSERVE"] = check.OBSERVE
        check.OBSERVE = True
        self.add(1)
        self.run_at(11, 0)
        self.assertEqual(len(self.obs()), 1)          # перший знімок: стан «порожньо»
        self.assertEqual(self.obs()[0]["sub_type"], "")
        emergency = {"type": "2", "start_date": "11:45 20.11.2026", "end_date": "16:11 20.11.2026",
                     "sub_type": "Екстренні відключення (Аварійне без застосування графіку погодинних відключень)"}
        self.houses = {"7": {"sub_type_reason": ["GPV33.1"], **emergency}}
        self.banner = "Шановні клієнти! В інших районах столиці діють екстрені відключення."
        sent = self.run_at(11, 50)
        self.assertEqual(sent, [])                    # людям — нічого
        log = self.obs()
        self.assertEqual(len(log), 3)                 # зміна будинку + банер
        self.assertEqual(log[1]["type"], "2")
        self.assertEqual(log[1]["end_date"], "16:11 20.11.2026")
        self.assertEqual(log[2]["street"], "*")
        self.run_at(12, 0)
        self.assertEqual(len(self.obs()), 3)          # без змін — без записів
        self.houses["7"]["end_date"] = "18:00 20.11.2026"
        self.run_at(12, 10)
        self.assertEqual(self.obs()[-1]["end_date"], "18:00 20.11.2026")
        self.houses = {"7": {"sub_type_reason": ["GPV33.1"]}}
        self.run_at(16, 20)
        self.assertEqual(self.obs()[-1]["type"], "")  # відключення зникло

    def test_observation_failure_does_not_break_check(self):
        self.patches["OBSERVE"] = check.OBSERVE
        check.OBSERVE = True
        self.add(1)
        orig = check.observe
        check.observe = lambda *a: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            self.run_at(9, 0)                         # main() повертає 0 — перевірка жива
        finally:
            check.observe = orig


if __name__ == "__main__":
    unittest.main()


# ------------------------------------------------------------ банер ДТЕК (пробний режим)

NORMAL = ("Шановні клієнти! За наказом НЕК Укренерго 17.11 діють стабілізаційні відключення електроенергії. "
          "Будь ласка, розумно споживайте електроенергію — це допоможе зменшити навантаження на мережу "
          "та уникнути екстрених відключень.")
NORMAL2 = ("Шановні клієнти! За наказом НЕК Укренерго 17.11 діють стабілізаційні відключення електроенергії. "
           "Індивідуальні графіки за адресою доступні на сайті.")
EMERG = ("Шановні клієнти! За наказом НЕК Укренерго введені екстрені відключення електроенергії. Графіки "
         "відключень при цьому не діють. Будь ласка, розумно споживайте електроенергію, якщо вона у вас "
         "наразі є, щоб допомогти стабілізувати систему.")
ACCID = ("Шановні клієнти! За наказом НЕК Укренерго 17.11 діють стабілізаційні відключення електроенергії. "
         "Через аварію в мережі знеструмлені частково Солом'янський, Оболонський райони. Тут графіки не діють.")
ATTACK = ("Шановні клієнти! Через масовану атаку без світла залишилася частина мешканців Печерського "
          "району. В інших районах столиці діють екстрені відключення через пошкодження обладнання.")


ATTACK2 = ("Шановні клієнти! Через атаку на енергообʼєкти в столиці зафіксовано аварійні відключення світла, "
           "через це стабілізаційні графіки не діють. Енергетики вже працюють, щоб якомога швидше покращити "
           "ситуацію і повернути світло.")


class GroupFixTest(CheckerTest):
    K = "просп. Зразківський|7"

    def setUp(self):
        super().setUp()
        self.patches["ADMIN_ID"] = check.ADMIN_ID
        check.ADMIN_ID = "999"

    def fix(self, val):
        self.con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('group_fix', ?)", (json.dumps(val),))
        self.con.commit()

    def meta(self, key):
        r = self.con.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return r[0] if r else None

    def test_without_fix_site_group_wins(self):
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.add(1)
        self.con.execute("DELETE FROM meta WHERE key LIKE 'street:%'")
        self.run_at(10, 0)
        self.assertIn("Змінилась група (33 → 1)", self.texts(1)[0])
        self.assertEqual(self.row(1)["grp"], "GPV1.1")

    def test_fix_keeps_group(self):
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.add(1)
        self.fix({self.K: "GPV33.1"})
        self.run_at(10, 0)
        self.assertEqual(self.texts(1), [])
        self.assertEqual(self.row(1)["grp"], "GPV33.1")

    def test_fix_switches_group(self):
        self.houses = {"7": {"sub_type_reason": ["GPV33.1"]}}
        self.add(1)
        self.con.execute("UPDATE users SET grp = 'GPV1.1'")
        self.con.commit()
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.fix({self.K: "GPV33.1"})
        self.run_at(10, 0)
        self.assertIn("Змінилась група (1 → 33)", self.texts(1)[0])
        self.assertEqual(self.row(1)["grp"], "GPV33.1")

    def test_new_user_gets_fixed_group(self):
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.fix({self.K: "GPV33.1"})
        self.add(1, state="pending", warn=None)
        self.run_at(10, 0)
        self.assertIn("група 33", self.texts(1)[0])

    def test_release_returns_site_group(self):
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.add(1)
        self.fix({self.K: None})
        self.run_at(10, 0)
        self.assertIn("Змінилась група (33 → 1)", self.texts(1)[0])
        self.assertEqual(json.loads(self.meta("group_fix")), {})

    def test_site_matches_fix_notifies_admin_once(self):
        self.houses = {"7": {"sub_type_reason": ["GPV33.1"]}}
        self.add(1)
        self.fix({self.K: "GPV33.1"})
        self.run_at(10, 0)
        self.assertEqual(len([t for t in self.texts("999") if "можна зняти" in t]), 1)
        self.run_at(10, 10)
        self.assertEqual(self.texts("999"), [])

class PinTest(CheckerTest):
    ADMIN = "1"

    def setUp(self):
        super().setUp()
        self.patches["ADMIN_ID"] = check.ADMIN_ID
        check.ADMIN_ID = self.ADMIN
        self.patches["PIN_ALL"] = check.PIN_ALL
        check.PIN_ALL = False
        TG_CALLS.clear()
        FAKE_PINNED[0] = None

    def test_all_users_silently(self):
        check.PIN_ALL = True
        self.add(1)
        self.add(2)
        self.run_at(0, 50)
        sends = self.calls("sendMessage")
        self.assertEqual(sorted(p["chat_id"] for p in sends), [1, 2])
        self.assertTrue(all(p["disable_notification"] for p in sends))
        self.assertTrue(all(p["disable_notification"] for p in self.calls("pinChatMessage")))

    def calls(self, method):
        return [p for m, p in TG_CALLS if m == method]

    def test_only_admin_first_run_sends_and_pins(self):
        self.add(1)
        self.add(2)
        self.run_at(10, 0)
        sends = self.calls("sendMessage")
        self.assertEqual([p["chat_id"] for p in sends], [1])
        self.assertTrue(sends[0]["disable_notification"])
        t = plain(sends[0]["text"])
        self.assertTrue(t.startswith("📌 Сьогодні, вівторок, 17.11 — без світла: 13:00–18:00, 22:00–24:00\n📍 просп. Зразківський, 7 · група 33"))
        self.assertIn("🔴 13:00–18:00 · без світла 5 год", t)
        self.assertIn("Графік на завтра ще не опубліковано", t)
        self.assertIn("Оновлено ДТЕК: 17.11.2026 10:00", t)
        self.assertEqual(self.calls("pinChatMessage")[0]["message_id"], 101)
        self.assertEqual(self.sent, [])  # звичайних повідомлень немає

    def test_no_change_no_edit_then_tomorrow_edits(self):
        self.add(1)
        self.run_at(10, 0)
        TG_CALLS.clear()
        self.run_at(10, 10)
        self.assertEqual(TG_CALLS, [])
        FAKE_PINNED[0] = 101
        self.tomorrow = ["no"] * 4 + ["yes"] * 20
        self.run_at(10, 20)
        edits = self.calls("editMessageText")
        self.assertEqual(len(edits), 1)
        self.assertEqual(edits[0]["message_id"], 101)
        t = plain(edits[0]["text"])
        self.assertIn("Завтра, ср 18.11", t)
        self.assertNotIn("Графік на завтра ще не опубліковано", t)
        self.assertEqual(self.calls("sendMessage"), [])
        self.assertEqual(self.calls("pinChatMessage"), [])  # закріплення на місці

    def test_unpinned_is_pinned_again(self):
        self.add(1)
        self.run_at(10, 0)
        TG_CALLS.clear()
        FAKE_PINNED[0] = None  # користувач відкріпив
        self.today = ["yes"] * 24
        self.run_at(10, 10)
        self.assertTrue(plain(self.calls("editMessageText")[0]["text"]).startswith("📌 Сьогодні, вівторок, 17.11 — відключень немає ✅"))
        self.assertEqual(self.calls("pinChatMessage")[0]["message_id"], 101)

    def test_deleted_message_resent(self):
        self.add(1)
        self.run_at(10, 0)
        TG_CALLS.clear()
        orig = check.tg_api

        def api(method, payload):
            if method == "editMessageText":
                TG_CALLS.append((method, payload))
                return {"ok": False, "description": "Bad Request: message to edit not found"}
            return fake_tg_api(method, payload)
        check.tg_api = api
        try:
            self.today = ["yes"] * 24
            self.run_at(10, 10)
        finally:
            check.tg_api = orig
        self.assertEqual(len(self.calls("sendMessage")), 1)
        self.assertEqual(len(self.calls("pinChatMessage")), 1)

    def test_no_today_schedule(self):
        u = {"street": "вул. Х", "house": "1", "grp": "GPV33.1"}
        FrozenDT.NOW = DAY
        self.assertTrue(plain(check.pin_body(u, {})).startswith("📌 Сьогодні, вівторок, 17.11 — графіка немає на сайті ДТЕК"))



SERVICE = ("Шановні клієнти! Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні. "
           "Повідомляйте про відсутність світла в чат-боті Viber або Telegram")


class BannerTest(unittest.TestCase):
    ADMIN = "42"  # як у секреті ADMIN_CHAT_ID
    # спільне оточення з CheckerTest, але без його тестів
    tearDown, add, run_at, texts = CheckerTest.tearDown, CheckerTest.add, CheckerTest.run_at, CheckerTest.texts

    def setUp(self):
        CheckerTest.setUp(self)
        self.patches["ADMIN_ID"] = check.ADMIN_ID
        check.ADMIN_ID = self.ADMIN
        self.add(self.ADMIN)   # адмін — теж користувач (для «Зараз за графіком»)
        self.add(1)

    def test_classify(self):
        self.assertEqual(check.classify_banner(NORMAL), "normal")
        self.assertEqual(check.classify_banner(NORMAL2), "normal")
        self.assertEqual(check.classify_banner(EMERG), "emergency")
        self.assertEqual(check.classify_banner(ATTACK), "emergency")
        self.assertEqual(check.classify_banner(ACCID), "accident")
        self.assertEqual(check.classify_banner("Шановні клієнти! Щось зовсім нове."), "unknown")
        self.assertEqual(check.classify_banner(SERVICE), "service")
        self.assertEqual(check.classify_banner(ATTACK2), "emergency")

    def test_first_run_silent_then_emergency_and_back(self):
        self.banner = NORMAL
        self.run_at(9, 0)
        self.assertEqual([x for x in self.texts(self.ADMIN) if "🏠" not in x], [])  # перший запуск — лише запам'ятовує
        self.banner = NORMAL2
        self.assertEqual(self.run_at(9, 10), [])            # звичайний → звичайний
        self.banner = EMERG
        self.run_at(9, 20)
        t = self.texts(self.ADMIN)
        self.assertEqual(len(t), 1)
        self.assertIn("🧪 Пробний режим", t[0])
        self.assertIn("🚨 Екстрені відключення по Києву", t[0])
        self.assertIn("ДТЕК: «За наказом НЕК Укренерго введені екстрені відключення електроенергії. "
                      "Графіки відключень при цьому не діють.»", t[0])
        self.assertEqual(self.texts(1), [])                 # користувачам нічого
        self.assertEqual(self.run_at(9, 30), [])            # той самий банер — без повторів
        self.banner = NORMAL
        self.run_at(9, 40)
        self.assertIn("✅ Графіки знову діють", self.texts(self.ADMIN)[0])
        self.assertIn("Екстрені відключення скасовано. Зараз за графіком: 🟢 світло є до 13:00.",
                      self.texts(self.ADMIN)[0])

    def test_accident_and_end(self):
        self.banner = NORMAL
        self.run_at(14, 0)
        self.banner = ACCID
        self.run_at(14, 10)
        self.assertIn("⚠️ Аварія в мережі — за даними сайту ДТЕК\n«Через аварію в мережі знеструмлені частково "
                      "Солом'янський, Оболонський райони. Тут графіки не діють.»", self.texts(self.ADMIN)[0])
        self.banner = NORMAL2
        self.run_at(14, 20)
        self.assertIn("✅ Аварію в мережі завершено — за даними сайту ДТЕК\n📅 Графіки знову діють в усіх районах",
                      self.texts(self.ADMIN)[0])

    def test_quote_cleanup(self):
        t = ("Шановні клієнти! \u200bЗа наказом НЕК Укренерго сьогодні діють стабілізаційні відключення "
             "електроенергії. Через аварію в мережі знеструмлений частково Деснянський район. Тут графіки не діють.")
        self.assertEqual(check.banner_quote(t),
                         "Через аварію в мережі знеструмлений частково Деснянський район. Тут графіки не діють.")
        self.assertEqual(check.banner_quote(EMERG), "За наказом НЕК Укренерго введені екстрені відключення "
                         "електроенергії. Графіки відключень при цьому не діють.")

    def test_unknown_only_admin_mode_kept(self):
        self.banner = EMERG
        self.run_at(9, 0)
        self.banner = "Шановні клієнти! Щось зовсім нове."
        self.run_at(9, 10)
        self.assertIn("не розпізнав тип", self.texts(self.ADMIN)[0])
        self.assertNotIn("Пробний режим", self.texts(self.ADMIN)[0])
        self.banner = NORMAL
        self.run_at(9, 20)
        self.assertIn("Екстрені відключення скасовано", self.texts(self.ADMIN)[0])  # режим екстрених зберігся

    def test_site_maintenance_silent_mode_kept(self):
        self.banner = NORMAL
        self.run_at(9, 0)
        self.banner = SERVICE
        self.run_at(9, 10)
        self.assertEqual(self.texts(self.ADMIN), [])
        self.banner = NORMAL
        self.run_at(9, 20)
        self.assertEqual(self.texts(self.ADMIN), [])  # повернення до звичайного — без повідомлень
        self.banner = EMERG
        self.run_at(9, 30)
        self.banner = SERVICE
        self.run_at(9, 40)
        self.assertEqual(self.texts(self.ADMIN), [])
        self.banner = NORMAL
        self.run_at(9, 50)
        self.assertIn("Екстрені відключення скасовано", self.texts(self.ADMIN)[0])  # режим екстрених зберігся

    def test_night_silent(self):
        self.banner = NORMAL
        self.run_at(2, 0)
        self.banner = EMERG
        self.run_at(2, 10)
        self.assertTrue(self.sent[-1]["silent"])

    def test_now_status(self):
        days = {DAY.date().isoformat(): TODAY}
        at = lambda h, m: DAY + timedelta(hours=h, minutes=m)
        self.assertEqual(check.now_status(days, at(22, 10)), "🔴 світла немає до кінця доби")
        days[(DAY + timedelta(days=1)).date().isoformat()] = ["no"] * 2 + ["yes"] * 22
        self.assertEqual(check.now_status(days, at(22, 10)), "🔴 світла немає до 02:00 завтра")
        self.assertEqual(check.now_status(days, at(19, 0)), "🟢 світло є до 22:00")

    def test_reclassify_after_rule_change(self):
        self.banner = NORMAL
        self.run_at(9, 0)
        self.banner = ATTACK2
        # стан, який лишила стара версія правил: текст нерозпізнаний, режим звичайний, без поля cls
        self.con.execute("UPDATE meta SET value = ? WHERE key = 'banner_mode'",
                         (json.dumps({"mode": "normal", "text": ATTACK2}),))
        self.con.commit()
        self.run_at(9, 10)
        self.assertIn("🚨", self.texts(self.ADMIN)[0])
        self.assertEqual(self.run_at(9, 20), [])  # далі без повторів

    def test_title_follows_dtek_wording(self):
        self.assertEqual(check.outage_kind(EMERG), "екстрені")
        self.assertEqual(check.outage_kind(ATTACK2), "аварійні")
        self.assertEqual(check.outage_kind(ATTACK), "екстрені")
        self.banner = NORMAL
        self.run_at(19, 0)
        self.banner = ATTACK2
        self.run_at(19, 10)
        self.assertIn("🚨 Аварійні відключення по Києву", self.texts(self.ADMIN)[0])
        self.banner = NORMAL
        self.run_at(19, 20)
        self.assertIn("Графіки знову діють\n\nАварійні відключення завершено. Зараз за графіком: 🟢 світло є до 22:00.",
                      self.texts(self.ADMIN)[0])

    def test_neutral_title(self):
        t = check.banner_messages("normal", "emergency", "Шановні клієнти! Графіки відключень сьогодні не діють.", None)
        self.assertIn("🚨 Графіки відключень не діють", t[0][1])
        end = check.banner_messages("emergency", "normal", NORMAL, None, None)
        self.assertEqual(plain(end[0][1]), "✅ Графіки знову діють")


class PauseTest(unittest.TestCase):
    tearDown, add, texts = CheckerTest.tearDown, CheckerTest.add, CheckerTest.texts

    def setUp(self):
        CheckerTest.setUp(self)
        self.patches["PAUSED"] = check.PAUSED
        check.PAUSED = True
        check.fetch_site = lambda streets: self.fail("на паузі сайт ДТЕК не читаємо")

    def test_pause_only_broadcast(self):
        self.add(1)
        self.add(2, state="pending")
        self.add(3)
        self.fail_for[3] = "blocked"
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)",
                         (json.dumps({"html": "⚠️ Бот тимчасово не працює", "admin": 99}),))
        self.con.commit()
        self.assertEqual(check.main(), 0)
        self.assertEqual(self.texts(1), ["⚠️ Бот тимчасово не працює"])
        self.assertEqual(self.texts(2), [])                       # нові адреси не обробляємо
        self.assertIn("Розсилку надіслано: 1 з 2", self.texts(99)[0])
        self.assertEqual(self.con.execute("SELECT state FROM users WHERE chat_id = 3").fetchone()[0], "stopped")
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'broadcast'").fetchone()[0], 0)
        self.sent.clear()
        self.assertEqual(check.main(), 0)                         # без розсилки — нічого не надсилає
        self.assertEqual(self.sent, [])


class ChangeLinesTest(unittest.TestCase):
    @staticmethod
    def H(*spec):
        h = ["+"] * 48
        for a, b, c in spec:
            for i in range(int(a * 2), int(b * 2)):
                h[i] = c
        inv = {v: k for k, v in check.HALF.items()}
        return [inv[h[2 * i] + h[2 * i + 1]] for i in range(24)]

    def check(self, old, new, expected):
        self.assertEqual(check.change_lines(self.H(*old), self.H(*new)), expected)

    def test_all_kinds(self):
        H = self.check
        H([(4, 9, "-"), (23, 24, "-")], [(4, 9, "-")], (["➖ Скасовано відключення 23:00–24:00"], False))
        H([(4, 9, "-")], [(4, 9, "-"), (10, 12, "-")], (["➕ Додано відключення 10:00–12:00"], False))
        H([(4, 9, "-"), (12, 14, "-")], [], (["➖ Скасовано всі відключення"], False))
        H([(12, 19, "-")], [(12, 20, "-")], (["⏩ Відключення 12:00–19:00 подовжено до 20:00"], False))
        H([(12, 19, "-")], [(11, 19, "-")], (["⏩ Відключення 12:00–19:00 почнеться раніше — о 11:00"], False))
        H([(12, 20, "-")], [(12, 19, "-")], (["⏪ Відключення 12:00–20:00 скорочено до 19:00"], False))
        H([(12, 20, "-")], [(13, 20, "-")], (["⏪ Відключення 12:00–20:00 почнеться пізніше — о 13:00"], False))
        H([(17.5, 22.5, "-")], [(18, 23, "-")], (["↔️ Відключення 17:30–22:30 перенесено на 18:00–23:00"], False))
        H([(10, 12, "-"), (14, 16, "-")], [(10, 16, "-")],
          (["⏩ Відключення 10:00–12:00 і 14:00–16:00 об'єднано в 10:00–16:00"], False))
        H([(10, 16, "-")], [(10, 12, "-"), (14, 16, "-")],
          (["⏪ Відключення 10:00–16:00 розділено: 10:00–12:00 і 14:00–16:00"], False))
        H([], [(18, 19, "?")], (["➕ Додано можливе відключення 18:00–19:00"], False))
        H([(18, 19, "?")], [], (["➖ Скасовано можливе відключення 18:00–19:00"], False))
        H([(18, 19, "?")], [(18, 19, "-")], (["🔴 Можливе відключення 18:00–19:00 тепер точне"], False))
        H([(18, 19, "-")], [(18, 19, "?")], (["🟡 Відключення 18:00–19:00 тепер лише можливе"], False))
        H([(4, 9, "-"), (23, 24, "-")], [(1, 2, "-"), (4, 9, "-")],
          (["➕ Додано відключення 01:00–02:00", "➖ Скасовано відключення 23:00–24:00"], False))

    def test_full_rewrite(self):
        old = [(h, h + 2, "-") for h in (0, 4, 8, 12, 16)]
        new = [(h + 1, h + 3, "-") for h in (0, 4, 8, 12, 16)]
        self.check(old, new, ([], True))
        html_ = check.day_html("2026-12-03", "сьогодні", self.H(*new), "🔄", old=self.H(*old))
        self.assertIn("🔄 Графік змінено повністю", html_)
        self.assertIn("Раніше без світла: 00:00–02:00", html_)


class HouseWatchTest(unittest.TestCase):
    ADMIN = "42"
    tearDown, add, run_at, texts = CheckerTest.tearDown, CheckerTest.add, CheckerTest.run_at, CheckerTest.texts

    def setUp(self):
        CheckerTest.setUp(self)
        self.patches["ADMIN_ID"] = check.ADMIN_ID
        check.ADMIN_ID = self.ADMIN
        self.patches["HOUSE_WATCH"] = check.HOUSE_WATCH
        check.HOUSE_WATCH = True
        self.patches["OBSERVE"] = check.OBSERVE
        check.OBSERVE = True  # спостереження за будинком працює в блоці тихого спостереження
        self.add(self.ADMIN)
        self.add(1)

    def test_off_by_default(self):
        check.HOUSE_WATCH = False
        self.run_at(9, 0)
        self.assertFalse(any("🏠" in x for x in self.texts(self.ADMIN)))

    def test_baseline_then_changes(self):
        self.run_at(9, 0)
        t = [x for x in self.texts(self.ADMIN) if "🏠" in x]
        self.assertEqual(len(t), 1)
        self.assertIn("Групи будинку: 33", t[0])
        self.assertIn("«складна схема»: немає", t[0])
        self.run_at(9, 10)
        self.assertFalse(any("🏠" in x for x in self.texts(self.ADMIN)))   # без змін — мовчить
        self.houses = {"7": {"sub_type_reason": ["GPV32.1", "GPV33.1"], "cek": "1"}}
        self.run_at(9, 20)
        t = [x for x in self.texts(self.ADMIN) if "🏠" in x][0]
        self.assertIn("Групи будинку: 33 → 32, 33", t)
        self.assertIn("«складна схема»: немає → є (1)", t)
        self.assertFalse(any("🏠" in x for x in self.texts(1)))           # іншим нічого


class WorkerReportTest(unittest.TestCase):
    tearDown, add, run_at = CheckerTest.tearDown, CheckerTest.add, CheckerTest.run_at

    def setUp(self):
        CheckerTest.setUp(self)
        self.logs = []
        self.patches["log"] = check.log
        check.log = lambda m: self.logs.append(m)
        self.add(1)

    def meta(self, key, value):
        self.con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, json.dumps(value)))
        self.con.commit()

    def test_lines(self):
        now = DAY.replace(hour=0, minute=10)
        iso = lambda m: (now - timedelta(minutes=m)).astimezone(timezone.utc).isoformat()
        self.meta("svitlo_sources", [{"id": "h4", "live": True, "targets": []}])
        self.meta("svitlo_status:h4", {"at": iso(1), "ok": True, "post": 269, "on": True, "event": "2026-12-08 23:56",
                                       "sent": {"id": 269, "ok": False, "of": 9, "retry": True}})
        self.meta("tg_error", {"at": iso(3), "method": "sendMessage", "status": 502, "note": "не JSON: <html>"})
        self.run_at(0, 10)
        text = "\n".join(self.logs)
        self.assertIn("Світлобот 1 (мешканцям): читання ок (00:09), останній пост №269 — світло є з 2026-12-08 23:56, "
                      "НЕ надіслано 0 з 9, повтор із черги", text)
        self.assertIn("Telegram (воркер): помилка о 00:07 — sendMessage, HTTP 502: не JSON: <html>", text)
