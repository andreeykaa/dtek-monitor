"""Версії графіка на кожен день: що зараз у людей і що вже замінено (meta versions).

Час публікації не каже, чи графік свіжий: канал може запізнитися з дописом, а Yasno — віддати проміжну версію
пізніше за канал. Тому версію впізнаємо за змістом (відбиток годин усіх груп), і замінена назад не повертається."""

import hashlib
import json
from datetime import datetime, timedelta

from config import log
from schedule import today_tomorrow

NAMES = {"yasno": "з Yasno", "channel": "із каналу", "admin": "доданий вручну", "site": "із сайту"}
# Канал виклав незнайомий графік невдовзі після іншого джерела: можливо, проміжний, і за ним буде свіжіший допис
HOLD = timedelta(minutes=15)


def mark(groups) -> str:
    return hashlib.sha256(json.dumps({g: h for g, h in groups.items() if g.endswith(".1")}, sort_keys=True).encode()).hexdigest()[:12]


def moment(text) -> datetime:
    return datetime.fromisoformat(text) if text else datetime.min


def load(db) -> dict:
    """{дата: {h, at, src — поточна версія; old — замінені; last — що кожне джерело показало останнім: [відбиток, час]}}"""
    try:
        rows = db.q("SELECT value FROM meta WHERE key = 'versions'")
        near = {d for d, _ in today_tomorrow()}
        return {d: v for d, v in json.loads(rows[0]["value"]).items() if d in near and {"h", "at", "src", "old", "last"} <= set(v)} if rows else {}
    except Exception as e:  # зіпсований запис — починаємо з графіка, який є в людей
        log(f"Версії графіка: не прочитано ({type(e).__name__})")
        return {}


def save(db, state, before):
    if state != before:
        db.q("INSERT INTO meta (key, value) VALUES ('versions', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
             json.dumps(state))


def retire(v, h):
    if h and h != v["h"] and h not in v["old"]:
        v["old"].append(h)


def take(v, h, at, src):
    was, v["h"] = v["h"], h
    v["old"] = [x for x in v["old"] if x != h]
    retire(v, was)
    v["at"], v["src"] = at.isoformat(), src


def step(v, events, now):
    """Нові покази джерел [(час, джерело, відбиток)] за порядком -> поточна версія в v. Повертає примітки для журналу."""
    notes = []
    events = sorted(e for e in events if e[0] > moment(v["last"].get(e[1], ["", ""])[1]))
    for i, (at, src, h) in enumerate(events):
        had_current = v["h"] and v["last"].get(src, [""])[0] == v["h"]
        cur = moment(v["at"])
        if h != v["h"]:
            if h in v["old"] and not had_current and src != "admin":
                notes.append(f"{NAMES[src]} {at:%H:%M} — уже замінений, не беремо")
            elif at < cur or (at == cur and v["h"]):
                retire(v, h)
                notes.append(f"{NAMES[src]} {at:%H:%M} — старіший, не беремо")
            elif src == "channel" and h not in v["old"] and v["h"] and v["src"] != "channel" and at - cur < HOLD and now - at < HOLD:
                if any(e[1] == src for e in events[i + 1:]):  # за ним уже є новіший допис — цей проміжний
                    retire(v, h)
                else:
                    notes.append(f"{NAMES[src]} {at:%H:%M} — чекаємо, чи не буде новішого")
                continue
            else:
                take(v, h, at, src)
        v["last"][src] = [h, at.isoformat()]
    return notes


def start(known, seen_at, offers) -> dict:
    """Перше знайомство з днем: поточна версія — та, що вже є в людей (known = {група: години})."""
    v = {"h": "", "at": seen_at.isoformat() if known else "", "src": "", "old": [], "last": {}}
    same = [(at, src, mark(groups)) for src, posts in offers.items() for at, groups in posts
            if known and all(groups.get(g) == h for g, h in known.items())]
    if same:
        at, v["src"], v["h"] = max(same)
        v["at"] = at.isoformat()
    return v


def choose(db, offers, known, seen_at, now) -> dict:
    """offers = {джерело: {дата: [(час, {група: години}), …]}}, known = {дата: {група: години}} — те, що вже є в людей.
    -> {дата: (час, {група: години}, джерело)}; поточної версії джерела зараз не показують — дня немає, у людей лишається відома."""
    state, out = load(db), {}
    before = json.loads(json.dumps(state))
    for d in sorted({d for days in offers.values() for d in days}):
        posts = {src: days[d] for src, days in offers.items() if days.get(d)}
        v = state.get(d) or start(known.get(d), seen_at, posts)
        notes = step(v, [(at, src, mark(groups)) for src, p in posts.items() for at, groups in p], now)
        state[d] = v
        groups = next((g for p in posts.values() for _, g in reversed(p) if mark(g) == v["h"]), None)
        if groups:
            out[d] = (moment(v["at"]), groups, v["src"])
        log(f"Графік на {d}: " + (f"{NAMES[v['src']]}, {moment(v['at']):%d.%m %H:%M}" if groups else "лишається відомий")
            + "".join(f"; {n}" for n in notes))
    save(db, state, before)
    return out


def note_site(db, days, at):
    """Графік узято із сайту: він завжди поточний. days = {дата: {група: години}}"""
    state = load(db)
    before = json.loads(json.dumps(state))
    for d, groups in days.items():
        v = state.setdefault(d, {"h": "", "at": "", "src": "", "old": [], "last": {}})
        if mark(groups) != v["h"]:
            take(v, mark(groups), at, "site")
    save(db, state, before)
