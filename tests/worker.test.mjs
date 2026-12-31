// Тести Telegram-бота (worker/src/).
// Запуск: node --test tests/
// Telegram і GitHub замінено заглушками, база D1 — SQLite у пам'яті (node:sqlite, Node 22+).

import { setMetaMany } from "../worker/src/db.js";
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/src/index.js";
import { norm, searchStreets, splitHouse } from "../worker/src/address.js";
import { parseGhDate } from "../worker/src/github.js";
import { groupLabel } from "../worker/src/ui.js";
import { whenLight, fmtLeft, kyivNow, scheduleAt, kyivMs, schedOffAt } from "../worker/src/schedule.js";
import { parseSvitlo, svitloText, factText } from "../worker/src/svitlo-text.js";
import { SVITLO_CRON } from "../worker/src/svitlo.js";
import { beaconStep, beaconAskText } from "../worker/src/beacon.js";
import { classifyNational, classifyNews, isExtreme } from "../worker/src/news-text.js";
import { NEWS_CRON, onNews } from "../worker/src/news.js";
import { parseSiteSchedule } from "../worker/src/site-schedule.js";
import vm from "node:vm";
import { resetFlood } from "../worker/src/limits.js";

const SCHEMA = fs.readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8");
const ADMIN = 42;

// ------------------------------------------------------------ середовище

let tgFail = 0;
const BTN_NOW_TEXT = "💡 Коли світло?";
let db, sent, edited, dispatched, ghStatus, ghExpiry, msgId;

function makeD1(database) {
  return {
    prepare(sql) {
      const st = database.prepare(sql);
      let args = [];
      const o = {
        bind: (...a) => ((args = a), o),
        first: async () => st.get(...args) ?? null,
        all: async () => ({ results: st.all(...args) }),
        run: async () => (st.run(...args), {}),
      };
      return o;
    },
  };
}

const env = () => ({
  DB: makeD1(db),
  TELEGRAM_BOT_TOKEN: "T",
  WEBHOOK_SECRET: "S",
  GH_TOKEN: "g",
  GH_REPO: "owner/repo",
  ADMIN_CHAT_ID: String(ADMIN),
});

beforeEach(() => {
  resetFlood();
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  for (const n of ["просп. Зразківський", "вул. Зразківська", "вул. Хрещатик", "вул. 8 Березня"]) {
    db.prepare("INSERT INTO streets (name) VALUES (?)").run(n);
  }
  sent = [];
  edited = 0;
  dispatched = [];
  ghStatus = 204;
  ghExpiry = null;
  msgId = 100;
  tgFail = 0;
  globalThis.fetch = async (url, init) => {
    if (url.includes("api.github.com")) {
      dispatched.push(JSON.parse(init.body).inputs?.reason);
      const headers = new Headers();
      if (ghExpiry) headers.set("github-authentication-token-expiration", ghExpiry);
      return new Response(ghStatus === 204 ? null : "err", { status: ghStatus, headers });
    }
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    if (method === "sendMessage") {
      if (tgFail > 0) {
        tgFail--;
        return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      }
      sent.push(body);
      return Response.json({ ok: true, result: { message_id: ++msgId } });
    }
    if (method === "editMessageReplyMarkup") edited++;
    return Response.json({ ok: true });
  };
});

async function call(update, e = env()) {
  const waits = [];
  const res = await worker.fetch(
    new Request("https://x/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "S" },
      body: JSON.stringify(update),
    }),
    e,
    { waitUntil: (p) => waits.push(p) }
  );
  await Promise.all(waits);
  return res;
}
const msg = (id, text, extra = {}) => call({ message: { chat: { id, type: "private" }, from: {}, text, ...extra } });
const tap = (id, data) => call({ callback_query: { id: "q", data, message: { chat: { id }, message_id: 1 } } });
const user = (id) => db.prepare("SELECT * FROM users WHERE chat_id = ?").get(id);
const last = () => sent.at(-1);
const plain = (m) => m.text.replace(/<[^>]+>/g, "");
const addActive = (id, extra = {}) => {
  const u = { state: "active", street: "просп. Зразківський", house: "7", grp: "GPV33.1", last_text: "ГРАФІК", warn: 0, ...extra };
  db.prepare("INSERT INTO users (chat_id, state, street, house, grp, last_text, warn) VALUES (?,?,?,?,?,?,?)")
    .run(id, u.state, u.street, u.house, u.grp, u.last_text, u.warn);
};

// джерело Світлобота, як його зберігає воркер (meta svitlo_sources)
const SRC = {
  id: "svitlobot_Zrazkivska4", channel: "svitlobot_Zrazkivska4", label: "вул. Зразківська, 4", kind: "near", checked: true,
  targets: [{ street: "просп. Зразківський", house: "7" }], live: false,
};
const addSource = () => db.prepare("INSERT INTO meta (key, value) VALUES ('svitlo_sources', ?)").run(JSON.stringify([SRC]));

// ------------------------------------------------------------ чисті функції

describe("пошук вулиць і розбір адреси", () => {
  test("norm прибирає «вул.», «просп.» і апострофи", () => {
    assert.equal(norm("просп. Зразківський"), "зразківський");
    assert.equal(norm("вул. Об'єднання"), "обєднання");
  });
  test("searchStreets: точний збіг першим", () => {
    const streets = ["просп. Зразківський", "вул. Зразківська", "пров. Зразківський"].map((name, id) => ({ id, name }));
    const r = searchStreets(streets, "просп. Зразківський");
    assert.equal(r.items[0].name, "просп. Зразківський");
    assert.equal(searchStreets(streets, "зразків").total, 3);
    assert.equal(searchStreets(streets, "нема такої").total, 0);
  });
  test("splitHouse відокремлює номер будинку", () => {
    assert.deepEqual(splitHouse("Зразківський 7"), { street: "Зразківський", house: "7" });
    assert.deepEqual(splitHouse("просп. Зразківський, 7а"), { street: "просп. Зразківський", house: "7а" });
    assert.deepEqual(splitHouse("Генерала Наумова 23-б"), { street: "Генерала Наумова", house: "23б" });
    assert.deepEqual(splitHouse("Хрещатик буд. 5/2"), { street: "Хрещатик", house: "5/2" });
    assert.equal(splitHouse("Зразківський"), null);
    assert.equal(splitHouse("8 Березня"), null);
  });
  test("parseGhDate і groupLabel", () => {
    assert.equal(parseGhDate("2026-12-13 16:15:00 +0200").toISOString(), "2026-12-13T14:15:00.000Z");
    assert.equal(parseGhDate("2026-12-13 14:15:00 UTC").toISOString(), "2026-12-13T14:15:00.000Z");
    assert.equal(parseGhDate("сміття"), null);
    assert.equal(groupLabel("GPV33.1"), "33");
  });
});

describe("обмеження й приватність", () => {
  const metaKeys = () => db.prepare("SELECT key FROM meta").all().map((r) => r.key);

  test("без секрету вебхука запити не приймаються, навіть із порожнім заголовком", async () => {
    for (const secret of [undefined, ""]) {
      const r = await worker.fetch(
        new Request("https://x/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "" }, body: "{}" }),
        { ...env(), WEBHOOK_SECRET: secret },
        { waitUntil() {} }
      );
      assert.equal(r.status, 403);
    }
  });
  test("потік повідомлень: після 20 за хвилину мовчимо, адміна й інших це не стосується", async () => {
    for (let i = 0; i < 30; i++) await msg(1, "/help");
    assert.equal(sent.length, 20);
    await msg(2, "/help");
    assert.equal(sent.length, 21);
    for (let i = 0; i < 30; i++) await msg(ADMIN, "/help");
    assert.equal(sent.length, 51);
  });
  test("позачергова перевірка: не більше 3 на людину за 10 хв, адреса все одно зберігається", async () => {
    for (let i = 1; i <= 5; i++) {
      resetFlood();
      await msg(1, "/address");
      await msg(1, `Хрещатик ${i}`);
      await tap(1, "st:3");
    }
    assert.equal(dispatched.length, 3);
    assert.equal(user(1).state, "pending");
    assert.equal(user(1).house, "5");
    assert.match(last().text, /до 10 хвилин/);
    await msg(2, "/address");
    await msg(2, "Хрещатик 1");
    await tap(2, "st:3");
    assert.equal(dispatched.length, 4);
  });
  test("позачергова перевірка: спільна межа 20 за 10 хв", async () => {
    db.prepare("INSERT INTO meta VALUES ('runs', ?)").run(JSON.stringify(Array(20).fill(Date.now())));
    await msg(1, "/address");
    await msg(1, "Хрещатик 1");
    await tap(1, "st:3");
    assert.equal(dispatched.length, 0);
    assert.equal(user(1).state, "pending");
  });
  test("одночасні відгуки не обходять паузу", async () => {
    addActive(1);
    await Promise.all(Array.from({ length: 10 }, () => msg(1, "/feedback привіт")));
    assert.equal(sent.filter((m) => String(m.chat_id) === String(ADMIN)).length, 1);
  });
  test("відгук не дійшов — паузи немає, можна повторити", async () => {
    addActive(1);
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) =>
      String(JSON.parse(init.body).chat_id) === String(ADMIN) ? Response.json({ ok: false, error_code: 400 }, { status: 400 }) : real(url, init);
    await msg(1, "/feedback раз");
    assert.match(last().text, /Не вдалося передати/);
    globalThis.fetch = real;
    await msg(1, "/feedback два");
    assert.match(last().text, /передано/);
  });
  test("/delete працює і для того, хто лише написав відгук", async () => {
    await msg(1, "/feedback привіт");
    await msg(1, "/delete");
    assert.match(last().text, /Видалити всі ваші дані/);
    await tap(1, "del:yes");
    assert.deepEqual(metaKeys(), []);
    await msg(1, "/delete");
    assert.match(last().text, /нічого не збережено/);
  });
  test("після видалення стара кнопка Світлобота нічого не зберігає", async () => {
    await tap(1, "sv:mute");
    assert.deepEqual(metaKeys(), []);
  });
  test("дуже довга назва вулиці обрізається", async () => {
    await msg(1, "/start");
    await msg(1, "😀".repeat(2000));
    assert.match(last().text, /Не знайшов вулицю/);
    assert.ok(last().text.length < 600);
    assert.ok(last().text.isWellFormed());
  });
  test("мережева помилка зберігається без адреси запиту", async () => {
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (f) => realTimeout(f, 0);
    globalThis.fetch = async (url) => {
      throw new TypeError(`cannot load ${url}`);
    };
    try {
      await msg(1, "/help");
    } finally {
      globalThis.setTimeout = realTimeout;
    }
    const e = db.prepare("SELECT value FROM meta WHERE key = 'tg_error'").get().value;
    assert.match(e, /TypeError/);
    assert.doesNotMatch(e, /api\.telegram|botT/);
  });
});

// ------------------------------------------------------------ безпека

describe("безпека", () => {
  test("запит без секретного заголовка відхиляється", async () => {
    const res = await worker.fetch(new Request("https://x/telegram", { method: "POST", body: "{}" }), env(), {
      waitUntil() {},
    });
    assert.equal(res.status, 403);
  });
});

// ------------------------------------------------------------ реєстрація

