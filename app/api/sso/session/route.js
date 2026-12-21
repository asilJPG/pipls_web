import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { verifySessionToken } from "@/lib/auth.js";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/**
 * Один раз отдаёт странице пользователя после входа через хаб. Нужны обе
 * cookie: метка pipls_sso_pending и действующая подписанная session_token.
 * Метка гасится сразу, повторный запрос вернёт пусто.
 */
export async function GET() {
  const jar = cookies();
  const pending = jar.get("pipls_sso_pending")?.value === "1";
  const session = pending ? await verifySessionToken(jar.get("session_token")?.value) : null;

  const res = NextResponse.json(
    session
      ? { user: { id: session.id, tg_id: session.tg_id, name: session.name, role: session.role } }
      : { user: null },
    { headers: HEADERS }
  );
  if (pending) res.cookies.set("pipls_sso_pending", "", { path: "/", maxAge: 0 });
  return res;
}
