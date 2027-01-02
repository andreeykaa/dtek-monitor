"""
Тести перевірки графіка (checker/).
Запуск: python -m unittest discover -s tests -v

Сайт ДТЕК, Telegram і базу D1 замінено заглушками (D1 — SQLite у пам'яті),
час «заморожено», щоб перевіряти попередження за 30 хв.
"""

import json
import os
import re
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "checker"))
os.environ.update(CLOUDFLARE_API_TOKEN="x", CLOUDFLARE_ACCOUNT_ID="x", TELEGRAM_BOT_TOKEN="x", HEALTHCHECK_URL="")
import address, banner, broadcast, channel, check, config, d1, dtek_site, emergency, group_fix, line, pin, schedule, svitlo, telegram, versions, warn, yasno  # noqa: E401,E402

MODULES = (address, banner, broadcast, channel, check, config, d1, dtek_site, emergency, group_fix, line, pin, schedule, svitlo, telegram, versions, warn, yasno)


def patch(name, value):
    """Підмінити ім'я в усіх модулях перевірки, де воно є."""
    found = [m for m in MODULES if hasattr(m, name)]
    assert found, name
    for m in found:
        setattr(m, name, value)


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
patch("tg_api", fake_tg_api)

K = config.KYIV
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

        def fake_site(streets, pending=(), known_empty=False):
            ts0, ts1 = int(DAY.timestamp()), int((DAY + timedelta(days=1)).timestamp())
            data = {str(ts0): {"GPV33.1": {str(i + 1): v for i, v in enumerate(self.today)},
                               "GPV1.1": {str(i + 1): v for i, v in enumerate(["yes"] * 24)}}}
            if self.tomorrow:
                data[str(ts1)] = {"GPV33.1": {str(i + 1): v for i, v in enumerate(self.tomorrow)}}
            return {"fact": {"data": data, "update": "17.11.2026 10:00"},
                    "allStreets": ["просп. Зразківський", "вул. Хрещатик"],
                    "houses": {s: {"data": self.houses, "updateTimestamp": "12:48 20.11.2026"} for s in streets},
                    "banner": self.banner}

        self.patches = {"D1": d1.D1, "tg_send": telegram.tg_send, "fetch_site": dtek_site.fetch_site,
                        "datetime": config.datetime, "log": config.log, "fetch": channel.fetch, "fetch_yasno": yasno.fetch_yasno, "fetch_yasno_addr": yasno.fetch_yasno_addr}
        for name, fake in (("D1", FakeD1), ("tg_send", fake_send), ("fetch_site", fake_site),
                           ("datetime", FrozenDT), ("log", lambda m: None), ("fetch", lambda url: ""),
                           ("fetch_yasno", dict), ("fetch_yasno_addr", lambda path, **q: [])):
            patch(name, fake)
        self.patches["LIMITER"] = telegram.LIMITER
        patch("LIMITER", telegram.RateLimiter(100_000))  # у тестах без ліміту Telegram

    def tearDown(self):
        for k, v in self.patches.items():
            patch(k, v)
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

    # ---------------------------------------------------------------- безпека

    def test_no_sending_when_db_rejects_writes(self):
        """База не приймає змін — не надсилаємо нічого, інакше те саме приходило б щоперевірки."""
        self.add(1, days=["yes"] * 24)  # графік змінився — було б повідомлення
        real = d1.D1

        class ReadOnly(real):
            def q(self, sql, *p):
                if not sql.lstrip().upper().startswith("SELECT"):
                    raise RuntimeError("D1: limit")
                return super().q(sql, *p)

        patch("D1", ReadOnly)
        # список вулиць уже збігається — перший запис робить саме пробна перевірка
        patch_sync, check.sync_streets = check.sync_streets, lambda *a: None
        try:
            for paused in (False, True):
                check.PAUSED = paused
                if paused:
                    self.con.execute("INSERT INTO meta VALUES ('broadcast', ?)", (json.dumps({"html": "x", "admin": 42}),))
                    self.con.commit()
                with self.assertRaises(RuntimeError):
                    self.run_at(9, 0)
                self.assertEqual(self.sent, [])
        finally:
            check.PAUSED, check.sync_streets = False, patch_sync

    def test_header_escapes_group_from_site(self):
        self.assertNotIn("<x>", schedule.header_html("Змінилась група (<x> → 1)", "s", "1", ""))
        self.assertIn("З'явився", schedule.header_html("З'явився графік", "s", "1", ""))

    def test_browser_env_has_no_secrets(self):
        env = config.public_env()
        self.assertFalse(set(config.SECRET_ENV) & set(env))
        self.assertIn("PATH", env)
        used = set(re.findall(r"^ +([A-Z_]+): \$\{\{.*secrets\.", (ROOT / ".github/workflows/check.yml").read_text(), re.M))
        self.assertEqual(used, set(config.SECRET_ENV))  # новий секрет у check.yml — додати в SECRET_ENV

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

    def test_schedule_quiet_at_night(self):
        for cid in (1, 42):
            self.add(cid)
        for h, m, silent in ((0, 21, True), (6, 59, True), (7, 0, False), (23, 59, False)):
            self.today = ["no" if v == "yes" else "yes" for v in self.today]   # щоразу інший графік
            self.run_at(h, m)
            self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
            self.assertEqual([x["silent"] for x in self.sent if x["cid"] == 1], [silent], (h, m))
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)", (json.dumps({"html": "Привіт", "admin": 42}),))
        self.add(2, state="pending")
        self.run_at(1, 0)                                    # розсилка адміна й відповідь на нову адресу — зі звуком
        self.assertEqual(self.texts(1), ["Привіт"])
        self.assertFalse(any(x["silent"] for x in self.sent))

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

        orig_http, orig_sleep = d1.http_json, telegram.time.sleep
        patch("http_json", flaky)
        telegram.time.sleep = lambda s: None
        try:
            self.assertEqual(self.patches["tg_send"](1, "x"), "ok")
            self.assertEqual(len(calls), 3)
        finally:
            patch("http_json", orig_http)
            telegram.time.sleep = orig_sleep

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
        orig = d1.D1.q

        def counting(self_, sql, *p):
            calls.append(sql)
            return orig(self_, sql, *p)

        d1.D1.q = counting
        self.tomorrow = ["yes"] * 24
        self.run_at(12, 30)
        self.assertLessEqual(len(calls), 17)
        self.assertEqual(len(self.sent), 300 + 150)  # графік на завтра всім + попередження половині


if __name__ == "__main__":
    unittest.main()


class GroupFixTest(CheckerTest):
    K = "просп. Зразківський|7"

    def setUp(self):
        super().setUp()
        self.patches["ADMIN_ID"] = config.ADMIN_ID
        patch("ADMIN_ID", "999")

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
        self.patches["ADMIN_ID"] = config.ADMIN_ID
        patch("ADMIN_ID", self.ADMIN)
        self.patches["PIN_ALL"] = pin.PIN_ALL
        patch("PIN_ALL", False)
        TG_CALLS.clear()
        FAKE_PINNED[0] = None

    def test_all_users_silently(self):
        patch("PIN_ALL", True)
        self.add(1)
        self.add(2)
        self.run_at(0, 50)
        sends = self.calls("sendMessage")
        self.assertEqual(sorted(p["chat_id"] for p in sends), [1, 2])
        self.assertTrue(all(p["disable_notification"] for p in sends))
        self.assertTrue(all(p["disable_notification"] for p in self.calls("pinChatMessage")))

    def test_deleted_during_check_not_stored(self):
        self.add(1)

        def api(method, payload):  # користувач натискає /delete, поки перевірка надсилає графік
            self.con.execute("DELETE FROM users WHERE chat_id = 1")
            return fake_tg_api(method, payload)

        patch("tg_api", api)
        try:
            self.run_at(10, 0)
        finally:
            patch("tg_api", fake_tg_api)
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key LIKE 'pin:%'").fetchone()[0], 0)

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
        orig = telegram.tg_api

        def api(method, payload):
            if method == "editMessageText":
                TG_CALLS.append((method, payload))
                return {"ok": False, "description": "Bad Request: message to edit not found"}
            return fake_tg_api(method, payload)
        patch("tg_api", api)
        try:
            self.today = ["yes"] * 24
            self.run_at(10, 10)
        finally:
            patch("tg_api", orig)
        self.assertEqual(len(self.calls("sendMessage")), 1)
        self.assertEqual(len(self.calls("pinChatMessage")), 1)

    def test_no_today_schedule(self):
        u = {"street": "вул. Х", "house": "1", "grp": "GPV33.1"}
        FrozenDT.NOW = DAY
        self.assertTrue(plain(pin.pin_body(u, {})).startswith("📌 Сьогодні, вівторок, 17.11 — графіка немає на сайті ДТЕК"))



