"""Запити до Cloudflare (база D1) і спільний HTTP-клієнт."""

import json
import urllib.error
import urllib.request

from config import DB_NAME, CF_TOKEN, CF_ACCOUNT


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


def save_user_meta(db, prefix, values: dict):
    """{chat_id: текст} -> meta <prefix>:<chat_id>. Лише тим, хто ще є в базі: людина могла натиснути /delete, поки йшла перевірка."""
    if values:
        db.q("INSERT INTO meta (key, value) SELECT j.value->>'k', j.value->>'v' FROM json_each(?) j "
             "WHERE EXISTS (SELECT 1 FROM users WHERE chat_id = j.value->>'c') "
             "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             json.dumps([{"k": f"{prefix}:{c}", "v": v, "c": c} for c, v in values.items()], ensure_ascii=False))


def ensure_writable(db):
    """Пробний запис перед розсилкою: якщо база не приймає змін, краще не надсилати нічого,
    ніж повторювати те саме щоперевірки."""
    db.q("INSERT INTO meta (key, value) VALUES ('write_probe', CURRENT_TIMESTAMP) "
         "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
