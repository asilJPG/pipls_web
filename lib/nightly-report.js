/**
 * Ночной отчёт по выручке за вчера (Ташкентское время).
 * Формат повторяет отчёт Lokmaco: касса, места приготовления, типы оплат, топ продаж.
 */
import { withIikoSession, http1Fetch } from "./iiko.js";

const IIKO_SERVER = (process.env.IIKO_SERVER || "").replace(/\/+$/, "");
const BRANCH = process.env.TG_REPORT_BRANCH || "PIPLS г.Самарканд";

// iiko ночью регулярно отвечает «Request timeout error» — повторяем, а не сдаёмся.
const RETRIES = 3;
const RETRY_DELAY_MS = 45_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => Number(v) || 0;
const fmt = (n) =>
  new Intl.NumberFormat("ru-RU").format(Math.round(num(n))).replace(/ /g, " ");

async function olap(token, groupBy, aggregates, day) {
  const res = await http1Fetch(`${IIKO_SERVER}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "SALES",
      buildSummary: "true",
      groupByRowFields: groupBy,
      groupByColFields: [],
      aggregateFields: aggregates,
      filters: {
        "OpenDate.Typed": {
          filterType: "DateRange",
          periodType: "CUSTOM",
          from: day,
          to: day,
          includeLow: "true",
          includeHigh: "true",
        },
        DeletedWithWriteoff: {
          filterType: "ExcludeValues",
          values: ["DELETED_WITHOUT_WRITEOFF"],
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`OLAP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json())?.data || [];
}

function buildCashMessage({ payTypes, summary, cookingPlaces, dateLabel }) {
  const lines = [`📊 <b>Касса (${BRANCH}) за ${dateLabel}</b>`, ""];

  let rev = 0;
  let orders = 0;
  let guests = 0;
  for (const r of summary || []) {
    rev += num(r["DishDiscountSumInt"]);
    orders += Math.trunc(num(r["UniqOrderId.OrdersCount"]));
    guests += Math.trunc(num(r["GuestNum"]));
  }
  const avg = orders ? rev / orders : 0;

  lines.push(
    `💰 Выручка: <b>${fmt(rev)} сум</b>`,
    `🧾 Чеков: <b>${orders}</b>`,
    `📈 Средний чек: <b>${fmt(avg)} сум</b>`
  );
  if (guests) lines.push(`👥 Гостей: <b>${guests}</b>`);

  // Места приготовления берём как есть из iiko (у кафе сейчас одно — «Бар»).
  const places = (cookingPlaces || [])
    .map((r) => [String(r["CookingPlace"] || "Без места"), Math.abs(num(r["DishDiscountSumInt"]))])
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1]);
  if (places.length) {
    lines.push("");
    for (const [name, sum] of places) {
      const pct = rev ? Math.round((sum / rev) * 100) : 0;
      lines.push(`🍹 ${name}: <b>${fmt(sum)} сум</b> (${pct}%)`);
    }
  }

  if (payTypes?.length) {
    lines.push("", "<b>По типам оплат:</b>");
    const sorted = payTypes
      .map((r) => [String(r["PayTypes"] || "?"), num(r["DishDiscountSumInt"])])
      .sort((a, b) => b[1] - a[1]);
    for (const [name, sum] of sorted) {
      if (sum > 0) {
        const icon = name.toLowerCase().includes("нал") ? "💵" : "💳";
        lines.push(`  ${icon} ${name}: ${fmt(sum)} сум`);
      }
    }
  }
  return lines.join("\n");
}

function buildTopMessage({ dishes, dateLabel }) {
  const head = [`🍽 <b>Топ продаж за ${dateLabel}</b>`, ""];
  if (!dishes?.length) return [...head, "<i>Нет данных</i>"].join("\n");

  const byCategory = new Map();
  for (const r of dishes) {
    const cat = r["DishCategory"] || "?";
    const amount = num(r["DishAmountInt"]);
    if (amount <= 0) continue;
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push({ name: r["DishName"] || "—", amount, sum: num(r["DishDiscountSumInt"]) });
  }

  const lines = [...head];
  const cats = [...byCategory.entries()].sort(
    (a, b) => b[1].reduce((s, d) => s + d.sum, 0) - a[1].reduce((s, d) => s + d.sum, 0)
  );
  for (const [cat, list] of cats) {
    list.sort((a, b) => b.sum - a.sum);
    lines.push(`📂 <b>${cat}</b>  (${fmt(list.reduce((s, d) => s + d.sum, 0))} сум)`);
    list.slice(0, 3).forEach((d, i) => {
      lines.push(`  ${["🥇", "🥈", "🥉"][i]} ${d.name} — ${Math.trunc(d.amount)} шт, ${fmt(d.sum)} сум`);
    });
    lines.push("");
  }
  return lines.join("\n");
}

/** Вчерашний день по Ташкенту: отчёт всегда про закрытые сутки. */
export function yesterdayTashkent() {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  now.setUTCDate(now.getUTCDate() - 1);
  const iso = now.toISOString().slice(0, 10);
  const [y, m, d] = iso.split("-");
  return { iso, label: `${d}.${m}.${y}` };
}

async function collect(day) {
  return withIikoSession(async (token) => {
    const [payTypes, summary, dishes, cookingPlaces] = await Promise.all([
      olap(token, ["PayTypes"], ["DishDiscountSumInt", "OrderNum", "UniqOrderId.OrdersCount"], day),
      olap(token, [], ["DishDiscountSumInt", "OrderNum", "UniqOrderId.OrdersCount", "GuestNum"], day),
      olap(token, ["DishCategory", "DishName"], ["DishAmountInt", "DishDiscountSumInt"], day),
      olap(token, ["CookingPlace"], ["DishDiscountSumInt"], day),
    ]);
    return { payTypes, summary, dishes, cookingPlaces };
  });
}

export async function buildNightlyReport() {
  const { iso, label } = yesterdayTashkent();
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const data = await collect(iso);
      return {
        date: iso,
        cash: buildCashMessage({ ...data, dateLabel: label }),
        top: buildTopMessage({ dishes: data.dishes, dateLabel: label }),
        attempts: attempt,
      };
    } catch (e) {
      lastError = e;
      console.error(`[nightly] попытка ${attempt}/${RETRIES}:`, e.message);
      if (attempt < RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError || new Error("Не удалось собрать отчёт");
}
