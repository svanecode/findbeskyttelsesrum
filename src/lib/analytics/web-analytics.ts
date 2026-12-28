import "server-only";

/*
 * Reads the aggregated visitor numbers Vercel Web Analytics already collects
 * (only from visitors who accepted statistics) for the private statistics page.
 *
 * Vercel resets its visitor hash every day, so "visitors" over a longer period
 * is the sum of each day's visitors. Period totals are therefore computed from
 * the daily series. Days are UTC days.
 */

const endpoint = "https://api.vercel.com/v1/query/web-analytics/visits/aggregate";
const dayMs = 24 * 60 * 60 * 1000;
const timeoutMs = 6000;
const periodDays = 30;

export type DailyVisits = { day: string; visitors: number; pageviews: number };
export type VisitGroup = { label: string; value: number };
export type VisitPeriod = { visitors: number; pageviews: number };

export type WebAnalytics = {
  /** Today so far, and the last whole day before it. */
  today: VisitPeriod;
  yesterday: VisitPeriod;
  /** Whole days only, so an unfinished today never looks like a decline. */
  week: { current: VisitPeriod; previous: VisitPeriod };
  month: { current: VisitPeriod; previous: VisitPeriod };
  /** The last 30 whole days, oldest first. */
  daily: DailyVisits[];
  /** Visitors per source. Null when that breakdown could not be read. */
  sources: VisitGroup[] | null;
  /** Page views per page type. */
  pages: VisitGroup[] | null;
  /** Visitors per municipality page, keyed by slug. */
  municipalities: Array<{ slug: string; value: number }> | null;
};

export type WebAnalyticsResult =
  | { status: "ok"; data: WebAnalytics }
  | { status: "not_configured" }
  | { status: "error" };

type Row = Record<string, unknown>;

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function isoDay(time: number) {
  return new Date(time).toISOString().slice(0, 10);
}

const sourceFamilies: Array<[RegExp, string]> = [
  [/^(gemini\.google\.com|(.+\.)?chatgpt\.com|(.+\.)?perplexity\.ai|claude\.ai|copilot\.microsoft\.com)$/, "AI-assistenter"],
  [/^com\.google\.android\.gm$|^mail\.google\.com$/, "Gmail"],
  [/^((www|news)\.)?google\.[a-z.]+$|^share\.google$|^com\.google\.android\.googlequicksearchbox$/, "Google"],
  [/(^|\.)facebook\.com$/, "Facebook"],
  [/(^|\.)instagram\.com$/, "Instagram"],
  [/(^|\.)reddit\.com$|^com\.reddit\./, "Reddit"],
  [/(^|\.)bing\.com$/, "Bing"],
  [/(^|\.)search\.yahoo\.com$/, "Yahoo"],
];

export function sourceLabel(hostname: string) {
  if (!hostname) return "Direkte eller ukendt";
  if (hostname === "Others") return "Øvrige";
  return sourceFamilies.find(([pattern]) => pattern.test(hostname))?.[1] ?? hostname;
}

/** Page type for a route, or null for the private admin pages. */
export function pageLabel(route: string) {
  const path = route.replace(/^\/(%20)+/, "/");
  if (/^\/admin(\/|$)/.test(path)) return null;
  if (path === "/") return "Forside";
  if (path === "/naer-dig") return "Søgeresultater";
  if (path === "/kort") return "Landskort";
  if (path === "/om-data") return "Om data";
  if (path === "/kommune") return "Kommuneoversigt";
  if (path.startsWith("/kommune/")) return "Kommunesider";
  if (path.startsWith("/beskyttelsesrum/")) return "Detaljesider";
  return "Øvrige";
}

function group(rows: Row[], dimension: string, metric: "visitors" | "pageviews", label: (value: string) => string | null, limit: number) {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const name = label(text(row[dimension]));
    if (name !== null) totals.set(name, (totals.get(name) ?? 0) + count(row[metric]));
  }
  const rest = totals.get("Øvrige") ?? 0;
  totals.delete("Øvrige");
  const sorted = [...totals].map(([name, value]) => ({ label: name, value })).filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);
  const remaining = sorted.slice(limit).reduce((sum, item) => sum + item.value, rest);
  return [...sorted.slice(0, limit), ...(remaining > 0 ? [{ label: "Øvrige", value: remaining }] : [])];
}