describe("реєстрація адреси", () => {
  test("вулиця → кнопка → будинок → перевірка", async () => {
    await msg(1, "/start");
    assert.match(last().text, /Вас вітає/);
    await msg(1, "Хрещатик");
    const kb = last().reply_markup.inline_keyboard;
    assert.equal(kb[0][0].text, "вул. Хрещатик");
    await tap(1, kb[0][0].callback_data);
    assert.match(last().text, /номер будинку/);
    await msg(1, "5");
    assert.equal(user(1).state, "pending");
    assert.equal(user(1).house, "5");
    assert.deepEqual(dispatched, ["address"]);
  });
  test("вулиця з номером — номер не питається вдруге", async () => {
    await msg(1, "/start");
    await msg(1, "просп. Зразківський, 7а");
    assert.match(last().text, /Будинок <b>7а<\/b>/);
    await tap(1, last().reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(user(1).state, "pending");
    assert.equal(user(1).house, "7а");
  });
  test("вулиця з цифрою в назві («8 Березня») не ламається", async () => {
    await msg(1, "/start");
    await msg(1, "8 Березня");
    await tap(1, last().reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(user(1).state, "awaiting_house");
  });
  test("/address скидає запам'ятований номер", async () => {
    await msg(1, "/start");
    await msg(1, "Зразківський 9");
    await msg(1, "/address");
    await msg(1, "Хрещатик");
    await tap(1, last().reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(user(1).state, "awaiting_house");
  });
  test("імена користувачів не зберігаються", async () => {
    await call({ message: { chat: { id: 1, type: "private" }, from: { first_name: "Тест" }, text: "/start" } });
    assert.equal(user(1).name, null);
  });
});

// ------------------------------------------------------------ команди користувача

describe("команди користувача", () => {
  test("/stop зберігає дані, /start відновлює", async () => {
    addActive(1, { warn: 1 });
    await msg(1, "/stop");
    assert.equal(user(1).state, "stopped");
    await msg(1, "/start");
    assert.equal(user(1).state, "active");
    assert.equal(user(1).warn, 1);
    assert.equal(last().reply_markup.keyboard.at(-1)[0].text, "🔕 Не попереджати про світло");
  });
  test("/delete з підтвердженням", async () => {
    addActive(1);
    await msg(1, "/delete");
    await tap(1, "del:no");
    assert.ok(user(1));
    await msg(1, "/delete");
    await tap(1, "del:yes");
    assert.equal(user(1), undefined);
  });
  test("адреса чекає: сайт не пускає — кажемо прямо; нова адреса скидає позначку", async () => {
    addActive(31, { state: "pending" });
    for (const t of ["📅 Графік", "привіт"]) {
      await msg(31, t);
      assert.match(plain(last()), /Адреса ще перевіряється, зачекайте трохи/);
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('site_refused', '2026-12-30T19:21:00+02:00')").run();
    await msg(31, "привіт");
    assert.equal(plain(last()), "⏳ Адреса ще чекає на перевірку: сайт ДТЕК зараз недоступний для бота. Я напишу, щойно її перевірю.");
    db.prepare("INSERT INTO meta (key, value) VALUES ('wait_told:31', 'x')").run();
    db.prepare("UPDATE users SET state = 'awaiting_house' WHERE chat_id = 31").run();
    await msg(31, "9");
    assert.equal(user(31).state, "pending");
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'wait_told:31'").get().n, 0);
  });
  test("/delete стирає все про користувача і не чіпає інших", async () => {
    addActive(1);
    addActive(11);
    const put = (k, v = "1") => db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(k, v);
    const keys = ["pin", "svitlo_mute", "svitlo_intro", "remind", "hint", "fblast", "wait_told"];
    for (const k of keys) for (const id of [1, 11]) put(`${k}:${id}`);
    put("fbmsg:101", "1");
    put("fbmsg:102", "11");
    put("street:вул. Хрещатик");
    await tap(1, "del:yes");
    assert.equal(user(1), undefined);
    assert.ok(user(11));
    assert.deepEqual(
      db.prepare("SELECT key FROM meta ORDER BY key").all().map((r) => r.key),
      [...keys.map((k) => `${k}:11`), "fbmsg:102", "street:вул. Хрещатик"].sort()
    );
  });
  test("📅 Графік показує збережений графік", async () => {
    addActive(1);
    await msg(1, "📅 Графік");
    assert.equal(last().text, "ГРАФІК");
  });
});

// ------------------------------------------------------------ попередження про світло

describe("попередження про світло", () => {
  test("кнопка вмикає/вимикає і змінюється", async () => {
    addActive(1);
    await msg(1, "⏰ Попереджати про світло");
    assert.equal(user(1).warn, 1);
    assert.match(last().text, /Попередження про світло увімкнено/);
    assert.equal(last().reply_markup.keyboard.at(-1)[0].text, "🔕 Не попереджати про світло");
    await msg(1, "🔕 Не попереджати про світло");
    assert.equal(user(1).warn, 0);
    assert.match(last().text, /вимкнено/);
    assert.equal(last().reply_markup.keyboard.at(-1)[0].text, "⏰ Попереджати про світло");
  });
  test("«Ні, дякую» лише прибирає кнопки", async () => {
    addActive(1);
    const before = sent.length;
    await tap(1, "warn:no");
    assert.equal(sent.length, before);
    assert.equal(edited, 1);
    assert.equal(user(1).warn, 0);
  });
  test("повторне натискання — «вже увімкнено»", async () => {
    addActive(1, { warn: 1 });
    await tap(1, "warn:on");
    assert.match(last().text, /вже увімкнено/);
  });
  test("до завершення реєстрації — «спершу вкажіть адресу»", async () => {
    db.prepare("INSERT INTO users (chat_id, state) VALUES (2, 'awaiting_house')").run();
    await msg(2, "⏰ Попереджати про світло");
    assert.match(last().text, /Спершу вкажіть адресу/);
  });
});

// ------------------------------------------------------------ адмін

describe("аварійний режим: /emergency_on, /emergency_off", () => {
  const meta = (k) => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value ?? "null");
  const setM = (k, v) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
  const buttons = () => last().reply_markup.inline_keyboard.map((r) => r[0].callback_data.split("|")[0]);

  test("не адмін нічого не змінить", async () => {
    addActive(1);
    await msg(1, "/emergency_on");
    assert.doesNotMatch(last().text, /не діють/);
    await tap(1, "em:on:all");
    assert.equal(meta("emergency"), null);
    assert.equal(meta("broadcast"), null);
  });
  test("увімкнути й надіслати всім: перегляд, стан, розсилка", async () => {
    await msg(ADMIN, "/emergency_on");
    assert.match(plain(last()), /🚨 У Києві діють екстрені відключення/);
    assert.deepEqual(buttons(), ["em:on:all:e", "em:on:quiet:e", "em:no"]);
    assert.equal(meta("emergency"), null); // до натискання нічого не вмикається
    await tap(ADMIN, "em:on:all:e");
    assert.ok(meta("emergency").at);
    assert.match(meta("broadcast").html, /не діють: світло можуть вимкнути або ввімкнути будь-коли\. Попередження за 30 хв поки не надсилаю\. Напишу/);
    assert.match(meta("broadcast").html_no_warn, /будь-коли\. Напишу, щойно графіки повернуться\.$/);
    assert.equal(meta("broadcast").status, false);
    assert.deepEqual(dispatched, ["emergency"]);
  });
  test("без розсилки; «Коли світло?» і графік мають позначку, після вимкнення — ні", async () => {
    addActive(1);
    await msg(ADMIN, "/emergency_on");
    await tap(ADMIN, "em:on:quiet");
    assert.equal(meta("broadcast"), null);
    await msg(1, "/light");
    assert.equal(plain(last()), "🚨 Графіки зараз не діють\nКоли дадуть світло, невідомо. Напишу, щойно графіки повернуться.");
    await msg(1, "/status");
    assert.equal(plain(last()), "🚨 Графіки тимчасово не діють\n\nГРАФІК");
    await msg(ADMIN, "/emergency_off");
    await tap(ADMIN, "em:off:all");
    assert.equal(meta("emergency"), null);
    assert.equal(meta("broadcast").status, true);
    await msg(1, "/status");
    assert.equal(last().text, "ГРАФІК");
    await msg(1, "/light");
    assert.doesNotMatch(last().text, /не діють/);
  });
  test("повторне ввімкнення зберігає час початку; вимкнення без режиму — нічого", async () => {
    await msg(ADMIN, "/emergency_off");
    assert.match(last().text, /і так вимкнено/);
    setM("emergency", { at: "2026-12-22T21:00:00.000Z" });
    await msg(ADMIN, "/emergency_on");
    assert.match(last().text, /уже ввімкнено \(з 23:00\)/);
    assert.deepEqual(buttons(), ["em:on:all:e", "em:no"]);
    await tap(ADMIN, "em:on:all");
    assert.equal(meta("emergency").at, "2026-12-22T21:00:00.000Z");
  });
  test("чужу розсилку в черзі не затирає, власну застарілу прибирає", async () => {
    setM("broadcast", { html: "інша" });
    await tap(ADMIN, "em:on:all");
    assert.match(last().text, /Попередня розсилка ще не пішла/);
    assert.equal(meta("emergency"), null);
    await tap(ADMIN, "em:on:quiet");
    assert.equal(meta("broadcast").html, "інша");
    setM("broadcast", { html: "🚨", emergency: true });
    await tap(ADMIN, "em:off:quiet");
    assert.equal(meta("broadcast"), null);
  });
  test("дані Світлобота — без обіцянок графіка", () => {
    const days = JSON.stringify({ "2026-12-10": Array(24).fill("yes") });
    const fact = { src: SRC, on: false, date: "2026-12-10", minute: 14 * 60 };
    const t = plain({ text: factText(fact, days, new Date("2026-12-10T13:00:00Z"), true) });
    assert.match(t, /^🔴 Світла немає з 14:00 — .*\n⏱ Уже 1 год\n🚨 Графіки зараз не діють$/);
  });
});

describe("новини про графіки: розпізнавання", () => {
  const posts = JSON.parse(fs.readFileSync(new URL("./news-posts.json", import.meta.url), "utf8"));
  for (const p of posts) {
    test(`${p.at.slice(0, 10)} ${p.post}: ${p.kind}`, () => assert.equal(classifyNews(p.text), p.kind));
  }
  for (const p of JSON.parse(fs.readFileSync(new URL("./ukrenergo-posts.json", import.meta.url), "utf8"))) {
    test(`${p.at.slice(0, 10)} ${p.post}: ${p.kind}`, () => assert.equal(classifyNational(p.text), p.kind));
  }
  test("Укренерго: Київ поруч з іншими областями, скасування й обіцянка скасувати", () => {
    assert.equal(classifyNational("У Києві та окремих районах Київщини діють аварійні відключення."), "all");
    assert.equal(classifyNational("У Києві аварійні відключення скасовано."), "end");
    assert.equal(classifyNational("Аварійні відключення у Києві будуть скасовані згодом."), null);
    assert.equal(classifyNational("У Києві аварійні відключення скасовано. В окремих районах столиці діють аварійні відключення."), "unsure");
  });
  test("без поділу на рядки район теж не стає всім містом", () => {
    for (const p of posts.filter((x) => x.kind === "part")) {
      assert.notEqual(classifyNews(p.text.replace(/\n/g, " ")), "all", p.post);
    }
  });
  test("райони області поруч із Києвом — не київські райони", () => {
    const tail = ": за командою Укренерго застосовані екстрені відключення\nГрафіки не діють.";
    for (const area of ["райони області", "райони Київської області", "райони Київщини", "райони"]) {
      assert.equal(classifyNews(`‼️Київ, а також Броварський, Обухівський та Фастівський ${area}${tail}`), "all", area);
      assert.equal(classifyNews(`‼️Дарницький район Києва, а також Броварський і Бучанський ${area}${tail}`), "part", area);
      assert.equal(classifyNews(`‼️Броварський та Бучанський ${area}${tail}`), null, area);
    }
    assert.equal(classifyNews(`‼️Київ, Дарницький та Бориспільський райони${tail}`), "part");
  });
  test("банер сайту", () => {
    const N = "Шановні клієнти! За наказом НЕК Укренерго 17.11 діють стабілізаційні відключення електроенергії. ";
    const cases = [
      ["end", N + "Будь ласка, розумно споживайте електроенергію — це допоможе уникнути екстрених відключень."],
      ["end", N + "Індивідуальні графіки за адресою доступні на сайті."],
      ["part", N + "Через аварію в мережі знеструмлені частково Солом'янський, Оболонський райони. Тут графіки не діють."],
      ["part", "Шановні клієнти! За наказом НЕК Укренерго в Деснянському районі введені екстрені відключення електроенергії. Графіки відключень при цьому не діють."],
      ["all", "Шановні клієнти! За наказом НЕК Укренерго введені екстрені відключення електроенергії. Графіки відключень при цьому не діють. Будь ласка, розумно споживайте електроенергію."],
      ["all", "Шановні клієнти! Через масовану атаку без світла залишилася частина мешканців Печерського району. В інших районах столиці діють екстрені відключення через пошкодження обладнання."],
      ["all", "Шановні клієнти! Через атаку на енергообʼєкти в столиці зафіксовано аварійні відключення світла, через це стабілізаційні графіки не діють."],
      ["service", "Шановні клієнти! Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні."],
      ["unknown", "Шановні клієнти! Щось зовсім нове."],
    ];
    for (const [kind, text] of cases) assert.equal(classifyNews(text, { banner: true }), kind, text);
  });
  test("заголовок «екстрені» — лише коли їх так назвали", () => {
    assert.ok(isExtreme("Київ: запроваджені екстрені відключення"));
    assert.ok(!isExtreme("Графіки не діють. Екстрені служби працюють"));
  });
});

describe("новини про графіки: запитання адміну", () => {
  const T0 = Date.parse("2026-12-02T07:00:00Z");
  const meta = (k) => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value ?? "null");
  const setM = (k, v) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
  const buttons = (m) => m.reply_markup?.inline_keyboard.map((r) => r[0].callback_data.split("|")[0]);
  const ALL = "‼️Київ: за командою Укренерго запроваджені екстрені відключення<br/><br/>Графіки не діють.";
  const PART = "‼️Деснянський район: зафіксовано відключення світла. Графіки не діють<br/>В інших районах Києва діють стабілізаційні відключення.";
  const END = "💡Київ: повертаємось до графіків. Екстрені відключення скасовані";
  let pages, now;
  const post = (ch, id, text, at = now) =>
    `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="${ch}/${id}">` +
    `<div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div><time datetime="${new Date(at).toISOString()}"></time></div></div>`;
  const add = (ch, id, text, at) => (pages[ch] += post(ch, id, text, at));
  const tick = async (n = 3) => {
    for (let i = 0; i < n; i++) await onNews(env(), (now += 120_000)); // три запуски — усі канали
  };
  beforeEach(async () => {
    now = T0;
    pages = { dtek_ua: post("dtek_ua", 10, ALL), VA_Kyiv: post("VA_Kyiv", 50, "Доброго ранку"), Ukrenergo: post("Ukrenergo", 90, "Доброго ранку") };
    const tg = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const ch = url.match(/^https:\/\/t\.me\/s\/(\w+)$/)?.[1];
      return ch ? new Response(pages[ch], { status: pages[ch] ? 200 : 500 }) : tg(url, init);
    };
    addActive(1);
    await tick(); // перший запуск лише запам'ятовує
    assert.equal(sent.length, 0);
  });

  test("весь Київ: питає адміна, саме нічого не вмикає; повтор КМВА — без другого запитання", async () => {
    add("dtek_ua", 11, ALL);
    await tick();
    add("VA_Kyiv", 51, ALL);
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0].chat_id), String(ADMIN));
    assert.match(sent[0].text, /по всьому Києву[\s\S]*t\.me\/dtek_ua\/11/);
    assert.deepEqual(buttons(sent[0]), ["em:on:all:e", "em:on:quiet:e", "em:no"]);
    assert.equal(meta("emergency"), null);
    assert.equal(meta("broadcast"), null);
    await tap(ADMIN, "em:on:all:e");
    assert.ok(meta("emergency"));
    assert.match(meta("broadcast").html, /🚨 <b>У Києві діють екстрені відключення<\/b>/);
  });
  test("Укренерго: питає, а коли режим уже ввімкнено — мовчить; «аварійні» — ті самі екстрені", async () => {
    const OUT = "У столиці та чотирьох областях діють аварійні відключення електроенергії.";
    add("Ukrenergo", 91, OUT);
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /по всьому Києву[\s\S]*Укренерго[\s\S]*У Києві діють екстрені відключення/);
    assert.deepEqual(buttons(sent[0]), ["em:on:all:e", "em:on:quiet:e", "em:no"]);
    setM("emergency", { at: "2026-12-02T07:00:00Z", extreme: false });
    now += 3 * 3600_000;
    add("Ukrenergo", 92, OUT);
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(meta("emergency").extreme, true);
    add("Ukrenergo", 93, "У Києві скасовано аварійні відключення.");
    await tick();
    assert.deepEqual(buttons(sent[1]), ["em:off:all", "em:off:quiet", "em:no"]);
  });
  test("крон новин збігається з wrangler.toml і не запускає перевірку", async () => {
    assert.ok(fs.readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8").includes(`"${NEWS_CRON}"`));
    const waits = [];
    await worker.scheduled({ cron: NEWS_CRON }, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    assert.deepEqual(dispatched, []);
    assert.ok(Date.parse(meta("news").dtek_ua.at) > now || Date.parse(meta("news").VA_Kyiv.at) > now);
  });
  test("окремий район: лише до відома, без кнопок", async () => {
    add("dtek_ua", 11, PART);
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /лише в частині Києва/);
    assert.equal(buttons(sent[0]), undefined);
  });
  test("кінець: питає лише в аварійному режимі", async () => {
    add("VA_Kyiv", 51, END);
    await tick();
    assert.equal(sent.length, 0);
    setM("emergency", { at: "2026-12-02T07:00:00Z" });
    add("VA_Kyiv", 52, END);
    await tick();
    assert.deepEqual(buttons(sent[0]), ["em:off:all", "em:off:quiet", "em:no"]);
    assert.ok(meta("emergency")); // без кнопки не вимикається
  });
  test("екстрені чи ні: запам'ятовує причину для позначки в графіку", async () => {
    await tap(ADMIN, "em:on:quiet");
    assert.equal(meta("emergency").extreme, false);
    add("dtek_ua", 11, "‼️Київ: масштабна аварія<br/>Графіки відключень у столиці не діють.");
    await tick();
    assert.equal(meta("emergency").extreme, false);
    add("dtek_ua", 12, ALL);
    await tick();
    assert.equal(meta("emergency").extreme, true);
    await tap(ADMIN, "em:off:quiet");
    await tap(ADMIN, "em:on:quiet:e");
    assert.equal(meta("emergency").extreme, true);
    await tap(ADMIN, "em:off:quiet");
    now += 3 * 3600_000;
    add("dtek_ua", 13, ALL);
    await tick();
    assert.equal(meta("emergency"), null); // новина сама режим не вмикає
  });
  test("/emergency_on пише «екстрені», хіба що остання новина їх так не назвала", async () => {
    now = Date.now();
    const title = async () => {
      await msg(ADMIN, "/emergency_on");
      return [plain(last()).includes("🚨 У Києві діють екстрені відключення"), buttons(last())[0]];
    };
    pages = { dtek_ua: post("dtek_ua", 11, ALL, now - 7200_000), VA_Kyiv: post("VA_Kyiv", 51, PART, now - 60_000) };
    assert.deepEqual(await title(), [true, "em:on:all:e"]);
    pages.VA_Kyiv += post("VA_Kyiv", 52, END, now - 30_000);
    assert.deepEqual(await title(), [true, "em:on:all:e"]);
    pages.VA_Kyiv += post("VA_Kyiv", 53, "‼️Київ: масштабна аварія<br/>Графіки відключень у столиці не діють.", now - 20_000);
    assert.deepEqual(await title(), [false, "em:on:all"]);
    pages = { dtek_ua: "", VA_Kyiv: "" };
    assert.deepEqual(await title(), [true, "em:on:all:e"]);
  });
  test("джерело в розсилці — той допис, який адмін бачив у перегляді", async () => {
    const press = () => last().reply_markup.inline_keyboard[0][0].callback_data;
    add("Ukrenergo", 91, "У столиці діють аварійні відключення електроенергії.", Date.parse("2026-12-02T14:48:00Z"));
    await tick();
    assert.match(last().text, /повернуться\.\n\nЗа даними <a href="https:\/\/t\.me\/Ukrenergo\/91">Укренерго<\/a>, 02\.12, 16:48/);
    const data = press();
    assert.ok(Buffer.byteLength(data) <= 64);
    pages.Ukrenergo = "";
    await tap(ADMIN, data);
    for (const k of ["html", "html_no_warn"]) assert.match(meta("broadcast")[k], /Ukrenergo\/91">Укренерго<\/a>, 02\.12, 16:48$/);
    setM("broadcast", null);
    now = Date.now();
    pages.dtek_ua = post("dtek_ua", 12, ALL, now - 60_000);
    await msg(ADMIN, "/emergency_on");
    assert.match(last().text, /dtek_ua\/12">ДТЕК<\/a>, /);
    pages.dtek_ua += post("dtek_ua", 13, END, now - 30_000);
    await msg(ADMIN, "/emergency_on");
    assert.doesNotMatch(last().text, /За даними/);
    await tap(ADMIN, press());
    assert.match(meta("broadcast").html, /повернуться\.$/);
  });
  test("режим уже ввімкнено — підтвердження без кнопок", async () => {
    setM("emergency", { at: "2026-12-02T07:00:00Z" });
    add("dtek_ua", 11, ALL);
    await tick();
    assert.match(sent[0].text, /уже ввімкнено/);
    assert.equal(buttons(sent[0]), undefined);
  });
  test("не доставлено — питає ще раз; старий допис — ні", async () => {
    add("dtek_ua", 11, ALL);
    tgFail = 100;
    await tick();
    assert.equal(sent.length, 0);
    tgFail = 0;
    await tick();
    assert.equal(sent.length, 1);
    now += 24 * 3600_000;
    add("dtek_ua", 12, ALL, now - 7 * 3600_000);
    await tick();
    assert.equal(sent.length, 1);
  });
  test("банер: технічні роботи — тиша, новий текст — запитання", async () => {
    setM("banner", { text: "Шановні клієнти! Ми проводимо технічні роботи." });
    await tick();
    setM("banner", { text: "Шановні клієнти! Введені екстрені відключення електроенергії. Графіки не діють." });
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Банер на сайті ДТЕК/);
    assert.equal(buttons(sent[0])[0], "em:on:all:e");
    setM("banner", { text: "Шановні клієнти! Щось <нове>." });
    await tick();
    assert.match(last().text, /не розпізнав[\s\S]*&lt;нове&gt;/);
  });
  test("банер: перший побачений і той самий після зникнення — теж новина", async () => {
    const text = "Шановні клієнти! Введені екстрені відключення електроенергії. Графіки не діють.";
    setM("banner", { text });
    await tick();
    assert.equal(sent.length, 1);
    setM("banner", { text: "" });
    await tick();
    setM("banner", { text });
    await tick();
    assert.equal(sent.length, 1); // щойно питали — не повторюємо
    setM("banner", { text: "" });
    await tick();
    now += 3 * 3600_000;
    setM("banner", { text });
    await tick();
    assert.equal(sent.length, 2);
  });
  test("канал не читається ~годину — одне попередження", async () => {
    pages.dtek_ua = "";
    await tick(40);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /не вдається прочитати канал ДТЕК/);
  });
});

