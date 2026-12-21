/**
 * Серверное состояние входа через хаб (таблица pipls_hub_sessions) и проверка
 * статуса сессии в хабе. Без Node-API: работает и в Edge-middleware.
 * Токен хаба живёт только здесь, в браузер не попадает.
 */
import { CLIENT_ID, STATUS_URL, EXCHANGE_TIMEOUT_MS } from "./hub-constants.js";

export const STATUS_CACHE_SECONDS = 60;
const ID_RE = /^[A-Za-z0-9_-]{43}$/;
const TABLE = "pipls_hub_sessions";

export function newHubSessionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Хранилище на Supabase REST. Идентификаторы проверяются по шаблону до запроса. */
export function supabaseStore(fetchImpl = fetch, env = process.env) {
  const base = `${env.SUPABASE_URL || ""}/rest/v1/${TABLE}`;
  const headers = {
    "Content-Type": "application/json",
    apikey: env.SUPABASE_KEY || "",
    Authorization: `Bearer ${env.SUPABASE_KEY || ""}`,
  };
  const call = async (url, init) => {
    const res = await fetchImpl(url, { ...init, headers: { ...headers, ...init.headers }, cache: "no-store" });
    if (!res.ok) throw new Error(`store ${res.status}`);
    return res;
  };
  return {
    async insert(row) {
      await call(base, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
    },
    async get(id) {
      if (!ID_RE.test(id)) return null;
      const rows = await (await call(`${base}?select=*&id=eq.${id}`, { method: "GET" })).json();
      return rows[0] || null;
    },
    async patch(id, fields) {
      if (!ID_RE.test(id)) return;
      await call(`${base}?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(fields) });
    },
    async remove(id) {
      if (!ID_RE.test(id)) return;
      await call(`${base}?id=eq.${id}`, { method: "DELETE" });
    },
    /** Хвосты: давно истёкшие строки. */
    async purge(beforeEpoch) {
      await call(`${base}?session_exp=lt.${Math.floor(beforeEpoch)}`, { method: "DELETE" });
    },
  };
}

/** Служебный POST в хаб: жива ли сессия. Не OIDC UserInfo, персональных данных нет. */
export async function fetchHubStatus(accessToken, activity, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(STATUS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, activity }),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    return { state: "unavailable" };
  }
  if (res.status !== 200) return { state: "unavailable" };
  let data;
  try {
    data = await res.json();
  } catch {
    return { state: "unavailable" };
  }
  if (data?.active === false) return { state: "inactive" };
  if (data?.active === true && typeof data.sid === "string" && Number.isInteger(data.session_exp)) {
    return { state: "active", sid: data.sid, sessionExp: data.session_exp };
  }
  return { state: "unavailable" };
}

/**
 * Проверка сессии входа через хаб на каждом защищённом запросе.
 * - Нет строки, отзыв или истёк срок — 401.
 * - Действие пользователя (не GET) проверяется в хабе сразу и отмечает активность.
 * - Чтение использует кеш статуса не дольше 60 секунд.
 * - Хаб недоступен после истечения кеша — 503, сессия не продлевается.
 */
export async function validateHubSession({ hsid, userId, method = "GET", now = Date.now(), store = supabaseStore(), fetchImpl = fetch }) {
  const nowS = Math.floor(now / 1000);
  if (typeof hsid !== "string" || !ID_RE.test(hsid)) return { ok: false, status: 401, reason: "no_session" };

  let row;
  try {
    row = await store.get(hsid);
  } catch {
    return { ok: false, status: 503, reason: "store_unavailable" };
  }
  if (!row || String(row.user_id) !== String(userId)) return { ok: false, status: 401, reason: "no_session" };
  if (row.revoked || nowS >= row.session_exp) return { ok: false, status: 401, reason: "expired" };

  const meaningful = !["GET", "HEAD", "OPTIONS"].includes(String(method).toUpperCase());
  const stale = nowS - row.last_status_at >= STATUS_CACHE_SECONDS;
  if (!meaningful && !stale) return { ok: true };

  const status = await fetchHubStatus(row.access_token, meaningful, fetchImpl);
  if (status.state === "unavailable") return { ok: false, status: 503, reason: "hub_unavailable" };

  if (status.state === "inactive" || status.sid !== row.sid) {
    try {
      await store.patch(hsid, { revoked: true });
    } catch {
      /* сессия всё равно закрыта этим ответом */
    }
    return { ok: false, status: 401, reason: "revoked" };
  }

  const fields = { last_status_at: nowS, session_exp: Math.min(row.session_exp, status.sessionExp) };
  if (meaningful) fields.last_activity_at = nowS;
  try {
    await store.patch(hsid, fields);
  } catch {
    /* кеш не обновился — следующий запрос проверит снова */
  }
  if (fields.session_exp <= nowS) return { ok: false, status: 401, reason: "expired" };
  return { ok: true };
}
