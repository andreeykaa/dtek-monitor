// Запуск перевірки графіка в GitHub Actions: за розкладом і на вимогу; тривоги адміну про збої й термін токена.

import { send } from "./telegram.js";
import { setMeta, getMeta } from "./db.js";
import { kyivTime } from "./schedule.js";

// Запустити позачергову перевірку на GitHub (щоб не чекати до 10 хв)
// Повертає HTTP-статус GitHub (204 — успіх, 0 — немає з'єднання)
async function dispatchCheck(env, reason) {
  if (!env.GH_TOKEN || !env.GH_REPO) return 0;
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/check.yml/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dtek-monitor-bot",
      },
      body: JSON.stringify({ ref: "main", inputs: { reason } }),
    });
  } catch (e) {
    console.error("GitHub dispatch: network", String(e));
    return 0;
  }
  if (r.status !== 204) console.error("GitHub dispatch:", r.status, await r.text());
  await checkTokenExpiry(env, r.headers.get("github-authentication-token-expiration"));
  return r.status;
}

export const triggerCheck = async (env, reason) => (await dispatchCheck(env, reason)) === 204;

// GitHub повідомляє дату закінчення токена: "2026-12-13 16:15:00 +0200" або "... UTC"
export function parseGhDate(s) {
  const m = String(s || "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{2}:?\d{2})?/);
  if (!m) return null;
  const tz = !m[3] || m[3] === "UTC" ? "Z" : m[3].replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return isNaN(d) ? null : d;
}

// Попередити адміна за 7 днів до закінчення GH_DISPATCH_TOKEN (раз на добу)
async function checkTokenExpiry(env, header) {
  const exp = parseGhDate(header);
  if (!exp || !env.ADMIN_CHAT_ID) return;
  const days = Math.floor((exp - Date.now()) / 86400000);
  if (days > 7) return;
  const today = new Date().toISOString().slice(0, 10);
  if ((await getMeta(env, "token_expiry_alert")) === today) return;
  await setMeta(env, "token_expiry_alert", today);
  const [y, mo, d] = exp.toISOString().slice(0, 10).split("-");
  await send(
    env,
    env.ADMIN_CHAT_ID,
    `⏳ <b>ДТЕК Монітор:</b> токен <code>GH_DISPATCH_TOKEN</code> закінчується <b>${d}.${mo}.${y}</b>` +
      (days > 0 ? ` (через ${days} дн.)` : " (сьогодні)") +
      ".\n\nСтворіть новий токен (Actions: Read and write), оновіть секрет у GitHub і запустіть «Розгортання бота»."
  );
}

// Cloudflare Cron (wrangler.toml) кожні 10 хв запускає перевірку на GitHub.
// Розклад GitHub Actions ненадійний, тож запускаємо самі.
const DISPATCH_ALERT_AFTER = 2; // попереджати лише після стількох невдач поспіль (~20 хв)

function dispatchAlertText(status, sinceIso) {
  if (status === 401 || status === 403 || status === 404) {
    return (
      `⚠️ <b>ДТЕК Монітор:</b> GitHub не приймає токен <code>GH_DISPATCH_TOKEN</code> (помилка ${status}) — ` +
      "перевірки графіка не запускаються.\n\n" +
      "Створіть новий токен (Actions: Read and write), оновіть секрет у GitHub і запустіть «Розгортання бота»."
    );
  }
  const what = status ? `помилка ${status}` : "немає з'єднання";
  return (
    `⚠️ <b>ДТЕК Монітор:</b> збій GitHub (${what}), перевірки не запускаються з ${kyivTime(sinceIso)}. ` +
    "Робити нічого не потрібно — повідомлю, коли відновляться."
  );
}

export async function onSchedule(env) {
  const status = await dispatchCheck(env, "cron");
  const fail = JSON.parse((await getMeta(env, "dispatch_fail")) || "null"); // {n, since, alerted}
  if (status === 204) {
    if (!fail) return;
    await setMeta(env, "dispatch_fail", null);
    if (fail.alerted && env.ADMIN_CHAT_ID) {
      const mins = Math.round((Date.now() - Date.parse(fail.since)) / 60000);
      await send(env, env.ADMIN_CHAT_ID, `✅ Перевірки графіка знову запускаються (перерва ${mins} хв).`);
    }
    return;
  }
  const cur = { n: (fail?.n || 0) + 1, since: fail?.since || new Date().toISOString(), alerted: !!fail?.alerted };
  if (!cur.alerted && cur.n >= DISPATCH_ALERT_AFTER && env.ADMIN_CHAT_ID) {
    await send(env, env.ADMIN_CHAT_ID, dispatchAlertText(status, cur.since));
    cur.alerted = true;
  }
  await setMeta(env, "dispatch_fail", JSON.stringify(cur));
}
