// ДТЕК Монітор — Telegram-бот (Cloudflare Worker): вхід. Веде діалог з користувачем, зберігає адреси в D1.
// Сам сайт ДТЕК перевіряє GitHub Actions (checker/check.py).

import { onSchedule } from "./github.js";
import { SVITLO_CRON, onSvitlo } from "./svitlo.js";
import { BEACON_PATH, onBeaconSignal, onBeacon } from "./beacon.js";
import { onMessage, onCallback } from "./router.js";
import { NEWS_CRON, onNews } from "./news.js";
import { isFlood } from "./limits.js";
import { isAdmin } from "./telegram.js";

export default {
  async scheduled(event, env, ctx) {
    if (event?.cron === SVITLO_CRON) {
      ctx.waitUntil(
        onSvitlo(env)
          .catch((e) => console.error("svitlo error:", e?.stack || e))
          .then(() => env.ADMIN_CHAT_ID && onBeacon(env))
          .catch((e) => console.error("beacon error:", e?.stack || e))
      );
      return;
    }
    if (event?.cron === NEWS_CRON) {
      ctx.waitUntil(onNews(env).catch((e) => console.error("news error:", e?.stack || e)));
      return;
    }
    ctx.waitUntil(onSchedule(env).catch((e) => console.error("schedule error:", e?.stack || e)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/telegram") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      const chatId = (update.message || update.callback_query?.message)?.chat?.id;
      if (chatId && !isAdmin(env, chatId) && isFlood(chatId)) return new Response("ok");
      const job = update.message
        ? onMessage(env, update.message, url.origin)
        : update.callback_query
          ? onCallback(env, update.callback_query)
          : null;
      if (job) ctx.waitUntil(job.catch((e) => console.error("handler error:", e?.stack || e)));
      return new Response("ok");
    }
    const beacon = url.pathname.match(BEACON_PATH);
    if (beacon && ["GET", "POST"].includes(request.method)) {
      return onBeaconSignal(env, beacon[1], beacon[2] === "on", url.searchParams.get("ago"));
    }
    return new Response("ДТЕК Монітор працює", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
