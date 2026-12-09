import { buildNightlyReport } from "@/lib/nightly-report";
import { sendTelegramText } from "@/lib/telegram";

export const dynamic = "force-dynamic";
// Четыре OLAP-запроса плюс возможные повторы: короткого лимита не хватит.
export const maxDuration = 300;

/**
 * Ночной отчёт по выручке в Telegram. Вызывается планировщиком без сессии,
 * поэтому лежит вне /api/iiko/ (там middleware требует вход).
 * Доступ по секрету: Vercel Cron шлёт `Authorization: Bearer $CRON_SECRET`.
 */
async function handle(request) {
  const secret = String(process.env.CRON_SECRET || "").trim();
  const auth = String(request.headers.get("authorization") || "").trim();
  const chatId = String(process.env.TG_REPORT_CHAT_ID || "").trim();
  const botToken = String(process.env.TG_REPORT_BOT_TOKEN || "").trim();

  if (!secret) return Response.json({ error: "Not configured" }, { status: 503 });
  if (auth !== `Bearer ${secret}`) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!chatId || !botToken) {
    return Response.json({ error: "Не заданы TG_REPORT_BOT_TOKEN / TG_REPORT_CHAT_ID" }, { status: 503 });
  }

  try {
    const report = await buildNightlyReport();
    const joined = `${report.cash}\n\n━━━━━━━━━━━━━━━━━━━━\n\n${report.top}`;

    let sent;
    if (joined.length <= 4000) {
      sent = await sendTelegramText(chatId, joined, botToken);
    } else {
      const okCash = await sendTelegramText(chatId, report.cash, botToken);
      const okTop = await sendTelegramText(chatId, report.top, botToken);
      sent = okCash && okTop;
    }
    return Response.json({ success: sent, date: report.date, attempts: report.attempts });
  } catch (e) {
    console.error("[nightly]", e.message);
    await sendTelegramText(chatId, `❌ Ночной отчёт не собрался: ${e.message}`, botToken);
    return Response.json({ error: e.message }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
