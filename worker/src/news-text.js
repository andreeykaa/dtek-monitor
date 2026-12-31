// Чи діють графіки в Києві: розбір дописів ДТЕК і КМВА та банера сайту ДТЕК (без бази й мережі).
// Правила звірено зі справжніми дописами за 2024–2026 рр. (tests/news-posts.json).
// -> "all" — не діють по всьому місту; "part" — лише в частині районів; "end" — знову діють;
//    "unsure" — про графіки, але неоднозначно; null — не про це.
// Лише для банера: "service" — технічні роботи на сайті, "unknown" — незнайомий текст.

const KYIV = /ки(?:їв|єв[аіу]|євом)(?![а-яіїєґ])|столиц/;
const OBLAST = /київщин|област/;
const LOCAL =
  /(?:голосіїв|дарниц|деснян|дніпров|оболон|печер|поділь|святошин|солом'ян|шевченків)[а-я]*ьк|район|берег|берез|(?<!з)окрем|деяк|(?:^|\s)тут(?:\s|$)|част(?:ин[іаиу]|ково)\s+(?:міста|києва|столиці)/;
const OTHER = /(?:^|\s)[ву]\s+(?:інших|решті)(?:\s|$)|(?:^|\s)решта\s/;
const CITY = /(?:^|\s)[ву]\s+(?:києві|столиці|місті)|по\s+(?:всьому|києву)/;
const CUTS = /(?:екстрен|аварійн)[а-яіїє]*\s+відключен/;
const NOT_NOW = /уникн|не переход|можлив|спричин|скасув|запобіг/; // згадка, а не повідомлення про відключення
const NO_SCHEDULE = /графік.*не\s+(?:діють|працюють|застосов|діятимуть)|не\s+(?:діють|працюють).*графік/;
const BACK =
  /(?:екстрен|аварійн)[а-яіїє]*\s+відключен.*(?:скасован|завершен)|(?:скасован|завершен).*(?:екстрен|аварійн)[а-яіїє]*\s+відключен|поверт[а-яіїє']*\s+до\s+графік|знову\s+діють.*графік|графік.*знову\s+діють/;
const WORKS = /діють.*(?:графік|стабілізац)|(?:графік|стабілізац).*діють/;
const DARK = /знеструмлен|без світла/;

// Райони області — не про місто: «Вишгородський і Бучанський райони Київщини», «Броварський та Бориспільський райони області».
// Їх лише сім, тож упізнаємо за назвами, а не за тим, як названо область.
const OBLAST_DISTRICTS =
  /(?:[\s,]*(?:а також|та|і|й|в|у)?\s*(?:бучан|білоцерків|бориспіль|бровар|вишгород|обухів|фастів)ськ[а-яіїєґ]+)+(?:\s+район[а-яіїє]*)?(?:\s+(?:київщини|(?:київської\s+)?області))?/g;

const normalize = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/\s*[’ʼ`‘]\s*/g, "'")
    .replace(/[^\S\n]+/g, " ")
    .replace(/нагадаємо,? під час (?:екстрених|аварійних)[^.\n]*/g, "") // стала приписка — не ознака
    .replace(/\s(?=[ву] (?:інших|решті) )/g, "\n"); // «Графіки не діють В інших районах діють…» — це дві різні думки

export function classifyNews(text, { banner = false } = {}) {
  const t = normalize(text);
  // заголовок: «‼️ Київ: …», «Правий берег Києва: …», «Київщина, Бучанський район: …»
  const head = t.trim().match(/^[^\n]*/)[0].slice(0, 300);
  const place = head.split(":")[0];
  if (!banner && (!KYIV.test(t) || (OBLAST.test(place) && !KYIV.test(place)))) return null; // не про місто
  const s = t.replace(OBLAST_DISTRICTS, "").split(/[.!?:\n]+/).map((x) => x.trim()).filter(Boolean);
  const placeLocal = LOCAL.test(head.replace(OBLAST_DISTRICTS, ""));
  let aboutKyiv = banner || KYIV.test(head); // чи сказано про Київ саме там, де йдеться про відключення
  const f = { otherOut: 0, otherWorks: 0, cityOut: 0, localOut: 0, plainOut: 0, back: 0, localBack: 0, works: 0, localWorks: 0, localDark: 0 };
  for (const x of s) {
    const local = LOCAL.test(x);
    const back = BACK.test(x) && !NO_SCHEDULE.test(x);
    const out = !back && (NO_SCHEDULE.test(x) || (CUTS.test(x) && !NOT_NOW.test(x)));
    const works = !out && !back && !/не\s+діють/.test(x) && WORKS.test(x);
    if ((back || out || works) && KYIV.test(x)) aboutKyiv = true;
    if (back) f[local || placeLocal ? "localBack" : "back"]++;
    else if (out) f[OTHER.test(x) ? "otherOut" : local ? "localOut" : CITY.test(x) ? "cityOut" : "plainOut"]++;
    else if (works && (banner || local || OTHER.test(x) || CITY.test(x))) f[OTHER.test(x) ? "otherWorks" : local ? "localWorks" : "works"]++;
    else if (local && DARK.test(x)) f.localDark++;
  }
  if (!aboutKyiv && t.length > 500) return null; // великий огляд по країні, де Київ лише згадано
  const isOut = f.otherOut + f.cityOut + f.localOut + f.plainOut > 0;
  if (f.back || f.localBack) return isOut || f.localBack || f.otherWorks ? "unsure" : "end";
  if (isOut) {
    if (f.otherWorks) return f.otherOut || f.cityOut ? "unsure" : "part";
    if (f.otherOut) return "all"; // «в районах N немає світла, в інших діють екстрені»
    const someLocal = placeLocal || f.localOut || f.localWorks || f.localDark;
    // «частина Лівого берега без світла. По всьому Києву діють екстрені» — таки весь Київ
    if (f.cityOut) return placeLocal || f.localOut || f.localWorks ? "unsure" : "all";
    return someLocal ? "part" : "all";
  }
  if (f.localDark && (f.otherWorks || f.works)) return "part";
  if (f.works) return "end";
  if (!banner) return null;
  return /технічні роботи|тимчасово недоступн/.test(t) ? "service" : "unknown";
}

// Укренерго пише про всю країну в одному дописі, тому зважаємо лише на речення, де названо саме Київ («аварійні» — те саме,
// що «екстрені» в ДТЕК). -> "all" | "part" | "end" | "unsure" | null
const NOT_KYIV_PARTS = /(?:окрем|деяк)[а-яіїє]*\s+(?:регіон[а-яіїє]*|област[а-яіїє]*|район[а-яіїє]*\s+(?:київщини|(?:київської\s+)?області))/g;
const CANCELLED = /(?<!буд(?:е|уть)\s)(?:скасован|завершен)|не\s+(?:застосов|діють)/;
const RETURNED = /(?:повертаєм|повернул|стало можливим повернення|відновлен)[^.]*графік/;
export function classifyNational(text) {
  const kinds = new Set();
  for (const x of normalize(text).split(/[.!?\n]+/)) {
    if (!KYIV.test(x)) continue;
    const cuts = CUTS.test(x);
    if ((cuts && CANCELLED.test(x)) || (RETURNED.test(x) && !/щоб/.test(x))) kinds.add("end");
    else if (cuts && !/уникн|запобіг|спричин|можлив[іе](?![а-яіїє])|буд(?:е|уть)\s+скасован/.test(x)) {
      kinds.add(LOCAL.test(x.replace(NOT_KYIV_PARTS, "")) ? "part" : "all");
    }
  }
  if (kinds.has("end")) return kinds.size > 1 ? "unsure" : "end";
  return kinds.has("all") ? "all" : kinds.has("part") ? "part" : null;
}

// Чи назвали відключення екстреними (для заголовка повідомлення мешканцям)
export const isExtreme = (text) => /екстрен[а-яіїє]*\s+відключен/.test(normalize(text));
