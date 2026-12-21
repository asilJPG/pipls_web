/**
 * Единый вход из Lokma Hub. Здесь только логика без Next/Supabase: зависимости
 * приходят снаружи, чтобы её можно было проверить тестами.
 */

// ID сайта зашит в коде: хаб сверяет его с ключом, из запроса он не берётся.
export const SITE_ID = "pipls";

export const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const USER_ID_RE = /^\d{1,18}$/;
export const EXCHANGE_TIMEOUT_MS = 8000;

/** Настройка из серверного окружения. Любая неточность — null (SSO выключен). */
export function readConfig(env = process.env) {
  const hubUrl = String(env.HUB_URL || "").trim();
  const key = String(env.HUB_SSO_KEY || "").trim();
  const userId = String(env.HUB_USER_ID || "").trim();
  if (!KEY_RE.test(key) || !USER_ID_RE.test(userId)) return null;
  try {
    const u = new URL(hubUrl);
    const plain = u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password;
    if (u.protocol !== "https:" || !plain) return null;
    return { hubOrigin: u.origin, key, userId };
  } catch {
    return null;
  }
}

/** Один POST в хаб: без переадресаций, кэша и повторов, с таймаутом. */
export async function exchangeCode(code, config, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(`${config.hubOrigin}/api/sso/exchange`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ app: SITE_ID, code }),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "hub_unavailable" };
  }
  if (res.status === 401) return { ok: false, reason: "code_rejected" };
  if (res.status !== 200) return { ok: false, reason: "hub_unavailable" };

  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: "bad_response" };
  }
  if (!data || data.ok !== true || data.app !== SITE_ID || data.sub !== "owner") {
    return { ok: false, reason: "bad_response" };
  }
  return { ok: true };
}

/**
 * Полный вход: код -> обмен в хабе -> локальный пользователь из HUB_USER_ID.
 * Сессию здесь не создаём — только решаем, можно ли.
 */
export async function hubSsoLogin({ code, env = process.env, fetchImpl, getUserById, getUserPasskeys }) {
  const config = readConfig(env);
  if (!config) return { ok: false, reason: "not_configured" };
  if (typeof code !== "string" || !CODE_RE.test(code)) {
    return { ok: false, reason: "bad_code", hubOrigin: config.hubOrigin };
  }

  const fail = (reason) => ({ ok: false, reason, hubOrigin: config.hubOrigin });

  const exchanged = await exchangeCode(code, config, fetchImpl);
  if (!exchanged.ok) return fail(exchanged.reason);

  const user = await getUserById(config.userId);
  if (!user) return fail("user_unavailable");

  // Та же политика, что у входа по коду: директору с Face ID / Touch ID
  // нужен второй фактор, SSO его не обходит.
  const [baseRole] = String(user.role || "").split(":");
  if (baseRole === "director") {
    const passkeys = await getUserPasskeys(user.id);
    if (passkeys && passkeys.length > 0) return fail("second_factor");
  }

  return { ok: true, user, hubOrigin: config.hubOrigin };
}
