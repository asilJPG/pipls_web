import { NextResponse } from "next/server";
import { completeLogin, openTransaction, isState } from "@/lib/hub-oidc.js";
import { supabaseStore, newHubSessionId } from "@/lib/hub-session.js";
import { getUserById, getUserPasskeys, updateUserLastLogin, logAction } from "@/lib/supabase.js";
import { signSession, verifySessionToken } from "@/lib/auth.js";
import { rateLimit } from "@/lib/rate-limit.js";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Код и токены не попадают в Referer и кэш.
const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const secure = process.env.NODE_ENV === "production";

function redirect(request, path) {
  const res = NextResponse.redirect(new URL(path, request.nextUrl.origin), 303);
  for (const [k, v] of Object.entries(HEADERS)) res.headers.set(k, v);
  return res;
}

async function audit(user, result, category) {
  try {
    await logAction(user?.tg_id ?? null, user?.name ?? "hub", "LOGIN_HUB_SSO", "-", {
      method: "hub_sso",
      result,
      ...(category ? { category } : {}),
    });
  } catch (e) {
    console.error("[hub] аудит:", e.message);
  }
}

/**
 * Возврат из хаба. Сначала транзакция и state, потом один обмен кода на сервере.
 * При любой ошибке сессии нет, предыдущий профиль автоматически не открывается.
 */
export async function GET(request) {
  const params = request.nextUrl.searchParams;
  const state = params.get("state");
  const txName = isState(state) ? `hub_tx_${state.slice(0, 16)}` : null;
  const txCookie = txName ? request.cookies.get(txName)?.value : null;

  const fail = (category) => {
    console.error("[hub] вход отклонён:", category);
    const res = redirect(request, `/hub-error?c=${encodeURIComponent(category)}`);
    if (txName) res.cookies.set(txName, "", { path: "/", maxAge: 0 });
    return res;
  };

  const ip = request.headers.get("x-forwarded-for") || request.headers.get("x-real-ip") || "127.0.0.1";
  const limiter = rateLimit(ip, 20);
  if (!limiter.allowed) return fail("too_many");

  let result;
  try {
    const tx = txCookie ? await openTransaction(txCookie, process.env.JWT_SECRET) : null;
    result = await completeLogin({ params, tx, getUserById, getUserPasskeys });
  } catch (e) {
    console.error("[hub] сбой:", e.message);
    result = { ok: false, category: "hub_unavailable" };
  }

  if (!result.ok) {
    limiter.increment();
    await audit(null, "fail", result.category);
    return fail(result.category);
  }

  const { user, hub } = result;
  const nowS = Math.floor(Date.now() / 1000);
  const hsid = newHubSessionId();
  const store = supabaseStore();

  try {
    await store.insert({
      id: hsid,
      user_id: user.id,
      sid: hub.sid,
      access_token: hub.accessToken,
      mode: hub.mode,
      session_exp: hub.sessionExp,
      last_status_at: nowS,
      last_activity_at: nowS,
      revoked: false,
    });
    store.purge(nowS - 86400).catch(() => {});
  } catch (e) {
    console.error("[hub] хранилище сессий:", e.message);
    await audit(user, "fail", "session_store");
    return fail("session_store");
  }

  // Ротация: прежняя hub-строка этого браузера (если была) удаляется, новая сессия
  // создаётся заново. Старая cookie не используется как доказательство успеха.
  try {
    const old = await verifySessionToken(request.cookies.get("session_token")?.value);
    if (old?.hsid) await store.remove(old.hsid);
  } catch {
    /* прежней сессии могло и не быть */
  }

  // Срок cookie и подписи — меньший из локального и срока хаба.
  const ttl = hub.sessionExp - nowS;
  const token = await signSession(
    { id: user.id, tg_id: user.tg_id, name: user.name, role: user.role, src: "hub", hsid },
    ttl
  );

  const res = redirect(request, "/");
  res.cookies.set(txName, "", { path: "/", maxAge: 0 });
  res.cookies.set("session_token", token, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: ttl });
  // Подсказка интерфейсу, что профиль нужно запросить у сервера. Прав не даёт.
  res.cookies.set("pipls_hub", "1", { httpOnly: false, secure, sameSite: "lax", path: "/", maxAge: ttl });

  try {
    await updateUserLastLogin(user.id, "hub_sso");
  } catch (e) {
    console.error("[hub] last login:", e.message);
  }
  await audit(user, "ok");
  return res;
}
