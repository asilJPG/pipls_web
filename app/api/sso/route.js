import { NextResponse } from "next/server";
import { hubSsoLogin, CODE_RE } from "@/lib/hub-sso.js";
import { getUserById, getUserPasskeys, updateUserLastLogin, logAction } from "@/lib/supabase.js";
import { signSession } from "@/lib/auth.js";
import { rateLimit } from "@/lib/rate-limit.js";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Код в Referer и кэш не попадают.
const SECURITY_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

function redirect(request, path) {
  const res = NextResponse.redirect(new URL(path, request.nextUrl.origin), 303);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

const fail = (request, reason) => redirect(request, `/sso-error?reason=${encodeURIComponent(reason)}`);

/**
 * Приёмник единого входа из Lokma Hub. Хаб шлёт браузер сюда GET-ом с одним
 * параметром code. Вне /api/iiko/, поэтому middleware сессию не требует.
 */
export async function GET(request) {
  const params = request.nextUrl.searchParams;
  const keys = [...params.keys()];
  const code = params.get("code");

  // Только один параметр code нужной формы, всё остальное — отказ.
  if (keys.length !== 1 || keys[0] !== "code" || params.getAll("code").length !== 1 || !CODE_RE.test(code || "")) {
    return fail(request, "bad_code");
  }

  const ip = request.headers.get("x-forwarded-for") || request.headers.get("x-real-ip") || "127.0.0.1";
  const limiter = rateLimit(ip, 10);
  if (!limiter.allowed) return fail(request, "too_many");

  let result;
  try {
    result = await hubSsoLogin({ code, getUserById, getUserPasskeys });
  } catch (e) {
    // Текст ошибки без кода: в лог попадает только причина.
    console.error("[sso] сбой:", e.message);
    result = { ok: false, reason: "hub_unavailable" };
  }

  if (!result.ok) {
    limiter.increment();
    console.error("[sso] вход отклонён:", result.reason);
    return fail(request, result.reason);
  }

  const { user } = result;
  const token = await signSession({ id: user.id, tg_id: user.tg_id, name: user.name, role: user.role });

  const res = redirect(request, "/");
  res.cookies.set("session_token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 3600,
  });
  // Метка «после SSO»: по ней страница один раз просит у сервера пользователя
  // (фронт держит его в sessionStorage). Сама по себе ничего не открывает.
  res.cookies.set("pipls_sso_pending", "1", {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 120,
  });

  try {
    await updateUserLastLogin(user.id, "hub_sso");
    await logAction(user.tg_id, user.name, "LOGIN_HUB_SSO", "-", "Вход через Lokma Hub");
  } catch (e) {
    console.error("[sso] аудит входа:", e.message);
  }

  return res;
}
