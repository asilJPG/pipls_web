import { NextResponse } from "next/server";
import { createTransaction, buildAuthorizeUrl, sealTransaction, readJwks, TX_TTL_SECONDS } from "@/lib/hub-oidc.js";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

const UNAVAILABLE_HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Вход через хаб</title></head>
<body style="font-family:system-ui,sans-serif;max-width:420px;margin:20vh auto;padding:0 16px;text-align:center">
<h1 style="font-size:20px">Вход через хаб пока недоступен</h1>
<p><a href="/">Войти обычным способом</a></p></body></html>`;

/**
 * Начало входа через Lokma Hub. Всегда новая защищённая транзакция, даже если
 * браузер помнит другого сотрудника. Адрес возврата не принимается из запроса.
 */
export async function GET() {
  const secret = process.env.JWT_SECRET;
  if (!readJwks(process.env.HUB_PUBLIC_JWKS) || !secret) {
    return new Response(UNAVAILABLE_HTML, {
      status: 503,
      headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const tx = await createTransaction();
  const sealed = await sealTransaction(tx, secret);

  const res = NextResponse.redirect(buildAuthorizeUrl(tx), 303);
  for (const [k, v] of Object.entries(HEADERS)) res.headers.set(k, v);
  // Своя cookie на каждую транзакцию: параллельные вкладки друг друга не затирают.
  res.cookies.set(`hub_tx_${tx.state.slice(0, 16)}`, sealed, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: TX_TTL_SECONDS,
  });
  return res;
}