class BannerTest(unittest.TestCase):
    """Перевірка лише зберігає текст банера; розпізнає його воркер (tests/worker.test.mjs)."""
    setUp, tearDown = CheckerTest.setUp, CheckerTest.tearDown
    add, run_at = CheckerTest.add, CheckerTest.run_at

    def saved(self):
        r = self.con.execute("SELECT value FROM meta WHERE key = 'banner'").fetchone()
        return json.loads(r[0]) if r else None

    def test_saved_only_when_changed(self):
        self.add(1)
        self.run_at(9, 0)
        self.assertIsNone(self.saved())                      # банера немає й не було — без запису
        self.banner = "Шановні клієнти!  \u200bГрафіки не діють."
        self.assertEqual(self.run_at(9, 10), [])             # користувачам нічого
        first = self.saved()
        self.assertEqual(first["text"], "Шановні клієнти! Графіки не діють.")
        self.run_at(9, 20)
        self.assertEqual(self.saved(), first)                # той самий текст — без запису
        self.banner = None
        self.run_at(9, 30)
        self.assertEqual(self.saved()["text"], "")           # банер зник
        self.banner = "Шановні клієнти! Діють стабілізаційні відключення."
        self.run_at(9, 40)
        self.assertIn("стабілізаційні", self.saved()["text"])

    def test_now_status(self):
        days = {DAY.date().isoformat(): TODAY}
        at = lambda h, m: DAY + timedelta(hours=h, minutes=m)
        self.assertEqual(schedule.now_status(days, at(22, 10)), "🔴 світла немає до кінця доби")
        days[(DAY + timedelta(days=1)).date().isoformat()] = ["no"] * 2 + ["yes"] * 22
        self.assertEqual(schedule.now_status(days, at(22, 10)), "🔴 світла немає до 02:00 завтра")
        self.assertEqual(schedule.now_status(days, at(19, 0)), "🟢 світло є до 22:00")


