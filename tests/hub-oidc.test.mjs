import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import {
  ISSUER, CLIENT_ID, TOKEN_URL, readJwks, createTransaction, buildAuthorizeUrl,
  sealTransaction, openTransaction, parseCallback, completeLogin,
} from "../lib/hub-oidc.js";
import { validateHubSession } from "../lib/hub-session.js";

// ---------------------------------------------------------------- тестовый issuer
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const other = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", use: "sig", alg: "RS256" };
const ENV = { HUB_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }) };
const NOW = Date.now();
const nowS = Math.floor(NOW / 1000);
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const OWNER = { id: 42, tg_id: 7, name: "Owner", role: "admin" };

async function signIdToken(over = {}, { key = privateKey, header = {} } = {}) {
  const claims = {
    iss: ISSUER, aud: CLIENT_ID, sub: "owner-pairwise", local_user_id: "42", sid: "sid-1",
    nonce: "n", jti: "jti-1", iat: nowS, exp: nowS + 60, auth_time: nowS - 10,
    hub_mode: "trusted", session_exp: nowS + 28800, ...over,
  };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1", typ: "JWT", ...header }).sign(key);
}

/** Игрушечный хаб: одноразовые коды, PKCE, одинаковое поведение при гонке. */
function makeHub({ tokenOver, idOver, idOpts, expiresIn = 28800, status = 200, throws = false } = {}) {
  const codes = new Map();
  let calls = 0;
  const hub = {
    get calls() { return calls; },
    authorize(tx, { ttlMs = 60_000 } = {}) {
      const code = b64(crypto.getRandomValues(new Uint8Array(32)));
      codes.set(code, { challenge: tx.challenge, nonce: tx.nonce, used: false, expires: Date.now() + ttlMs });
      return code;
    },
    async fetch(url, opts) {
      calls++;
      if (throws) throw new Error("down");
      assert.equal(url, TOKEN_URL);
      assert.equal(opts.method, "POST");
      assert.equal(opts.redirect, "manual");
      assert.equal(opts.cache, "no-store");
      assert.equal(opts.headers["Content-Type"], "application/x-www-form-urlencoded");
      assert.equal(opts.headers.Authorization, undefined, "клиент публичный, без авторизации");
      const f = new URLSearchParams(opts.body);
      assert.equal(f.get("client_id"), CLIENT_ID);
      const rec = codes.get(f.get("code"));
      const bad = () => ({ status: 400, json: async () => ({ error: "invalid_grant" }) });
      if (status !== 200) return { status, json: async () => ({}) };
      if (!rec || rec.used || rec.expires < Date.now()) return bad();
      rec.used = true; // погашение атомарно: JS однопоточен
      if (b64(createHash("sha256").update(f.get("code_verifier")).digest()) !== rec.challenge) return bad();
      const id_token = await signIdToken({ nonce: rec.nonce, ...idOver }, idOpts);
      return { status: 200, json: async () => ({ token_type: "Bearer", expires_in: expiresIn, access_token: "A".repeat(43), id_token, scope: "openid", ...tokenOver }) };
    },
  };
  return hub;
}

async function login({ hub = makeHub(), env = ENV, mutate, user = OWNER, passkeys = [], txOverride } = {}) {
  const tx = await createTransaction();
  const code = hub.authorize(tx);
  const params = new URLSearchParams({ code, state: tx.state });
  const ctx = { params, tx: txOverride === undefined ? tx : txOverride, code, realTx: tx };
  if (mutate) mutate(ctx);
  const r = await completeLogin({
    params: ctx.params, tx: ctx.tx, env, now: NOW, fetchImpl: (...a) => hub.fetch(...a),
    getUserById: async (id) => (user && String(user.id) === id ? user : null),
    getUserPasskeys: async () => passkeys,
  });
  return { r, hub, ctx };
}

// ---------------------------------------------------------------- JWKS
test("readJwks: принимает публичный RSA-ключ и отвергает мусор", () => {
  assert.ok(readJwks(ENV.HUB_PUBLIC_JWKS));
  for (const bad of [undefined, "", "{", "[]", '{"keys":[]}',
    JSON.stringify({ keys: [{ ...jwk, d: "secret" }] }),
    JSON.stringify({ keys: [{ ...jwk, kid: undefined }] }),
    JSON.stringify({ keys: [{ ...jwk, alg: "HS256" }] }),
    JSON.stringify({ keys: [{ ...jwk, use: "enc" }] }),
    JSON.stringify({ keys: [{ kty: "oct", k: "x", kid: "a" }] }),
    JSON.stringify({ keys: [jwk, jwk] })]) {
    assert.equal(readJwks(bad), null);
  }
});

