import { filterMunicipalityGroupsByTown, findMunicipalityTown, getMunicipalityTownPath, getMunicipalityTowns } from "../src/lib/municipalities/towns";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, test } from "node:test";

import { pickUnambiguousSuggestion, searchAddresses, type AddressSuggestion } from "../src/lib/address/adressevaelger";
import { alternateAaSpelling, matchPlace, normalizePlaceText, parseLocality, type PostalAreaTable } from "../src/lib/address/locality";
import { filterMunicipalityGroups, getMunicipalitySearchPath, parseMunicipalitySearchQuery } from "../src/lib/municipalities/search";
import { parseOfflineCopyRecord } from "../src/lib/offline-copy";
import {
  getCanonicalShelterSlug,
  getCanonicalShelterSlugs,
  getReadableGroupPrimaryPath,
  getReadableMemberPaths,
  getReadableShelterPathFromStable,
  getUnambiguousShelterSlugs,
  readableSlugPostcodes,
  readableSlugShortId,
  slugifyDanish,
} from "../src/lib/shelter-public-url";

const table: PostalAreaTable = {
  postnumre: [
    ["1550", "København V", ["0101"], 55.676, 12.567],
    ["1620", "København V", ["0101"], 55.672, 12.554],
    ["2100", "København Ø", ["0101"], 55.706, 12.571],
    ["8000", "Aarhus C", ["0751"], 56.154, 10.202],
    ["8200", "Aarhus N", ["0751"], 56.189, 10.188],
    ["8382", "Hinnerup", ["0710"], 56.256, 10.072],
  ],
  kommuner: [["0101", "København"], ["0751", "Aarhus"], ["0710", "Favrskov"]],
};

test("place text treats aa and å alike and ignores punctuation", () => {
  assert.equal(normalizePlaceText(" Banegaardspladsen 1,  Aarhus "), "banegårdspladsen 1 århus");
  assert.equal(alternateAaSpelling("Banegaardspladsen"), "Banegårdspladsen");
  assert.equal(alternateAaSpelling("Banegårdspladsen"), "Banegaardspladsen");
  assert.equal(alternateAaSpelling("Vesterbrogade"), null);
});

test("town names and postcodes map to municipality codes and areas", () => {
  assert.deepEqual(matchPlace("Aarhus", table)?.codes, ["0751"]);
  assert.deepEqual(matchPlace("København", table)?.codes, ["0101"]);
  assert.deepEqual(matchPlace("Hinnerup", table)?.codes, ["0710"]);
  assert.deepEqual(matchPlace("8000", table)?.areas.map((area) => area.postnr), ["8000"]);
  assert.equal(matchPlace("Vesterbrogade", table), null);
});

test("a town name covers its own postcode and the postcodes that start with it", async () => {
  const bundled = JSON.parse(
    await readFile(new URL("../src/lib/address/postal-areas.json", import.meta.url), "utf8"),
  ) as PostalAreaTable;
  const postcodes = (place: string) => matchPlace(place, bundled)?.areas.map((area) => area.postnr).sort();
  // 9000 is called "Aalborg" itself, the others "Aalborg SV", "Aalborg SØ" and "Aalborg Øst".
  assert.deepEqual(postcodes("Aalborg"), ["9000", "9200", "9210", "9220"]);
  assert.deepEqual(postcodes("Aarhus"), ["8000", "8200", "8210"]);
  assert.deepEqual(postcodes("Aalborg SV"), ["9200"]);
  assert.deepEqual(postcodes("Hjørring"), ["9800"]);
});

test("the street and the town are split with and without a comma", () => {
  assert.deepEqual(parseLocality("Banegårdspladsen 1, Aarhus", table), {
    street: "Banegårdspladsen 1",
    municipalityCodes: ["0751"],
    placeKey: "århus",
    areas: [],
    isMunicipalityName: true,
  });
  // A postcode name is not a municipality, so its codes may be incomplete.
  assert.equal(parseLocality("Nørre Allé 5, Aarhus N", table)?.isMunicipalityName, false);
  assert.equal(parseLocality("Banegaardspladsen 1 Aarhus", table)?.street, "Banegaardspladsen 1");
  assert.equal(parseLocality("Nørre Allé 5 Aarhus N", table)?.placeKey, "århus n");
  // A trailing postcode is left to Adressevælger, which already understands it.
  assert.equal(parseLocality("Rådhuspladsen 2, 8000", table), null);
  assert.equal(parseLocality("8000", table)?.street, "");
  assert.equal(parseLocality("Vesterbrogade 10", table), null);
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockAdressevaelger(handler: (url: URL) => Array<Record<string, unknown>>) {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    urls.push(url);
    return new Response(JSON.stringify({ status: "ok", fund: handler(url) }), { status: 200 });
  }) as typeof fetch;
  return urls;
}