class NoScheduleTest(unittest.TestCase):
    """Сторінка ДТЕК справна, але графіка на ній ще немає."""
    setUp, tearDown = CheckerTest.setUp, CheckerTest.tearDown
    add, run_at, texts, row = CheckerTest.add, CheckerTest.run_at, CheckerTest.texts, CheckerTest.row

    def site(self, empty):
        if not hasattr(self, "full"):
            self.full = check.fetch_site

        def fake(streets, pending=(), known_empty=False):
            res = self.full(streets)
            if empty:
                res["fact"]["data"] = []                     # порожній масив PHP
            return res
        patch("fetch_site", fake)

    def pinned(self, cid):
        return plain(json.loads(self.con.execute("SELECT value FROM meta WHERE key = ?", (f"pin:{cid}",)).fetchone()[0])["body"])

    def test_new_day_without_schedule(self):
        self.add(1)
        self.add(2, state="pending")
        self.add(42)
        yesterday = json.dumps({(DAY - timedelta(days=1)).date().isoformat(): TODAY})
        self.con.execute("UPDATE users SET last_days = ? WHERE state = 'active'", (yesterday,))
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)", (json.dumps({"html": "Привіт", "admin": 42}),))
        self.con.commit()
        self.site(empty=True)
        self.run_at(0, 10)
        self.assertEqual(self.texts(1), ["Привіт"])          # розсилка йде, про відсутній графік окремо не пишемо
        self.assertIn("графіка немає на сайті ДТЕК", self.pinned(1))
        self.assertIn("Графіків поки немає.", plain(self.row(1)["last_text"]))
        self.assertEqual((self.row(2)["state"], self.row(2)["grp"]), ("active", "GPV33.1"))
        self.assertTrue(any("Графіків поки немає." in t for t in self.texts(2)))
        self.run_at(0, 20)
        self.assertEqual(self.sent, [])
        self.site(empty=False)
        self.run_at(9, 0)
        for cid in (1, 2):
            self.assertEqual(len(self.texts(cid)), 1)
            self.assertIn("З'явився графік на сьогодні", self.texts(cid)[0])
        self.assertTrue(self.pinned(1).startswith("📌 Сьогодні, вівторок, 17.11 — без світла"))

    def test_known_schedule_and_group_kept(self):
        self.add(1)
        self.run_at(9, 0)
        before, pin_before = self.row(1), self.pinned(1)
        self.con.execute("DELETE FROM meta WHERE key LIKE 'street:%'")   # вулицю час перепитати
        self.houses = {"7": {"sub_type_reason": ["GPV1.1"]}}
        self.site(empty=True)
        self.run_at(9, 10)
        self.assertEqual(self.sent, [])
        self.assertEqual((self.row(1)["last_days"], self.row(1)["grp"]), (before["last_days"], "GPV33.1"))
        self.assertEqual(self.pinned(1), pin_before)
        self.site(empty=False)
        self.run_at(9, 20)                                   # графік повернувся — тоді й про зміну групи
        self.assertIn("Змінилась група (33 → 1)", self.texts(1)[0])

    def block_gone(self, houses=None):
        patch("fetch_site", lambda streets, pending=(), known_empty=False: {"fact": {"data": {}, "update": ""}, "gone": True, "banner": None,
                                             "houses": houses or {s: {"error": "HTTP 404: x"} for s in streets}})

    def run_gone(self, now, code):
        FrozenDT.NOW = now
        self.sent.clear()
        self.assertEqual(check.main(), code)

    def emergency(self, on):
        self.con.execute("DELETE FROM meta WHERE key = 'emergency'")
        if on:
            self.con.execute("INSERT INTO meta (key, value) VALUES ('emergency', '{\"at\": \"2026-11-17T10:00:00Z\"}')")
        self.con.commit()

    def test_block_gone(self):
        self.add(1)
        self.run_at(9, 0)
        before, pin_before = self.row(1), self.pinned(1)
        self.add(2, state="pending", house="9")              # у цьому будинку ще нікого — чекає
        self.add(42, warn=1)
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)", (json.dumps({"html": "Привіт", "admin": 42}),))
        self.con.execute("INSERT INTO meta (key, value) VALUES ('banner', 'x') ON CONFLICT(key) DO UPDATE SET value = 'x'")
        self.con.commit()
        self.block_gone()
        self.run_gone(DAY + timedelta(hours=9, minutes=10), check.BLOCK_GONE)
        self.assertEqual(self.texts(1), ["Привіт"])
        self.assertEqual((self.row(1)["last_days"], self.row(1)["last_text"]), (before["last_days"], before["last_text"]))
        self.assertEqual(self.pinned(1), pin_before)
        self.assertEqual((self.row(2)["state"], self.texts(2)), ("pending", []))
        self.assertEqual(self.con.execute("SELECT value FROM meta WHERE key = 'banner'").fetchone()[0], "x")
        self.emergency(True)                                 # екстрені — графік прибрали навмисно, тривога зайва
        self.run_gone(DAY + timedelta(days=1, minutes=10), 0)
        self.assertEqual(self.texts(1), [])
        self.assertIn("Графіка на сьогодні немає на сайті ДТЕК", self.pinned(1))
        self.assertIn("Графіків поки немає.", plain(self.row(1)["last_text"]))

    def test_block_gone_new_address(self):
        street = "просп. Зразківський"
        self.add(1)
        self.run_at(9, 0)
        self.emergency(True)
        def register(cid, house, houses=None):
            self.add(cid, state="pending", house=house)
            self.block_gone(houses)
            self.run_gone(DAY + timedelta(hours=9, minutes=10 + cid), 0)
            return self.row(cid)["state"], self.row(cid)["grp"]
        # пошук не відповів, але в будинку вже є користувач
        self.assertEqual(register(2, "7"), ("active", "GPV33.1"))
        text = next(t for t in self.texts(2) if "Графік відключень" in t)
        self.assertIn("🚨 Екстрені відключення тривають, графік поки не діє\n\n📅 Сьогодні", text)
        self.assertIn("Оновлено ДТЕК: 17.11.2026 10:00", text)
        self.assertEqual(self.row(2)["last_days"], self.row(1)["last_days"])
        # пошук відповів: група відома / графіка цієї групи немає ні в кого / без груп / порожньо
        def found(grp):
            return {street: {"data": {"9": {"sub_type_reason": grp}}}}
        self.assertEqual(register(3, "9", found(["GPV33.1"])), ("active", "GPV33.1"))
        self.assertTrue(any("📅 Сьогодні" in t for t in self.texts(3)))
        self.assertEqual(register(4, "9", found(["GPV5.1"])), ("active", "GPV5.1"))
        self.assertTrue(any("Графіків поки немає." in t for t in self.texts(4)))
        self.assertEqual(register(5, "11", {street: {"data": {"11": {"sub_type_reason": []}}}})[0], "pending")
        self.assertEqual(register(6, "11", {street: {"data": []}})[0], "pending")
        self.assertEqual((self.texts(5), self.texts(6)), ([], []))   # не кажемо «вулицю не знайдено»

    def test_admin_told_when_block_returns(self):
        self.addCleanup(patch, "ADMIN_ID", config.ADMIN_ID)
        patch("ADMIN_ID", "42")
        self.add(1)
        self.run_at(9, 0)
        full = check.fetch_site
        def back(minute):
            patch("fetch_site", full)
            self.run_at(9, minute)
            return [t for t in self.texts() if "На сайті ДТЕК знову є графік" in t]
        self.emergency(True)
        self.assertEqual(back(1), [])                        # блок не зникав
        self.block_gone()
        self.run_gone(DAY + timedelta(hours=9, minutes=2), 0)
        # блок є, але ще порожній
        patch("fetch_site", lambda s, pending=(), known_empty=False: {**full(s), "fact": {"data": [], "update": ""}})
        self.run_at(9, 3)
        self.assertEqual(self.sent, [])
        self.assertEqual(len(back(4)), 1)
        self.assertEqual(back(5), [])
        self.block_gone()
        self.run_gone(DAY + timedelta(hours=9, minutes=6), 0)
        self.emergency(False)
        self.assertEqual(back(7), [])                        # режим уже вимкнено
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'site_gone'").fetchone()[0], 0)

    def test_read_page_refused(self):
        logs = []
        patch("log", logs.append)

        class Page:
            wait_for_timeout = lambda self, *a: None

            def __init__(self, status, **info):
                self.status, self.info, self.visits, self.waited = status, info, 0, False

            def goto(self, *a, **k):
                self.visits += 1
                return type("R", (), {"status": self.status})()

            def wait_for_function(self, *a, **k):
                self.waited = True
                raise RuntimeError("Timeout 45000ms exceeded.")

            def evaluate(self, js):
                return {"title": "", **self.info}
        # відмова або порожня проміжна сторінка — одна спроба
        for page in (Page(403, htmlLen=805, text=""), Page(200, htmlLen=916, text=""), Page(403, htmlLen=9000, text="Ні")):
            with self.assertRaises(dtek_site.SiteRefused):
                dtek_site.read_page(page, [])
            self.assertEqual(page.waited, page.status == 200)   # після 403 на графік не чекаємо
            self.assertEqual(page.visits, 1)
        self.assertTrue(any('"status": 403' in t for t in logs))
        # інше — звичайна помилка після трьох
        for page in (Page(500, htmlLen=900, text="Помилка сервера"), Page(200, htmlLen=300_000, text="Щось інше")):
            with self.assertRaises(RuntimeError) as cm:
                dtek_site.read_page(page, [])
            self.assertNotIsInstance(cm.exception, dtek_site.SiteRefused)
            self.assertEqual(page.visits, 3)

    def test_waiting_address_told_once(self):
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")
        full = check.fetch_site
        self.add(1)
        self.run_at(9, 0)
        patch("fetch_site", refuse)
        self.add(2, state="pending")
        self.add(3, state="pending", house="9")
        text = ("📍 просп. Зразківський, 9\n\n⏳ Сайт ДТЕК зараз недоступний для бота, тому перевірка адреси затримується. "
                "Адресу збережено, я напишу, щойно буде результат.")
        self.run_gone(DAY + timedelta(hours=9, minutes=10), check.BLOCK_GONE)
        self.assertEqual([plain(t) for t in self.texts(3)], [text])
        self.assertNotIn("затримується", " ".join(self.texts(1) + self.texts(2)))   # сусідня адреса підтвердилась одразу
        self.run_gone(DAY + timedelta(hours=9, minutes=20), check.BLOCK_GONE)
        self.assertEqual(self.texts(3), [])                  # лише раз
        self.con.execute("UPDATE users SET house = '11' WHERE chat_id = 3")
        self.con.commit()
        self.run_gone(DAY + timedelta(hours=9, minutes=30), check.BLOCK_GONE)
        self.assertIn("Зразківський, 11", plain(self.texts(3)[0]))   # інша адреса — ще раз
        # звичайний збій пошуку, коли сайт працює, — мовчимо, як і раніше
        self.con.execute("DELETE FROM meta WHERE key = 'site_refused'")
        self.con.commit()
        patch("fetch_site", lambda streets, pending=(), known_empty=False:
              {**full(streets), "houses": {s: {"error": "HTTP 500: x"} for s in streets}})
        self.run_gone(DAY + timedelta(hours=9, minutes=40), 0)
        self.assertEqual(self.texts(3), [])

    def test_refusal_details_masked(self):
        class R:
            all_headers = lambda self: {"server": "nginx", "x-iinfo": "секрет", "set-cookie": "sess_1=abc123; path=/\nvid=zzz"}
            text = lambda self: ('<script src="/_Guard_Resource?k=719d34d31c8e3a6e6fffd425f7e032f3"></script>'
                                 'IP 203.0.113.7, 2001:db8:0:1::5, id 1234567890123456789')
        t = dtek_site.refusal_details(R())
        for shown in ('"server": "nginx"', "x-iinfo", "sess_1", "vid", "/_Guard_Resource?k"):
            self.assertIn(shown, t)
        for hidden in ("секрет", "abc123", "zzz", "719d34", "203.0", "2001:", "123456"):
            self.assertNotIn(hidden, t)
        self.assertIn("error", dtek_site.refusal_details(object()))   # не прочиталася — перевірка не падає

    def test_site_refused(self):
        self.add(1)
        self.add(42)
        self.run_at(9, 0)
        before, pin_before = self.row(1), self.pinned(1)
        self.emergency(True)
        full, visits = check.fetch_site, []

        def refuse(streets, pending=(), known_empty=False):
            visits.append(1)
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")
        patch("fetch_site", refuse)

        def at(**kw):
            self.run_gone(DAY + timedelta(**kw), check.BLOCK_GONE)   # тривога «сторожа» — і в аварійному режимі
            return len(visits)
        self.assertEqual([at(hours=8, minutes=m, seconds=s) for m, s in ((40, 30), (50, 30), (90, 30), (100, 25), (110, 30))],
                         [1, 1, 1, 2, 2])                    # раз на годину
        # графік на сьогодні той самий, а про завтра не кажемо, що його не опублікували
        def changed(t):
            self.assertIn("ще не опубліковано", t)
            return t.replace("ще не опубліковано", "поки недоступний")
        self.assertEqual(self.row(1)["last_text"], changed(before["last_text"]))
        def inside(t):                                       # без перших двох рядків (плашка й адреса)
            return t.split("\n", 2)[2]
        self.assertEqual(inside(self.pinned(1)), inside(changed(pin_before)))
        patch("TRY_SITE", True)                              # разова спроба поза чергою
        self.assertEqual(at(hours=9, minutes=52), 3)
        patch("TRY_SITE", False)
        self.assertEqual(at(hours=9, minutes=54), 3)
        # розсилка йде; адреса в тому самому будинку підтверджується, інша чекає
        self.con.execute("INSERT INTO meta (key, value) VALUES ('broadcast', ?)", (json.dumps({"html": "Привіт", "admin": 42}),))
        self.add(2, state="pending")
        self.add(3, state="pending", house="9")
        at(hours=9, minutes=55)
        self.assertEqual(self.texts(1), ["Привіт"])
        self.assertEqual((self.row(2)["state"], self.row(3)["state"]), ("active", "pending"))
        # нова доба: не кажемо, що графіка немає на сайті, — ми цього не знаємо
        at(days=1, minutes=10)
        self.assertEqual(self.texts(1), [])
        self.assertRegex(self.pinned(1), r"^🚨 Екстрені відключення тривають, графік поки не діє\n📍 [^\n]+\n\n"
                                         r"Графік на сьогодні поки недоступний$")
        self.assertIn("Не вдається отримати графік із сайту ДТЕК. Надішлю, щойно він з'явиться.", plain(self.row(1)["last_text"]))
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'site_gone'").fetchone()[0], 0)
        # пустив — одразу звичний ритм
        patch("fetch_site", lambda streets, pending=(), known_empty=False: visits.append(1) or full(streets))
        n = len(visits)
        for i, m in enumerate((70, 80), 1):
            FrozenDT.NOW = DAY + timedelta(days=1, minutes=m)
            self.assertEqual(check.main(), 0)
            self.assertEqual(len(visits), n + i)
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'site_refused'").fetchone()[0], 0)
        self.assertEqual(self.row(3)["state"], "active" if "9" in self.houses else "awaiting_house")

    def test_manual_fact_while_refused(self):
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")

        def manual(update, hours, day=DAY):
            day_data = {"GPV33.1": {str(i + 1): v for i, v in enumerate(hours)}}
            path.write_text(json.dumps({"update": update, "data": {str(int(day.timestamp())): day_data}}), encoding="utf-8")
        path = Path(tempfile.mkdtemp()) / "manual.json"
        old = check.MANUAL_FACT
        self.addCleanup(lambda: setattr(check, "MANUAL_FACT", old))
        check.MANUAL_FACT = path
        self.add(1)
        self.run_at(9, 0)                                    # із сайту: «Оновлено ДТЕК» 10:00
        before = self.row(1)["last_days"]
        self.con.execute("INSERT INTO meta (key, value) VALUES ('site_gone', '1')")
        self.emergency(True)
        patch("fetch_site", refuse)
        light = ["yes"] * 24
        at = lambda m, h=9, d=0: self.run_gone(DAY + timedelta(days=d, hours=h, minutes=m), check.BLOCK_GONE)
        manual("17.11.2026 08:00", light)                    # старіший за відомий — не беремо
        at(10)
        self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        manual("17.11.2026 12:00", light, DAY - timedelta(days=1))   # без сьогоднішнього дня
        at(20)
        self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        path.write_text("{зіпсовано", encoding="utf-8")
        at(30)
        self.assertEqual(self.texts(1), [])
        manual("17.11.2026 12:00", light)
        self.add(2, state="pending")
        at(40)
        self.assertEqual(len(self.texts(1)), 1)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        self.assertIn("Оновлено ДТЕК: 17.11.2026 12:00", self.texts(1)[0])
        self.assertEqual(json.loads(self.row(2)["last_days"]), {DAY.date().isoformat(): light})
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'site_gone'").fetchone()[0], 1)
        at(50)
        self.assertEqual(self.texts(1), [])                  # лише раз

    @staticmethod
    def yasno_data(update, today, tomorrow=None, drop=()):
        """Відповідь Yasno: today, tomorrow — (стан, [(від, до) без світла, хвилини]) для групи 33, решта — зі світлом."""
        def part(day, state):
            status, off = state or ("WaitingForSchedule", [])
            slots, at = [], 0
            for a, b in off:
                slots += [{"start": at, "end": a, "type": "NotPlanned"}] * (a > at) + [{"start": a, "end": b, "type": "Definite"}]
                at = b
            slots += [{"start": at, "end": 1440, "type": "NotPlanned"}] * (at < 1440)
            return {"date": day.isoformat(), "status": status, "slots": slots if status == "ScheduleApplies" else []}
        light = lambda st: st and (st[0], [])
        return {f"{g}.1": {"today": part(DAY, today if g == 33 else light(today)), "updatedOn": update,
                           "tomorrow": part(DAY + timedelta(days=1), tomorrow if g == 33 else light(tomorrow))}
                for g in range(1, 61) if g not in drop}

    def test_yasno_parse(self):
        FrozenDT.NOW = DAY + timedelta(hours=9)
        d0, d1 = DAY.date().isoformat(), (DAY + timedelta(days=1)).date().isoformat()
        on = lambda *off: ("ScheduleApplies", list(off))
        up = "2026-11-17T06:00:02+00:00"
        out = yasno.parse_yasno(self.yasno_data(up, on((120, 540), (690, 1170), (1380, 1440)), ("NoOutages", [])))
        self.assertEqual(out[d0][0].strftime("%d.%m %H:%M"), "17.11 08:00")   # київський час
        self.assertEqual(out[d0][1]["GPV33.1"], channel.hours_of("02:00-09:00, 11:30-19:30, 23:00-24:00"))
        self.assertEqual((len(out[d0][1]), out[d1][1]["GPV33.1"]), (60, ["yes"] * 24))
        self.assertEqual(set(yasno.parse_yasno(self.yasno_data(up, on((0, 60))))), {d0})   # на завтра ще чекають
        self.assertEqual(yasno.parse_yasno(self.yasno_data(up, ("EmergencyShutdowns", []))), {})
        part = self.yasno_data(up, on((0, 60)))
        part["5.1"]["today"]["status"] = "WaitingForSchedule"                 # не всі групи — дня не беремо
        self.assertEqual(yasno.parse_yasno(part), {})
        with self.assertRaises(ValueError):
            yasno.parse_yasno(self.yasno_data(up, on((0, 60)), drop=(7,)))
        ok = [{"start": 0, "end": 60, "type": "Definite"}, {"start": 60, "end": 1440, "type": "NotPlanned"}]
        self.assertEqual(yasno.slots_to_hours(ok)[:2], ["no", "yes"])
        for bad in (ok[:1], [{**ok[0], "type": "Щось"}, ok[1]], [{**ok[0], "end": 45}, ok[1]], [ok[0], {**ok[1], "start": 90}]):
            with self.assertRaises(ValueError):
                yasno.slots_to_hours(bad)

    def test_yasno_address(self):
        """Нова адреса, поки сайт не пускає: одна лінія — підтверджуємо, дві — питаємо, сусідам не віримо."""
        homes = {"9А": 5, "17А": 6, "7 ввод 1": 1, "7 ввод 2": 33, "30": 2}

        def api(path, **q):
            if path == "streets":
                return [{"id": 1, "value": "пров. Зразківський"}, {"id": 2, "value": "просп. Зразківський"}]
            self.assertEqual(q["streetId"], 2)
            if path == "houses":
                return [{"id": i, "value": h} for i, h in enumerate(homes) if q["query"] in h][:20]
            return {"group": list(homes.values())[q["houseId"]], "subgroup": 1}
        patch("fetch_yasno_addr", api)
        get = lambda h, s="просп. Зразківський": yasno.yasno_house(s, h)
        self.assertEqual(get("9-а"), ("9А", ["GPV5.1"]))
        self.assertEqual(get("17/а"), ("17/а", ["GPV6.1"]))   # написання ДТЕК
        self.assertEqual(get("7"), ("7", ["GPV1.1", "GPV33.1"]))
        self.assertEqual((get("99"), get("30", "вул. Інша")), (("99", []), ("30", [])))
        logs = []
        patch("log", logs.append)
        patch("fetch_yasno_addr", lambda path, **q: 1 / 0)
        self.assertIsNone(get("30"))
        self.assertEqual(logs, ["Yasno: адресу не перевірено (ZeroDivisionError)"])
        patch("log", lambda m: None)
        patch("fetch_yasno_addr", api)

        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")
        admin = config.ADMIN_ID
        patch("ADMIN_ID", "42")
        self.addCleanup(patch, "ADMIN_ID", admin)
        self.add(1)                                          # сусід у будинку 7 із групою 33
        self.run_at(9, 0)
        patch("fetch_site", refuse)
        self.add(2, state="pending", house="9а")
        self.add(3, state="pending", house="7")
        self.add(4, state="pending", house="99")
        self.add(5, state="pending", house="Зразківський")   # замість номера — вулиця
        self.run_gone(DAY + timedelta(hours=9, minutes=10), check.BLOCK_GONE)
        self.assertEqual((self.row(2)["state"], self.row(2)["house"], self.row(2)["grp"]), ("active", "9А", "GPV5.1"))
        self.assertIn("Адресу підтверджено", self.texts(2)[0])
        self.assertEqual((self.row(3)["state"], self.row(4)["state"]), ("pending", "pending"))
        self.assertIn("У цьому будинку дві лінії", self.texts(3)[0])
        self.assertEqual(plain(self.texts(4)[0]), "🤔 Поки не знайшов будинок 99 на просп. Зразківський.\nЄ, наприклад: 9А, 17А, 7, 30\n\n"
                         "Якщо серед них є ваш, введіть його номер через /address. Якщо ні, нічого не робіть: я перевірю адресу пізніше й напишу.")
        self.assertEqual([plain(t) for t in self.texts("42")],
                         ["⏳ Нова адреса чекає: просп. Зразківський, 99. У Yasno її немає. Закріпити групу: /group_fix"])
        self.assertEqual(self.row(5)["state"], "awaiting_house")
        self.assertIn("Є, наприклад: 9А, 17А, 7, 30", self.texts(5)[0])
        # ті, що чекають, — вдруге питаємо Yasno лише за 3 год
        calls = []
        patch("fetch_yasno_addr", lambda path, **q: calls.append(path) or api(path, **q))
        self.run_gone(DAY + timedelta(hours=9, minutes=20), check.BLOCK_GONE)
        self.assertEqual((calls, self.texts(4), self.texts("42")), ([], [], []))   # і пишемо лише раз
        homes["99"] = 8
        self.run_gone(DAY + timedelta(hours=12, minutes=20), check.BLOCK_GONE)
        self.assertEqual((self.row(4)["state"], self.row(4)["grp"], self.row(3)["state"]), ("active", "GPV8.1", "pending"))
        # Yasno не відповіло — це не «не знайдено»: наступна перевірка питає знову
        self.add(6, state="pending", house="30")
        patch("fetch_yasno_addr", lambda path, **q: 1 / 0)
        self.run_gone(DAY + timedelta(hours=12, minutes=30), check.BLOCK_GONE)
        self.assertIn("перевірка адреси затримується", self.texts(6)[0])
        self.assertEqual(self.texts("42"), [])
        self.add(7, state="pending", house="17-б")
        patch("fetch_yasno_addr", api)
        self.run_gone(DAY + timedelta(hours=12, minutes=40), check.BLOCK_GONE)
        self.assertIn("Схожі: 17А\n", self.texts(7)[0])
        self.assertEqual(self.row(6)["grp"], "GPV2.1")

    def test_two_lines_choice(self):
        """Дві лінії: питаємо один раз, вибір людини важливіший за сайт і /group_fix."""
        FrozenDT.NOW = DAY + timedelta(hours=9)
        light = ["yes"] * 24
        dark = ["no"] * 2 + ["yes"] * 22
        text, kb = line.ask_line("вул. Вигадана", "7", ["GPV1.1", "GPV33.1"],
                                 {"GPV1.1": {DAY.date().isoformat(): dark}, "GPV33.1": {DAY.date().isoformat(): light}}.get, None)
        self.assertEqual(plain(text), "🏠 вул. Вигадана, 7\nУ цьому будинку дві лінії, і світло на них вимикають у різний час. "
                                      "Коли сьогодні не було світла у вас?\n\nГрупа 1: 00:00–02:00\nГрупа 33: відключень немає")
        self.assertEqual([[b["callback_data"] for b in r] for r in kb["inline_keyboard"]], [["ln:GPV1.1", "ln:GPV33.1"], ["ln:?"]])
        for days_of, emergency in (({}.get, None), (lambda g: {DAY.date().isoformat(): dark}, None),
                                   ({"GPV1.1": {DAY.date().isoformat(): dark}, "GPV33.1": {DAY.date().isoformat(): light}}.get, {"at": "x"})):
            self.assertTrue(line.ask_line("в", "7", ["GPV1.1", "GPV33.1"], days_of, emergency)[0]
                            .endswith("Якщо знаєте свою групу, виберіть її."))

        meta = lambda c: json.loads((self.con.execute("SELECT value FROM meta WHERE key = ?", (f"line:{c}",)).fetchone() or ["null"])[0])
        def choose(c, g):
            answer = {"grp": g} if g else {"unsure": True}
            self.con.execute("UPDATE meta SET value = ? WHERE key = ?", (json.dumps({**meta(c), **answer}), f"line:{c}"))
        def fix(g):
            self.con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('group_fix', ?)",
                             (json.dumps({"просп. Зразківський|7": g}, ensure_ascii=False),))
            self.con.execute("DELETE FROM meta WHERE key LIKE 'street:%'")
        self.houses["7"] = {"sub_type_reason": ["GPV33.1", "GPV1.1"]}
        self.add(2, state="pending", house="7")
        self.add(3, state="pending", house="7")
        self.run_at(9, 0)
        self.assertEqual([len(self.texts(2)), self.row(2)["state"]], [1, "pending"])
        self.run_at(9, 10)
        self.assertEqual(self.texts(2), [])                  # запитали лише раз
        choose(2, "GPV1.1")
        self.run_at(9, 20)
        self.assertEqual((self.row(2)["state"], self.row(2)["grp"], self.row(3)["state"]), ("active", "GPV1.1", "pending"))
        self.assertIn("Адресу підтверджено", self.texts(2)[0])
        fix("GPV1.1")
        self.add(4, state="pending", house="7")
        self.texts(3)
        self.run_at(9, 30)
        self.assertIn("дві лінії", self.texts(4)[0])         # закріплено — все одно питаємо
        self.assertEqual((self.row(3)["state"], self.texts(3)), ("pending", []))   # не відповіла — чекаємо
        choose(3, None)
        choose(4, "GPV33.1")
        self.run_at(9, 40)
        self.assertEqual([self.row(c)["grp"] for c in (2, 3, 4)], ["GPV1.1", "GPV1.1", "GPV33.1"])   # «Не знаю» — закріплена
        fix("GPV33.1")
        self.run_at(9, 50)
        self.assertEqual([self.row(c)["grp"] for c in (2, 3, 4)], ["GPV1.1", "GPV33.1", "GPV33.1"])
        self.assertEqual((self.texts(2), len(self.texts(3))), ([], 1))
        self.assertIn("Змінилась група (1 → 33)", self.texts(3)[0])
        # сайт не пускає, Yasno не відповідає: групу сусіда не копіюємо, а питаємо
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")
        patch("fetch_site", refuse)
        patch("fetch_yasno_addr", lambda path, **q: 1 / 0)
        self.add(5, state="pending", house="7")
        self.run_gone(DAY + timedelta(hours=10), check.BLOCK_GONE)
        self.assertEqual((self.row(5)["state"], meta(5)["groups"]), ("pending", ["GPV33.1", "GPV1.1"]))

    def test_review_delete_during_check(self):
        """/delete, поки йшла перевірка: про людину нічого не записуємо знову."""
        self.con.execute("DELETE FROM users")
        line.save_lines(check.D1(), {5: {"addr": "а|1", "house": "1", "groups": ["GPV1.1", "GPV2.1"]}})
        check.save_user_meta(check.D1(), "wait_told", {5: "а|1"})
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key LIKE '%:5'").fetchone()[0], 0)

    def test_review_unsure_without_schedule(self):
        """Графіка немає ніде: «Не знаю» і нове закріплення не показують графік старої групи під новою."""
        self.add(2, house="7")
        self.run_at(9, 0)
        before = self.row(2)["grp"]
        self.texts(2)
        self.con.execute("INSERT INTO meta (key, value) VALUES ('line:2', ?)", (json.dumps(
            {"addr": "просп. Зразківський|7", "house": "7", "groups": [before, "GPV1.1"], "unsure": True}, ensure_ascii=False),))
        self.con.execute("INSERT INTO meta (key, value) VALUES ('group_fix', ?)",
                         (json.dumps({"просп. Зразківський|7": "GPV1.1"}, ensure_ascii=False),))
        self.site(empty=True)
        self.run_gone(DAY + timedelta(hours=10), 0)
        self.assertEqual((self.row(2)["grp"], self.texts(2)), (before, []))

    def test_yasno_while_refused(self):
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")

        def broken():
            raise OSError("немає зв'язку")
        old = check.MANUAL_FACT
        self.addCleanup(lambda: setattr(check, "MANUAL_FACT", old))
        check.MANUAL_FACT = Path("/nonexistent.json")
        self.add(1)
        self.run_at(10, 5)                                   # із сайту: «Оновлено ДТЕК» 10:00
        before = self.row(1)["last_days"]
        patch("fetch_site", refuse)
        run = lambda h, m: self.run_gone(DAY + timedelta(hours=h, minutes=m), check.BLOCK_GONE)
        give = lambda *a, **k: patch("fetch_yasno", lambda: self.yasno_data(*a, **k))
        off = ("ScheduleApplies", [(0, 1440)])
        give("2026-11-17T06:00:02+00:00", ("ScheduleApplies", [(0, 600)]))               # 08:00 — старіший за графік із сайту
        run(10, 10)
        self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        for bad in (broken, dict, lambda: {"33.1": {}}):     # недоступне чи незрозуміле — лишається відомий графік
            patch("fetch_yasno", bad)
            run(10, 20)
            self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        give("2026-11-17T10:00:02+00:00", off)               # 12:00 — новіший
        run(12, 10)
        self.assertEqual(len(self.texts(1)), 1)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        self.assertIn("Оновлено: 17.11.2026 12:00", self.texts(1)[0])
        run(12, 20)
        self.assertEqual(self.texts(1), [])                  # лише раз
        give("2026-11-17T11:00:00+00:00", ("EmergencyShutdowns", []))
        run(13, 10)
        self.assertEqual(self.texts(1), [])                  # «екстрені» — відомий графік лишається
        patch("fetch_yasno", broken)
        run(13, 20)
        self.assertEqual(self.texts(1), [])
        give("2026-11-17T18:00:00+00:00", off, off)
        run(20, 10)
        self.assertIn("З'явився графік на завтра", self.texts(1)[0])

    def test_yasno_when_site_is_empty(self):
        """Сайт відкрився, але графіка на ньому немає — беремо з Yasno; повідомлення «блок повернувся» це не викликає."""
        old, admin = check.MANUAL_FACT, config.ADMIN_ID
        self.addCleanup(lambda: setattr(check, "MANUAL_FACT", old))
        self.addCleanup(patch, "ADMIN_ID", admin)
        check.MANUAL_FACT = Path("/nonexistent.json")
        patch("ADMIN_ID", "42")
        self.add(1)
        self.run_at(10, 5)
        self.emergency(True)
        self.con.execute("INSERT INTO meta (key, value) VALUES ('site_gone', '1')")
        patch("fetch_site", lambda streets, pending=(), known_empty=False: {
            "fact": {"data": {}, "update": ""}, "gone": False, "allStreets": [], "houses": {}, "banner": None})
        patch("fetch_yasno", lambda: self.yasno_data("2026-11-17T10:00:02+00:00", ("ScheduleApplies", [(0, 1440)])))
        self.run_at(12, 10)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        self.assertEqual(self.texts("42"), [])
        self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'site_gone'").fetchone()[0], 1)

    def test_pasted_fact_while_refused(self):
        """Графік, який адмін підтвердив у боті (meta manual_fact)."""
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")

        def paste(value):
            self.con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('manual_fact', ?)", (value,))
        light, d0 = ["yes"] * 24, DAY.date().isoformat()
        fact = lambda update: json.dumps({"update": update, "days": {d0: {"GPV33.1": light}}})
        self.add(1)
        self.run_at(9, 0)                                    # із сайту: «Оновлено ДТЕК» 10:00
        before = self.row(1)["last_days"]
        patch("fetch_site", refuse)
        at = lambda m: self.run_gone(DAY + timedelta(hours=9, minutes=m), check.BLOCK_GONE)
        for m, value in ((10, fact("17.11.2026 08:00")), (20, "{зіпсовано")):  # старіший; незрозумілий
            paste(value)
            at(m)
            self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        paste(fact("17.11.2026 12:00"))
        at(30)
        self.assertEqual(len(self.texts(1)), 1)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        self.assertIn("Оновлено ДТЕК: 17.11.2026 12:00", self.texts(1)[0])
        at(40)
        self.assertEqual(self.texts(1), [])                  # лише раз

    def test_channel_while_refused(self):
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")

        def post(n, at, day, g33, groups=60):
            rows = "<br/>".join(f"Група {g}: {g33 if g == 33 else '01:00-02:30'}" for g in range(1, groups + 1))
            return (f'<div data-post="esvitlo_kyiv_ua/{n}"><div class="x js-message_text" dir="auto"><b>💡Графік відключення світла</b>'
                    f'<br/>📆 {day:%d.%m.%Y}ㅤ<br/><br/>{rows}</div>'
                    f'<time datetime="{at.isoformat()}"></time></div>')
        full, tomorrow = check.fetch_site, DAY + timedelta(days=1)
        admin = config.ADMIN_ID
        patch("ADMIN_ID", "42")
        self.addCleanup(patch, "ADMIN_ID", admin)
        old = check.MANUAL_FACT
        self.addCleanup(lambda: setattr(check, "MANUAL_FACT", old))
        check.MANUAL_FACT = Path("/nonexistent.json")
        self.add(1)
        self.add(42)
        self.run_at(10, 5)                                   # із сайту: «Оновлено ДТЕК» 10:00
        before = self.row(1)["last_days"]
        patch("fetch_site", refuse)
        run = lambda h, m: self.run_gone(DAY + timedelta(hours=h, minutes=m), check.BLOCK_GONE)

        def pages(*posts):
            patch("fetch", lambda url: "".join(posts))
        stale = post(1, DAY + timedelta(hours=8), DAY, "00:00-20:00")
        pages(stale)                                         # старіший за графік із сайту
        run(10, 10)
        self.assertEqual((self.texts(1), self.row(1)["last_days"]), ([], before))
        self.assertIn("Оновлено ДТЕК: 17.11.2026 10:00", self.row(1)["last_text"])
        nxt = post(2, DAY + timedelta(hours=20), tomorrow, "02:00-09:00, 12:30-19:30, 23:00-24:00")
        pages(stale, nxt)                                    # графік на завтра; сьогоднішній лишається відомий
        run(20, 10)
        self.assertEqual(len(self.texts(1)), 1)
        self.assertIn("З'явився графік на завтра", self.texts(1)[0])
        self.assertIn("🔴 12:30–19:30 · без світла 7 год", self.texts(1)[0])
        self.assertIn("Оновлено: 17.11.2026 20:00 · сайт", self.texts(1)[0])
        self.assertEqual(json.loads(self.row(1)["last_days"])[DAY.date().isoformat()], TODAY)
        run(20, 20)
        self.assertEqual(self.texts(1), [])                  # лише раз
        self.assertIn("Оновлено: 17.11.2026 20:00", self.row(1)["last_text"])
        # зіпсований допис: людям нічого, адміну — один раз
        pages(stale, nxt, post(3, DAY + timedelta(hours=21), tomorrow, "00:00-24:00", groups=59))
        run(21, 10)
        self.assertEqual(self.texts(1), [])
        self.assertEqual([("груп 59 замість 60" in t) for t in self.texts("42")], [True])
        run(21, 20)
        self.assertEqual(self.texts("42"), [])
        # змінений графік на сьогодні
        pages(stale, nxt, post(4, DAY + timedelta(hours=21, minutes=25), DAY, "00:00-24:00"))
        run(21, 30)
        self.assertIn("Змінився графік на сьогодні", self.texts(1)[0])
        # сайт пустив — знову він
        patch("fetch_site", full)
        self.run_at(22, 10)
        self.assertIn("Оновлено ДТЕК: 17.11.2026 10:00", self.row(1)["last_text"])

    def test_versions_no_mixups(self):
        """Yasno й канал разом: замінений графік назад не повертається, хоч би хто й коли його показав."""
        db, d = check.D1(), DAY.date().isoformat()
        A, A2, B, C = ({f"GPV{g}.1": [x] * 24 for g in range(1, 61)} for x in ("yes", "no", "first", "second"))
        t = lambda h, m: DAY.replace(tzinfo=None) + timedelta(hours=h, minutes=m)

        def play(*looks, known=None, seen=datetime.min):
            """looks = [(котра година, Yasno, [дописи каналу], від адміна)] -> що показує бот після кожного погляду"""
            self.con.execute("DELETE FROM meta WHERE key = 'versions'")
            FrozenDT.NOW, out = DAY + timedelta(hours=12), []
            for now, y, posts, *adm in looks:
                best = versions.choose(db, {"yasno": {d: [y]} if y else {}, "channel": {d: posts} if posts else {},
                                            "admin": {d: adm} if adm else {}}, {d: known} if known else {}, seen, now)
                out.append(best[d][1] if d in best else None)
            return out
        y0, c1, c2 = (t(9, 45), A), (t(11, 42), A2), (t(12, 10), B)
        # 02.01.2027: канал випередив Yasno двічі; Yasno наздоганяє через проміжну версію
        self.assertEqual(play((t(9, 50), y0, []), (t(11, 50), y0, [c1]), (t(12, 20), y0, [c1, c2]), (t(12, 30), (t(12, 25), A2), [c1, c2]),
                              (t(12, 50), (t(12, 45), B), [c1, c2]), (t(13, 0), (t(12, 55), C), [c1, c2])),
                         [A, A2, B, B, B, C])
        # обидва дописи побачили разом — проміжний теж запам'ятали
        self.assertEqual(play((t(9, 50), y0, []), (t(12, 20), y0, [c1, c2]), (t(12, 30), (t(12, 25), A2), [c1, c2])), [A, B, B])
        # 31.12.2026: канал проспав зміну, а потім виклав замінений графік
        self.assertEqual(play((t(7, 0), (t(6, 0), A), [(t(5, 0), A)]), (t(8, 10), (t(8, 0), B), [(t(5, 0), A)]),
                              (t(9, 0), (t(8, 0), B), [(t(5, 0), A), (t(8, 55), A)])), [A, B, B])
        # той самий графік у каналі пізніше — версія не змінюється, час під графіком теж
        play((t(9, 50), y0, []), (t(10, 0), y0, [(t(9, 58), A)]))
        self.assertEqual(versions.load(db)[d]["at"], t(9, 45).isoformat())
        # незнайомий допис одразу після Yasno: 15 хв чекаємо, чи не проміжний
        late = (t(9, 48), C)
        self.assertEqual(play((t(9, 50), y0, [late]), (t(10, 10), y0, [late])), [A, C])
        self.assertEqual(play((t(9, 50), y0, [late]), (t(10, 10), y0, [late, (t(9, 55), A)])), [A, A])
        # ДТЕК справді повернув попередній графік: його показало джерело, яке мало поточний
        self.assertEqual(play((t(9, 50), y0, []), (t(10, 50), (t(10, 45), B), []), (t(11, 20), (t(11, 15), A), [])), [A, B, A])
        self.assertEqual(play((t(9, 50), y0, []), (t(12, 20), y0, [c2]), (t(13, 0), y0, [c2, (t(12, 55), A)])), [A, B, A])
        # адмін підтвердив сам — беремо, якщо новіше
        self.assertEqual(play((t(9, 50), y0, []), (t(12, 20), y0, [c2]), (t(13, 0), y0, [c2], (t(12, 55), A))), [A, B, A])
        # джерело з поточною версією замовкло — стару не підставляємо, у людей лишається відома
        self.assertEqual(play((t(9, 50), y0, []), (t(12, 20), y0, [c2]), (t(12, 30), y0, [])), [A, B, None])
        # перший запуск: поточна версія — та, що вже в людей, навіть якщо в каналі її час раніший за підпис
        self.assertEqual(play((t(12, 20), y0, [c1, c2]), known={"GPV33.1": ["first"] * 24}, seen=t(12, 15)), [B])
        self.assertEqual(play((t(12, 20), y0, []), known={"GPV33.1": ["first"] * 24}, seen=t(12, 15)), [None])
        # зіпсований запис не ламає перевірку
        self.con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('versions', '[1')")
        self.assertEqual(versions.load(db), {})

    def test_split_sources_tell_admin(self):
        """Yasno й канал понад годину розходяться — адміну один раз на розбіжність."""
        admin = config.ADMIN_ID
        self.addCleanup(patch, "ADMIN_ID", admin)
        patch("ADMIN_ID", "42")
        FrozenDT.NOW = DAY + timedelta(hours=12)
        db, d = check.D1(), DAY.date().isoformat()
        A, B, C = ({f"GPV{g}.1": [x] * 24 for g in range(1, 61)} for x in ("yes", "no", "first"))
        t = lambda h, m: DAY.replace(tzinfo=None) + timedelta(hours=h, minutes=m)

        def look(now, y, *posts):
            self.sent.clear()
            versions.choose(db, {"yasno": {d: [y]} if y else {}, "channel": {d: list(posts)}, "admin": {}}, {}, datetime.min, now)
            return self.texts("42")
        y, a, b = (t(9, 45), A), (t(9, 50), A), (t(12, 10), B)
        self.assertEqual([look(t(11, 0), y, a), look(t(12, 20), y, a, b), look(t(13, 10), y, a, b), look(t(13, 21), None, a, b)], [[]] * 4)
        self.assertEqual(look(t(13, 30), y, a, b), ["⚠️ Yasno й канал понад годину показують різні графіки на сьогодні. "
                                                    "У людей — графік із каналу, 12:10. Звірте із сайтом ДТЕК."])
        self.assertEqual(look(t(15, 0), y, a, b), [])                        # лише раз
        c = (t(15, 5), C)                                                    # нова розбіжність — новий відлік
        self.assertEqual([look(t(15, 10), c, a, b), look(t(16, 0), c, a, b)], [[], []])
        self.assertIn("У людей — графік із Yasno, 15:05.", look(t(16, 10), c, a, b)[0])
        self.assertEqual(look(t(16, 20), c, a, b, (t(16, 15), C)), [])       # зійшлися
        self.assertNotIn("split", versions.load(db)[d])

    def test_channel_ahead_of_yasno(self):
        """Увесь шлях: Yasno відстає, канал виклав зміну — люди її отримують один раз, старе назад не приходить."""
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")

        def post(n, at, g33):
            rows = "<br/>".join(f"Група {g}: {g33 if g == 33 else 'відключень немає'}" for g in range(1, 61))
            return (f'<div data-post="esvitlo_kyiv_ua/{n}"><div class="x js-message_text" dir="auto">💡Оновлений графік'
                    f'<br/>{DAY:%d.%m.%Y}<br/>{rows}</div><time datetime="{at.isoformat()}"></time></div>')
        old = check.MANUAL_FACT
        self.addCleanup(lambda: setattr(check, "MANUAL_FACT", old))
        check.MANUAL_FACT = Path("/nonexistent.json")
        self.add(1)
        self.run_at(10, 5)
        patch("fetch_site", refuse)
        run = lambda h, m: self.run_gone(DAY + timedelta(hours=h, minutes=m), check.BLOCK_GONE)
        give = lambda at, a, b: patch("fetch_yasno", lambda: self.yasno_data(at, ("ScheduleApplies", [(a, b)])))
        give("2026-11-17T09:00:00+00:00", 720, 900)          # 11:00
        run(11, 10)
        self.assertIn("🔴 12:00–15:00", self.texts(1)[0])
        posts = [post(1, DAY + timedelta(hours=12, minutes=10), "14:00-18:00")]
        patch("fetch", lambda url: "".join(posts))
        run(12, 20)
        self.assertIn("🔴 14:00–18:00", self.texts(1)[0])
        self.assertIn("Оновлено: 17.11.2026 12:10", self.texts(1)[0])
        give("2026-11-17T10:25:00+00:00", 720, 900)          # час новий, а графік старий
        run(12, 30)
        self.assertEqual(self.texts(1), [])
        give("2026-11-17T10:45:00+00:00", 840, 1080)         # Yasno наздогнало
        run(12, 50)
        self.assertEqual(self.texts(1), [])
        self.assertIn("Оновлено: 17.11.2026 12:10", self.row(1)["last_text"])

    def test_channel_hours(self):
        h = channel.hours_of("00:00-00:30, 02:00–09:00, 23:30-24:00")
        self.assertEqual((h[0], h[1], h[2], h[8], h[9], h[23]), ("first", "yes", "no", "no", "yes", "second"))
        self.assertEqual(schedule.describe(h), "00:00–00:30, 02:00–09:00, 23:30–24:00")
        self.assertEqual(channel.hours_of(" відключень немає"), ["yes"] * 24)
        for bad in ("", "9-12", "09:15-12:00", "12:00-09:00", "02:00-25:00", "графік уточнюється"):
            with self.assertRaises(ValueError, msg=bad):
                channel.hours_of(bad)

    def test_group_fix_confirms_waiting_address(self):
        def refuse(streets, pending=(), known_empty=False):
            raise dtek_site.SiteRefused("сайт ДТЕК не пустив (HTTP 403)")
        self.add(1)
        self.run_at(9, 0)
        patch("fetch_site", refuse)
        self.add(3, state="pending", house="9")
        self.run_gone(DAY + timedelta(hours=9, minutes=10), check.BLOCK_GONE)
        self.assertEqual(self.row(3)["state"], "pending")
        key = f"{self.row(3)['street']}|9"
        self.con.execute("INSERT INTO meta (key, value) VALUES ('group_fix', ?)", (json.dumps({key: "GPV33.1"}),))
        self.con.commit()
        self.run_gone(DAY + timedelta(hours=9, minutes=20), check.BLOCK_GONE)
        self.assertEqual((self.row(3)["state"], self.row(3)["grp"]), ("active", "GPV33.1"))
        self.assertIn("Адресу підтверджено", self.texts(3)[0])

    def test_manual_fact_file(self):
        """Справжній файл: усі групи, 24 години, відомі значення."""
        fact = json.loads(check.MANUAL_FACT.read_text(encoding="utf-8"))
        for day in fact["data"].values():
            self.assertEqual(len(day), 60)
            for hours in day.values():
                self.assertEqual(set(hours), {str(h) for h in range(1, 25)})
                self.assertLessEqual(set(hours.values()), set(schedule.HALF))

    def test_pin_in_emergency(self):
        u = {"street": "вул. Хрещатик", "house": "7", "grp": "GPV33.1"}
        FrozenDT.NOW = DAY + timedelta(hours=9)
        d0, d1 = DAY.date().isoformat(), (DAY + timedelta(days=1)).date().isoformat()
        note = "🚨 <b>Позначка</b>"

        def parts(days, refused=False, note=note):
            return plain(pin.pin_body(u, days, note, refused)).split("\n\n")
        top = "🚨 Позначка\n📍 вул. Хрещатик, 7 · група 33"
        both = parts({d0: TODAY, d1: ["yes"] * 24})
        self.assertEqual(both[0], top)
        self.assertTrue(both[1].startswith("📅 Сьогодні, вт 17.11"))
        self.assertEqual(both[2], "📅 Завтра, ср 18.11\n✅ Відключень немає")
        self.assertEqual(parts({d0: TODAY})[2], "Графік на завтра ще не опубліковано")
        self.assertEqual(parts({d0: TODAY}, refused=True)[2], "Графік на завтра поки недоступний")
        self.assertEqual(parts({}), [top, "Графіка на сьогодні немає на сайті ДТЕК"])
        self.assertEqual(parts({}, refused=True), [top, "Графік на сьогодні поки недоступний"])
        self.assertEqual(parts({d1: ["yes"] * 24})[1:], ["Графіка на сьогодні немає на сайті ДТЕК", both[2]])
        # режим вимкнено — звичний вигляд
        self.assertTrue(parts({d0: TODAY}, note=None)[0].startswith("📌 Сьогодні, вівторок, 17.11 — без світла: "))
        self.assertEqual(parts({}, refused=True, note=None),
                         ["📌 Сьогодні, вівторок, 17.11 — графік поки недоступний\n📍 вул. Хрещатик, 7 · група 33"])

    def test_known_empty(self):
        self.add(1)
        full, seen, state = check.fetch_site, [], {"data": True}

        def fake(streets, pending=(), known_empty=False):
            seen.append(known_empty)
            return full(streets) if state["data"] else {"fact": {"data": {}, "update": ""}, "gone": True}
        patch("fetch_site", fake)
        self.emergency(True)
        for minute, data in ((0, True), (10, False), (20, False), (30, False), (40, True), (50, False), (59, False)):
            state["data"] = data
            self.run_gone(DAY + timedelta(hours=9, minutes=minute), 0)
        # щойно зник — перевіряємо тричі; далі — один раз; повернувся й зник знову — знову тричі
        self.assertEqual(seen, [False, False, True, True, True, False, True])

    def test_only_new_addresses_asked_as_pending(self):
        self.add(1)
        self.con.execute("INSERT INTO users (chat_id, state, street, house) VALUES (2, 'pending', 'вул. Хрещатик', '7')")
        asked, full = [], check.fetch_site
        patch("fetch_site", lambda streets, pending=(), known_empty=False: asked.append((set(streets), set(pending))) or full(streets))
        self.run_at(9, 0)
        self.assertEqual(asked, [({"просп. Зразківський", "вул. Хрещатик"}, {"вул. Хрещатик"})])

    def test_read_page_attempts(self):
        ok, empty = {"fact": {"data": {"1": {}}}}, {"fact": None, "empty": True, "diag": {}}
        broken = {"fact": None, "empty": False, "diag": {}}

        class Page:
            def __init__(self, *replies):
                self.replies, self.allowed = list(replies), []

            def evaluate(self, js, arg):
                self.allowed.append(arg["allowEmpty"])
                res = self.replies.pop(0)
                if isinstance(res, Exception):
                    raise res
                if res.get("empty") and arg["allowEmpty"]:
                    return {"fact": {"data": []}}
                if res.get("gone") and arg["allowGone"]:
                    return {"fact": {"data": {}}, "gone": True}
                return res
            goto = wait_for_function = wait_for_timeout = lambda self, *a, **k: None

        self.assertEqual(dtek_site.read_page(Page(empty, ok), []), ok)
        self.assertEqual(dtek_site.read_page(Page(empty, empty, empty), []), {"fact": {"data": []}})
        gone = {"fact": None, "empty": False, "gone": True, "banner": "б", "diag": {}}
        self.assertTrue(dtek_site.read_page(Page(gone, gone, gone), [])["gone"])
        self.assertEqual(dtek_site.read_page(Page(gone, gone, ok), []), ok)
        # графіка не було й минулого разу — одне відкриття; збій і тоді повторюємо
        self.assertEqual(dtek_site.read_page(Page(empty), [], known_empty=True), {"fact": {"data": []}})
        self.assertTrue(dtek_site.read_page(Page(gone), [], known_empty=True)["gone"])
        self.assertEqual(dtek_site.read_page(Page(ok), [], known_empty=True), ok)
        self.assertTrue(dtek_site.read_page(Page(broken, gone), [], known_empty=True)["gone"])
        for replies in ((broken,) * 3, (gone, RuntimeError("Timeout"), gone), (gone, empty, gone), (RuntimeError("Timeout"), empty, empty), (empty, broken, empty)):
            with self.assertRaises(RuntimeError):
                dtek_site.read_page(Page(*replies), [])


