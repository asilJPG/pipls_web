import { cookies } from "next/headers";
import { verifySessionToken } from "@/lib/auth.js";
import { supabaseStore } from "@/lib/hub-session.js";

export const dynamic = "force-dynamic";

export async function POST(request) {
  const jar = cookies();
  // Выход из сайта: серверное состояние входа через хаб удаляется, хаб автоматически не запускается.
  try {
    const session = await verifySessionToken(jar.get("session_token")?.value);
    if (session?.hsid) await supabaseStore().remove(session.hsid);
  } catch (e) {
    console.error("[logout] hub-сессия:", e.message);
  }
  jar.delete("session_token");
  jar.delete("pipls_hub");
  return Response.json({ success: true });
}
