/**
 * Вход через Lokma Hub: OpenID Connect Authorization Code Flow + PKCE (S256).
 * Модуль без Next и без БД: всё внешнее (fetch, пользователи) передаётся
 * параметрами, чтобы протокол проверялся тестами с локальным issuer.
 *
 * Доверие только к ключам из HUB_PUBLIC_JWKS: никаких загрузок JWKS по ссылкам,
 * встроенных jwk, HMAC и alg=none.
 */
import { EncryptJWT, jwtDecrypt, jwtVerify, createLocalJWKSet } from "jose";

import {
  ISSUER,
  CLIENT_ID,
  REDIRECT_URI,
  AUTHORIZE_URL,
  TOKEN_URL,
  MAX_SESSION_SECONDS,
  EXCHANGE_TIMEOUT_MS,
} from "./hub-constants.js";

export { ISSUER, CLIENT_ID, REDIRECT_URI, AUTHORIZE_URL, TOKEN_URL, MAX_SESSION_SECONDS, EXCHANGE_TIMEOUT_MS };

export const TX_TTL_SECONDS = 300;
const CLOCK_SKEW_S = 5;

const enc = new TextEncoder();
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43,512}$/;
const USER_ID_RE = /^\d{1,18}$/;

export const isState = (s) => typeof s === "string" && B64URL_43.test(s);

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const randomB64url = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

/** Сравнение без утечки по времени. */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------------------------------------------------------------- настройка

/**
 * Проверяет HUB_PUBLIC_JWKS. Только публичные RSA-ключи для подписи RS256 с kid.
 * Любая неточность — null: вход через хаб выключен, остальной сайт работает.
 */
export function readJwks(raw) {
  try {
    const jwks = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) return null;
    const seen = new Set();
    const keys = [];
    for (const k of jwks.keys) {
      if (!k || k.kty !== "RSA" || typeof k.n !== "string" || typeof k.e !== "string") return null;
      if (["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((f) => f in k)) return null;
      if (k.use !== undefined && k.use !== "sig") return null;
      if (k.alg !== undefined && k.alg !== "RS256") return null;
      if (typeof k.kid !== "string" || !k.kid || seen.has(k.kid)) return null;
      seen.add(k.kid);
      keys.push({ kty: "RSA", kid: k.kid, use: "sig", alg: "RS256", n: k.n, e: k.e });
    }
    return { keys };
  } catch {
    return null;
  }
}

export function isHubEnabled(env = process.env) {
  return Boolean(readJwks(env.HUB_PUBLIC_JWKS) && String(env.JWT_SECRET || "").length > 0);
}

// ------------------------------------------------------------ старт входа

/** Новая транзакция: state, nonce и verifier независимы, по 32 байта CSPRNG. */
export async function createTransaction() {
  const verifier = randomB64url();
  return {
    state: randomB64url(),
    nonce: randomB64url(),
    verifier,
    challenge: b64url(await sha256(verifier)),
  };
}

export function buildAuthorizeUrl(tx) {
  const p = new URLSearchParams({
    response_type: "code",
    scope: "openid",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state: tx.state,
    nonce: tx.nonce,
    code_challenge: tx.challenge,
    code_challenge_method: "S256",
  });
  return `${AUTHORIZE_URL}?${p.toString()}`;
}

async function txKey(secret) {
  const base = await crypto.subtle.importKey("raw", enc.encode(String(secret)), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("pipls-hub"), info: enc.encode("hub-oidc-transaction-v1") },
    base,
    256
  );
  return new Uint8Array(bits);
}

/** Транзакция в зашифрованной cookie: ключ выводится из JWT_SECRET отдельно от сессий. */
export async function sealTransaction(tx, secret) {
  return new EncryptJWT({ state: tx.state, nonce: tx.nonce, verifier: tx.verifier, ret: "/" })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt()
    .setExpirationTime(`${TX_TTL_SECONDS}s`)
    .encrypt(await txKey(secret));
}

export async function openTransaction(token, secret) {
  try {
    const { payload } = await jwtDecrypt(token, await txKey(secret), {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    if (!isState(payload.state) || !isState(payload.nonce) || !isState(payload.verifier)) return null;
    return { state: payload.state, nonce: payload.nonce, verifier: payload.verifier };
  } catch {
    return null;
  }
}

// -------------------------------------------------------------- callback

/** Разбор query без дублей и смешения code с error. */
export function parseCallback(params) {
  for (const key of new Set(params.keys())) {
    if (params.getAll(key).length > 1) return { kind: "bad" };
  }
  const allowed = new Set(["code", "state", "iss", "error"]);
  for (const key of params.keys()) if (!allowed.has(key)) return { kind: "bad" };

  const code = params.get("code");
  const state = params.get("state");
  const error = params.get("error");
  const iss = params.get("iss");

  if (iss !== null && iss !== ISSUER) return { kind: "bad" };
  if (!isState(state)) return { kind: "bad" };
  if (error !== null) {
    if (code !== null) return { kind: "bad" };
    return { kind: error === "access_denied" ? "denied" : "bad", state };
  }
  if (code === null || !CODE_RE.test(code)) return { kind: "bad" };
  return { kind: "code", code, state };
}

/** Единственный POST в хаб: без авторизации клиента, переадресаций, кэша и повторов. */
export async function exchangeCode({ code, verifier, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: verifier,
      }).toString(),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, category: "hub_unavailable" };
  }

  if (res.status === 400) {
    let err = null;
    try {
      err = (await res.json())?.error;
    } catch {
      /* тело не нужно */
    }
    return { ok: false, category: err === "invalid_grant" ? "code_invalid" : "bad_request" };
  }
  if (res.status !== 200) return { ok: false, category: "hub_unavailable" };

  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, category: "bad_response" };
  }
  const okShape =
    data &&
    typeof data.token_type === "string" &&
    data.token_type.toLowerCase() === "bearer" &&
    typeof data.access_token === "string" &&
    data.access_token.length >= 20 &&
    data.access_token.length <= 4096 &&
    typeof data.id_token === "string" &&
    Number.isInteger(data.expires_in) &&
    data.expires_in > 0 &&
    data.expires_in <= MAX_SESSION_SECONDS;
  if (!okShape) return { ok: false, category: "bad_response" };
  return { ok: true, accessToken: data.access_token, idToken: data.id_token, expiresIn: data.expires_in };
}

