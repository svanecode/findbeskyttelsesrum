// Private check of the anonymous product metrics. GitHub starts the scheduled
// smoke runs hours apart (median gap 8.4 hours, longest 26.5 hours, measured
// 2026-11-10 to 2026-12-14), so the check looks back 24 hours by default and
// judges every hour on its own: one hour above the limit fails the run, even
// when that hour is long over. The counters are stored per whole hour in
// app_v2.product_metrics_hourly, which only the service role can read.
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()?.replace(/\/$/, "");
const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
const windowHours = Number(process.env.METRICS_HEALTH_WINDOW_HOURS ?? "24");
const maximumErrors = Number(process.env.METRICS_HEALTH_MAX_ERRORS ?? "25");
// The same event names as app_v2.get_product_metrics_health_v1 counts as errors.
const errorEvents = new Set([
  "address_search_error",
  "geolocation_error",
  "nearby_error",
  "report_error",
  "client_error",
]);
// 72 hours of 18 event names is 1,296 rows at most, so two pages always suffice
// for the allowed window. PostgREST returns at most 1,000 rows per request.
const pageSize = 1_000;
const maximumPages = 5;

if (!supabaseUrl || !secretKey) {
  throw new Error("NEXT_PUBLIC_SUPABASE_URL og SUPABASE_SECRET_KEY kræves til den private målingskontrol.");
}
if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 72) {
  throw new Error("METRICS_HEALTH_WINDOW_HOURS skal være et helt tal mellem 1 og 72.");
}
if (!Number.isInteger(maximumErrors) || maximumErrors < 1) {
  throw new Error("METRICS_HEALTH_MAX_ERRORS skal være et positivt helt tal.");
}

// The window is the current, unfinished hour plus the whole hours before it.
const currentHourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const windowStart = new Date(currentHourMs - (windowHours - 1) * 3_600_000).toISOString();

async function readPage(offset) {
  const url = new URL(`${supabaseUrl}/rest/v1/product_metrics_hourly`);
  url.searchParams.set("select", "metric_hour,event_name,event_count");
  url.searchParams.set("metric_hour", `gte.${windowStart}`);
  url.searchParams.set("order", "metric_hour.asc,event_name.asc");
  url.searchParams.set("limit", String(pageSize));
  url.searchParams.set("offset", String(offset));
  const response = await fetch(url, {
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      Accept: "application/json",
      "Accept-Profile": "app_v2",
      "User-Agent": "findbeskyttelsesrum-metrics-monitor/1.1",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Den private målingskontrol svarede med HTTP ${response.status}.`);
  }
  const rows = await response.json();
  if (!Array.isArray(rows)) {
    throw new Error("Den private målingskontrol returnerede en ugyldig kontrakt.");
  }
  return rows;
}

const rows = [];
for (let page = 0; page < maximumPages; page += 1) {
  const pageRows = await readPage(page * pageSize);
  rows.push(...pageRows);
  if (pageRows.length < pageSize) break;
  if (page === maximumPages - 1) {
    throw new Error("Den private målingskontrol returnerede flere rækker end forventet.");
  }
}

let eventCount = 0;
let errorCount = 0;
const errorsByHour = new Map();

for (const row of rows) {
  const hourMs = Date.parse(row?.metric_hour);
  const count = Number(row?.event_count);
  if (
    typeof row?.event_name !== "string"
    || !Number.isFinite(hourMs)
    || !Number.isSafeInteger(count)
    || count < 0
  ) {
    throw new Error("Den private målingskontrol returnerede en ugyldig kontrakt.");
  }
  eventCount += count;
  if (errorEvents.has(row.event_name)) {
    errorCount += count;
    const hour = new Date(hourMs).toISOString();
    errorsByHour.set(hour, (errorsByHour.get(hour) ?? 0) + count);
  }
}

const exceededHours = [...errorsByHour.entries()]
  .filter(([, count]) => count > maximumErrors)
  .sort(([a], [b]) => a.localeCompare(b));

if (exceededHours.length > 0) {
  const detail = exceededHours
    .map(([hour, count]) => `${count} i timen fra ${hour.slice(0, 16).replace("T", " ")} UTC`)
    .join(", ");
  throw new Error(
    `Tekniske fejl over grænsen på ${maximumErrors} pr. time inden for de seneste ${windowHours} timer: ${detail}.`,
  );
}

const worstHour = Math.max(0, ...errorsByHour.values());
console.log(
  `PASS  Ubetroede produktmålinger. ${eventCount} hændelser og ${errorCount} fejl på ${windowHours} timer, højst ${worstHour} fejl i en enkelt time (grænse ${maximumErrors}).`,
);