const address = (titel: string, id = titel) => ({ type: "husnummer", id, titel });

test("a town after the street filters by municipality and ranks the town first (A3)", async () => {
  const urls = mockAdressevaelger((url) => url.searchParams.get("kommunekode") === "0751"
    ? [address("Banegårdspladsen 1, 8000 Aarhus C"), address("Banegårdspladsen 1A, 8000 Aarhus C")]
    : [address("Banegårdspladsen 1, 1570 København V"), address("Banegårdspladsen 1, 2750 Ballerup")]);

  const results = await searchAddresses("Banegaardspladsen 1 Aarhus", { limit: 5 });

  assert.equal(results[0]?.label, "Banegårdspladsen 1, 8000 Aarhus C");
  const filtered = urls.find((url) => url.searchParams.has("kommunekode"));
  assert.equal(filtered?.searchParams.get("tekst"), "Banegaardspladsen 1");
});

test("a street that does not exist in the named town gives no suggestions, not other towns", async () => {
  // "Vestergade 1, Læsø": Læsø has no Vestergade; the same street elsewhere must not be offered.
  mockAdressevaelger((url) => url.searchParams.has("kommunekode")
    ? []
    : [address("Vestergade 1, 1456 København K"), address("Vestergade 1, Karlstrup, 2690 Karlslunde")]);

  const results = await searchAddresses("Vestergade 1, Læsø", { limit: 5 });

  assert.deepEqual(results, []);
});

test("a place known only as a postcode name keeps the other results when the filter finds nothing", async () => {
  // A postcode's municipality codes can be incomplete, so an empty filtered answer is not proof.
  mockAdressevaelger((url) => url.searchParams.has("kommunekode")
    ? []
    : [address("Vestergade 1, 8000 Aarhus C")]);

  const results = await searchAddresses("Vestergade 1, Aarhus C", { limit: 5 });

  assert.deepEqual(results.map((result) => result.label), ["Vestergade 1, 8000 Aarhus C"]);
});

test("a bare postcode is offered as an area (A3)", async () => {
  mockAdressevaelger(() => []);
  const results = await searchAddresses("8000", { limit: 5 });
  assert.deepEqual(results[0], { kind: "area", id: "8000", label: "8000 Aarhus C", latitude: 56.1544, longitude: 10.2017 });
});

test("free text takes a suggestion only when it is unambiguous (A2)", () => {
  const one: AddressSuggestion[] = [{ kind: "address", id: "a", label: "Rådhuspladsen 2, 8000 Aarhus C" }];
  assert.equal(pickUnambiguousSuggestion("Rådhuspladsen 2, 8000", one)?.label, "Rådhuspladsen 2, 8000 Aarhus C");

  const many: AddressSuggestion[] = [
    { kind: "address", id: "a", label: "Rådhuspladsen 1, 1550 København V" },
    { kind: "address", id: "b", label: "Rådhuspladsen 1, 8000 Aarhus C" },
  ];
  assert.equal(pickUnambiguousSuggestion("Rådhuspladsen 1", many), null);
  assert.equal(pickUnambiguousSuggestion("raadhuspladsen 1, 8000 aarhus c", many)?.id, "b");

  const street: AddressSuggestion[] = [{ kind: "street", label: "Nørrebrogade", refineText: "Nørrebrogade ", caret: 13 }];
  assert.equal(pickUnambiguousSuggestion("Nørrebrogade", street), null);
});

test("municipality search covers every address and survives in the URL (A1)", () => {
  const groups = Array.from({ length: 500 }, (_, index) => ({
    addressLine1: index === 420 ? "Agerøvej 7" : `Vej ${index}`,
    postalCode: "8000",
    city: "Aarhus C",
    applicationCodeLabels: [],
  }));
  assert.deepEqual(filterMunicipalityGroups(groups, "agerøvej").map((group) => group.addressLine1), ["Agerøvej 7"]);
  assert.deepEqual(filterMunicipalityGroups(groups, "Agerøvej 7 8000").length, 1);
  assert.equal(parseMunicipalitySearchQuery(["  agerøvej  ", "x"]), "agerøvej");
  assert.equal(getMunicipalitySearchPath("aarhus", "agerøvej", 2), "/kommune/aarhus?q=ager%C3%B8vej&side=2");
});