describe("адмін: /broadcast і /stats", () => {
  test("звичайний користувач не має доступу", async () => {
    addActive(1);
    await msg(1, "/broadcast привіт");
    assert.doesNotMatch(last().text, /побачать/);
    await msg(1, "/stats");
    assert.doesNotMatch(last().text, /Статистика/);
    await tap(1, "bc:send");
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'broadcast'").get().n, 0);
  });
  test("розсилка: перегляд → скасування → відправка", async () => {
    addActive(ADMIN);
    addActive(1);
    await msg(ADMIN, "/broadcast Тест <розсилки>");
    assert.match(last().text, /2 активних/);
    assert.match(last().text, /&lt;розсилки&gt;/);
    await tap(ADMIN, "bc:no");
    await msg(ADMIN, "/broadcast Тест");
    await tap(ADMIN, "bc:send");
    const bc = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'broadcast'").get().value);
    assert.match(bc.html, /Тест/);
    assert.deepEqual(dispatched, ["broadcast"]);
  });
  test("розсилка лише своєму будинку", async () => {
    addActive(ADMIN);
    addActive(1);
    addActive(2, { house: "9" });
    await msg(ADMIN, "/broadcast_house Для сусідів");
    const kb = last().reply_markup.inline_keyboard;
    assert.match(last().text, /Якому будинку/);
    const i = kb.findIndex((r) => r[0].text === "просп. Зразківський, 7 — 2");
    assert.ok(i >= 0);
    assert.ok(kb.some((r) => r[0].text === "просп. Зразківський, 9 — 1"));
    await tap(ADMIN, kb[i][0].callback_data);
    assert.match(plain(last()), /2 активних користувачів з адресою просп\. Зразківський, 7/);
    await tap(ADMIN, "bc:send");
    const bc = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'broadcast'").get().value);
    assert.deepEqual(bc.to, { street: "просп. Зразківський", house: "7" });
    assert.match(bc.html, /Для сусідів/);
    await msg(1, "/broadcast_house привіт");
    assert.doesNotMatch(last().text, /побачать|Якому/);
  });
  test("розсилка будинку: спершу будинок, потім текст", async () => {
    addActive(ADMIN);
    addActive(2, { house: "9" });
    await msg(ADMIN, "/broadcast_house");
    const kb = last().reply_markup.inline_keyboard;
    await tap(ADMIN, kb.find((r) => r[0].text.startsWith("просп. Зразківський, 9"))[0].callback_data);
    assert.match(last().text, /Надішліть текст повідомлення/);
    await msg(ADMIN, "Вода буде з 12:00");
    assert.match(plain(last()), /1 активних користувачів з адресою просп\. Зразківський, 9:[\s\S]*Вода буде з 12:00/);
    await tap(ADMIN, "bc:send");
    const bc = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'broadcast'").get().value);
    assert.deepEqual(bc.to, { street: "просп. Зразківський", house: "9" });
  });
  test("/group_fix: закріпити групу, помилка вводу, зняти", async () => {
    addActive(ADMIN);
    addActive(2, { house: "9" });
    await msg(2, "/group_fix");
    assert.doesNotMatch(plain(last()), /Ручні групи/);
    await msg(ADMIN, "/group_fix");
    assert.match(plain(last()), /Зараз жодної/);
    await tap(ADMIN, "gfa");
    const kb = last().reply_markup.inline_keyboard;
    await tap(ADMIN, kb.find((r) => r[0].text.startsWith("просп. Зразківський, 9"))[0].callback_data);
    assert.match(plain(last()), /Яку групу закріпити/);
    await msg(ADMIN, "abc");
    assert.match(plain(last()), /Не схоже на номер групи/);
    await msg(ADMIN, "33");
    assert.match(plain(last()), /закріплено групу 33/);
    let fx = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'group_fix'").get().value);
    assert.deepEqual(fx, { "просп. Зразківський|9": "GPV33.1" });
    await msg(ADMIN, "/group_fix");
    assert.match(plain(last()), /просп\. Зразківський, 9 — група 33/);
    await tap(ADMIN, last().reply_markup.inline_keyboard[0][0].callback_data);
    assert.match(plain(last()), /Закріплення для просп\. Зразківський, 9 знято/);
    fx = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'group_fix'").get().value);
    assert.deepEqual(fx, { "просп. Зразківський|9": null });
  });
  test("/group_fix: адреса, що чекає на перевірку, — угорі; у розсилці будинку її немає", async () => {
    addActive(ADMIN);
    addActive(2, { house: "9" });
    db.prepare("UPDATE users SET state = 'pending' WHERE chat_id = 2").run();
    await msg(ADMIN, "/group_fix");
    await tap(ADMIN, "gfa");
    const kb = last().reply_markup.inline_keyboard;
    assert.match(kb[0][0].text, /^⏳ просп\. Зразківський, 9/);
    await tap(ADMIN, kb[0][0].callback_data);
    await msg(ADMIN, "3");
    const fx = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'group_fix'").get().value);
    assert.deepEqual(fx, { "просп. Зразківський|9": "GPV3.1" });
    await msg(ADMIN, "/broadcast_house");
    assert.doesNotMatch(JSON.stringify(last().reply_markup), /Зразківський, 9/);
  });
  test("/stats рахує стани", async () => {
    addActive(ADMIN, { warn: 1 });
    addActive(1);
    db.prepare("INSERT INTO users (chat_id, state) VALUES (2, 'awaiting_street')").run();
    db.prepare("INSERT INTO users (chat_id, state) VALUES (3, 'stopped')").run();
    db.prepare(
      "INSERT INTO users (chat_id, state, updated_at) VALUES (4, 'awaiting_house', datetime('now', '-3 days'))"
    ).run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('nf:' || date('now', '-10 days'), '5')").run();
    await msg(5, "/start");
    await msg(5, "Неіснуюча");
    await msg(5, "Теж неіснуюча");
    await msg(ADMIN, "/stats");
    const t = plain(last());
    assert.match(t, /Усього: 6/);
    assert.match(t, /Активні: 2 · ⏰ з попередженнями: 1/);
    assert.match(t, /Реєструються: 2 · покинули реєстрацію: 1/);
    assert.match(t, /Не знайдено вулицю за 7 днів: 2/);
    assert.match(t, /Відписані: 1/);
    assert.doesNotMatch(t, /Групи/);
  });
});

describe("адмін: /remind", () => {
  const abandoned = (id, state, street = null) =>
    db.prepare(
      "INSERT INTO users (chat_id, state, street, updated_at) VALUES (?, ?, ?, datetime('now', '-2 days'))"
    ).run(id, state, street);

  test("недоступна звичайним користувачам", async () => {
    abandoned(2, "awaiting_street");
    await msg(1, "/remind");
    assert.ok(!sent.some((m) => m.chat_id === 2));
    assert.doesNotMatch(last().text, /Нагадування отримають/);
  });

  test("показує кількість, надсилає один раз, правильний текст для кроку", async () => {
    abandoned(2, "awaiting_street");
    abandoned(3, "awaiting_house", "вул. Хрещатик");
    db.prepare("INSERT INTO users (chat_id, state) VALUES (4, 'awaiting_street')").run(); // свіжий — не чіпаємо
    addActive(5);
    await msg(ADMIN, "/remind");
    assert.match(plain(last()), /Нагадування отримають 2 .*на вулиці: 1, на будинку: 1/s);
    sent = [];
    await tap(ADMIN, "rm:send");
    const to = (id) => sent.find((m) => m.chat_id === id);
    assert.match(to(2).text, /Залишилось вказати адресу/);
    assert.match(to(3).text, /номер будинку на вулиці вул\. Хрещатик/);
    assert.ok(!to(4) && !to(5));
    assert.match(plain(last()), /Нагадування надіслано: 2/);
    await msg(ADMIN, "/remind");
    assert.match(last().text, /Нікому нагадувати/);
  });

  test("скасування нічого не надсилає", async () => {
    abandoned(2, "awaiting_street");
    await msg(ADMIN, "/remind");
    sent = [];
    await tap(ADMIN, "rm:no");
    assert.ok(!sent.some((m) => m.chat_id === 2));
  });
});

