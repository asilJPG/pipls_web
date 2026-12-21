export const dynamic = "force-dynamic";
export const metadata = { title: "Вход через хаб", referrer: "no-referrer" };

const MESSAGES = {
  not_configured: "Единый вход не настроен на сервере.",
  bad_code: "Ссылка для входа недействительна. Откройте сайт из хаба заново.",
  code_rejected: "Хаб отклонил код: он истёк или уже использован. Откройте сайт из хаба заново.",
  hub_unavailable: "Хаб сейчас недоступен. Попробуйте ещё раз чуть позже.",
  bad_response: "Хаб вернул неожиданный ответ. Попробуйте ещё раз.",
  user_unavailable: "Учётная запись владельца на этом сайте недоступна.",
  second_factor: "Для этой учётной записи нужен вход по Face ID / Touch ID.",
  too_many: "Слишком много попыток. Подождите несколько минут.",
};

function hubUrl() {
  try {
    const u = new URL(String(process.env.HUB_URL || "").trim());
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

export default function SsoError({ searchParams }) {
  const text = MESSAGES[searchParams?.reason] || "Не удалось войти через хаб.";
  const hub = hubUrl();
  return (
    <main style={{ maxWidth: 420, margin: "20vh auto", padding: "0 16px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 20 }}>Вход через хаб не выполнен</h1>
      <p>{text}</p>
      <p>
        {hub && (
          <a href={hub} rel="noreferrer noopener" style={{ marginRight: 16 }}>
            Вернуться в хаб
          </a>
        )}
        <a href="/">Обычный вход</a>
      </p>
    </main>
  );
}