// ---------------------------------------------------------------- успешный вход
test("успешный вход: пользователь и права берутся из локальной БД", async () => {
  const { r, hub } = await login();
  assert.equal(r.ok, true);
  assert.equal(r.user.role, "admin");
  assert.equal(r.hub.mode, "trusted");
  assert.equal(r.hub.sid, "sid-1");
  assert.equal(hub.calls, 1, "ровно один обмен");
});

test("срок сессии — меньший из срока хаба, expires_in и 8 часов", async () => {
  assert.equal((await login({ hub: makeHub({ idOver: { session_exp: nowS + 600 } }) })).r.hub.sessionExp, nowS + 600);
  assert.equal((await login({ hub: makeHub({ expiresIn: 300 }) })).r.hub.sessionExp, nowS + 300);
  assert.equal((await login({ hub: makeHub({ idOver: { session_exp: nowS + 90000 }, expiresIn: 28800 }) })).r.hub.sessionExp, nowS + 28800);
});

test("guest-режим сохраняется", async () => {
  const { r } = await login({ hub: makeHub({ idOver: { hub_mode: "guest" } }) });
  assert.equal(r.hub.mode, "guest");
});

test("authorize URL: S256, точный redirect_uri, независимые state/nonce/verifier", async () => {
  const tx = await createTransaction();
  const u = new URL(buildAuthorizeUrl(tx));
  assert.equal(u.origin + u.pathname, `${ISSUER}/oidc/authorize`);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("redirect_uri"), "https://pipls-web.vercel.app/api/hub/callback");
  assert.equal(u.searchParams.get("client_id"), "pipls");
  assert.equal(u.searchParams.get("scope"), "openid");
  assert.equal(u.searchParams.get("code_challenge"), b64(createHash("sha256").update(tx.verifier).digest()));
  assert.equal(new Set([tx.state, tx.nonce, tx.verifier]).size, 3);
});

// ---------------------------------------------------------------- код
test("истёкший код", async () => {
  const hub = makeHub();
  const tx = await createTransaction();
  const code = hub.authorize(tx, { ttlMs: -1 });
  const r = await completeLogin({ params: new URLSearchParams({ code, state: tx.state }), tx, env: ENV, now: NOW,
    fetchImpl: (...a) => hub.fetch(...a), getUserById: async () => OWNER, getUserPasskeys: async () => [] });
  assert.deepEqual([r.ok, r.category], [false, "code_invalid"]);
});

test("повторное использование кода и гонка двух обменов", async () => {
  const hub = makeHub();
  const tx = await createTransaction();
  const code = hub.authorize(tx);
  const run = () => completeLogin({ params: new URLSearchParams({ code, state: tx.state }), tx, env: ENV, now: NOW,
    fetchImpl: (...a) => hub.fetch(...a), getUserById: async () => OWNER, getUserPasskeys: async () => [] });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal([a, b].filter((x) => x.ok).length, 1, "успешен ровно один");
  assert.equal((await run()).category, "code_invalid");
});

test("неверный verifier", async () => {
  const { r } = await login({ mutate: (c) => { c.tx = { ...c.tx, verifier: "x".repeat(43) }; } });
  assert.equal(r.category, "code_invalid");
});

// ---------------------------------------------------------------- state и callback
test("подмена state, нет транзакции, чужой callback", async () => {
  const bad = await login({ mutate: (c) => { c.params.set("state", "z".repeat(43)); } });
  assert.equal(bad.r.category, "state_mismatch");
  assert.equal(bad.hub.calls, 0, "обмен не начат");
  assert.equal((await login({ txOverride: null })).r.category, "transaction_missing");
});