describe("відгуки", () => {
  test("/feedback текст → адмін → Reply → користувач", async () => {
    addActive(1);
    await msg(1, "/feedback Бот класний");
    const toAdmin = sent.find((m) => m.chat_id === String(ADMIN));
    assert.match(toAdmin.text, /Бот класний/);
    assert.match(toAdmin.text, /просп\. Зразківський, 7/);
    assert.match(last().text, /Дякую/);
    const adminMsgId = msgId - 1; // повідомлення адміну було перед «Дякую»
    await msg(ADMIN, "Дякую за відгук!", { reply_to_message: { message_id: adminMsgId } });
    const toUser = sent.find((m) => m.chat_id === "1" && /Відповідь адміністратора/.test(m.text));
    assert.ok(toUser, "відповідь дійшла користувачу");
    assert.match(last().text, /Відповідь надіслано/);
  });
  test("/feedback без тексту → наступне повідомлення", async () => {
    addActive(1);
    await msg(1, "/feedback");
    assert.match(last().text, /Напишіть одним повідомленням/);
    await msg(1, "Не знайшов свою вулицю");
    assert.ok(sent.some((m) => m.chat_id === String(ADMIN) && /Не знайшов свою вулицю/.test(m.text)));
  });
  test("кнопка меню під час очікування відгуку не пересилається", async () => {
    addActive(1);
    await msg(1, "/feedback");
    await msg(1, "📅 Графік");
    assert.ok(!sent.some((m) => m.chat_id === String(ADMIN)));
    assert.equal(last().text, "ГРАФІК");
  });
  test("не частіше ніж раз на 30 с", async () => {
    addActive(1);
    await msg(1, "/feedback раз");
    await msg(1, "/feedback два");
    assert.match(last().text, /Зачекайте/);
  });
});

// ------------------------------------------------------------ розклад (Cloudflare Cron)

describe("розклад", () => {
  const cron = async () => {
    const waits = [];
    await worker.scheduled({}, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  test("запускає перевірку з причиною cron", async () => {
    await cron();
    assert.deepEqual(dispatched, ["cron"]);
  });
  test("одиночний збій — без попередження", async () => {
    ghStatus = 502;
    await cron();
    ghStatus = 204;
    await cron();
    assert.equal(sent.length, 0);
  });
  test("збій GitHub — одне попередження після двох невдач, потім «знову працює»", async () => {
    ghStatus = 500;
    await cron();
    await cron();
    await cron();
    const alerts = sent.filter((m) => /збій GitHub \(помилка 500\)/.test(m.text));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].text, /не запускаються з \d\d:\d\d\. Робити нічого не потрібно/);
    ghStatus = 204;
    await cron();
    assert.match(last().text, /знову запускаються \(перерва \d+ хв\)/);
  });
  test("недійсний токен — окремий текст", async () => {
    ghStatus = 401;
    await cron();
    await cron();
    assert.match(last().text, /не приймає токен .*помилка 401/s);
  });
  test("попередження про закінчення токена — раз на добу", async () => {
    ghExpiry = new Date(Date.now() + 5 * 86400000 + 3600e3).toISOString().replace("T", " ").slice(0, 19) + " UTC";
    await cron();
    await cron();
    assert.equal(sent.filter((m) => /GH_DISPATCH_TOKEN<\/code> закінчується/.test(m.text)).length, 1);
  });
});

// ------------------------------------------------------------ «Коли світло?»

describe("«Коли світло?»", () => {
  const D = "2026-11-17", T = "2026-11-18";
  const TODAY = [...Array(13).fill("yes"), ...Array(5).fill("no"), ...Array(4).fill("yes"), "no", "no"];
  const at = (hh, mm) => new Date(`${D}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+02:00`);
  const say = (days, t) => whenLight(JSON.stringify(days), t).replace(/<\/?[bi]>/g, "");

  test("світло є — до котрої і що далі", () => {
    assert.equal(say({ [D]: TODAY }, at(10, 45)),
      "🟢 Зараз за графіком світло є\nДо 13:00 — ще 2 год 15 хв\nДалі: 🔴 без світла 13:00–18:00 (5 год)");
  });
  test("світла немає — коли дадуть", () => {
    assert.equal(say({ [D]: TODAY }, at(14, 55)),
      "🔴 Зараз за графіком світла немає\nДадуть о 18:00 — через 3 год 5 хв\nДалі: 🟢 світло 18:00–22:00 (4 год)");
  });
  test("до кінця доби, графіка на завтра немає", () => {
    const t = say({ [D]: TODAY }, at(22, 30));
    assert.match(t, /За графіком — до кінця доби/);
    assert.match(t, /Графік на завтра ще не опубліковано/);
  });
  test("сайт не пускає — про завтра не кажемо «не опубліковано»", async () => {
    const t = whenLight(JSON.stringify({ [D]: TODAY }), at(22, 30), true);
    assert.match(t, /Графік на завтра поки недоступний/);
    assert.doesNotMatch(t, /не опубліковано/);
    addActive(77);
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" }).format(new Date());
    db.prepare("UPDATE users SET last_days = ? WHERE chat_id = 77").run(JSON.stringify({ [today]: Array(24).fill("yes") }));
    await msg(77, "💡 Коли світло?");
    assert.match(plain(last()), /Графік на завтра ще не опубліковано/);
    db.prepare("INSERT INTO meta (key, value) VALUES ('site_refused', '2026-12-29T21:10:00+02:00')").run();
    await msg(77, "💡 Коли світло?");
    assert.match(plain(last()), /Графік на завтра поки недоступний/);
  });
  test("через північ", () => {
    assert.match(say({ [D]: TODAY, [T]: ["no", "no", ...Array(22).fill("yes")] }, at(22, 30)),
      /Дадуть завтра о 02:00 — через 3 год 30 хв/);
    assert.match(say({ [D]: [...Array(23).fill("yes"), "no"], [T]: ["no", ...Array(23).fill("yes")] }, at(21, 0)),
      /без світла 23:00–01:00 завтра \(2 год\)/);
    assert.match(say({ [D]: [...Array(20).fill("no"), ...Array(4).fill("yes")], [T]: Array(24).fill("no") }, at(20, 30)),
      /До 24:00 — ще 3 год 30 хв/);
  });
  test("без відключень і без графіка", () => {
    assert.match(say({ [D]: Array(24).fill("yes") }, at(9, 0)), /Відключень за графіком до кінця доби немає/);
    assert.equal(say({}, at(9, 0)), "Графіка на сьогодні поки немає.");
  });
  test("fmtLeft", () => {
    assert.equal(fmtLeft(45), "45 хв");
    assert.equal(fmtLeft(120), "2 год");
    assert.equal(fmtLeft(135), "2 год 15 хв");
  });
  test("кнопка відповідає активному і просить адресу в інших", async () => {
    db.prepare("INSERT INTO users (chat_id, state, street, house, grp, last_days) VALUES (1,'active','x','7','GPV33.1',?)")
      .run(JSON.stringify({ [kyivNow().date]: Array(24).fill("yes") }));
    await msg(1, "💡 Коли світло?");
    assert.match(last().text, /Зараз за графіком/);
    assert.equal(last().reply_markup.keyboard[0][0].text, "💡 Коли світло?");
    db.prepare("INSERT INTO users (chat_id, state) VALUES (2, 'awaiting_street')").run();
    await msg(2, "/light");
    assert.match(last().text, /Спершу вкажіть адресу/);
  });
});

