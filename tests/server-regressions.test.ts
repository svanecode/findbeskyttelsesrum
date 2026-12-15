import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import test from "node:test";
import type { NextRequest, NextResponse } from "next/server";

import { readBoundedRequestText } from "../src/lib/http/read-bounded-request-text";
import { isShelterReportType } from "../src/lib/reporting/shelter-report";
import * as pagination from "../src/lib/moderation/pagination";
import { loadServerModule } from "./support/load-server-module";

(globalThis as unknown as { AsyncLocalStorage: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
const require = createRequire(import.meta.url);
const nextServer = require("next/server") as typeof import("next/server");

function healthRequest(search = "") {
  return new Request(`https://findbeskyttelsesrum.dk/api/health${search}`);
}

test("readiness observes an outage after a healthy response and recovers on the next successful read", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const nextCache = require("next/cache") as Record<string, unknown>;
  const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external.js") as {
    workAsyncStorage: AsyncLocalStorage<unknown>;
  };
  let cachedValue: unknown;
  const workStore = {
    forceDynamic: true,
    isStaticGeneration: false,
    pendingRevalidates: {} as Record<string, Promise<unknown>>,
    incrementalCache: {
      generateSimpleCacheKey: async (key: string) => key,
      generateCacheKey: async (key: string) => key,
      get: async () => cachedValue ? { isStale: true, value: cachedValue } : null,
      set: async (_key: string, value: unknown) => { cachedValue = value; },
    },
  };
  let unavailable = false;
  let reads = 0;
  const route = await loadServerModule<{ GET: (request: Request) => Promise<Response> }>(
    new URL("../src/app/api/health/route.ts", import.meta.url),
    {
      "next/cache": nextCache,
      "@/lib/supabase/app-v2-queries": {
        getAppV2PublicDataStats: async () => {
          reads += 1;
          if (unavailable) throw new Error("simulated database outage");
          return { publicRegistrations: 1000, latestPublicImportAt: new Date().toISOString() };
        },
        getAppV2CurrentDatasetPublication: async () => ({ publicationId: "publication", isConsistent: true }),
        getAppV2PublicDataRevision: async () => ({ publicationId: "publication", cacheKey: "publication:1" }),
      },
      "@/lib/operations/heartbeat-limits": await import("../src/lib/operations/heartbeat-limits"),
      "@/lib/rate-limit-secret": await import("../src/lib/rate-limit-secret"),
      "@/lib/operations/operational-health": {
        getOperationalHealth: async () => ({ heartbeatFound: true, status: "ok", isFresh: true }),
      },
    },
  );
  const oldEnvironment = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "preview";
  try {
    await workAsyncStorage.run(workStore, async () => {
      assert.equal((await route.GET(healthRequest())).status, 200);
      await Promise.all(Object.values(workStore.pendingRevalidates));
      workStore.pendingRevalidates = {};
      unavailable = true;
      const failed = await route.GET(healthRequest());
      await Promise.all(Object.values(workStore.pendingRevalidates));
      assert.equal(failed.status, 503, "a warmed cache must not conceal a failed dependency read");
      assert.deepEqual((await failed.json()).database, { reachable: false });
      assert.equal(failed.headers.get("Cache-Control"), "public, max-age=0, s-maxage=10, must-revalidate");
      unavailable = false;
      // A failed read is answered from memory for ten seconds, without new reads.
      assert.equal((await route.GET(healthRequest())).status, 503);
      assert.equal(reads, 2);
      const realNow = Date.now;
      t.mock.method(Date, "now", () => realNow() + 11_000);
      const recovered = await route.GET(healthRequest());
      assert.equal(recovered.status, 200);
      assert.match(recovered.headers.get("Cache-Control") ?? "", /s-maxage=30, must-revalidate/);
      assert.equal(reads, 3);
    });
  } finally {
    if (oldEnvironment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = oldEnvironment;
  }
});

test("a late heartbeat warns, while a missing or day-old heartbeat or missing limiter secret degrades readiness", async () => {
  const nextCache = require("next/cache") as Record<string, unknown>;
  let operationalHealth: Record<string, unknown> = {};
  let statsReads = 0;
  const route = await loadServerModule<{ GET: (request: Request) => Promise<Response> }>(
    new URL("../src/app/api/health/route.ts", import.meta.url),
    {
      "next/cache": nextCache,
      "@/lib/supabase/app-v2-queries": {
        getAppV2PublicDataStats: async () => {
          statsReads += 1;
          return { publicRegistrations: 1000, latestPublicImportAt: new Date().toISOString() };
        },
        getAppV2CurrentDatasetPublication: async () => ({ publicationId: "publication", isConsistent: true }),
        getAppV2PublicDataRevision: async () => ({ publicationId: "publication", cacheKey: "publication:1" }),
      },
      "@/lib/operations/heartbeat-limits": await import("../src/lib/operations/heartbeat-limits"),
      "@/lib/rate-limit-secret": await import("../src/lib/rate-limit-secret"),
      "@/lib/operations/operational-health": {
        getOperationalHealth: async () => operationalHealth,
      },
    },
  );
  const oldEnvironment = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "preview";
  try {
    operationalHealth = { heartbeatFound: true, status: "ok", isFresh: true, ageMinutes: 20 };
    const fresh = await route.GET(healthRequest());
    assert.equal(fresh.status, 200);
    assert.equal((await fresh.json()).warnings, undefined);

    operationalHealth = { heartbeatFound: true, status: "ok", isFresh: false, ageMinutes: 600 };
    const late = await route.GET(healthRequest());
    const lateBody = await late.json();
    assert.equal(late.status, 200, "GitHub cron delays must not report the site as down");
    assert.equal(lateBody.status, "ok");
    assert.deepEqual(lateBody.warnings, ["trusted_operational_heartbeat_is_late"]);

    operationalHealth = { heartbeatFound: true, status: "ok", isFresh: false, ageMinutes: 2_200 };
    const stale = await route.GET(healthRequest());
    assert.equal(stale.status, 503);
    assert.deepEqual((await stale.json()).degradationReasons, ["trusted_operational_heartbeat_is_stale"]);

    operationalHealth = { heartbeatFound: true, status: "ok", isFresh: false, ageMinutes: null };
    assert.equal((await route.GET(healthRequest())).status, 503, "an unknown heartbeat age must not be treated as late");

    operationalHealth = { heartbeatFound: false, status: null, isFresh: false, ageMinutes: null };
    assert.equal((await route.GET(healthRequest())).status, 503);

    operationalHealth = { heartbeatFound: true, status: "error", isFresh: true, ageMinutes: 5 };
    assert.equal((await route.GET(healthRequest())).status, 503);

    operationalHealth = { heartbeatFound: true, status: "ok", isFresh: true, ageMinutes: 20 };
    const readsBefore = statsReads;
    const busted = await route.GET(healthRequest("?cache=bust"));
    assert.equal(busted.status, 400, "a query string must not bypass the CDN cache");
    assert.equal(busted.headers.get("Cache-Control"), "private, no-store");
    assert.equal(statsReads, readsBefore, "a rejected query string costs no database reads");

    const oldSecret = process.env.RATE_LIMIT_HASH_SECRET;
    process.env.VERCEL_ENV = "production";
    try {
      delete process.env.RATE_LIMIT_HASH_SECRET;
      const withoutSecret = await (await route.GET(healthRequest())).json();
      assert.ok(withoutSecret.degradationReasons.includes("rate_limit_hash_secret_missing"));
      process.env.RATE_LIMIT_HASH_SECRET = "x".repeat(32);
      const withSecret = await (await route.GET(healthRequest())).json();
      assert.ok(!withSecret.degradationReasons?.includes("rate_limit_hash_secret_missing"));
    } finally {
      if (oldSecret === undefined) delete process.env.RATE_LIMIT_HASH_SECRET;
      else process.env.RATE_LIMIT_HASH_SECRET = oldSecret;
    }
  } finally {
    if (oldEnvironment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = oldEnvironment;
  }
});

test("report validation rejects JSON primitives before any database operation", async () => {
  let databaseCalls = 0;
  const route = await loadServerModule<{ POST: (request: NextRequest) => Promise<NextResponse> }>(
    new URL("../src/app/api/app-v2/shelter-reports/route.ts", import.meta.url),
    {
      "next/server": nextServer,
      "@/lib/http/read-bounded-request-text": { readBoundedRequestText },
      "@/lib/reporting/shelter-report": { isShelterReportType },
      "@/lib/rate-limit": { rateLimit: () => true },
      "@/lib/http/request-context": await import("../src/lib/http/request-context"),
      "@/lib/distributed-rate-limit": { consumeDistributedRateLimit: () => { databaseCalls += 1; throw new Error("unexpected limiter call"); } },
      "@/lib/supabase/app-v2": { createAppV2AdminClient: () => { databaseCalls += 1; throw new Error("unexpected database call"); } },
    },
  );
  for (const body of ["null", "[]", "true", "123", '"text"']) {
    const response = await route.POST(new nextServer.NextRequest("https://example.invalid/api/app-v2/shelter-reports", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    }));
    assert.equal(response.status, 400, body);
    assert.equal(typeof (await response.json()).error, "string");
  }
  assert.equal(databaseCalls, 0);
});

test("successful moderation and rollback invalidate cached public detail and list routes", async () => {
  for (const action of ["moderate", "rollback"] as const) {
    const invalidated: Array<[string, string | undefined]> = [];
    const revalidatePath = (path: string, type?: string) => { invalidated.push([path, type]); };
    const expiredTags: Array<[string, unknown]> = [];
    const revalidateTag = (tag: string, profile: unknown) => { expiredTags.push([tag, profile]); };
    const invalidation = await loadServerModule<{ revalidatePublicData: () => void }>(
      new URL("../src/lib/moderation/revalidate-public-data.ts", import.meta.url),
      {
        "next/cache": { revalidatePath, revalidateTag },
        "@/lib/supabase/queries/public-data-cache": { publicDataRevisionTag: "public-data-revision" },
      },
    );
    const dependencies = {
      "next/cache": { revalidatePath },
      "next/navigation": { redirect: (path: string) => { throw new Error(`redirect:${path}`); } },
      "@/lib/moderation/auth": {
        requireModerator: async () => ({ profile: { role: "owner", moderatorId: "94000000-0000-4000-8000-000000000001" }, supabase: { schema: () => ({ rpc: async () => ({ error: null }) }) } }),
      },
      "@/lib/supabase/app-v2": { createAppV2AdminClient: () => ({ schema: () => ({ rpc: async () => ({ error: null }) }) }) },
      "@/lib/moderation/revalidate-public-data": invalidation,
      "@/lib/moderation/pagination": pagination,
      "@/lib/moderation/reports": { reportStatuses: ["open", "reviewing", "resolved", "rejected"] },
    };
    const file = action === "moderate" ? "actions.ts" : "drift/actions.ts";
    const actions = await loadServerModule<Record<string, (form: FormData) => Promise<void>>>(
      new URL(`../src/app/admin/${file}`, import.meta.url), dependencies,
    );
    const form = new FormData();
    form.set("reportId", "94000000-0000-4000-8000-000000000003");
    form.set("publicationId", "94000000-0000-4000-8000-000000000003");
    form.set("action", "exclude");
    form.set("confirmation", "GENDAN");
    form.set("note", "Bygningen er nedrevet.");
    await assert.rejects(actions[action === "moderate" ? "moderateReportAction" : "rollbackPublicationAction"](form), /redirect:/);
    for (const path of ["/beskyttelsesrum/[slug]", "/kommune/[slug]", "/kommune/[slug]/side/[page]"]) {
      assert.ok(invalidated.some(([value, type]) => value === path && type === "page"), `${action}: ${path}`);
    }
    for (const path of ["/", "/kommune", "/kort", "/om-data", "/sitemap.xml"]) {
      assert.ok(invalidated.some(([value]) => value === path), `${action}: ${path}`);
    }
    // Pages regenerate from the per-revision data cache, so the cached revision
    // must expire at once or they would rebuild from the data before the change.
    assert.deepEqual(expiredTags, [["public-data-revision", { expire: 0 }]], action);
  }
});

test("health and the admin operations page share one heartbeat threshold", async () => {
  const { getOperationalHeartbeatLimits } = await import("../src/lib/operations/heartbeat-limits");
  const { readFile } = await import("node:fs/promises");
  assert.deepEqual(getOperationalHeartbeatLimits({}), { warningAgeMinutes: 480, hardLimitMinutes: 2_160 });
  assert.deepEqual(
    getOperationalHeartbeatLimits({ HEALTH_MAX_OPERATION_AGE_MINUTES: "2000", HEALTH_MAX_OPERATION_HARD_AGE_MINUTES: "60" }),
    { warningAgeMinutes: 2000, hardLimitMinutes: 2000 },
  );
  const operationalHealth = await readFile(new URL("../src/lib/operations/operational-health.ts", import.meta.url), "utf8");
  assert.match(operationalHealth, /maximumAgeMinutes = getOperationalHeartbeatLimits\(\)\.warningAgeMinutes/);
});

test("a maximum-length contact message in multi-byte characters is not rejected as too large", async () => {
  const contactApi = await loadServerModule<{
    maximumContactBodyBytes: number;
    readContactJsonBody: <T>(request: NextRequest, maximumBytes: number) => Promise<T | null>;
  }>(new URL("../src/lib/contact/privacy-contact-api.ts", import.meta.url), {
    "next/server": nextServer,
    "@/lib/http/read-bounded-request-text": { readBoundedRequestText },
  });
  const body = JSON.stringify({
    category: "other",
    subject: "€".repeat(120),
    message: "€".repeat(3_999) + "\u0001",
    website: "",
  });
  const request = new nextServer.NextRequest("https://findbeskyttelsesrum.dk/api/app-v2/privacy-contact/cases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const parsed = await contactApi.readContactJsonBody<{ message: string }>(request, contactApi.maximumContactBodyBytes);
  assert.equal(parsed?.message.length, 4_000);
});
