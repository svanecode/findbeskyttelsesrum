import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { columnAxisMax } from "../src/components/admin/charts";
import { loadServerModule } from "./support/load-server-module";

type WebAnalyticsModule = typeof import("../src/lib/analytics/web-analytics");

const load = () => loadServerModule<WebAnalyticsModule>(new URL("../src/lib/analytics/web-analytics.ts", import.meta.url), {});
const now = Date.parse("2026-12-28T15:00:00Z");

function configure(t: TestContext, respond: (url: URL) => unknown) {
  const names = ["WEB_ANALYTICS_TOKEN", "WEB_ANALYTICS_TEAM_ID", "VERCEL_PROJECT_ID"] as const;
  const before = names.map((name) => process.env[name]);
  process.env.WEB_ANALYTICS_TOKEN = "test-token";
  process.env.WEB_ANALYTICS_TEAM_ID = "team_test";
  process.env.VERCEL_PROJECT_ID = "prj_test";
  t.after(() => names.forEach((name, index) => {
    if (before[index] === undefined) delete process.env[name];
    else process.env[name] = before[index];
  }));
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    urls.push(input);
    const data = respond(input);
    return data === null ? new Response(null, { status: 403 }) : Response.json({ data });
  });
  return urls;
}

test("without a token nothing is requested", async (t) => {
  const urls = configure(t, () => []);
  delete process.env.WEB_ANALYTICS_TOKEN;
  const { getWebAnalytics } = await load();
  assert.deepEqual(await getWebAnalytics(now), { status: "not_configured" });
  assert.equal(urls.length, 0);
});

test("periods are whole days up to yesterday and today is kept apart", async (t) => {
  const urls = configure(t, (url) => url.searchParams.get("by") !== "day" ? [] : [
    { timestamp: "2026-12-28T00:00:00.000Z", visitors: 1000, pageviews: 1000 },
    { timestamp: "2026-12-27T00:00:00.000Z", visitors: 5, pageviews: 20 },
    { timestamp: "2026-12-21T00:00:00.000Z", visitors: 3, pageviews: 9 },
    { timestamp: "2026-12-20T00:00:00.000Z", visitors: 4, pageviews: 8 },
    { timestamp: "2026-11-28T00:00:00.000Z", visitors: 10, pageviews: 10 },
    { timestamp: "2026-11-27T00:00:00.000Z", visitors: 7, pageviews: 7 },
    { timestamp: "2026-10-29T00:00:00.000Z", visitors: 2, pageviews: 2 },
  ]);
  const { getWebAnalytics } = await load();
  const result = await getWebAnalytics(now);
  assert.ok(result.status === "ok");
  const { data } = result;
  assert.equal(data.today.visitors, 1000);
  assert.equal(data.yesterday.visitors, 5);
  assert.deepEqual(data.week, { current: { visitors: 8, pageviews: 29 }, previous: { visitors: 4, pageviews: 8 } });
  assert.equal(data.month.current.visitors, 22);
  assert.equal(data.month.previous.visitors, 9);
  assert.equal(data.daily.length, 30);
  assert.equal(data.daily[0]!.day, "2026-11-28");
  assert.equal(data.daily[29]!.day, "2026-12-27");

  const daily = urls.find((url) => url.searchParams.get("by") === "day")!;
  assert.equal(daily.searchParams.get("since"), "2026-10-29T00:00:00.000Z");
  assert.equal(daily.searchParams.get("until"), "2026-12-28T23:59:59.999Z");
  const routes = urls.find((url) => url.searchParams.get("by") === "route")!;
  assert.equal(routes.searchParams.get("until"), "2026-12-27T23:59:59.999Z", "breakdowns leave out today");
});

test("sources and pages are grouped, and admin pages are left out", async (t) => {
  configure(t, (url) => ({
    day: [],
    referrerHostname: [
      { referrerHostname: "facebook.com", visitors: 10 },
      { referrerHostname: "lm.facebook.com", visitors: 5 },
      { referrerHostname: "", visitors: 12 },
      { referrerHostname: "notfacebook.com", visitors: 1 },
      { referrerHostname: "gemini.google.com", visitors: 2 },
      { referrerHostname: "google.dk", visitors: 40 },
    ],
    route: [
      { route: "/kommune/[slug]", pageviews: 6 },
      { route: "/kommune/[slug]/side/[page]", pageviews: 3 },
      { route: "/admin/statistik", pageviews: 50 },
      { route: "/%20admin", pageviews: 1 },
      { route: "/", pageviews: 20 },
    ],
    requestPath: [{ requestPath: "Others", visitors: 99 }, { requestPath: "/kommune/aarhus", visitors: 4 }],
  })[url.searchParams.get("by")!]);
  const { getWebAnalytics } = await load();
  const result = await getWebAnalytics(now);
  assert.ok(result.status === "ok");
  assert.deepEqual(result.data.sources, [
    { label: "Google", value: 40 },
    { label: "Facebook", value: 15 },
    { label: "Direkte eller ukendt", value: 12 },
    { label: "AI-assistenter", value: 2 },
    { label: "notfacebook.com", value: 1 },
  ]);
  assert.deepEqual(result.data.pages, [{ label: "Forside", value: 20 }, { label: "Kommunesider", value: 9 }]);
  assert.deepEqual(result.data.municipalities, [{ slug: "aarhus", value: 4 }]);
});

test("a failed breakdown is reported as missing and a failed daily series as an error", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let failing = "route";
  configure(t, (url) => url.searchParams.get("by") === failing ? null : []);
  const { getWebAnalytics } = await load();
  const partial = await getWebAnalytics(now);
  assert.ok(partial.status === "ok");
  assert.equal(partial.data.pages, null);
  assert.deepEqual(partial.data.sources, []);
  failing = "day";
  assert.deepEqual(await getWebAnalytics(now), { status: "error" });
});

test("change is relative to the previous period and undefined without one", async () => {
  const { percentageChange } = await load();
  assert.equal(percentageChange(150, 100), 50);
  assert.equal(percentageChange(50, 100), -50);
  assert.equal(percentageChange(5, 0), null);
});

test("one extreme day does not set the axis, ordinary variation does", () => {
  const ordinary = Array.from({ length: 28 }, (_, index) => 160 + index * 10);
  assert.equal(columnAxisMax([...ordinary, 1243, 3851]), 500);
  assert.equal(columnAxisMax(ordinary), 500);
  assert.equal(columnAxisMax([1, 1, 50]), 50, "short series keep the full axis");
  assert.equal(columnAxisMax([]), 2);
});