describe("Світлобот (пробний режим)", () => {
  const post = (id, iso, line1, line2) =>
    `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="svitlobot_Zrazkivska4/${id}">` +
    `<div class="tgme_widget_message_text js-message_text" dir="auto">${line1}<br/>${line2}<br/>📅 Очікуємо за розкладом о 23:30</div>` +
    `<a class="tgme_widget_message_date"><time datetime="${iso}" class="time">x</time></a></div></div>`;
  const OFF = post(254, "2026-12-06T14:38:00+00:00", "🔴 16:34 Світло зникло", "🕓 Воно було 17год 41хв");
  const ON = post(255, "2026-12-06T18:41:00+00:00", "🟢 20:41 Світло з&#39;явилося", "🕓 Його не було 4год 6хв");
  let page;
  const svitlo = async () => {
    const waits = [];
    await worker.scheduled({ cron: SVITLO_CRON }, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  beforeEach(() => {
    addSource();
    const tg = globalThis.fetch;
    globalThis.fetch = async (url, init) =>
      url.startsWith("https://t.me/s/") ? new Response(page, { status: page ? 200 : 500 }) : tg(url, init);
    // графік адміна на 06.12: відключення 16:30–20:30
    const hours = Array.from({ length: 24 }, (_, i) => (i >= 17 && i < 20 ? "no" : "yes"));
    hours[16] = "second";
    hours[20] = "first";
    db.prepare("INSERT INTO users (chat_id, state, last_days) VALUES (?, 'active', ?)").run(
      ADMIN, JSON.stringify({ "2026-12-06": hours })
    );
  });

  test("розбір сторінки каналу", () => {
    const ev = parseSvitlo(OFF + ON);
    assert.deepEqual(ev.map((e) => [e.id, e.on, e.minute, e.date, e.dur]), [
      [254, false, 16 * 60 + 34, "2026-12-06", 17 * 60 + 41],
      [255, true, 20 * 60 + 41, "2026-12-06", 4 * 60 + 6],
    ]);
  });

  test("перший запуск мовчить, далі — зникло / з'явилося з графіком, лише адміну", async () => {
    page = ON;
    await svitlo();
    assert.equal(sent.length, 0);
    page = ON + post(256, "2026-12-07T14:38:00+00:00", "🔴 16:34 Світло зникло", "🕓 Воно було 20год");
    await svitlo();
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0].chat_id), String(ADMIN));
    assert.match(plain(sent[0]), /Пробний режим \(просп\. Зразківський, 7\) — так побачать мешканці:\n\n🔴 Світло зникло о 16:34 — за даними Світлобота на сусідньому будинку \(вул\. Зразківська, 4\)/);
    await svitlo();
    assert.equal(sent.length, 1); // без повторів
  });

  test("п'ять джерел змінилися одночасно — у межах лімітів Cloudflare, кожному одне повідомлення", async () => {
    const list = [1, 2, 3, 4, 5].map((n) => ({ ...SRC, id: `c${n}`, channel: `c${n}`, live: true, targets: [{ street: "вул. Хрещатик", house: String(n) }] }));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'svitlo_sources'").run(JSON.stringify(list));
    for (let i = 0; i < 50; i++) addActive(1000 + i, { street: "вул. Хрещатик", house: String((i % 5) + 1) });
    page = OFF;
    await svitlo();
    let queries = 0;
    let external = 0;
    const real = db;
    const net = globalThis.fetch;
    globalThis.fetch = (...a) => (external++, net(...a));
    db = { prepare: (sql) => (queries++, real.prepare(sql)) };
    try {
      page = OFF + ON;
      await svitlo();
    } finally {
      db = real;
    }
    assert.ok(queries <= 45, `запитів до бази: ${queries}`);
    assert.ok(external <= 48, `зовнішніх запитів: ${external}`);
    await svitlo();
    assert.equal(sent.length, 50);
    assert.equal(new Set(sent.map((m) => m.chat_id)).size, 50);
  });

  test("в аварійному режимі повідомлення без рядків «за графіком»", async () => {
    const days = JSON.stringify({ "2026-12-07": Array(24).fill("yes") });
    db.prepare("INSERT OR REPLACE INTO users (chat_id, state, street, house, last_days) VALUES (1, 'active', 'просп. Зразківський', '7', ?)").run(days);
    page = ON;
    await svitlo();
    const off = post(256, "2026-12-07T14:38:00+00:00", "🔴 16:34 Світло зникло", "🕓 Воно було 20год");
    const on = post(257, "2026-12-07T15:38:00+00:00", "🟢 17:34 Світло з&#39;явилося", "🕓 Його не було 1год");
    page = ON + off;
    await svitlo();
    assert.match(last().text, /за графіком/i); // звичайний режим
    assert.doesNotMatch(last().text, /🚨/);
    db.prepare("INSERT INTO meta (key, value) VALUES ('emergency', '{\"at\":\"2026-12-07T14:50:00Z\"}')").run();
    page = ON + off + on;
    await svitlo();
    assert.match(plain(last()), /з'явилося о 17:34 .*\n⏱ Світла не було 1 год\n🚨 Графіки поки не діють, світло можуть знову вимкнути$/);
    assert.doesNotMatch(last().text, /за графіком/i);
    page = ON + off + on + post(258, "2026-12-07T16:38:00+00:00", "🔴 18:34 Світло зникло", "🕓 Воно було 1год");
    await svitlo();
    assert.match(last().text, /зникло о 18:34/);
    assert.doesNotMatch(last().text, /🚨|за графіком/i);
  });

  test("тексти з графіком", () => {
    const days = JSON.stringify({ "2026-12-06": Array.from({ length: 24 }, (_, i) => (i >= 17 && i < 20 ? "no" : i === 16 ? "second" : i === 20 ? "first" : "yes")) });
    const [off, on] = parseSvitlo(OFF + ON);
    const s = scheduleAt(days, off.date, off.minute);
    assert.match(svitloText(off, s, SRC), /🔴 <b>Світло зникло о 16:34 — за даними Світлобота на сусідньому будинку \(вул\. Зразківська, 4\)<\/b>\n⏱ Світло було 17 год 41 хв\n📅 За графіком світла не буде до 20:30 \(відключення 16:30–20:30\)/);
    assert.match(svitloText(on, null, SRC, days), /🟢 <b>Світло з'явилося о 20:41 — за даними Світлобота на сусідньому будинку \(вул\. Зразківська, 4\)<\/b>\n⏱ Світла не було 4 год 6 хв\n📅 Сьогодні відключень за графіком більше немає/);
    const morning = { ...off, minute: 9 * 60 + 6 };
    assert.match(svitloText(morning, scheduleAt(days, off.date, morning.minute), SRC), /📅 За графіком світло мало бути до 16:30 — це відключення поза графіком/);
  });

  test("«з'явилося» бере графік за поточною групою, а не тією, що була при зникненні", async () => {
    page = OFF;
    await svitlo(); // перший запуск — запам'ятали «зникло о 16:34»
    db.prepare("UPDATE meta SET value = ? WHERE key = 'svitlo:svitlobot_Zrazkivska4'").run(
      JSON.stringify({ id: 254, on: false, off: { date: "2026-12-06", minute: 16 * 60 + 34 }, ev: { date: "2026-12-06", minute: 16 * 60 + 34 } })
    );
    // нова група: відключення 16:00–21:00
    const hours = Array.from({ length: 24 }, (_, i) => (i >= 16 && i < 21 ? "no" : "yes"));
    db.prepare("UPDATE users SET last_days = ? WHERE chat_id = ?").run(JSON.stringify({ "2026-12-06": hours }), ADMIN);
    page = OFF + ON;
    await svitlo();
    assert.match(plain(last()), /Світло з'явилося о 20:41/);
  });

  test("разовий збій — тихо; 5 поспіль — попередження з причиною; потім «знову читається»", async () => {
    page = "";
    await svitlo();
    page = ON;
    await svitlo();
    assert.equal(sent.length, 0);
    page = "";
    for (let i = 0; i < 6; i++) await svitlo();
    const alerts = sent.filter((m) => /Не вдається прочитати канал Світлобота/.test(m.text));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].text, /Причина: Telegram відповідає помилкою 500\./);
    page = ON;
    await svitlo();
    assert.match(last().text, /✅ Канал Світлобота \(просп\. Зразківський, 7\) знову читається \(перерва \d+ хв\)/);
  });

  test("коротке блимання між опитуваннями — без повідомлення і час «є з» не змінюється", async () => {
    page = OFF + ON; // світло є з 20:41
    await svitlo();
    const OFF2 = post(256, "2026-12-06T19:10:00+00:00", "🔴 21:06 Світло зникло", "🕓 Воно було 25хв");
    const ON2 = post(257, "2026-12-06T19:13:00+00:00", "🟢 21:09 Світло з&#39;явилося", "🕓 Його не було 3хв");
    page = OFF + ON + OFF2 + ON2; // обидва пости потрапили між двома опитуваннями
    await svitlo();
    assert.equal(sent.length, 0);
    const sv = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'svitlo:svitlobot_Zrazkivska4'").get().value);
    assert.equal(sv.id, 257);
    assert.equal(sv.on, true);
    assert.equal(sv.ev.minute, 20 * 60 + 41);
    // «Світло було …» — теж від 20:41, а не від блимання
    page += post(258, "2026-12-06T20:12:00+00:00", "🔴 22:09 Світло зникло", "🕓 Воно було 1год");
    await svitlo();
    assert.match(plain(last()), /зникло о 22:09 .*\n⏱ Світло було 1 год 28 хв/);
  });

  test("після перерви в читанні каналу тривалість — від Світлобота", async () => {
    page = OFF + ON;
    await svitlo();
    page = "";
    await svitlo();
    page = OFF + ON + post(258, "2026-12-06T20:12:00+00:00", "🔴 22:09 Світло зникло", "🕓 Воно було 1год");
    await svitlo();
    assert.match(plain(last()), /зникло о 22:09 .*\n⏱ Світло було 1 год(\n|$)/);
  });

  test("скільки триває: «Коли світло?» і невідома тривалість", () => {
    const at = new Date(Date.UTC(2026, 11, 10, 16, 43)); // 18:43 Київ
    const text = (date, minute, on = false) => plain({ text: factText({ src: SRC, on, date, minute }, null, at, true) });
    assert.match(text("2026-12-10", 17 * 60 + 28), /^🔴 Світла немає з 17:28 — .*\n⏱ Уже 1 год 15 хв\n🚨 Графіки зараз не діють$/);
    assert.match(text("2026-12-09", 16 * 60 + 26, true), /^🟢 Світло є з 09\.12, 16:26 — .*\n⏱ Уже 1 д 2 год 17 хв\n/);
    assert.match(text("2026-12-09", 18 * 60 + 43), /⏱ Уже 1 д\n/);
    assert.match(text("2026-12-10", 18 * 60 + 43), /⏱ Уже менше хвилини\n/);
    const off = { on: false, date: "2026-12-10", minute: 17 * 60 + 28, dur: null };
    assert.doesNotMatch(svitloText(off, null, SRC), /⏱/);
  });

  test("сторінка без повідомлень про світло — своя причина", async () => {
    page = "<html>інший формат</html>";
    for (let i = 0; i < 5; i++) await svitlo();
    assert.match(last().text, /не знайдено повідомлень про світло/);
  });

  test("збій Telegram: повтор у межах запуску, а якщо не вдалось — на наступному запуску", async () => {
    page = OFF;
    await svitlo();
    page = OFF + ON;
    tgFail = 3; // усі 3 спроби цього запуску невдалі
    await svitlo();
    assert.equal(sent.length, 0);
    const st = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'svitlo_status:svitlobot_Zrazkivska4'").get().value);
    assert.equal(st.sent.retry, true);
    assert.equal(JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'tg_error'").get().value).status, 502);
    tgFail = 1; // наступний запуск: перша спроба невдала, друга — успішна
    await svitlo();
    assert.equal(sent.length, 1);
    assert.match(plain(sent[0]), /Світло з'явилося о 20:41/);
    await svitlo();
    assert.equal(sent.length, 1); // без повторів після успіху
  });

  test("для мешканців: /svitlo_on, розсилка подій лише своїй адресі, відмова і повернення, рядок у «Коли світло?»", async () => {
    const days = db.prepare("SELECT last_days FROM users WHERE chat_id = ?").get(ADMIN).last_days;
    db.prepare("UPDATE users SET street = 'просп. Зразківський', house = '7', grp = 'GPV33.1' WHERE chat_id = ?").run(ADMIN);
    db.prepare("INSERT INTO users (chat_id, state, street, house, grp, last_days) VALUES (5, 'active', 'просп. Зразківський', '7', 'GPV33.1', ?)").run(days);
    db.prepare("INSERT INTO users (chat_id, state, street, house, grp, last_days) VALUES (6, 'active', 'вул. Хрещатик', '1', 'GPV1.1', ?)").run(days);
    await msg(5, "/svitlo_on");
    assert.equal(sent.length, 0); // не адмін — нічого
    await msg(ADMIN, "/svitlo_on");
    await tap(ADMIN, "svon:svitlobot_Zrazkivska4");
    const intro = sent.filter((m) => /Нове для мешканців просп\. Зразківський, 7/.test(m.text));
    assert.deepEqual(intro.map((m) => String(m.chat_id)).sort(), [String(ADMIN), "5"]);
    assert.equal(intro[0].reply_markup.inline_keyboard[0][0].callback_data, "sv:mute");
    assert.match(last().text, /Знайомство надіслано: 2 з 2/);

    page = OFF;
    await svitlo();
    sent = [];
    page = OFF + ON;
    await svitlo();
    assert.deepEqual(sent.map((m) => String(m.chat_id)).sort(), [String(ADMIN), "5"]);
    assert.doesNotMatch(sent[0].text, /Пробний/);
    assert.match(plain(sent[0]), /🟢 Світло з'явилося о 20:41 — за даними Світлобота/);

    sent = [];
    await tap(5, "sv:mute");
    assert.match(last().text, /більше не надходитимуть/);
    await msg(6, "/svitlo");
    assert.match(last().text, /немає даних Світлобота/);

    await msg(ADMIN, BTN_NOW_TEXT);
    assert.match(plain(last()), /^🟢 Світло є з 06\.12, 20:41 — за даними Світлобота на сусідньому будинку/);
    await msg(5, BTN_NOW_TEXT);
    assert.doesNotMatch(plain(last()), /Світлобот/); // відмовився — без рядка
    await msg(5, "/svitlo");
    assert.match(last().text, /знову ввімкнено/);

    await msg(ADMIN, "/svitlo_off");
    await tap(ADMIN, "svoff:svitlobot_Zrazkivska4");
    assert.match(last().text, /вимкнено/);
    await msg(ADMIN, BTN_NOW_TEXT);
    assert.doesNotMatch(plain(last()), /Світлобот/);
  });

  test("світло дали посеред відключення за графіком — повідомлення і «Коли світло?»", () => {
    const h = Array.from({ length: 24 }, (_, i) => (i >= 13 && i < 19 ? "no" : i === 19 ? "first" : "yes"));
    const days = JSON.stringify({ "2026-12-10": h }); // відключення 13:00–19:30
    const on = { on: true, date: "2026-12-10", minute: 14 * 60 + 39, dur: 92 };
    assert.match(
      plain({ text: svitloText(on, null, SRC, days) }),
      /⏱ Світла не було 1 год 32 хв\n📅 За графіком відключення до 19:30 — світло дали раніше, можуть знову вимкнути$/
    );
    const at = (hh, mm) => new Date(Date.UTC(2026, 11, 10, hh - 2, mm));
    assert.match(
      plain({ text: factText({ src: SRC, on: true, date: "2026-12-10", minute: 14 * 60 + 39 }, days, at(14, 45)) }),
      /📅 За графіком відключення до 19:30 — світло дали раніше, можуть знову вимкнути/
    );
    assert.match(
      plain({ text: factText({ src: SRC, on: true, date: "2026-12-10", minute: 8 * 60 + 12 }, days, at(13, 20)) }),
      /📅 За графіком відключення з 13:00 до 19:30, але світло поки не вимикали — можуть вимкнути будь-якої миті/
    );
    // відключення почалось учора о 22:30 і триває до 14:00 сьогодні
    const yh = Array.from({ length: 24 }, (_, i) => (i === 22 ? "second" : i === 23 ? "no" : "yes"));
    const th = Array.from({ length: 24 }, (_, i) => (i < 14 ? "no" : "yes"));
    const d2 = JSON.stringify({ "2026-12-10": yh, "2026-12-11": th });
    const at2 = new Date(Date.UTC(2026, 11, 11, 10, 5)); // 12:05 Київ
    assert.match(
      plain({ text: factText({ src: SRC, on: true, date: "2026-12-10", minute: 18 * 60 + 43 }, d2, at2) }),
      /🟢 Світло є з 10\.12, 18:43 — .*\n⏱ Уже 17 год 22 хв\n📅 За графіком відключення з 22:30 учора до 14:00 сьогодні, але світло поки не вимикали — можуть вимкнути будь-якої миті$/
    );
    // світло дали вчора о 23:10, посеред відключення — «дали раніше»
    assert.match(
      plain({ text: factText({ src: SRC, on: true, date: "2026-12-10", minute: 23 * 60 + 10 }, d2, at2) }),
      /📅 За графіком відключення до 14:00 — світло дали раніше, можуть знову вимкнути$/
    );
  });

  test("світло дали за ≤10 хв до кінця відключення — вважаємо, що за графіком", () => {
    const h = Array.from({ length: 24 }, (_, i) => (i >= 16 && i < 20 ? "no" : i === 23 ? "no" : "yes"));
    const days = JSON.stringify({ "2026-12-20": h }); // відключення 16:00–20:00 і 23:00–24:00
    const on = (hh, mm) => ({ on: true, date: "2026-12-20", minute: hh * 60 + mm, dur: 266 });
    assert.match(plain({ text: svitloText(on(19, 58), null, SRC, days) }), /📅 Наступне відключення за графіком: 23:00–24:00$/);
    assert.match(plain({ text: svitloText(on(19, 50), null, SRC, days) }), /📅 Наступне відключення за графіком: 23:00–24:00$/);
    assert.match(plain({ text: svitloText(on(19, 45), null, SRC, days) }), /світло дали раніше, можуть знову вимкнути$/);
    const at = new Date(Date.UTC(2026, 11, 20, 17, 59)); // 19:59 Київ
    assert.match(plain({ text: factText({ ...on(19, 58), src: SRC }, days, at) }), /📅 За графіком вимкнуть о 23:00 — через 3 год 1 хв$/);
    // вимкнули за ≤10 хв до початку — за графіком, а не «поза графіком»
    const off = { on: false, date: "2026-12-20", minute: 15 * 60 + 52 };
    assert.match(plain({ text: svitloText(off, scheduleAt(days, off.date, off.minute), SRC, days) }), /За графіком світла не буде до 20:00/);
  });

  test("тривалість з днями", () => {
    const p = post(300, "2026-12-11T14:37:00+00:00", "🔴 16:33 Світло зникло", "🕓 Воно було 1д 2год 17хв");
    assert.equal(parseSvitlo(p)[0].dur, 24 * 60 + 2 * 60 + 17);
  });

  test("друге джерело «у цьому будинку»: /svitlo_add, пробний режим, тексти, черга понад ліміт", async () => {
    db.prepare("UPDATE users SET street = 'просп. Зразківський', house = '7' WHERE chat_id = ?").run(ADMIN);
    const hours = JSON.stringify({ "2026-12-06": Array(24).fill("yes") });
    for (let i = 0; i < 45; i++) {
      db.prepare("INSERT INTO users (chat_id, state, street, house, last_days) VALUES (?, 'active', 'вул. Тестова Григорія', '3', ?)").run(1000 + i, hours);
    }
    page = `<meta property="og:title" content="СвітлоБот ⚡ Тестова 3">` + ON;
    await msg(ADMIN, "/svitlo_add https://t.me/svitlobot_neurohome");
    assert.match(last().text, /СвітлоБот ⚡ Тестова 3/);
    const kb = last().reply_markup.inline_keyboard;
    await tap(ADMIN, kb.find((r) => r[0].text.startsWith("вул. Тестова Григорія, 3"))[0].callback_data);
    await tap(ADMIN, "svk:same");
    assert.match(plain(last()), /Джерело додано в пробному режимі/);
    await msg(ADMIN, "/svitlo_list");
    assert.match(plain(last()), /🧪 пробний режим · вул\. Тестова Григорія, 3/);
    assert.match(plain(last()), /🧪 пробний режим · просп\. Зразківський, 7/); // перше джерело теж на місці

    await svitlo(); // перший запуск обох джерел — лише запам'ятовують
    sent = [];
    page = OFF + ON + post(256, "2026-12-07T14:38:00+00:00", "🔴 16:34 Світло зникло", "🕓 Воно було 20год");
    await svitlo();
    const trial = sent.filter((m) => /Тестова Григорія, 3\) — так побачать/.test(m.text));
    assert.equal(trial.length, 1);
    assert.match(plain(trial[0]), /🔴 Світло зникло о 16:34 — за даними Світлобота у вашому будинку/);
    assert.equal(sent.filter((m) => Number(m.chat_id) >= 1000).length, 0); // мешканцям — нічого

    sent = [];
    await msg(ADMIN, "/svitlo_on");
    const btn = last().reply_markup.inline_keyboard.find((r) => r[0].text.startsWith("вул. Тестова"))[0].callback_data;
    await tap(ADMIN, btn);
    const intro = sent.filter((m) => /Нове для мешканців вул\. Тестова Григорія, 3/.test(m.text));
    assert.equal(intro.length, 40); // за раз — не більше 40
    assert.match(intro[0].text, /у вашому будинку працює Світлобот/);
    assert.doesNotMatch(intro[0].text, /сусіднього/);
    assert.match(last().text, /Знайомство надіслано: 40 з 45 \(решта — протягом кількох хвилин\)/);
    sent = [];
    await svitlo(); // черга доходить на наступному запуску
    assert.equal(sent.filter((m) => /Нове для мешканців/.test(m.text)).length, 5);

    await msg(ADMIN, "/svitlo_remove");
    const rm = last().reply_markup.inline_keyboard.find((r) => r[0].text.startsWith("вул. Тестова"))[0].callback_data;
    await tap(ADMIN, rm);
    assert.match(last().text, /прибрано/);
    await msg(ADMIN, "/svitlo_list");
    assert.doesNotMatch(plain(last()), /Тестова/);
  });

  test("два джерела одночасно і повернення світла: не більше 40 за запуск, усі отримують усе по порядку", async () => {
    const other = { ...SRC, id: "drugyi", channel: "drugyi", live: true, targets: [{ street: "вул. Хрещатик", house: "1" }] };
    db.prepare("UPDATE meta SET value = ? WHERE key = 'svitlo_sources'").run(JSON.stringify([{ ...SRC, live: true }, other]));
    const add = db.prepare("INSERT INTO users (chat_id, state, street, house) VALUES (?, 'active', ?, ?)");
    for (let i = 0; i < 53; i++) add.run(1000 + i, "просп. Зразківський", "7");
    for (let i = 0; i < 3; i++) add.run(2000 + i, "вул. Хрещатик", "1");
    page = ON;
    await svitlo();
    const OFF2 = post(256, "2026-12-07T14:38:00+00:00", "🔴 16:34 Світло зникло", "🕓 Воно було 20год");
    const ON2 = post(257, "2026-12-07T14:41:00+00:00", "🟢 16:38 Світло з&#39;явилося", "🕓 Його не було 4хв");
    const runs = [];
    for (const p of [ON + OFF2, ON + OFF2 + ON2, ON + OFF2 + ON2, ON + OFF2 + ON2]) {
      page = p;
      const before = sent.length;
      await svitlo();
      runs.push(sent.length - before);
    }
    assert.deepEqual(runs, [40, 40, 32, 0]); // 56 мешканців × 2 події
    for (const id of [...Array(53).keys()].map((i) => 1000 + i).concat([2000, 2001, 2002])) {
      const got = sent.filter((m) => m.chat_id === id).map((m) => m.text.slice(0, 2));
      assert.deepEqual(got, ["🔴", "🟢"]);
    }
  });

  test("сусіднє джерело: адреса Світлобота текстом", async () => {
    db.prepare("INSERT INTO users (chat_id, state, street, house) VALUES (7, 'active', 'вул. Тестова Григорія', '5')").run();
    page = ON;
    await msg(ADMIN, "/svitlo_add @svitlobot_neurohome");
    await tap(ADMIN, last().reply_markup.inline_keyboard.find((r) => r[0].text.startsWith("вул. Тестова Григорія, 5"))[0].callback_data);
    await tap(ADMIN, "svk:near");
    assert.match(last().text, /Надішліть адресу будинку, де стоїть Світлобот/);
    await msg(ADMIN, "вул. Тестова Григорія, 3");
    assert.match(plain(last()), /сусідній: вул\. Тестова Григорія, 3/);
  });

  test("звичайний cron не чіпає Світлобот", async () => {
    page = ON;
    const waits = [];
    await worker.scheduled({ cron: "*/10 * * * *" }, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'svitlo%' AND key <> 'svitlo_sources'").get().n, 0);
  });
});

// ------------------------------------------------------------ маячок (телефон у розетці)

describe("маячок", () => {
  const meta = (k) => db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value;
  const hit = (path, method = "GET") => worker.fetch(new Request(`https://x${path}`, { method }), env(), { waitUntil() {} });
  const signal = (s) => hit(`/beacon/${meta("beacon_key")}/${s}`);
  const tick = async () => {
    const telegram = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).startsWith("https://t.me/") ? new Response("", { status: 500 }) : telegram(url, init));
    const waits = [];
    await worker.scheduled({ cron: SVITLO_CRON }, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    globalThis.fetch = telegram;
    // заглушка каналу Світлобота після 5 збоїв дає власне попередження — тут воно не цікавить
    sent = sent.filter((m) => !m.text.includes("канал Світлобота"));
  };
  // зсунути збережені часи в минуле, ніби минуло mins хвилин
  const pass = (mins) => {
    for (const k of ["beacon_sig", "beacon_state"]) {
      if (!meta(k)) continue;
      const o = JSON.parse(meta(k));
      for (const f of ["since", "at", "silent"]) if (o[f]) o[f] = new Date(Date.parse(o[f]) - mins * 60000).toISOString();
      db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(JSON.stringify(o), k);
    }
  };
  const create = async () => {
    await call({ message: { chat: { id: ADMIN, type: "private" }, text: "/beacon_add" } });
    const m = sent.at(-1);
    sent = [];
    return m;
  };

  test("створення: лише адмін, повторна команда не змінює ключ", async () => {
    await call({ message: { chat: { id: 5, type: "private" }, text: "/beacon_add" } });
    assert.equal(meta("beacon_key"), undefined);
    const a = await create();
    const key = meta("beacon_key");
    assert.match(key, /^[0-9a-f]{48}$/);
    assert.ok(a.text.includes(`<code>https://x/beacon/${key}/on</code>`));
    assert.ok(a.text.includes(`<code>https://x/beacon/${key}/off</code>`));
    assert.equal(a.link_preview_options.is_disabled, true);
    assert.match((await create()).text, /вже створено/);
    assert.equal(meta("beacon_key"), key);
  });

  test("ago: справжній час події, але не раніше за попередній сигнал", async () => {
    await create();
    const sig = () => JSON.parse(meta("beacon_sig"));
    const agoMin = () => Math.round((Date.now() - Date.parse(sig().since)) / 60000);
    await signal("off");
    pass(60);
    await signal("on?ago=240");
    assert.equal(sig().on, 1);
    assert.equal(agoMin(), 4);
    assert.ok(Date.now() - Date.parse(sig().at) < 5000);
    await signal("on?ago=0"); // пульс часу не змінює
    assert.equal(agoMin(), 4);
    pass(10);
    await signal("off?ago=3000"); // 50 хв тому світло ще було — беремо час останнього сигналу
    assert.equal(agoMin(), 10);
    for (const bad of ["-5", "abc", "99999999", "1e3", ""]) {
      pass(10);
      await signal(`${sig().on ? "off" : "on"}?ago=${bad}`);
      assert.equal(agoMin(), 0, bad);
    }
  });

  test("чужий ключ не приймаємо", async () => {
    assert.equal((await hit(`/beacon/${"0".repeat(48)}/off`)).status, 403); // маячка ще немає
    await create();
    assert.equal((await hit(`/beacon/${"0".repeat(48)}/off`)).status, 403);
    assert.equal(meta("beacon_sig"), undefined);
  });

  test("зникло → з'явилося, лише адміну; пульс не повторює повідомлень", async () => {
    db.prepare("INSERT INTO users (chat_id, state, street, house) VALUES (7, 'active', 'просп. Зразківський', '7')").run();
    await create();
    assert.equal((await signal("on")).status, 200);
    await tick();
    assert.equal(sent.length, 0); // перший сигнал — лише запам'ятовуємо
    await signal("off");
    await tick();
    await signal("off");
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /^🧪 <i>Тестовий маячок — бачите лише ви<\/i>\n\n🔴 <b>Світло зникло о \d\d:\d\d<\/b>$/);
    pass(10);
    await signal("on");
    await tick();
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /🟢 <b>Світло з'явилося о \d\d:\d\d<\/b>\n⏱ Світла не було 10 хв$/);
    assert.ok(sent.every((m) => String(m.chat_id) === String(ADMIN)));
  });

  test("пульс не змінює час події", async () => {
    await create();
    await signal("off");
    pass(5);
    const since = JSON.parse(meta("beacon_sig")).since;
    await signal("off");
    const s = JSON.parse(meta("beacon_sig"));
    assert.equal(s.since, since);
    assert.notEqual(s.at, since);
  });

  test("коротке блимання між запусками — без повідомлень", async () => {
    await create();
    await signal("on");
    await tick();
    await signal("off");
    await signal("on");
    await tick();
    assert.equal(sent.length, 0);
  });

  test("мовчить 15 хв — одне попередження, потім «знову на зв'язку»", async () => {
    await create();
    await signal("on");
    await tick();
    pass(14);
    await tick();
    assert.equal(sent.length, 0);
    pass(1);
    await tick();
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /мовчить уже 15 хв\. Останній сигнал о \d\d:\d\d: світло було\. Перевірте телефон і Wi-Fi\./);
    pass(25);
    await signal("on");
    await tick();
    await tick();
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /знову на зв'язку \(перерва 40 хв\)/);
  });

  test("без зарядки телефон спить — «мовчить» лише через 3 год", async () => {
    await create();
    await signal("off");
    await tick();
    pass(179);
    await tick();
    assert.equal(sent.length, 0);
    pass(1);
    await tick();
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /мовчить уже 3 год\. Останній сигнал о \d\d:\d\d: світла не було\./);
  });

  test("Telegram не прийняв — повторюємо на наступному запуску", async () => {
    await create();
    await signal("on");
    await tick();
    await signal("off");
    const ok = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ ok: false, error_code: 400 }, { status: 400 });
    await tick();
    globalThis.fetch = ok;
    assert.equal(sent.length, 0);
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Світло зникло/);
  });
});