test("town shortcuts count addresses and never mix similar town names", () => {
  const groups = [
    ...Array.from({ length: 3 }, () => ({ city: "København K" })),
    ...Array.from({ length: 5 }, () => ({ city: "København N" })),
    { city: "Aalborg" }, { city: "Aalborg Øst" }, { city: " " },
  ];
  assert.deepEqual(getMunicipalityTowns(groups), [
    { name: "København N", addressCount: 5 },
    { name: "København K", addressCount: 3 },
    { name: "Aalborg", addressCount: 1 },
    { name: "Aalborg Øst", addressCount: 1 },
  ]);
  assert.equal(filterMunicipalityGroupsByTown(groups, "København K").length, 3);
  assert.equal(filterMunicipalityGroupsByTown(groups, "Aalborg").length, 1);
  assert.equal(findMunicipalityTown(groups, "københavn k"), "København K");
  assert.equal(findMunicipalityTown(groups, "København"), null);
  assert.equal(findMunicipalityTown(groups, ""), null);
  assert.equal(getMunicipalityTownPath("guldborgsund", "Nykøbing F", 2), "/kommune/guldborgsund?by=Nyk%C3%B8bing+F&side=2");
});

test("readable detail paths use the address and a short id on collisions (B8)", () => {
  assert.equal(slugifyDanish("Åbyhøj Ærøvej 3"), "aabyhoej-aeroevej-3");
  const ryesgade18 = { id: "ed949021-d6b7-44c0-bb3b-79b3f958c9fd", addressLine1: "Ryesgade 18", postalCode: "8000", city: "Aarhus C", capacity: 286 };
  assert.equal(getCanonicalShelterSlug(ryesgade18), "ryesgade-18-8000-aarhus-c");

  const small = { ...ryesgade18, id: "281be9e0-f2aa-4c66-8a96-a3e2472c31b9", capacity: 40 };
  const slugs = getCanonicalShelterSlugs([small, ryesgade18]);
  assert.equal(slugs.get(ryesgade18.id), "ryesgade-18-8000-aarhus-c");
  assert.equal(slugs.get(small.id), "ryesgade-18-8000-aarhus-c-281be9");

  assert.deepEqual(readableSlugPostcodes("ryesgade-18-8000-aarhus-c"), ["8000"]);
  assert.equal(readableSlugShortId("ryesgade-18-8000-aarhus-c-281be9"), "281be9");
  assert.equal(readableSlugShortId("ryesgade-18-8000-aarhus-c"), null);

  const paths = getReadableMemberPaths(ryesgade18, [
    { slug: "registrering-ed949021d6b744c0bb3b79b3f958c9fd", capacity: 286 },
    { slug: "registrering-281be9e0f2aa4c668a96a3e2472c31b9", capacity: 40 },
  ]);
  assert.equal(paths.get("registrering-ed949021d6b744c0bb3b79b3f958c9fd"), "/beskyttelsesrum/ryesgade-18-8000-aarhus-c-ed9490");
  assert.equal(paths.get("registrering-281be9e0f2aa4c668a96a3e2472c31b9"), "/beskyttelsesrum/ryesgade-18-8000-aarhus-c-281be9");
  assert.equal(
    getReadableShelterPathFromStable({ slug: "registrering-ed949021d6b744c0bb3b79b3f958c9fd", addressLine1: "Ryesgade 18", postalCode: "8000", city: "Aarhus C" }),
    "/beskyttelsesrum/ryesgade-18-8000-aarhus-c-ed9490",
  );
});

test("the owner of the plain readable path keeps it when a neighbour grows", () => {
  const a = { id: "11111111-aaaa-4c66-8a96-a3e2472c31b9", addressLine1: "Stivej 1", postalCode: "9966", city: "Testby", capacity: 50, ownsPlainPath: true };
  const b = { id: "22222222-bbbb-4c66-8a96-a3e2472c31b9", addressLine1: "Stivej 1", postalCode: "9966", city: "Testby", capacity: 80, ownsPlainPath: false };
  const slugs = getCanonicalShelterSlugs([a, b]);
  assert.equal(slugs.get(a.id), "stivej-1-9966-testby");
  assert.equal(slugs.get(b.id), "stivej-1-9966-testby-222222");
  assert.equal(getCanonicalShelterSlug(b, [a, b]), "stivej-1-9966-testby-222222");
  // Without a current owner the registration with most places gets it.
  const none = getCanonicalShelterSlugs([{ ...a, ownsPlainPath: false }, b]);
  assert.equal(none.get(b.id), "stivej-1-9966-testby");
  assert.equal(none.get(a.id), "stivej-1-9966-testby-111111");
});

