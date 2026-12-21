import PiplsApp from "@/components/PiplsApp";
import { isHubEnabled } from "@/lib/hub-oidc.js";

// Кнопка входа через хаб зависит от окружения на сервере, поэтому без статического кеша.
export const dynamic = "force-dynamic";

export default function Home() {
  return <PiplsApp hubEnabled={isHubEnabled()} />;
}