// ------------------------------------------------------------ маячок, прив'язаний до будинку

describe("маячок у будинку: логіка", () => {
  const M = 60000;
  const T = Date.parse("2026-12-22T12:00:00Z");
  const at = (m) => T + m * M;
  // програти хвилини from..to; world(m) -> {sig: {on, since}, sv, schedOff, ans, mode, at}
  const play = (st, from, to, world) => {
    const acts = [];
    for (let m = from; m <= to; m++) {
      const w = world(m, st);
      const sig = { on: w.sig.on, since: at(w.sig.since), at: at(w.at ?? m) };
      const sv = w.sv ? { on: w.sv.on, since: at(w.sv.since) } : null;
      const r = beaconStep(st, { now: at(m), mode: w.mode || "home", sig, sv, schedOff: !!w.schedOff, ans: w.ans || null, emergency: !!w.emergency });
      st = r.st;
      if (r.act) acts.push({ m, ...r.act, since: (r.act.since - T) / M });
    }
    return { st, acts, brief: acts.map((a) => (a.type === "say" ? `${a.m}:${a.on ? "on" : "off"}@${a.since}` : `${a.m}:ask-${a.kind}@${a.since}`)) };
  };
  const START = { on: true, since: at(-600), local: null, ask: null };
  const ON = { on: true, since: -600 };
  const off = (since) => ({ on: false, since });

  test("автоматика на 1–2 хв — тиша, навіть за графіком", () => {
    const { brief } = play(START, 0, 30, (m) => ({ sig: m >= 1 && m < 3 ? off(1) : { on: true, since: m < 1 ? -600 : 3 }, sv: ON, schedOff: true }));
    assert.deepEqual(brief, []);
  });
  test("автоматика на 8 хв поза графіком — тиша", () => {
    const { brief } = play(START, 0, 40, (m) => ({ sig: m < 8 ? off(0) : { on: true, since: 8 }, sv: ON }));
    assert.deepEqual(brief, []);
  });
  test("за графіком: чекаємо Світлобот, а недоступний — через 3 хв; повернення — одразу", () => {
    const run = (sv) => play(START, 0, 60, (m) => ({ sig: m < 50 ? off(0) : { on: true, since: 50 }, sv: sv(m), schedOff: true }));
    assert.deepEqual(run((m) => (m >= 6 ? off(1) : ON)).brief, ["6:off@0", "50:on@50"]);
    // у сусідів світло є: можливо, це автоматика саме в години відключення — питаємо
    assert.deepEqual(run(() => ON).brief, ["12:ask-off@0"]);
    const { brief, acts } = run(() => null);
    assert.deepEqual(brief, ["3:off@0", "50:on@50"]);
    assert.equal(acts[1].dur, 50);
  });
  test("поза графіком: Світлобот підтвердив на 5-й хвилині", () => {
    const { brief } = play(START, 0, 20, (m) => ({ sig: off(0), sv: m >= 5 ? off(1) : ON }));
    assert.deepEqual(brief, ["5:off@0"]);
  });
  test("поза графіком, Світлобот недоступний — через 12 хв", () => {
    assert.deepEqual(play(START, 0, 30, () => ({ sig: off(0), sv: null })).brief, ["12:off@0"]);
  });
  test("у Світлобота світло є — одне запитання, без відповіді мовчимо", () => {
    assert.deepEqual(play(START, 0, 60, () => ({ sig: off(0), sv: ON })).brief, ["12:ask-off@0"]);
  });
  test("відповідь «так» — повідомлення, стара відповідь не діє", () => {
    const stale = play(START, 0, 30, () => ({ sig: off(0), sv: ON, ans: { id: "offold", yes: true } }));
    assert.deepEqual(stale.brief, ["12:ask-off@0"]);
    const { brief } = play(START, 0, 30, (m, st) => ({ sig: off(0), sv: ON, ans: m >= 20 ? { id: st.ask, yes: true } : null }));
    assert.deepEqual(brief, ["12:ask-off@0", "20:off@0"]);
  });
  test("«лише в мене», потім справжнє відключення — час Світлобота", () => {
    const { brief } = play(START, 0, 120, (m, st) => ({
      sig: off(0),
      sv: m >= 64 ? off(60) : ON,
      ans: m >= 15 && st.ask ? { id: st.ask, yes: false } : null,
    }));
    assert.deepEqual(brief, ["12:ask-off@0", "64:off@60"]);
  });
  test("без відповіді, потім Світлобот підтвердив — час Світлобота", () => {
    assert.deepEqual(play(START, 0, 90, (m) => ({ sig: off(0), sv: m >= 64 ? off(60) : ON })).brief, ["12:ask-off@0", "64:off@60"]);
  });
  test("«лише в мене», світло повернулося — тиша", () => {
    const { brief, st } = play(START, 0, 60, (m, s) => ({
      sig: m < 40 ? off(0) : { on: true, since: 40 },
      sv: ON,
      ans: m >= 15 && s.ask ? { id: s.ask, yes: false } : null,
    }));
    assert.deepEqual(brief, ["12:ask-off@0"]);
    assert.equal(st.local, null);
  });
  test("графіки не діють: на графік не зважаємо, питаємо через 3 хв, далі — що станеться першим", () => {
    const run = (to, w) => play(START, 0, to, (m, st) => ({ schedOff: true, emergency: true, sv: ON, sig: off(0), ...w(m, st) })).brief;
    assert.deepEqual(run(60, () => ({})), ["3:ask-off@0"]);
    assert.deepEqual(run(60, (m, st) => ({ ans: m >= 4 ? { id: st.ask, yes: true } : null })), ["3:ask-off@0", "4:off@0"]);
    assert.deepEqual(run(60, (m) => ({ sv: m >= 6 ? off(1) : ON })), ["3:ask-off@0", "6:off@0"]);
    assert.deepEqual(run(60, (m) => ({ sig: m < 2 ? off(0) : { on: true, since: 2 } })), []);
    assert.deepEqual(run(60, (m) => ({ sig: m < 8 ? off(0) : { on: true, since: 8 } })), ["3:ask-off@0"]);
    const no = (m, st) => (m >= 5 && st.ask ? { id: st.ask, yes: false } : null);
    assert.deepEqual(run(90, (m, st) => ({ ans: no(m, st), sv: m >= 64 ? off(60) : ON })), ["3:ask-off@0", "64:off@60"]);
    // Світлобот недоступний: без відповіді — самі через 12 хв, з відповіддю — за нею
    assert.deepEqual(run(60, () => ({ sv: null })), ["3:ask-off@0", "12:off@0"]);
    assert.deepEqual(run(60, (m, st) => ({ sv: null, ans: m >= 5 ? { id: st.ask, yes: true } : null })), ["3:ask-off@0", "5:off@0"]);
    assert.deepEqual(run(60, (m, st) => ({ sv: null, ans: no(m, st) })), ["3:ask-off@0"]);
  });
  test("після відключення автоматика тримає квартиру — питаємо, «так» не викликає нового «зникло»", () => {
    const { brief } = play(START, 0, 300, (m, st) => ({
      sig: m < 250 ? off(0) : { on: true, since: 250 },
      sv: m < 4 ? ON : m < 100 ? off(1) : { on: true, since: 98 },
      ans: m >= 120 && st.ask ? { id: st.ask, yes: true } : null,
    }));
    assert.deepEqual(brief, ["4:off@0", "110:ask-on@98", "120:on@98"]);
  });
  test("після «так, світло є» нове відключення бачимо за Світлоботом", () => {
    const { brief } = play(START, 0, 300, (m, st) => ({
      sig: off(0),
      sv: m < 4 ? ON : m < 100 ? off(1) : m < 200 ? { on: true, since: 98 } : off(198),
      ans: m >= 120 && st.ask ? { id: st.ask, yes: true } : null,
    }));
    assert.deepEqual(brief, ["4:off@0", "110:ask-on@98", "120:on@98", "200:off@198"]);
  });
  test("маячок замовк — повідомляє Світлобот, старі події не повторює", () => {
    const { acts } = play(START, 0, 200, (m) => ({
      sig: m < 150 ? ON : ON,
      at: m < 10 ? m : m < 150 ? 10 : m,
      sv: m < 60 ? ON : m < 100 ? off(58) : { on: true, since: 98 },
    }));
    assert.deepEqual(acts.map((a) => [a.on, a.since, a.by]), [[false, 58, "sv"], [true, 98, "sv"]]);
    // маячок сказав «зникло» і замовк, а Світлобот ще показує давнє «є» — тиша
    const q = play({ on: false, since: at(0), local: null, ask: null }, 1, 100, () => ({ sig: off(0), at: 1, sv: ON }));
    assert.deepEqual(q.brief, []);
  });
  test("телефон спить без зарядки — світло за Світлоботом є: питаємо, а не пишемо самі", () => {
    const st = { on: false, since: at(0), local: null, ask: null };
    const w = (m) => ({ sig: off(0), at: 1, sv: m < 60 ? off(1) : { on: true, since: 58 } });
    assert.deepEqual(play(st, 1, 170, w).brief, ["70:ask-on@58"]);
    // після 3 год тиші — вже за Світлоботом
    assert.deepEqual(play(st, 1, 200, w).brief, ["70:ask-on@58", "181:on@58"]);
  });
  test("поїхав — тиша; повернувся — стан узято зі Світлобота", () => {
    const { brief } = play(START, 0, 200, (m) => ({
      mode: m < 150 ? "away" : "home",
      sig: m < 140 ? off(0) : { on: true, since: 140 },
      sv: m < 60 ? ON : m < 100 ? off(58) : { on: true, since: 98 },
    }));
    assert.deepEqual(brief, []);
  });

  test("київський час ↔ мс, графік ±10 хв", () => {
    for (const iso of ["2026-12-22T12:05:00Z", "2026-07-01T21:30:00Z", "2026-12-22T22:10:00Z"]) {
      const k = kyivNow(new Date(iso));
      assert.equal(kyivMs(k.date, k.minute), Date.parse(iso));
    }
    assert.equal(schedOffAt(null, T), false);
  });
  test("тексти запитань", () => {
    const src = { id: "svitlobot_Zrazkivska4", label: "вул. Зразківська, 4" };
    const t = "2026-12-22T12:05:00Z";
    assert.equal(beaconAskText("off", t, src), "⚡ <b>У вас немає світла з 14:05, а на Зразківській, 4 є</b>\nСвітла немає в усьому будинку?");
    assert.equal(beaconAskText("off", t, src, true), "⚡ <b>У вас немає світла з 14:05</b>\nСвітла немає в усьому будинку?");
    assert.equal(beaconAskText("on", t, src), "⚡ <b>На Зразківській, 4 світло є з 14:05, а у вас ще немає</b>\nУ будинку вже є світло?");
  });
});