test("group links with several registrations are suffixed, so each one is reachable", () => {
  const address = { addressLine1: "Stivej 1", postalCode: "9966", city: "Testby" };
  const a = "registrering-11111111aaaa4c668a96a3e2472c31b9";
  const b = "registrering-22222222bbbb4c668a96a3e2472c31b9";
  // A may own the plain path although B has more places: neither link may use it.
  const paths = getReadableMemberPaths(address, [{ slug: a, capacity: 50 }, { slug: b, capacity: 80 }]);
  assert.equal(paths.get(a), "/beskyttelsesrum/stivej-1-9966-testby-111111");
  assert.equal(paths.get(b), "/beskyttelsesrum/stivej-1-9966-testby-222222");
  // A lone registration keeps the plain path.
  assert.equal(getReadableMemberPaths(address, [{ slug: a, capacity: 50 }]).get(a), "/beskyttelsesrum/stivej-1-9966-testby");
});

test("an address link lands on the registration it names, whoever owns the plain path", () => {
  const address = { addressLine1: "Stivej 1", postalCode: "9966", city: "Testby" };
  const a = "registrering-11111111aaaa4c668a96a3e2472c31b9";
  const b = "registrering-22222222bbbb4c668a96a3e2472c31b9";
  // A (60 places) owns the plain path; B grew to 300 and represents the address.
  // The plain path would serve A, so the link names B by its suffixed path.
  assert.equal(
    getReadableGroupPrimaryPath(address, [{ slug: a, capacity: 60 }, { slug: b, capacity: 300 }]),
    "/beskyttelsesrum/stivej-1-9966-testby-222222",
  );
  // A lone registration keeps the plain path, so its link needs no redirect.
  assert.equal(getReadableGroupPrimaryPath(address, [{ slug: b, capacity: 300 }]), "/beskyttelsesrum/stivej-1-9966-testby");
  assert.equal(getReadableGroupPrimaryPath(address, []), null);
});

test("links built without knowing the owner use the plain path only for a lone registration", () => {
  const a = { id: "11111111-aaaa-4c66-8a96-a3e2472c31b9", addressLine1: "Stivej 1", postalCode: "9966", city: "Testby", capacity: 60 };
  const b = { ...a, id: "22222222-bbbb-4c66-8a96-a3e2472c31b9", capacity: 300 };
  const alone = { ...a, id: "33333333-cccc-4c66-8a96-a3e2472c31b9", addressLine1: "Stivej 2" };
  const slugs = getUnambiguousShelterSlugs([a, b, alone]);
  assert.equal(slugs.get(a.id), "stivej-1-9966-testby-111111");
  assert.equal(slugs.get(b.id), "stivej-1-9966-testby-222222");
  assert.equal(slugs.get(alone.id), "stivej-2-9966-testby");
});

test("the offline copy record is validated before use (A4)", () => {
  assert.equal(parseOfflineCopyRecord(null), null);
  assert.equal(parseOfflineCopyRecord("{\"version\":1,\"savedAt\":\"nope\"}"), null);
  assert.deepEqual(
    parseOfflineCopyRecord(JSON.stringify({ version: 1, savedAt: "2026-10-01T10:00:00.000Z", search: { label: "Ryesgade 18", latitude: 56.15, longitude: 10.2 } })),
    { version: 1, savedAt: "2026-10-01T10:00:00.000Z", search: { label: "Ryesgade 18", latitude: 56.15, longitude: 10.2 } },
  );
  assert.deepEqual(
    parseOfflineCopyRecord(JSON.stringify({ version: 1, savedAt: "2026-10-01T10:00:00.000Z", search: { label: 3 } })),
    { version: 1, savedAt: "2026-10-01T10:00:00.000Z" },
  );
});