const nonEmpty = (v) => typeof v === "string" && v.length > 0;

/** Проверка ID Token: подпись по закреплённому JWKS и все привязки контракта. */
export async function verifyIdToken({ idToken, accessToken, nonce, jwks, now = Date.now() }) {
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
      issuer: ISSUER,
      audience: CLIENT_ID,
      algorithms: ["RS256"],
      typ: "JWT",
      clockTolerance: CLOCK_SKEW_S,
      currentDate: new Date(now),
    }));
  } catch {
    return { ok: false, category: "token_invalid" };
  }

  const nowS = Math.floor(now / 1000);
  const ints = ["iat", "exp", "auth_time", "session_exp"];
  const valid =
    typeof payload.aud === "string" &&
    (payload.azp === undefined || payload.azp === CLIENT_ID) &&
    nonEmpty(payload.sub) &&
    nonEmpty(payload.sid) &&
    nonEmpty(payload.jti) &&
    typeof payload.local_user_id === "string" &&
    USER_ID_RE.test(payload.local_user_id) &&
    safeEqual(String(payload.nonce), nonce) &&
    ints.every((k) => Number.isInteger(payload[k])) &&
    payload.iat <= nowS + CLOCK_SKEW_S &&
    payload.auth_time <= nowS + CLOCK_SKEW_S &&
    payload.exp > payload.iat &&
    payload.exp - payload.iat <= 60 &&
    payload.session_exp > nowS &&
    (payload.hub_mode === "trusted" || payload.hub_mode === "guest");
  if (!valid) return { ok: false, category: "token_invalid" };

  if (payload.at_hash !== undefined) {
    const digest = await sha256(accessToken);
    if (!safeEqual(String(payload.at_hash), b64url(digest.slice(0, 16)))) {
      return { ok: false, category: "token_invalid" };
    }
  }

  return {
    ok: true,
    claims: {
      sub: payload.sub,
      sid: payload.sid,
      localUserId: payload.local_user_id,
      mode: payload.hub_mode,
      sessionExp: payload.session_exp,
    },
  };
}

/**
 * Полный разбор callback: query -> транзакция -> обмен -> ID Token -> локальный
 * пользователь. Сессию не создаёт — только решает, можно ли.
 */
export async function completeLogin({ params, tx, env = process.env, fetchImpl, getUserById, getUserPasskeys, now = Date.now() }) {
  const jwks = readJwks(env.HUB_PUBLIC_JWKS);
  if (!jwks) return { ok: false, category: "not_configured" };

  const parsed = parseCallback(params);
  if (parsed.kind === "denied") return { ok: false, category: "denied" };
  if (parsed.kind !== "code") return { ok: false, category: "bad_callback" };
  if (!tx) return { ok: false, category: "transaction_missing" };
  if (!safeEqual(tx.state, parsed.state)) return { ok: false, category: "state_mismatch" };

  const exchanged = await exchangeCode({ code: parsed.code, verifier: tx.verifier, fetchImpl });
  if (!exchanged.ok) return exchanged;

  const verified = await verifyIdToken({
    idToken: exchanged.idToken,
    accessToken: exchanged.accessToken,
    nonce: tx.nonce,
    jwks,
    now,
  });
  if (!verified.ok) return verified;
  const { claims } = verified;

  // Профиль берём из локальной БД по проверенному local_user_id; права — оттуда же.
  const user = await getUserById(claims.localUserId);
  if (!user || String(user.id) !== claims.localUserId) return { ok: false, category: "user_unavailable" };

  // Директору с Face ID / Touch ID нужен второй фактор, SSO его не обходит.
  const [baseRole] = String(user.role || "").split(":");
  if (baseRole === "director") {
    const passkeys = await getUserPasskeys(user.id);
    if (passkeys && passkeys.length > 0) return { ok: false, category: "second_factor" };
  }

  const nowS = Math.floor(now / 1000);
  const sessionExp = Math.min(claims.sessionExp, nowS + MAX_SESSION_SECONDS, nowS + exchanged.expiresIn);
  if (sessionExp <= nowS + CLOCK_SKEW_S) return { ok: false, category: "token_invalid" };

  return {
    ok: true,
    user,
    hub: { sid: claims.sid, accessToken: exchanged.accessToken, mode: claims.mode, sessionExp },
  };
}
