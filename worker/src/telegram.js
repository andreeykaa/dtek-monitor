// Telegram Bot API: виклики з повторами, надсилання повідомлень.

import { setMeta } from "./db.js";

export const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Telegram API з повторами: мережеві збої, 5xx, 429 і незрозумілі відповіді повторюємо до 3 разів.
// Остання помилка (без chat_id і тексту) зберігається в meta tg_error — її показує журнал перевірки на GitHub.
const TG_ATTEMPTS = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function tg(env, method, body) {
  let data = {};
  let status = 0;
  let note = "";
  for (let i = 1; i <= TG_ATTEMPTS; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      status = r.status;
      const raw = await r.text();
      try {
        data = JSON.parse(raw);
        note = data.description || "";
      } catch {
        data = {};
        note = `не JSON: ${raw.slice(0, 120)}`;
      }
    } catch (e) {
      status = 0;
      data = {};
      note = `мережа: ${e?.name || "помилка"}`; // текст помилки може містити адресу запиту з токеном
    }
    if (data.ok) return data;
    const retryable = status === 0 || status === 429 || status >= 500 || !("ok" in data);
    console.error(`Telegram ${method}: спроба ${i}/${TG_ATTEMPTS}, HTTP ${status}, ${note}`);
    if (!retryable || i === TG_ATTEMPTS) break;
    const wait = status === 429 ? Math.min((data.parameters?.retry_after || 2) * 1000, 10000) : 1000 * i * 2;
    await sleep(wait);
  }
  try {
    await setMeta(
      env,
      "tg_error",
      JSON.stringify({ at: new Date().toISOString(), method, status, note: note.slice(0, 160) })
    );
  } catch {}
  return { ...data, ok: false, error_code: data.error_code || status };
}

export const send = (env, chat_id, text, extra = {}) =>
  tg(env, "sendMessage", {
    chat_id,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });

export const isAdmin = (env, chatId) => !!env.ADMIN_CHAT_ID && String(chatId) === String(env.ADMIN_CHAT_ID);
