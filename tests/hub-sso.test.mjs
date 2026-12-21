import test from "node:test";
import assert from "node:assert/strict";
import { hubSsoLogin, readConfig, SITE_ID } from "../lib/hub-sso.js";

const CODE = "A".repeat(43);
const ENV = { HUB_URL: "https://hub.example.com", HUB_SSO_KEY: "a".repeat(64), HUB_USER_ID: "7" };
const OWNER = { id: 7, tg_id: 1, name: "Owner", role: "admin" };

const reply = (status, body) => async () => ({ status, json: async () => body });
const okBody = { ok: true, app: SITE_ID, sub: "owner" };

function run({ env = ENV, code = CODE, fetchImpl, user = OWNER, passkeys = [] } = {}) {
  const calls = [];
  const f = fetchImpl || reply(200, okBody);
  return hubSsoLogin({
    code,
    env,
    fetchImpl: async (...a) => { calls.push(a); return f(...a); },
    getUserById: async (id) => { calls.userId = id; return user; },
    getUserPasskeys: async () => passkeys,
  }).then((r) => ({ r, calls }));
}

test("успешный вход: пользователь берётся по серверному HUB_USER_ID", async () => {
  const { r, calls } = await run();
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 7);
  assert.equal(calls.userId, "7");
  assert.equal(calls.length, 1, "ровно один запрос, без повторов");
  const [url, opts] = calls[0];
  assert.equal(url, "https://hub.example.com/api/sso/exchange");
  assert.equal(opts.method, "POST");
  assert.equal(opts.redirect, "manual");
  assert.equal(opts.cache, "no-store");
  assert.equal(opts.headers.Authorization, `Bearer ${"a".repeat(64)}`);
  assert.deepEqual(JSON.parse(opts.body), { app: "pipls", code: CODE });
  assert.ok(opts.signal, "есть таймаут");
});

for (const [name, body] of [
  ["неверный app", { ok: true, app: "sklad", sub: "owner" }],
  ["неверный sub", { ok: true, app: SITE_ID, sub: "staff" }],
  ["ok не true", { ok: false, app: SITE_ID, sub: "owner" }],
  ["пустой ответ", null],
]) {
  test(`отказ: ${name}`, async () => {
    const { r } = await run({ fetchImpl: reply(200, body) });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "bad_response");
  });
}

test("повторный или истёкший код (401 хаба) — отказ", async () => {
  const { r } = await run({ fetchImpl: reply(401, { ok: false }) });
  assert.deepEqual([r.ok, r.reason], [false, "code_rejected"]);
});

test("хаб недоступен: 503, сетевая ошибка, таймаут", async () => {
  for (const f of [reply(503, {}), async () => { throw new Error("down"); }, async () => { throw new DOMException("t", "TimeoutError"); }]) {
    const { r } = await run({ fetchImpl: f });
    assert.deepEqual([r.ok, r.reason], [false, "hub_unavailable"]);
  }
});

test("переадресация хаба не принимается как успех", async () => {
  const { r } = await run({ fetchImpl: reply(302, {}) });
  assert.equal(r.ok, false);
});

test("нет настройки или она неверна — хаб не вызывается", async () => {
  for (const env of [{}, { ...ENV, HUB_URL: "http://hub.example.com" }, { ...ENV, HUB_URL: "https://hub.example.com/path" }, { ...ENV, HUB_SSO_KEY: "XYZ" }, { ...ENV, HUB_USER_ID: "abc" }]) {
    const { r, calls } = await run({ env });
    assert.deepEqual([r.ok, r.reason, calls.length], [false, "not_configured", 0]);
  }
});

test("код неверной формы не доходит до хаба", async () => {
  for (const code of ["short", CODE + "A", "!".repeat(43), null]) {
    const { r, calls } = await run({ code });
    assert.deepEqual([r.ok, r.reason, calls.length], [false, "bad_code", 0]);
  }
});

test("пользователя нет — сессии нет, нового не создаём", async () => {
  const { r } = await run({ user: null });
  assert.deepEqual([r.ok, r.reason], [false, "user_unavailable"]);
});

test("директор с Face ID: второй фактор не обходится", async () => {
  const { r } = await run({ user: { ...OWNER, role: "director" }, passkeys: [{ id: 1 }] });
  assert.deepEqual([r.ok, r.reason], [false, "second_factor"]);
});

test("директор без passkey входит", async () => {
  const { r } = await run({ user: { ...OWNER, role: "director" }, passkeys: [] });
  assert.equal(r.ok, true);
});

test("readConfig: слэш в конце допустим", () => {
  assert.equal(readConfig({ ...ENV, HUB_URL: "https://hub.example.com/" }).hubOrigin, "https://hub.example.com");
});