test("a removed registration's page answers with its last address and a nearby search", async () => {
  const { retiredShelterHtml } = await import("../src/lib/retired-shelter-page");
  const html = retiredShelterHtml({ addressLine1: "Nyvej <3>", postalCode: "8000", city: "Aarhus C", latitude: 56.15, longitude: 10.2 });
  assert.match(html, /Registreringen findes ikke længere i BBR/);
  assert.match(html, /Nyvej &#60;3&#62;, 8000 Aarhus C/);
  // Position and address are in the fragment, which is never sent to the server.
  assert.match(html, /href="\/naer-dig#lat=56\.15&#38;lng=10\.2&#38;q=Nyvej\+%3C3%3E%2C\+8000\+Aarhus\+C"/);
  assert.doesNotMatch(html, /naer-dig\?/);
  assert.match(retiredShelterHtml(null), /href="\/"/);
});

test("the proxy recognises removed paths from a cached hash list and fails open", async () => {
  const { isRetiredShelterPath, sha256Hex } = await import("../src/lib/retired-shelter-paths");
  // The list is only fetched from a trusted origin, in production the site's own domain.
  process.env.VERCEL_ENV = "production";
  const env = "https://findbeskyttelsesrum.dk";
  const removed = await sha256Hex("nyvej-3-8000-aarhus-c");
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return Response.json({ contract: "retired-shelter-paths-v1", hashes: [removed] });
  }) as typeof fetch;

  assert.equal(await isRetiredShelterPath("nyvej-3-8000-aarhus-c", env), true);
  assert.equal(await isRetiredShelterPath("ryesgade-18-8000-aarhus-c", env), false);
  assert.equal(calls, 1, "the list is fetched once and then served from memory");
});

test("the live postcode table is validated before use", async () => {
  const { isPostalAreaTable } = await import("../src/lib/address/locality");
  assert.equal(isPostalAreaTable({ postnumre: [["6857", "Blåvand", [], 55.56, 8.08]], kommuner: [] }), true);
  assert.equal(isPostalAreaTable({ postnumre: [["6857", "Blåvand"]], kommuner: [] }), false);
  assert.equal(isPostalAreaTable({ error: { code: "postal_areas_unavailable" } }), false);
});

test("a hanging address lookup fails with a visible error instead of spinning forever", async () => {
  const { resolveAddress, adressevaelgerTimeoutMs } = await import("../src/lib/address/adressevaelger");
  assert.equal(adressevaelgerTimeoutMs, 10_000);
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as typeof fetch;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void) => realSetTimeout(callback, 0)) as typeof setTimeout;
  try {
    await assert.rejects(
      resolveAddress({ kind: "address", id: "x", label: "Testvej 1" }),
      (error: unknown) => error instanceof Error && !(error instanceof DOMException) && /did not answer/.test(error.message),
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("the time limit also covers a response body that stalls", async () => {
  const { resolveAddress } = await import("../src/lib/address/adressevaelger");
  // Headers arrive at once; the body never finishes until the request is aborted.
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => Promise.resolve(new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
  }), { status: 200 }))) as typeof fetch;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void) => realSetTimeout(callback, 0)) as typeof setTimeout;
  try {
    await assert.rejects(
      resolveAddress({ kind: "address", id: "x", label: "Testvej 1" }),
      (error: unknown) => error instanceof Error && /did not answer/.test(error.message),
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("street, house number and town that match one address exactly search at once (2.3)", async () => {
  const { pickExactAddressMatch } = await import("../src/lib/address/adressevaelger");
  const table: PostalAreaTable = {
    postnumre: [
      ["8000", "Aarhus C", ["0751"], 56.15, 10.2],
      ["8200", "Aarhus N", ["0751"], 56.18, 10.19],
      ["1570", "København V", ["0101"], 55.67, 12.56],
    ],
    kommuner: [["0751", "Aarhus"], ["0101", "København"]],
  };
  const suggestions: AddressSuggestion[] = [
    { kind: "address", id: "a", label: "Banegårdspladsen 1, 8000 Aarhus C" },
    { kind: "address", id: "b", label: "Banegårdspladsen 1A, 8000 Aarhus C" },
    { kind: "address", id: "c", label: "Banegårdspladsen 1, 1570 København V" },
  ];
  for (const typed of [
    "Banegårdspladsen 1, Aarhus",
    "banegaardspladsen 1 aarhus",
    "Banegårdspladsen 1, 8000",
    "Banegårdspladsen 1 8000 Aarhus C",
    "Banegårdspladsen 1, Aarhus C",
  ]) {
    assert.equal(pickExactAddressMatch(typed, suggestions, table)?.id, "a", typed);
  }
  assert.equal(pickExactAddressMatch("Banegårdspladsen 1A, Aarhus", suggestions, table)?.id, "b");
  // No town, no house number, or two exact matches: the list opens instead.
  assert.equal(pickExactAddressMatch("Banegårdspladsen 1", suggestions, table), null);
  assert.equal(pickExactAddressMatch("Banegårdspladsen, Aarhus", suggestions, table), null);
  assert.equal(pickExactAddressMatch("Banegårdspladsen 1, Aarhus", [...suggestions, { kind: "address", id: "d", label: "Banegårdspladsen 1, 8200 Aarhus N" }], table), null);
  assert.equal(pickExactAddressMatch("Banegårdspladsen 1, Aarhus", suggestions, null), null);
});