export async function getWebAnalytics(now = Date.now()): Promise<WebAnalyticsResult> {
  const token = process.env.WEB_ANALYTICS_TOKEN?.trim();
  const projectId = process.env.VERCEL_PROJECT_ID?.trim();
  const teamId = process.env.WEB_ANALYTICS_TEAM_ID?.trim();
  if (!token || !projectId) return { status: "not_configured" };

  const today = Math.floor(now / dayMs) * dayMs;
  // The API rounds the end up to the next whole step, so it is given the last
  // millisecond of the final day rather than the following midnight.
  const aggregate = async (by: string, since: number, until: number, limit: number, filter?: string): Promise<Row[]> => {
    const url = new URL(endpoint);
    url.searchParams.set("projectId", projectId);
    if (teamId) url.searchParams.set("teamId", teamId);
    url.searchParams.set("by", by);
    url.searchParams.set("since", new Date(since).toISOString());
    url.searchParams.set("until", new Date(until - 1).toISOString());
    url.searchParams.set("limit", String(limit));
    if (filter) url.searchParams.set("filter", filter);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const body = await response.json() as { data?: unknown } | null;
    if (!Array.isArray(body?.data)) throw new Error("unexpected response");
    return body.data.filter((row): row is Row => Boolean(row) && typeof row === "object");
  };

  const monthStart = today - periodDays * dayMs;
  const [dailyRows, sourceRows, pageRows, municipalityRows] = await Promise.allSettled([
    aggregate("day", today - 2 * periodDays * dayMs, today + dayMs, 100),
    aggregate("referrerHostname", monthStart, today, 100),
    aggregate("route", monthStart, today, 100),
    aggregate("requestPath", monthStart, today, 11, "route eq '/kommune/[slug]'"),
  ]);

  for (const result of [dailyRows, sourceRows, pageRows, municipalityRows]) {
    if (result.status === "rejected") {
      console.error("[web-analytics] Query failed:", {
        message: result.reason instanceof Error ? result.reason.message : "unknown error",
      });
    }
  }
  if (dailyRows.status === "rejected") return { status: "error" };

  const byDay = new Map(dailyRows.value.map((row) => [
    text(row.timestamp).slice(0, 10),
    { visitors: count(row.visitors), pageviews: count(row.pageviews) },
  ]));
  const day = (offset: number): DailyVisits => {
    const key = isoDay(today - offset * dayMs);
    return { day: key, ...(byDay.get(key) ?? { visitors: 0, pageviews: 0 }) };
  };
  /** Sums whole days from `newest` days ago and `length` days back. */
  const period = (newest: number, length: number): VisitPeriod =>
    Array.from({ length }, (_, index) => day(newest + index)).reduce(
      (sum, item) => ({ visitors: sum.visitors + item.visitors, pageviews: sum.pageviews + item.pageviews }),
      { visitors: 0, pageviews: 0 },
    );

  return {
    status: "ok",
    data: {
      today: period(0, 1),
      yesterday: period(1, 1),
      week: { current: period(1, 7), previous: period(8, 7) },
      month: { current: period(1, periodDays), previous: period(1 + periodDays, periodDays) },
      daily: Array.from({ length: periodDays }, (_, index) => day(periodDays - index)),
      sources: sourceRows.status === "fulfilled" ? group(sourceRows.value, "referrerHostname", "visitors", sourceLabel, 8) : null,
      pages: pageRows.status === "fulfilled" ? group(pageRows.value, "route", "pageviews", pageLabel, 8) : null,
      municipalities: municipalityRows.status === "fulfilled"
        ? municipalityRows.value.flatMap((row) => {
          const slug = /^\/kommune\/([a-z0-9-]+)$/.exec(text(row.requestPath))?.[1];
          return slug ? [{ slug, value: count(row.visitors) }] : [];
        }).sort((a, b) => b.value - a.value).slice(0, 10)
        : null,
    },
  };
}

/** Signed change in percent, or null when there is nothing to compare with. */
export function percentageChange(current: number, previous: number) {
  return previous > 0 ? Math.round(((current - previous) / previous) * 100) : null;
}
