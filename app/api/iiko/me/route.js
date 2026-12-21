import { getUserById } from "@/lib/supabase.js";

export const dynamic = "force-dynamic";

/**
 * Актуальный профиль для интерфейса. Личность — из проверенной middleware сессии,
 * роль и имя — свежие из БД: данные из sessionStorage и старой cookie не доверяем.
 */
export async function GET(request) {
  const userId = request.headers.get("x-user-id");
  const headers = { "Cache-Control": "no-store" };
  if (!userId) return Response.json({ user: null }, { status: 401, headers });

  const user = await getUserById(userId);
  if (!user) return Response.json({ user: null }, { status: 401, headers });
  return Response.json(
    { user: { id: user.id, tg_id: user.tg_id, name: user.name, role: user.role } },
    { headers }
  );
}
