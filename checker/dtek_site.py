"""Сайт ДТЕК: графік усіх груп, будинки вулиць, банер (Playwright)."""

import json
import re

from config import URL, log, public_env

FETCH_JS = r"""
async ({streets, pending, allowEmpty, allowGone}) => {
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
  // текст вікна «Шановні клієнти!» (екстрені / аварії — див. classify_banner)
  let banner = null;
  try {
    const t = [...document.querySelectorAll('.modal, [class*="modal"], [class*="popup"], [role="dialog"]')]
      .map(e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(t => /Шановні клієнти/.test(t) && t.length > 25 && t.length < 3000)
      .sort((a, b) => b.length - a.length)[0];
    banner = t || null;
  } catch (e) {}
  const noData = !fact || !fact.data || !Object.keys(fact.data).length;
  // сторінка справна (поля графіка на місці), але самого графіка ДТЕК ще не виклав
  const empty = !!fact && noData && 'data' in fact && 'update' in fact;
  let ds = null;
  try { ds = typeof DisconSchedule !== 'undefined' ? Object.keys(DisconSchedule) : null; } catch (e) {}
  // сторінка та сама, але ДТЕК прибрав із неї весь блок: і пошук адреси, і графік
  const gone = !fact && !ds && !!meta('ajaxUrl') && /\/shutdowns\/?$/.test(location.pathname);
  if (noData && !(empty && allowEmpty) && !(gone && allowGone)) {
    // сторінка без графіка — повертаємо діагностику, без запитів по вулицях
    return {fact: null, empty, gone, diag: {title: document.title, url: location.href, disconKeys: ds,
            factKeys: fact ? Object.keys(fact) : null, htmlLen: document.documentElement.outerHTML.length}};
  }
  const houses = {};
  const queue = [...(noData ? pending : streets)];  // без графіка групи не оновлюємо — питаємо лише нові адреси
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
  // блоку немає — пошук будинків на сервері все одно пробуємо: раптом відповість
  return {fact: fact || {data: {}, update: ''}, gone, allStreets, houses, banner};
}
"""


REFUSED = (403, 429)


class SiteRefused(RuntimeError):
    """Сайт не пустив: відмова (403) або проміжна сторінка від напливу людей, яка так і не змінилася на справжню.
    Обходити її не намагаємося — звертаємося рідше (REFUSED_PAUSE у check.py)."""


def page_info(page, response) -> dict:
    """Що сайт віддав замість потрібної сторінки (вона публічна) — для журналу."""
    try:
        info = page.evaluate("() => ({title: document.title, htmlLen: document.documentElement.outerHTML.length, "
                             "text: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200)})")
    except Exception as e:
        info = {"error": type(e).__name__}
    return {"status": response.status, **info}


SHOWN_HEADERS = ("server", "via", "x-cdn", "content-type", "retry-after", "cf-mitigated")


def mask(text) -> str:
    """Журнал публічний: ховаємо IP-адреси й довгі ідентифікатори (номер запиту, ключі сеансу)."""
    text = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F:]*", "<ip>", text)
    return re.sub(r"(?=[A-Za-z+-]*\d)[A-Za-z0-9+-]{16,}", "<id>", text)


def refusal_details(response) -> str:
    """Чим саме сайт відмовив: сервер, назви заголовків і cookie (без значень), код сторінки. Лише щоб зрозуміти причину."""
    try:
        headers = response.all_headers()
        cookies = [c.split("=")[0].strip() for c in headers.get("set-cookie", "").split("\n") if c]
        out = {"headers": {k: headers[k] for k in SHOWN_HEADERS if k in headers}, "names": sorted(headers),
               "cookies": cookies, "html": response.text()[:2000]}
    except Exception as e:
        out = {"error": type(e).__name__}
    return mask(json.dumps(out, ensure_ascii=False))


def is_refusal(info) -> bool:
    return info["status"] in REFUSED or (info.get("htmlLen", 10**6) < 5000 and not info.get("text"))


def read_page(page, streets, pending=(), known_empty=False):
    """Графік зі сторінки, до 3 спроб. Усі три рази сторінка справна, але без графіка — ДТЕК його ще не виклав:
    повертаємо fact з порожнім data. Усі три рази немає самого блоку графіка — так само, ще й gone=True.
    known_empty — графіка не було й минулої перевірки: віримо з першого разу, щоб не відкривати сторінку тричі.
    Сайт не пустив — одразу SiteRefused, без повторів. Будь-який інший збій — помилка."""
    last_err, empty_n, gone_n = None, 0, 0
    for attempt in range(3):
        response = loaded = None
        try:
            response = page.goto(URL, wait_until="domcontentloaded", timeout=60000)
            if response and response.status in REFUSED:  # відмова сама не зміниться: не чекаємо, бо люди чекають на графік
                raise RuntimeError(f"HTTP {response.status}")
            page.wait_for_function(
                "() => document.querySelector('meta[name=\"ajaxUrl\"]') || window.DisconSchedule",
                timeout=45000,
            )
            loaded = True
            page.wait_for_timeout(1500)
            res = page.evaluate(FETCH_JS, {"streets": sorted(streets), "pending": sorted(pending), "allowEmpty": known_empty or empty_n == 2,
                                           "allowGone": known_empty or gone_n == 2})
            if not res.get("fact"):
                empty_n += bool(res.get("empty"))
                gone_n += bool(res.get("gone"))
                raise RuntimeError(f"сторінка без графіка {json.dumps(res.get('diag'), ensure_ascii=False)}")
            return res
        except Exception as e:
            last_err = e
            log(f"Спроба {attempt + 1}: {str(e).splitlines()[0]}")
            if response and not loaded:
                info = page_info(page, response)
                log(f"Замість сторінки з графіком: {json.dumps(info, ensure_ascii=False)}")
                if is_refusal(info):
                    log(f"Сторінка-відмова: {refusal_details(response)}")
                    raise SiteRefused(f"сайт ДТЕК не пустив (HTTP {info['status']})")
            page.wait_for_timeout(10000)
    raise RuntimeError(f"Сайт ДТЕК не віддав графік після 3 спроб: {str(last_err).splitlines()[0]}")


def fetch_site(streets, pending=(), known_empty=False):
    """streets — вулиці, які треба перепитати; pending — з них вулиці нових адрес (лише їх питаємо, коли графіка немає)."""
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        # Спершу Google Chrome, уже встановлений на серверах GitHub (нічого не треба завантажувати),
        # інакше — Chromium від Playwright (якщо його встановив запасний крок у check.yml)
        browser = None
        # спершу з пісочницею; якщо сервер її не дозволяє — без неї, аби перевірка працювала
        for kw in ({"channel": "chrome", "chromium_sandbox": True}, {"channel": "chrome"}, {"channel": "chromium"}, {}):
            try:
                browser = p.chromium.launch(headless=True, env=public_env(), **kw)
                break
            except Exception as e:
                log(f"Браузер {kw.get('channel', 'типовий')} {'(з пісочницею) ' if kw.get('chromium_sandbox') else ''}недоступний: {type(e).__name__}")
        if browser is None:
            raise RuntimeError("не вдалося запустити жоден браузер")
        ua = (f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              f"(KHTML, like Gecko) Chrome/{browser.version} Safari/537.36")
        page = browser.new_context(locale="uk-UA", timezone_id="Europe/Kyiv", user_agent=ua).new_page()
        try:
            return read_page(page, streets, pending, known_empty)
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