describe("маячок у будинку: пробний режим", () => {
  const meta = (k) => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value ?? "null");
  const put = (k, v) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  const SID = "svitlobot_Zrazkivska4";
  const TARGET = { street: "просп. Зразківський", house: "7" };
  // сторінка каналу: одна подія «світло є» 10 годин тому
  const page = () => {
    const d = new Date(Date.now() - 600 * 60000);
    const k = kyivNow(d);
    const hm = `${String(Math.floor(k.minute / 60)).padStart(2, "0")}:${String(k.minute % 60).padStart(2, "0")}`;
    return `<div class="tgme_widget_message_wrap"><div data-post="${SID}/5"></div>🟢 ${hm} Світло з'явилося<time datetime="${d.toISOString()}"></time></div>`;
  };
  const tick = async () => {
    const telegram = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).startsWith("https://t.me/") ? new Response(page()) : telegram(url, init));
    const waits = [];
    await worker.scheduled({ cron: SVITLO_CRON }, env(), { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    globalThis.fetch = telegram;
  };
  const setup = (offMin, mode = "home") => {
    addSource();
    db.prepare("INSERT INTO users (chat_id, state, street, house) VALUES (7, 'active', ?, ?)").run(TARGET.street, TARGET.house);
    put("beacon_cfg", { target: TARGET, mode });
    put("beacon_house", { on: true, since: Date.now() - 900 * 60000, local: null, ask: null, silent: null });
    put("beacon_sig", { on: 0, since: ago(offMin), at: ago(1) });
  };

  test("запитання → кнопка «так» → повідомлення лише адміну", async () => {
    setup(13);
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /У вас немає світла з \d\d:\d\d, а на Зразківській, 4 є/);
    const [yes, no] = sent[0].reply_markup.inline_keyboard.map((r) => r[0]);
    assert.deepEqual([yes.text, no.text], ["Так, повідомити всіх", "Ні, лише в мене"]);
    assert.ok(yes.callback_data.length <= 64);
    await tick();
    assert.equal(sent.length, 1);
    // чужа людина відповісти не може
    await call({ callback_query: { id: "1", data: yes.callback_data, message: { message_id: 1, chat: { id: 7 } } } });
    assert.equal(meta("beacon_ans"), null);
    sent = [];
    await call({ callback_query: { id: "1", data: yes.callback_data, message: { message_id: 1, chat: { id: ADMIN } } } });
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Пробний режим/);
    assert.match(sent[0].text, /🔴 <b>Світло зникло о \d\d:\d\d у вашому будинку<\/b>/);
    assert.equal(String(sent[0].chat_id), String(ADMIN));
    await tick();
    assert.equal(sent.length, 1);
  });

  test("графіки не діють: запитання через 3 хв, у повідомленні немає рядка про графік", async () => {
    setup(4);
    put("emergency", { at: ago(60), extreme: true });
    // за графіком — відключення весь час: в аварійному режимі це не має значення
    const days = Object.fromEntries([-1, 0, 1].map((d) => [kyivNow(new Date(Date.now() + d * 86400000)).date, Array(24).fill("no")]));
    db.prepare("UPDATE users SET last_days = ? WHERE chat_id = 7").run(JSON.stringify(days));
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /^⚡ <b>У вас немає світла з \d\d:\d\d<\/b>\nСвітла немає в усьому будинку\?$/);
    const yes = sent[0].reply_markup.inline_keyboard[0][0].callback_data;
    await call({ callback_query: { id: "1", data: yes, message: { message_id: 1, chat: { id: ADMIN } } } });
    sent = [];
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Світло зникло о/);
    assert.doesNotMatch(sent[0].text, /рафік/);
  });

  test("/beacon: тестовий → «Я вдома» → «Я поїхав»; лише адмін", async () => {
    const cmd = (id) => call({ message: { chat: { id, type: "private" }, text: "/beacon" } });
    const tap = (id, data) => call({ callback_query: { id: "1", data, message: { message_id: 1, chat: { id } } } });
    const btn = () => sent.at(-1).reply_markup.inline_keyboard[0][0];
    await cmd(7);
    await tap(7, "bm:home");
    assert.ok(!sent.some((m) => /Маячок/.test(m.text)));
    assert.equal(meta("beacon_cfg"), null);

    put("beacon_sig", { on: 1, since: ago(900), at: new Date().toISOString() });
    await cmd(ADMIN);
    assert.match(sent.at(-1).text, /^📡 <b>Маячок: тестовий<\/b>\nОстанній сигнал о \d\d:\d\d: світло є$/);
    assert.equal(btn().text, "🏠 Я вдома");
    await tap(ADMIN, "bm:away"); // без прив'язки нічого не робить
    assert.equal(meta("beacon_cfg"), null);

    await tap(ADMIN, "bm:home"); // будинок — адреса адміна в боті; без неї маячок не прив'язуємо
    assert.equal(meta("beacon_cfg"), null);
    assert.match(sent.at(-1).text, /Спершу вкажіть адресу/);
    addActive(ADMIN);
    await tap(ADMIN, "bm:home");
    assert.deepEqual(meta("beacon_cfg"), { target: TARGET, mode: "home" });
    assert.match(sent.at(-1).text, /^🏠 <b>Режим «Я вдома»<\/b>\nМаячок увімкнено\./);
    const n = sent.length;
    await tick();
    assert.equal(sent.length, n); // перше читання — тихо
    await cmd(ADMIN);
    assert.match(sent.at(-1).text, /^📡 <b>Маячок: просп\. Зразківський, 7<\/b>\nРежим: 🏠 Я вдома\nОстанній сигнал/);
    assert.match(sent.at(-1).text, /🧪 Пробний режим: повідомлення маячка бачите лише ви$/);
    assert.equal(btn().text, "🧳 Я поїхав");

    await tap(ADMIN, "bm:away");
    assert.equal(meta("beacon_cfg").mode, "away");
    assert.match(sent.at(-1).text, /^🧳 <b>Режим «Я поїхав»<\/b>\nМаячок вимкнено/);
    put("beacon_sig", { on: 1, since: ago(3000), at: ago(1500) });
    await cmd(ADMIN);
    assert.match(sent.at(-1).text, /Останній сигнал \d\d\.\d\d о \d\d:\d\d: світло є/);
    assert.equal(btn().text, "🏠 Я вдома");
  });

  test("поїхав — ні повідомлень, ні «мовчить»", async () => {
    setup(30, "away");
    put("beacon_sig", { on: 0, since: ago(60), at: ago(40) });
    await tick();
    assert.equal(sent.length, 0);
  });

  test("мовчить — попередження з адресою один раз, потім «на зв'язку»", async () => {
    setup(0);
    put("beacon_sig", { on: 1, since: ago(900), at: ago(16) });
    await tick();
    await tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Маячок \(просп\. Зразківський, 7\) мовчить уже 16 хв/);
    put("beacon_sig", { on: 1, since: ago(900), at: ago(0) });
    await tick();
    await tick();
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /знову на зв'язку \(перерва 16 хв\)/);
  });
});

