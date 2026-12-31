// Новини про графіки: канали ДТЕК, КМВА й Укренерго та банер сайту ДТЕК (його кладе в базу перевірка: meta banner = {text, at}).
// Бот нічого не вмикає сам: питає адміна кнопками аварійного режиму (emergency.js).
// Стан — meta news: {<канал>: {id, at, ok, fails, alerted}, banner: текст, last: {kind, key, at}}.

import { esc, send } from "./telegram.js";
import { getMeta, setMeta } from "./db.js";
import { classifyNational, classifyNews, isExtreme } from "./news-text.js";
import { getEmergency, onButtons, offButtons, emergencyOnPreview, markExtreme } from "./emergency.js";
import { kyivTime } from "./schedule.js";

export const NEWS_CRON = "1-59/2 * * * *"; // як у wrangler.toml; окремо від Світлобота — у кожного запуску свої ліміти
export const NEWS_CHANNELS = { dtek_ua: "ДТЕК", VA_Kyiv: "КМВА", Ukrenergo: "Укренерго" };
const NATIONAL = "Ukrenergo"; // пише про всю країну — свої правила розпізнавання
const MAX_AGE_MS = 6 * 3600_000; // старіші дописи (наприклад, після перерви) вже не новина
const SAME_NEWS_MS = 90 * 60_000; // КМВА повторює дописи ДТЕК — про те саме двічі не питаємо
const FAILS_TO_ALERT = 10; // ~1 год: кожен канал читаємо раз на 6 хв
const QUOTE_MAX = 700;

const decode = (s) =>
  s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

