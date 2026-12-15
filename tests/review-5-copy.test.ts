import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("the country map says the same true thing about the keyboard in both places", async () => {
  const [page, map] = await Promise.all([read("src/app/kort/page.tsx"), read("src/app/kort/country-map.tsx")]);
  assert.match(page, /Kortet kan flyttes med tastaturet, men adresserne kan kun åbnes fra/);
  assert.match(map, /Kortet kan flyttes med piletasterne og zoomes med plus eller minus, men adresserne kan kun åbnes fra søgningen eller kommuneoversigten\./);
  assert.doesNotMatch(page + map, /kan ikke bruges med tastatur/);
  // Markers stay out of the tab order, which is what the copy says.
  assert.match(map, /keyboard: false/);
});

test("the country map's retry button is named for what it does", async () => {
  const map = await read("src/app/kort/country-map.tsx");
  assert.doesNotMatch(map, /Genindlæs siden|genindlæse siden/);
  assert.match(map, /setMarkerRetryKey\(\(key\) => key \+ 1\);[\s\S]{0,400}Prøv igen/);
});

test("the saved search is always offered, and the fresh-tiles notice does not claim saved data", async () => {
  const [search, nearby] = await Promise.all([read("src/components/AddressSearch.tsx"), read("src/app/naer-dig/client.tsx")]);
  const failedBlock = search.slice(search.indexOf("{hasFailed ? ("), search.indexOf("{/* Always shown when a search is saved"));
  assert.doesNotMatch(failedBlock, /Se gemte resultater/);
  assert.match(search, /\{savedSearch \? \(\s*<a\s+href="\/naer-dig"/);
  assert.match(nearby, /Listen kan være ufuldstændig/);
  assert.match(nearby, /serverSearchFailed = error instanceof NearbyRequestError/);
});

test("new Danish copy uses full stops and commas only", async () => {
  const added = [
    "Åbner resultaterne …",
    "Listen kan være ufuldstændig",
    "Den bredere søgning kunne ikke gennemføres lige nu, så listen viser kun en del af området. Der kan være BBR-registreringer tættere på, som ikke er med. Prøv igen om lidt.",
    "Kortet kan flyttes med tastaturet, men adresserne kan kun åbnes fra søgningen eller kommuneoversigten.",
  ];
  for (const text of added) assert.doesNotMatch(text, /[—–;]/, text);
});