test("замість номера будинку — вулиця: перепитуємо одразу", async () => {
  db.prepare("INSERT INTO users (chat_id, state, street) VALUES (7, 'awaiting_house', 'вул. Хрещатик')").run();
  await msg(7, "Хрещатик");
  assert.match(plain(last()), /лише номер будинку/);
  assert.equal(user(7).state, "awaiting_house");
  assert.deepEqual(dispatched, []);
});

describe("зміна адреси: стара діє, поки не введено нову", () => {
  const row = () => ({ ...db.prepare("SELECT state, street, house, grp FROM users WHERE chat_id = 7").get() });
  const edit = () => db.prepare("SELECT value FROM meta WHERE key = 'newaddr:7'").get()?.value ?? null;
  const OLD = { state: "active", street: "вул. Вигадана", house: "7", grp: "GPV5.1" };
  beforeEach(() => {
    db.prepare("INSERT INTO users (chat_id, state, street, house, grp, warn) VALUES (7, 'active', 'вул. Вигадана', '7', 'GPV5.1', 1)").run();
    db.prepare("INSERT OR IGNORE INTO streets (id, name) VALUES (9002, 'вул. Нова')").run();
  });

  test("випадковий дотик і «Скасувати»", async () => {
    await msg(7, "📍 Змінити адресу");
    assert.match(last().text, /^📍 Введіть <b>лише назву вулиці<\/b>[\s\S]*Поки не введете нову адресу, діє стара: <b>вул\. Вигадана, 7<\/b>\.$/);
    assert.deepEqual(last().reply_markup.inline_keyboard, [[{ text: "Скасувати", callback_data: "ad:no" }]]);
    assert.deepEqual(row(), OLD);
    await msg(7, "/status"); // решта бота працює, як завжди
    assert.doesNotMatch(last().text, /Спершу вкажіть адресу/);
    await tap(7, "ad:no");
    assert.equal(last().text, "Гаразд, адреса та сама: <b>вул. Вигадана, 7</b>.");
    assert.ok(last().reply_markup.keyboard);
    assert.equal(edit(), null);
    await msg(7, "Нова");
    assert.match(last().text, /Що я вмію/);
  });
  test("вулиця, номер — лише тоді адреса змінюється", async () => {
    await msg(7, "/address");
    await tap(7, "st:9002");
    assert.match(last().text, /Вулиця: <b>вул\. Нова<\/b>/);
    assert.deepEqual(row(), OLD);
    await msg(7, "Нова");
    assert.match(last().text, /лише номер будинку/);
    assert.deepEqual(row(), OLD);
    await msg(7, "9");
    assert.deepEqual(row(), { state: "pending", street: "вул. Нова", house: "9", grp: null });
    assert.equal(edit(), null);
    await tap(7, "ad:no"); // стара кнопка вже нічого не змінює
    assert.equal(row().state, "pending");
  });
  test("/stop, /start і /delete завершують зміну адреси; без неї кнопка вулиці не діє", async () => {
    await msg(7, "/address");
    await msg(7, "/stop");
    await msg(7, "/start");
    assert.deepEqual([row(), edit()], [OLD, null]);
    await tap(7, "st:9002");
    assert.match(last().text, /натисніть \/address/);
    await msg(7, "/address");
    await tap(7, "del:yes");
    assert.equal(edit(), null);
  });
});

describe("повне ревью 31.12", () => {
  const row = () => ({ ...db.prepare("SELECT state, street, house, grp, last_days, last_text FROM users WHERE chat_id = 7").get() });
  const add = (state, grp) =>
    db.prepare("INSERT INTO users (chat_id, state, street, house, grp, last_days, last_text) VALUES (7, ?, 'вул. Хрещатик', '7', ?, '{}', 'старий графік')").run(state, grp);

  test("нова адреса не тягне за собою групу й графік старої", async () => {
    add("awaiting_house", "GPV5.1");
    await msg(7, "9");
    assert.deepEqual(row(), { state: "pending", street: "вул. Хрещатик", house: "9", grp: null, last_days: null, last_text: null });
  });
  test("великий будинок: позначки багатьом людям — одним запитом (ліміт D1 — 50 на запуск)", async () => {
    let n = 0;
    const e = env();
    const counted = { ...e, DB: { prepare: (q) => (n++, e.DB.prepare(q)) } };
    await setMetaMany(counted, "svitlo_intro", Array.from({ length: 90 }, (_, i) => 1000 + i), "1");
    await setMetaMany(counted, "svitlo_intro", [], "1");
    assert.equal(n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'svitlo_intro:1%' AND value = '1'").get().n, 90);
  });
  test("/stop до підтвердження адреси, потім /start — адресу перевіряємо, а не вважаємо підтвердженою", async () => {
    add("pending", null);
    await msg(7, "/stop");
    await msg(7, "/start");
    assert.equal(row().state, "pending");
    assert.match(last().text, /Перевіряю адресу/);
    assert.deepEqual(dispatched, ["address"]);
  });
  test("/stop після вибору нової вулиці, потім /start — стара адреса не змішується з новою", async () => {
    add("awaiting_street", "GPV5.1");
    db.prepare("INSERT OR IGNORE INTO streets (id, name) VALUES (9001, 'вул. Вигадана')").run();
    await tap(7, "st:9001");
    await msg(7, "/stop");
    await msg(7, "/start");
    assert.equal(row().state, "awaiting_street");
  });
});

describe("будинок із двома лініями", () => {
  const line = (extra = {}) => {
    const v = { addr: "вул. Хрещатик|7", house: "7", groups: ["GPV1.1", "GPV33.1"], ...extra };
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('line:7', ?)").run(JSON.stringify(v));
  };
  const saved = () => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'line:7'").get()?.value ?? "null");
  const pending = () =>
    db.prepare("INSERT INTO users (chat_id, state, street, house) VALUES (7, 'pending', 'вул. Хрещатик', '7')").run();

  test("вибір групи, повторне натискання, текст замість кнопки", async () => {
    pending();
    line();
    await msg(7, "друга");
    assert.equal(last().text, "Виберіть, будь ласка, групу кнопкою вище.");
    await tap(7, "ln:GPV5.1"); // чужа група
    assert.equal(saved().grp, undefined);
    await tap(7, "ln:GPV33.1");
    assert.equal(last().text, "👍 Група 33. Графік надійде за хвилину-дві.");
    assert.equal(saved().grp, "GPV33.1");
    assert.deepEqual(dispatched, ["address"]);
    await tap(7, "ln:GPV1.1");
    assert.equal(saved().grp, "GPV33.1");
    await msg(7, "ще щось");
    assert.match(last().text, /Адреса ще перевіряється/);
  });
  test("«Не знаю»; GitHub не відповів; нова адреса — питаємо знову; /delete стирає", async () => {
    pending();
    line();
    await tap(7, "ln:?");
    assert.equal(last().text, "Поки візьму групу 1. Якщо світло вимикатимуть не за графіком, змініть групу через /address.");
    assert.deepEqual([saved().grp, saved().unsure], [undefined, true]);
    await tap(7, "ln:GPV33.1"); // уже відповіла
    assert.equal(saved().grp, undefined);
    line();
    db.prepare("INSERT INTO meta (key, value) VALUES ('group_fix', ?)").run(JSON.stringify({ "вул. Хрещатик|7": "GPV33.1" }));
    await tap(7, "ln:?");
    assert.match(last().text, /^Поки візьму групу 33\./);
    line();
    ghStatus = 500;
    await tap(7, "ln:GPV1.1");
    assert.equal(last().text, "👍 Група 1. Графік надійде під час наступної перевірки (до 10 хв).");
    db.prepare("UPDATE users SET state = 'awaiting_house' WHERE chat_id = 7").run();
    await msg(7, "7");
    assert.equal(saved(), null);
    line();
    await tap(7, "del:yes");
    assert.equal(saved(), null);
  });
});

describe("графік, скопійований закладкою", () => {
  const { date: TODAY } = kyivNow();
  const TOMORROW = kyivNow(new Date(kyivMs(TODAY, 0) + 36 * 3600000)).date;
  const dm = (iso) => iso.split("-").reverse().join(".");
  // час оновлення: n хв тому
  const upd = (n) => {
    const k = kyivNow(new Date(Date.now() - n * 60000));
    return `${dm(k.date)} ${String(Math.floor(k.minute / 60)).padStart(2, "0")}:${String(k.minute % 60).padStart(2, "0")}`;
  };
  const rest = Array.from({ length: 60 }, (_, i) => i + 1).filter((g) => g !== 33).join(",");
  const day = (iso, g33) => `${dm(iso)}\n33: ${g33}\n${rest}: немає`;
  const text = (update, ...days) => ["Графік ДТЕК", `Оновлено: ${update}`, ...days].join("\n");
  const OLD = ["no", "no", ...Array(22).fill("yes")];
  const people = (update, days = { [TODAY]: OLD }) => {
    addActive(1, { last_text: `графік\n<i>Оновлено ДТЕК: ${update}</i>` });
    db.prepare("UPDATE users SET last_days = ? WHERE chat_id = 1").run(JSON.stringify(days));
  };
  const meta = (k) => db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value;

  test("закладка й бот розуміють графік однаково", async () => {
    const fact = JSON.parse(fs.readFileSync(new URL("../checker/manual_fact.json", import.meta.url), "utf8"));
    const ts = Object.keys(fact.data)[0];
    fact.data[ts]["GPV7.1"] = { ...fact.data[ts]["GPV7.1"], 1: "maybe", 2: "mfirst", 3: "yes", 4: "msecond" };
    for (let h = 1; h <= 24; h++) fact.data[ts]["GPV8.1"][h] = "yes";
    let copied;
    await vm.runInNewContext(fs.readFileSync(new URL("../tools/schedule-bookmarklet.js", import.meta.url), "utf8"), {
      DisconSchedule: { fact },
      navigator: { clipboard: { writeText: async (t) => (copied = t) } },
      alert: () => {},
    });
    const got = parseSiteSchedule(copied);
    assert.equal(got.update, fact.update);
    const want = Object.fromEntries(
      Object.entries(fact.data[ts]).map(([g, d]) => [g, Array.from({ length: 24 }, (_, i) => d[i + 1])])
    );
    assert.deepEqual(got.days, { [kyivNow(new Date(ts * 1000)).date]: want });
  });
  test("підтвердження: зміни, новий день, надсилання", async () => {
    people(upd(120));
    const u = upd(5);
    await msg(ADMIN, text(u, day(TODAY, "0-3:30"), day(TOMORROW, "1-2")));
    assert.equal(
      last().text,
      `📋 Графік ДТЕК, оновлено ${u.slice(0, 5)} о ${u.slice(11)}\n• ${dm(TODAY).slice(0, 5)} – зміни для 1 групи\n` +
        `• ${dm(TOMORROW).slice(0, 5)} – новий графік\n\nНадіслати людям?`
    );
    assert.equal(meta("manual_fact"), undefined);
    const [send, no] = last().reply_markup.inline_keyboard[0];
    assert.ok(Buffer.byteLength(send.callback_data) <= 64);
    await tap(1, send.callback_data); // не адмін
    assert.equal(meta("manual_fact"), undefined);
    await tap(ADMIN, no.callback_data);
    assert.equal(last().text, "Скасовано, людям нічого не надіслано.");
    await tap(ADMIN, send.callback_data); // уже скасовано
    assert.equal(meta("manual_fact"), undefined);
    await msg(ADMIN, text(u, day(TODAY, "0-3:30")));
    await tap(ADMIN, last().reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(last().text, "✅ Графік прийнято. Люди отримають його за хвилину-дві.");
    assert.deepEqual(dispatched, ["schedule"]);
    assert.deepEqual(JSON.parse(meta("manual_fact")).days[TODAY]["GPV33.1"].slice(0, 5), ["no", "no", "no", "first", "yes"]);
  });
  test("той самий і старіший графік", async () => {
    const u = upd(60);
    people(u);
    await msg(ADMIN, text(u, day(TODAY, "0-2")));
    assert.equal(last().text, "Цей графік у людей уже є.");
    await msg(ADMIN, text(upd(64), day(TODAY, "0-2"))); // у людей — той самий, але з Yasno (час на кілька хвилин пізніший)
    assert.equal(last().text, "Цей графік у людей уже є.");
    await msg(ADMIN, text(upd(90), day(TODAY, "0-5")));
    assert.equal(
      last().text,
      `⚠️ Цей графік старіший за той, що вже є в людей (${u.slice(0, 5)} о ${u.slice(11)}). Оновіть сторінку ДТЕК і скопіюйте ще раз.`
    );
    await msg(ADMIN, text(upd(90), day(TODAY, "0-5"), day(TOMORROW, "1-2"))); // але завтрашнього дня люди ще не мають
    assert.match(last().text, /новий графік/);
    assert.doesNotMatch(last().text, /зміни/);
  });
  test("пошкоджений, неповний, із майбутнього; не від адміна", async () => {
    people(upd(120));
    const good = text(upd(5), day(TODAY, "0-3"));
    for (const t of [
      good.replace("33: 0-3\n", ""),
      good.replace("0-3", "0-25"),
      good.replace("0-3", "3-0"),
      good.replace("0-3", "0-3:"),
      good.replace("Оновлено: ", ""),
      good.split("\n").slice(0, 2).join("\n"),
      text(upd(-600), day(TODAY, "0-3")),
    ]) {
      await msg(ADMIN, t);
      assert.equal(last().text, "Не вдалося прочитати графік. Скопіюйте його закладкою ще раз.");
    }
    await msg(1, good);
    assert.doesNotMatch(last().text, /Надіслати людям/);
    assert.equal(meta("manual_draft"), undefined);
  });
});
