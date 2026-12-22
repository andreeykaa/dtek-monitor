// База D1: користувачі (users) і довільні значення (meta).

export const getUser = (env, id) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(id).first();

export async function setUser(env, id, fields) {
  const keys = Object.keys(fields);
  await env.DB.prepare(
    `INSERT INTO users (chat_id, ${keys.join(", ")}) VALUES (?, ${keys.map(() => "?").join(", ")})
     ON CONFLICT(chat_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")},
     updated_at = CURRENT_TIMESTAMP`
  )
    .bind(id, ...keys.map((k) => fields[k]))
    .run();
}

export async function setMeta(env, key, value) {
  if (value == null) return env.DB.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  return env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(key, value)
    .run();
}

export async function getMeta(env, key) {
  return (await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first())?.value ?? null;
}

// Усе, що прив'язано до користувача в meta (<ключ>:<chat_id>). Новий такий ключ — додати сюди, щоб /delete його стирав.
const USER_META = [
  "pin", "svitlo_mute", "svitlo_intro", "remind", "hint", "fbwait", "fblast", "pick", "adminwait", "svdraft",
];

export async function deleteUser(env, id) {
  await env.DB.prepare(
    `DELETE FROM meta WHERE key IN (${USER_META.map(() => "?").join(", ")}) OR (key LIKE 'fbmsg:%' AND value = ?)`
  )
    .bind(...USER_META.map((k) => `${k}:${id}`), String(id))
    .run();
  await env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(id).run();
}