class EmergencyTest(unittest.TestCase):
    setUp, tearDown = CheckerTest.setUp, CheckerTest.tearDown
    add, run_at, texts = CheckerTest.add, CheckerTest.run_at, CheckerTest.texts

    def meta(self, key, value):
        self.con.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                         (key, json.dumps(value)))
        self.con.commit()

    def off(self):
        self.con.execute("DELETE FROM meta WHERE key = 'emergency'")
        self.con.commit()

    def pinned(self, cid):
        return plain(json.loads(self.con.execute("SELECT value FROM meta WHERE key = ?", (f"pin:{cid}",)).fetchone()[0])["body"])

    def test_warnings_silent_and_pin_marked(self):
        self.add(1, warn=1)
        self.meta("emergency", {"at": "2026-11-17T10:00:00Z"})
        self.run_at(12, 35)                                  # о 13:00 за графіком вимкнення
        self.assertEqual(self.texts(1), [])
        self.assertRegex(self.pinned(1), r"^🚨 Екстрені відключення тривають, графік поки не діє\n📍 [^\n]+\n\n📅 Сьогодні")
        self.assertNotIn("📌", self.pinned(1))
        self.off()
        self.run_at(12, 45)                                  # режим вимкнено — усе повертається
        self.assertEqual(len(self.texts(1)), 1)
        self.assertIn("13:00 — вимкнення світла за графіком", self.texts(1)[0])
        self.assertTrue(self.pinned(1).startswith("📌 Сьогодні"))

    NOTE = "\n\n🚨 Екстрені відключення тривають, графік поки не діє\n\n📅 "

    def test_schedule_messages_have_note(self):
        self.add(1, days=["yes"] * 24)
        self.meta("emergency", {"at": "2026-11-17T10:00:00Z"})   # запис без extreme — екстрені
        self.run_at(9, 0)
        self.assertRegex(self.texts(1)[0], r"^⚡ Змінився графік на сьогодні\n📍 [^\n]+" + self.NOTE)
        self.tomorrow = ["yes"] * 24
        self.meta("emergency", {"at": "2026-11-17T10:00:00Z", "extreme": False})
        self.run_at(9, 10)
        self.assertIn("З'явився графік на завтра", self.texts(1)[0])
        self.assertIn("\n\n🚨 Графіки тимчасово не діють\n\n📅 ", self.texts(1)[0])
        self.off()
        self.tomorrow = ["no"] * 24
        self.run_at(9, 20)
        self.assertIn("Змінився графік на завтра", self.texts(1)[0])
        self.assertNotIn("🚨", self.texts(1)[0])

    def test_new_address_note_not_saved(self):
        self.add(1, state="pending")
        self.meta("emergency", {"at": "2026-11-17T10:00:00Z", "extreme": True})
        self.run_at(9, 0)
        self.assertEqual(sum(self.NOTE in t for t in self.texts(1)), 1)
        saved = self.con.execute("SELECT last_text FROM users WHERE chat_id = 1").fetchone()[0]
        self.assertNotIn("🚨", saved)                        # інакше на кнопці «Графік» позначок було б дві

    def test_end_message_has_own_status(self):
        self.add(42)
        self.add(1)
        self.con.execute("INSERT INTO users (chat_id, state, street, house) VALUES (2, 'active', 'вул. Хрещатик', '9')")
        self.meta("broadcast", {"html": "✅ <b>Графіки знову діють</b>", "admin": 42, "status": True, "emergency": True})
        self.run_at(9, 0)
        self.assertEqual(self.texts(1), ["✅ Графіки знову діють\n\nЗараз за графіком: 🟢 світло є до 13:00."])
        self.assertEqual(self.texts(2)[-1], "✅ Графіки знову діють")   # без групи — без стану

    def test_warn_line_only_for_those_with_warnings(self):
        def fill():
            self.meta("broadcast", {"html": "🚨 З рядком", "html_no_warn": "🚨 Без рядка", "admin": 42, "emergency": True})
        for cid, warn in ((42, 1), (1, 1), (2, 0), (3, None)):
            self.add(cid, warn=warn)
        self.addCleanup(setattr, check, "PAUSED", check.PAUSED)
        for i, paused in enumerate((False, True)):           # на паузі розсилка йде окремим шляхом
            check.PAUSED = paused
            fill()
            self.run_at(9, i)
            self.assertEqual([self.texts(c)[-1] for c in (1, 2, 3)], ["🚨 З рядком", "🚨 Без рядка", "🚨 Без рядка"])
            self.assertEqual(self.con.execute("SELECT count(*) FROM meta WHERE key = 'broadcast'").fetchone()[0], 0)

    def test_new_broadcast_queued_while_sending_is_kept(self):
        self.add(42)
        self.meta("broadcast", {"html": "перша", "admin": 42})
        fake, new = telegram.tg_send, {"html": "друга", "admin": 42}

        def send_and_queue(cid, text, keyboard=None, silent=False):
            if text == "перша":
                self.meta("broadcast", new)
            return fake(cid, text, keyboard, silent)
        patch("tg_send", send_and_queue)
        self.run_at(9, 0)
        self.assertEqual(json.loads(self.con.execute("SELECT value FROM meta WHERE key = 'broadcast'").fetchone()[0]), new)


