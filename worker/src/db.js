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

// Одна позначка багатьом людям (<prefix>:<chat_id>) одним запитом: ліміт D1 — 50 запитів на запуск воркера
export async function setMetaMany(env, prefix, ids, value) {
  if (!ids.length) return;
  await env.DB.prepare(
    "INSERT INTO meta (key, value) SELECT ?1 || ':' || j.value, ?2 FROM json_each(?3) j WHERE true " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(prefix, value, JSON.stringify(ids))
    .run();
}

export async function getMeta(env, key) {
  return (await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first())?.value ?? null;
}

// Кілька значень одним запитом: -> {ключ: значення}, немає ключа — немає поля
export async function getMetas(env, keys) {
  const { results } = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(keys))
    .all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

// values: {ключ: рядок}
export async function setMetas(env, values) {
  await env.DB.prepare(
    "INSERT INTO meta (key, value) SELECT j.key, j.value FROM json_each(?) j WHERE true " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(JSON.stringify(values))
    .run();
}

// Усе, що прив'язано до користувача в meta (<ключ>:<chat_id>). Новий такий ключ — додати сюди, щоб /delete його стирав.
const USER_META = [
  "pin", "svitlo_mute", "svitlo_intro", "remind", "hint", "fbwait", "fblast", "pick", "adminwait", "svdraft", "runs", "wait_told", "line", "newaddr",
];

const USER_META_WHERE = `WHERE key IN (${USER_META.map(() => "?").join(", ")}) OR (key LIKE 'fbmsg:%' AND value = ?)`;
const userMetaArgs = (id) => [...USER_META.map((k) => `${k}:${id}`), String(id)];

// Чи є щось про людину, яка не реєструвалась (наприклад, лише написала відгук)
export const hasUserMeta = async (env, id) =>
  !!(await env.DB.prepare(`SELECT 1 AS x FROM meta ${USER_META_WHERE} LIMIT 1`).bind(...userMetaArgs(id)).first());

export async function deleteUser(env, id) {
  await env.DB.prepare(`DELETE FROM meta ${USER_META_WHERE}`).bind(...userMetaArgs(id)).run();
  await env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(id).run();
}
