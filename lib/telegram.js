/** Отправка текста в Telegram (HTML-режим). Токен и чат передаются явно. */
export async function sendTelegramText(chatId, text, botToken) {
  const chat = String(chatId || "").trim().replace(/^["']|["']$/g, "");
  const token = String(botToken || "").trim();
  if (!token || !chat) {
    console.error("[telegram] текст не отправлен: нет токена или чата");
    return false;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chat,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    // Часть токена до двоеточия — публичный id бота, его в лог можно.
    console.error(`[telegram] sendMessage: бот ${token.split(":")[0]} → чат ${chat}:`, res.status, await res.text());
  }
  return res.ok;
}