test("параметры callback: дубли, смесь code и error, чужой iss, лишнее", () => {
  const s = "a".repeat(43), c = "b".repeat(43);
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&state=${s}`)).kind, "code");
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&code=${c}&state=${s}`)).kind, "bad");
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&state=${s}&error=access_denied`)).kind, "bad");
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&state=${s}&iss=https://evil.example`)).kind, "bad");
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&state=${s}&iss=${ISSUER}`)).kind, "code");
  assert.equal(parseCallback(new URLSearchParams(`code=${c}&state=${s}&user=1`)).kind, "bad");
  assert.equal(parseCallback(new URLSearchParams(`error=access_denied&state=${s}`)).kind, "denied");
  assert.equal(parseCallback(new URLSearchParams(`code=short&state=${s}`)).kind, "bad");
});

// ---------------------------------------------------------------- ID Token
const tokenCases = [
  ["неверный nonce", { idOver: { nonce: "other" } }],
  ["неверный iss", { idOver: { iss: "https://evil.example" } }],
  ["неверный aud", { idOver: { aud: "people" } }],
  ["aud массивом", { idOver: { aud: [CLIENT_ID] } }],
  ["чужой azp", { idOver: { azp: "people" } }],
  ["local_user_id не число", { idOver: { local_user_id: "42; DROP" } }],
  ["local_user_id числом", { idOver: { local_user_id: 42 } }],
  ["нет sid", { idOver: { sid: undefined } }],
  ["нет jti", { idOver: { jti: "" } }],
  ["exp-iat больше 60", { idOver: { exp: nowS + 120 } }],
  ["iat в будущем", { idOver: { iat: nowS + 100, exp: nowS + 150 } }],
  ["auth_time в будущем", { idOver: { auth_time: nowS + 100 } }],
  ["токен истёк", { idOver: { iat: nowS - 200, exp: nowS - 100 } }],
  ["session_exp истёк", { idOver: { session_exp: nowS - 1 } }],
  ["неверный hub_mode", { idOver: { hub_mode: "admin" } }],
  ["чужой at_hash", { idOver: { at_hash: "AAAAAAAAAAAAAAAAAAAAAA" } }],
  ["неизвестный kid", { idOpts: { header: { kid: "unknown" } } }],
  ["подпись чужим ключом", { idOpts: { key: other.privateKey } }],
  ["неверный typ", { idOpts: { header: { typ: "at+jwt" } } }],
];
for (const [name, opts] of tokenCases) {
  test(`ID Token отвергается: ${name}`, async () => {
    const { r } = await login({ hub: makeHub(opts) });
    assert.deepEqual([r.ok, r.category], [false, "token_invalid"]);
  });
}

test("ID Token: alg=none и HMAC не принимаются", async () => {
  const none = `${b64(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64(JSON.stringify({ iss: ISSUER, aud: CLIENT_ID }))}.`;
  assert.equal((await login({ hub: makeHub({ tokenOver: { id_token: none } }) })).r.category, "token_invalid");
  const hs = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID }).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode("x".repeat(32)));
  assert.equal((await login({ hub: makeHub({ tokenOver: { id_token: hs } }) })).r.category, "token_invalid");
});

test("at_hash совпадает — принимается", async () => {
  const at = "A".repeat(43);
  const hash = b64(createHash("sha256").update(at).digest().subarray(0, 16));
  assert.equal((await login({ hub: makeHub({ idOver: { at_hash: hash } }) })).r.ok, true);
});

test("ответ обмена неверной формы", async () => {
  for (const tokenOver of [{ token_type: "mac" }, { access_token: "short" }, { id_token: undefined }, { expires_in: 99999 }, { expires_in: "1" }]) {
    assert.equal((await login({ hub: makeHub({ tokenOver }) })).r.category, "bad_response");
  }
});

// ---------------------------------------------------------------- пользователь и среда
test("локальный пользователь: нет, подмена id, второй фактор", async () => {
  assert.equal((await login({ user: null })).r.category, "user_unavailable");
  assert.equal((await login({ hub: makeHub({ idOver: { local_user_id: "43" } }) })).r.category, "user_unavailable");
  assert.equal((await login({ user: { ...OWNER, role: "director" }, passkeys: [{ id: 1 }] })).r.category, "second_factor");
  assert.equal((await login({ user: { ...OWNER, role: "director" }, passkeys: [] })).r.ok, true);
});

test("хаб недоступен: сеть, 503, 302", async () => {
  assert.equal((await login({ hub: makeHub({ throws: true }) })).r.category, "hub_unavailable");
  assert.equal((await login({ hub: makeHub({ status: 503 }) })).r.category, "hub_unavailable");
  assert.equal((await login({ hub: makeHub({ status: 302 }) })).r.category, "hub_unavailable");
});

test("нет или неверный HUB_PUBLIC_JWKS — хаб не вызывается", async () => {
  for (const env of [{}, { HUB_PUBLIC_JWKS: "{" }]) {
    const { r, hub } = await login({ env });
    assert.deepEqual([r.ok, r.category, hub.calls], [false, "not_configured", 0]);
  }
});

test("две вкладки: независимые транзакции завершаются обе", async () => {
  const hub = makeHub();
  const [a, b] = await Promise.all([login({ hub }), login({ hub })]);
  assert.equal(a.r.ok && b.r.ok, true);
  assert.notEqual(a.ctx.realTx.state, b.ctx.realTx.state);
});

// ---------------------------------------------------------------- cookie транзакции
test("транзакция: шифрование, подмена и чужой ключ", async () => {
  const tx = await createTransaction();
  const sealed = await sealTransaction(tx, "secret-one");
  assert.deepEqual(await openTransaction(sealed, "secret-one"), { state: tx.state, nonce: tx.nonce, verifier: tx.verifier });
  assert.equal(await openTransaction(sealed, "secret-two"), null);
  assert.equal(await openTransaction(sealed.slice(0, -4) + "AAAA", "secret-one"), null);
  assert.equal(await openTransaction("garbage", "secret-one"), null);
  assert.ok(!sealed.includes(tx.verifier), "verifier не читается из cookie");
});

// ---------------------------------------------------------------- серверная сессия и отзыв
function makeStore(rows = {}) {
  return {
    rows,
    async get(id) { return this.rows[id] ? { ...this.rows[id] } : null; },
    async patch(id, f) { Object.assign(this.rows[id], f); },
  };
}
const ID_A = "A".repeat(43), ID_B = "B".repeat(43);
const row = (over = {}) => ({ user_id: 42, sid: "sid-1", access_token: "t".repeat(40), mode: "trusted",
  session_exp: nowS + 3600, last_status_at: nowS, last_activity_at: nowS, revoked: false, ...over });
const statusFetch = (body, { status = 200, log = [] } = {}) => async (url, opts) => {
  log.push(JSON.parse(opts.body));
  assert.equal(opts.headers.Authorization.startsWith("Bearer "), true);
  return { status, json: async () => body };
};
const v = (o) => validateHubSession({ hsid: ID_A, userId: 42, now: NOW, ...o });

test("чтение со свежим кешем не ходит в хаб", async () => {
  const log = [];
  const r = await v({ store: makeStore({ [ID_A]: row() }), fetchImpl: statusFetch({ active: true }, { log }) });
  assert.equal(r.ok, true);
  assert.equal(log.length, 0);
});

test("кеш старше 60 секунд — проверка в хабе, без активности", async () => {
  const log = [];
  const store = makeStore({ [ID_A]: row({ last_status_at: nowS - 61 }) });
  const r = await v({ store, fetchImpl: statusFetch({ active: true, sid: "sid-1", session_exp: nowS + 3600 }, { log }) });
  assert.equal(r.ok, true);
  assert.deepEqual(log, [{ client_id: "pipls", activity: false }]);
  assert.equal(store.rows[ID_A].last_status_at, nowS);
});

test("действие пользователя (POST) проверяется сразу и отмечает активность", async () => {
  const log = [];
  const store = makeStore({ [ID_A]: row() });
  const r = await v({ method: "POST", store, fetchImpl: statusFetch({ active: true, sid: "sid-1", session_exp: nowS + 3600 }, { log }) });
  assert.equal(r.ok, true);
  assert.deepEqual(log, [{ client_id: "pipls", activity: true }]);
});

test("отзыв в хабе закрывает только эту сессию, вторая работает", async () => {
  const store = makeStore({ [ID_A]: row({ last_status_at: nowS - 100 }), [ID_B]: row({ sid: "sid-2" }) });
  const dead = await v({ store, fetchImpl: statusFetch({ active: false }) });
  assert.deepEqual([dead.ok, dead.status], [false, 401]);
  assert.equal(store.rows[ID_A].revoked, true);
  assert.equal((await v({ hsid: ID_B, store, fetchImpl: statusFetch({ active: true }) })).ok, true, "второй браузер не затронут");
  assert.equal((await v({ store, fetchImpl: statusFetch({ active: true }) })).status, 401, "отозванная остаётся закрытой");
});

test("хаб недоступен после кеша: 503 и без продления", async () => {
  const store = makeStore({ [ID_A]: row({ last_status_at: nowS - 100 }) });
  for (const f of [async () => { throw new Error("net"); }, statusFetch({}, { status: 503 }), statusFetch({ weird: 1 })]) {
    const r = await v({ store, fetchImpl: f });
    assert.deepEqual([r.ok, r.status], [false, 503]);
  }
  assert.equal(store.rows[ID_A].last_status_at, nowS - 100);
});

test("срок: истёк, чужой пользователь, нет строки, неверный sid, сжатие сроком хаба", async () => {
  assert.equal((await v({ store: makeStore({ [ID_A]: row({ session_exp: nowS - 1 }) }) })).status, 401);
  assert.equal((await v({ userId: 43, store: makeStore({ [ID_A]: row() }) })).status, 401);
  assert.equal((await v({ store: makeStore({}) })).status, 401);
  assert.equal((await v({ hsid: "../x", store: makeStore({}) })).status, 401);
  const sidStore = makeStore({ [ID_A]: row({ last_status_at: nowS - 100 }) });
  assert.equal((await v({ store: sidStore, fetchImpl: statusFetch({ active: true, sid: "other", session_exp: nowS + 10 }) })).status, 401);
  const shrink = makeStore({ [ID_A]: row({ last_status_at: nowS - 100 }) });
  await v({ store: shrink, fetchImpl: statusFetch({ active: true, sid: "sid-1", session_exp: nowS + 100 }) });
  assert.equal(shrink.rows[ID_A].session_exp, nowS + 100);
});