class PauseTest(unittest.TestCase):
    tearDown, add, texts = CheckerTest.tearDown, CheckerTest.add, CheckerTest.texts

    def setUp(self):
        CheckerTest.setUp(self)
        self.patches["PAUSED"] = config.PAUSED
        patch("PAUSED", True)
        patch("fetch_site", lambda streets, pending=(), known_empty=False: self.fail("на паузі сайт ДТЕК не читаємо"))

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
        inv = {v: k for k, v in schedule.HALF.items()}
        return [inv[h[2 * i] + h[2 * i + 1]] for i in range(24)]

    def check(self, old, new, expected):
        self.assertEqual(schedule.change_lines(self.H(*old), self.H(*new)), expected)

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
        html_ = schedule.day_html("2026-12-03", "сьогодні", self.H(*new), "🔄", old=self.H(*old))
        self.assertIn("🔄 Графік змінено повністю", html_)
        self.assertIn("Раніше без світла: 00:00–02:00", html_)


class WorkerReportTest(unittest.TestCase):
    tearDown, add, run_at = CheckerTest.tearDown, CheckerTest.add, CheckerTest.run_at

    def setUp(self):
        CheckerTest.setUp(self)
        self.logs = []
        self.patches["log"] = config.log
        patch("log", lambda m: self.logs.append(m))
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
