import { expect, test } from "@playwright/test";

import {
  installNearbySearchContext,
  isolateRateLimit,
  mockAddressSearch,
  mockNearby,
  quietThirdPartyRequests,
  selectedAddressLabel,
} from "./support";

/** Fixes from review 5 (14 December 2026). */

test.beforeEach(async ({ page }, testInfo) => {
  await isolateRateLimit(page, testInfo);
  await quietThirdPartyRequests(page);
});

test("en gemt søgning kan åbnes fra forsiden uden først at søge", async ({ page }) => {
  await mockNearby(page);
  await page.addInitScript(() => {
    window.localStorage.setItem("findbeskyttelsesrum.offline-copy.v1", JSON.stringify({
      version: 1,
      savedAt: "2026-12-01T10:00:00.000Z",
      search: { label: "Gemtvej 7, 8000 Aarhus C", latitude: 56.15, longitude: 10.2 },
    }));
  });
  let addressRequests = 0;
  await page.route("https://adressevaelger.dk/**", async (route) => {
    addressRequests += 1;
    await route.abort();
  });

  await page.goto("/");
  const saved = page.getByRole("link", { name: "Se gemte resultater for Gemtvej 7, 8000 Aarhus C" });
  await expect(saved).toBeVisible();
  await saved.click();

  await expect(page).toHaveURL((url) => url.pathname === "/naer-dig" && url.search === "" && url.hash === "");
  await expect(page.getByText("Ved Gemtvej 7, 8000 Aarhus C")).toBeVisible();
  expect(addressRequests).toBe(0);
});

test("hænger sidens egen navigation, vises en ventetekst, og browseren åbner resultaterne selv", async ({ page }) => {
  await mockAddressSearch(page);
  await mockNearby(page);
  // The router's own request for the page never answers; a full page load does.
  let hung = 0;
  await page.route(/\/naer-dig\?_rsc=/, () => { hung += 1; });

  await page.goto("/");
  const addressInput = page.getByRole("combobox", { name: "Eller søg på en adresse" });
  await addressInput.fill("Rådhuspladsen 1");
  await page.getByRole("option", { name: selectedAddressLabel }).click();

  await expect(page.getByRole("status").filter({ hasText: "Åbner resultaterne …" })).toBeVisible();
  await expect(page.getByText(`Ved ${selectedAddressLabel}`)).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL((url) => url.pathname === "/naer-dig" && url.search === "");
  expect(hung).toBeGreaterThan(0);
});

test("siden for en fjernet registrering sender position og adresse i fragmentet, som fjernes straks", async ({ page }) => {
  await mockNearby(page);
  const serverUrls: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).origin === "http://127.0.0.1:3101") serverUrls.push(request.url());
  });

  await page.goto("/naer-dig#lat=55.6761&lng=12.5683&q=Privat+Testadresse+1%2C+1550+K%C3%B8benhavn+V");

  await expect(page).toHaveURL((url) => url.pathname === "/naer-dig" && url.search === "" && url.hash === "");
  await expect(page.getByText("Ved Privat Testadresse 1, 1550 København V")).toBeVisible();
  expect(serverUrls.join("\n")).not.toMatch(/55\.6761|12\.5683|Testadresse/);
});

test("fejler den bredere søgning i et tyndt dækket område, kaldes friske data ikke gemte", async ({ page }) => {
  await installNearbySearchContext(page);
  // Fresh tiles with too few registrations to guarantee a complete list.
  await page.route("**/api/app-v2/nearby/tiles/**", async (route) => {
    const tile = new URL(route.request().url()).pathname.split("/").pop()!;
    const rows = tile === "222_31"
      ? [["flise-0", "Flisevej 1", "1550", "København V", 55.6765, 12.5683, 100, "320"]]
      : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ contract: "nearby-tile-v1", tile, revision: "publication:1", labels: { "320": "Kontor" }, rows }),
    });
  });
  await page.route("**/api/app-v2/nearby/grouped", (route) => route.fulfill({ status: 502, contentType: "application/json", body: "{}" }));

  await page.goto("/naer-dig");

  const list = page.locator("#nearby-list-panel");
  await expect(list.getByText("Flisevej 1", { exact: true })).toBeVisible();
  const notice = list.getByRole("status").filter({ hasText: "Listen kan være ufuldstændig" });
  await expect(notice).toContainText("Den bredere søgning kunne ikke gennemføres lige nu");
  await expect(list.getByText("Viser gemte data")).toHaveCount(0);
  await expect(list.getByText(/Netværket svarer ikke/)).toHaveCount(0);
});

// /kort renders its key figures from the database, so this runs in CI only. tests/review-5-copy.test.ts checks the wording without a browser.
test("landskortets hjælp siger det samme begge steder, og fejlknappen hedder Prøv igen", { tag: "@full-stack" }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Teksterne kontrolleres én gang.");
  await page.route("**/api/country-shelters**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));

  await page.goto("/kort");

  await expect(page.getByText(/Kortet kan flyttes med tastaturet, men adresserne kan kun åbnes fra/)).toBeVisible();
  await expect(page.getByText("Kortet kan ikke bruges med tastatur")).toHaveCount(0);
  const alert = page.getByRole("alert").filter({ hasText: "Kortdata kunne ikke indlæses lige nu." });
  await expect(alert.getByRole("button", { name: "Prøv igen" })).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByRole("button", { name: "Genindlæs siden" })).toHaveCount(0);
});
