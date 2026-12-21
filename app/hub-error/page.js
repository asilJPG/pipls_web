export const dynamic = "force-dynamic";
export const metadata = { title: "Вход через хаб", referrer: "no-referrer" };

// Только безопасные формулировки: сырые ответы и чужие данные не показываем.
const MESSAGES = {
  denied: "Вход через хаб отменён.",
  not_configured: "Вход через хаб пока недоступен.",
  hub_unavailable: "Хаб сейчас недоступен. Попробуйте ещё раз чуть позже.",
  code_invalid: "Код входа истёк или уже использован. Повторите вход.",
  user_unavailable: "Учётная запись владельца на этом сайте недоступна.",
  second_factor: "Для этой учётной записи нужен вход по Face ID / Touch ID.",
  session_store: "Не удалось создать сессию. Попробуйте позже или войдите обычным способом.",
  too_many: "Слишком много попыток. Подождите несколько минут.",
};

export default function HubError({ searchParams }) {
  const text = MESSAGES[searchParams?.c] || "Не удалось войти через хаб. Повторите вход.";
  const btn = { display: "block", padding: "14px 16px", borderRadius: 12, textDecoration: "none", fontWeight: 600, marginTop: 10 };
  return (
    <main style={{ maxWidth: 420, margin: "18vh auto", padding: "0 16px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 20 }}>Вход через хаб не выполнен</h1>
      <p>{text}</p>
      <a href="/api/hub/start" style={{ ...btn, background: "#111", color: "#fff" }}>Повторить вход через хаб</a>
      <a href="/" style={{ ...btn, border: "1px solid #ccc", color: "#111" }}>Войти обычным способом</a>
    </main>
  );
}