// -> [{id, at, text}] за порядком на сторінці
export function parsePosts(html) {
  const posts = [];
  for (const chunk of html.split('class="tgme_widget_message_wrap').slice(1)) {
    const id = Number((chunk.match(/data-post="[^"/]+\/(\d+)"/) || [])[1]);
    const at = (chunk.match(/<time[^>]*datetime="([^"]+)"/) || [])[1];
    const body = (chunk.match(/js-message_text"[^>]*>([\s\S]*?)<\/div>/) || [])[1];
    if (!id || !at) continue;
    posts.push({ id, at, text: body ? decode(body.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "")).replace(/\n{2,}/g, "\n").trim() : "" });
  }
  return posts;
}

async function readPosts(channel) {
  try {
    const r = await fetch(`https://t.me/s/${channel}`, { headers: { "User-Agent": "dtek-monitor-bot" } });
    return r.ok ? parsePosts(await r.text()).map((p) => ({ ...p, channel })) : [];
  } catch (e) {
    console.error(`news ${channel}:`, String(e));
    return [];
  }
}

// Укренерго завжди пише «аварійні» — це ті самі екстрені
const calledExtreme = (p) => p.channel === NATIONAL || isExtreme(p.text);
const classify = (p) => (p.channel === NATIONAL ? classifyNational : classifyNews)(p.text);

const HEAD = {
  all: "🚨 <b>Схоже, графіки не діють по всьому Києву</b>",
  part: "ℹ️ <b>Графіки не діють лише в частині Києва</b>",
  end: "✅ <b>Схоже, графіки в Києві знову діють</b>",
  unsure: "❓ <b>Новина про графіки, але неясно: весь Київ чи частина</b>",
  unknown: "❓ <b>На сайті ДТЕК новий банер, я не розпізнав його</b>",
};

// Повідомлення адміну або null, якщо турбувати нема чого
export function newsMessage(kind, item, emergency) {
  if (!HEAD[kind] || (kind === "end" && !emergency)) return null;
  const text = item.text.length > QUOTE_MAX ? item.text.slice(0, QUOTE_MAX) + "…" : item.text;
  const from = item.url ? `<a href="${item.url}">${esc(item.from)}</a>, ${kyivTime(item.at)}` : esc(item.from);
  const lines = [`${HEAD[kind]}\n${from}:\n\n<blockquote>${esc(text)}</blockquote>`];
  const extreme = calledExtreme(item);
  let rows = null;
  if (kind === "all" && emergency) lines.push("Аварійний режим уже ввімкнено, робити нічого не потрібно.");
  else if (kind === "all") {
    const src = item.channel ? { channel: item.channel, id: item.id, at: item.at } : "site";
    lines.push(emergencyOnPreview(extreme, src));
    rows = onButtons(extreme, src);
  } else if (kind === "end") {
    lines.push("Вимкнути аварійний режим?");
    rows = offButtons();
  } else if (kind === "part" && emergency) {
    lines.push("Аварійний режим зараз увімкнено для всіх. Якщо в решті міста графіки діють, вимкніть: /emergency_off");
  } else if (kind === "part") {
    lines.push("Користувачам нічого не надіслано: бот не знає, хто в якому районі. Для окремого будинку є /broadcast_house");
  } else lines.push(`Користувачам нічого не надіслано. Вирішіть самі: ${emergency ? "/emergency_off" : "/emergency_on"}`);
  return { text: lines.join("\n\n"), extra: rows ? { reply_markup: { inline_keyboard: rows } } : {} };
}

const RANK = ["all", "part", "end", "unsure"];

// -> чи можна вважати новину обробленою (false — не доставлено, спробуємо ще раз)
async function propose(env, st, kind, item, now) {
  if (kind === "all" && calledExtreme(item)) await markExtreme(env);
  const key = kind === "all" || kind === "end" ? "" : item.text.toLowerCase().replace(/[^а-яіїєґ]/g, "").slice(0, 60);
  if (st.last && st.last.kind === kind && st.last.key === key && now - Date.parse(st.last.at) < SAME_NEWS_MS) return true;
  const m = newsMessage(kind, item, await getEmergency(env));
  if (!m) return true;
  const res = await send(env, env.ADMIN_CHAT_ID, m.text, m.extra);
  if (!res?.ok) return false;
  st.last = { kind, key, at: new Date(now).toISOString() };
  return true;
}

// Для /emergency_on: останній допис за добу про весь Київ. -> {extreme, src}: чи писати «екстрені» (так, хіба що допис їх
// так не назвав) і на який допис послатися (null — графіків не скасовували або каналів не прочитано)
export async function latestNews(now = Date.now()) {
  const lists = await Promise.all(Object.keys(NEWS_CHANNELS).map(readPosts));
  const last = lists
    .flat()
    .filter((p) => now - Date.parse(p.at) < 24 * 3600_000)
    .map((p) => ({ ...p, kind: classify(p) }))
    .filter((p) => p.kind === "all" || p.kind === "end")
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .at(-1);
  if (last?.kind !== "all") return { extreme: true, src: null };
  return { extreme: calledExtreme(last), src: { channel: last.channel, id: last.id, at: last.at } };
}

async function onChannel(env, st, channel, now) {
  const prev = st[channel] || {};
  const posts = await readPosts(channel);
  if (!posts.length) {
    const cur = { ...prev, ok: false, at: new Date(now).toISOString(), fails: (prev.fails || 0) + 1 };
    if (cur.fails >= FAILS_TO_ALERT && !cur.alerted) {
      const res = await send(env, env.ADMIN_CHAT_ID, `⚠️ Уже близько години не вдається прочитати канал ${NEWS_CHANNELS[channel]} (t.me/${channel}). Новини про графіки звідти не бачу.`);
      cur.alerted = !!res?.ok;
    }
    st[channel] = cur;
    return;
  }
  const top = Math.max(...posts.map((p) => p.id));
  const next = { id: top, ok: true, at: new Date(now).toISOString() };
  if (prev.id) {
    // кілька нових дописів одразу — важить останній про графіки
    const fresh = posts
      .filter((p) => p.id > prev.id && now - Date.parse(p.at) < MAX_AGE_MS)
      .map((p) => ({ ...p, kind: classify(p) }))
      .filter((p) => RANK.includes(p.kind));
    const p = fresh.at(-1);
    // Укренерго нагадує про ті самі відключення кілька разів на день — коли режим уже ввімкнено, мовчимо
    const known = p?.kind === "all" && channel === NATIONAL && (await getEmergency(env));
    if (known) await markExtreme(env);
    if (p && !known && !(await propose(env, st, p.kind, { ...p, from: NEWS_CHANNELS[channel], url: `https://t.me/${channel}/${p.id}` }, now))) {
      next.id = prev.id;
    }
  }
  st[channel] = next; // перший запуск — лише запам'ятовуємо
}

async function onBanner(env, st, now) {
  const banner = JSON.parse((await getMeta(env, "banner")) || "null");
  if (!banner || banner.text === st.banner) return;
  if (banner.text) {
    const kind = classifyNews(banner.text, { banner: true });
    if (kind !== "service" && !(await propose(env, st, kind, { text: banner.text, from: "Банер на сайті ДТЕК" }, now))) return;
  }
  st.banner = banner.text;
}

// Кожні 2 хв: банер і один із каналів по черзі
export async function onNews(env, now = Date.now()) {
  if (!env.ADMIN_CHAT_ID) return;
  const raw = (await getMeta(env, "news")) || "{}";
  const st = JSON.parse(raw);
  const names = Object.keys(NEWS_CHANNELS);
  // чия черга — той, кого читали давніше
  const channel = names.sort((a, b) => Date.parse(st[a]?.at || 0) - Date.parse(st[b]?.at || 0))[0];
  await onBanner(env, st, now);
  await onChannel(env, st, channel, now);
  await setMeta(env, "news", JSON.stringify(st));
}
