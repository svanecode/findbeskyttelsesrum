# Grundigt review: findbeskyttelsesrum (main @ 78505a2, 2026-12-14)

Selve reviewet er kun læsning. Metode: projektets egne tjek er kørt lokalt, produktionen er målt (`/api/health`, Supabase-logs, `pg_stat_statements`, advisors, Vercels fejloversigt og deployments), GitHub Actions og de åbne PR'er er læst, migrationsloggen er sammenlignet med Supabase, og seks uafhængige gennemgange er kørt: sikkerhed, database og import, frontend og caching, test og drift og dokumentation, de ti åbne Dependabot-PR'er, og produktionsmålingen. Hvert fund er mærket med, om det er efterprøvet i koden eller i produktionen, eller om det er en hypotese. Fokus er ændringerne siden reviewet 10. november (`be0ad09..78505a2`, især #100) og driften i de 34 døgn siden.

## Konklusion

Rettelserne fra november virker på det, de sigtede efter. Nærhedskaldet, som var den største forbruger, er faldet fra 9.884 til 6 kald i døgnet, og API-kaldene er 79,5 % under oktober mod målet på 80 %. Men antallet af statement timeouts er uændret 22 i døgnet, fordi 410-listen har overtaget pladsen: rettelsen M4 fra 10. november gjorde den cirka fire gange langsommere, og hver kold serverinstans henter den selv.

Det største fund ligger uden for koden. GitHub kører den planlagte produktionskontrol hver 8. time i stedet for hver time, og fejlalarmen ser kun 2 timer tilbage. En fejlbølge 2. december med 61 klientfejl på en time gav ingen alarm. Dertil kommer en latent risiko i importen: kvalitetsportene måler ikke det offentlige datasæt, så en formatændring hos Datafordeler kan tømme sitet, uden at en port stopper publiceringen. Ingen sikkerhedsfund er høje.

## Hvad er verificeret

| Tjek | Resultat |
| --- | --- |
| `npm run lint`, `npm run typecheck` | rent |
| `npm test` | 245 af 245 bestået |
| Importer `pytest`, `ruff`, `mypy` | 49 bestået, rent |
| `npm audit --omit=dev` | 0 fund |
| `npm audit` (med dev) | 8 fund (7 moderate, 1 kritisk: `cross-spawn` 7.0.6, GHSA-ghv9-86vm-4v8m, kommandoinjektion på Windows), kun i udviklingsværktøjer. CI ser dem ikke, fordi den kører med `--omit=dev` |
| Playwright | ikke kørt lokalt. I CI er main grøn efter #100. Se M8 og M9 om en ustabil test og Firefox-nedbruddet |
| Live `/api/health` (14. december kl. 20:31 UTC) | 200, 10.085 offentlige registreringer, data 23,8 timer gamle (grænse 48), deployet SHA = main HEAD, heartbeat 298 minutter gammel (advarsel 480, hård grænse 1.440) |
| Migrationer i git mod produktion | 69 = 69, samme versionsnumre |
| Import, seneste 14 dage | 13 kørsler: 11 publiceret, 1 fejlet (7. december, Datafordeler HTTP 500 efter 4 forsøg), 1 i gang ved målingen |
| Produktionskontrol, 10. november til 14. december | 91 planlagte kørsler, 1 fejl (12. november) |
| Database | 222 MB af Free-planens 500 MB (44 %), mod 215 MB 10. november |
| Seneste deployment | `78505a2` fra 30. november, READY |

### Effekten af #84 og #100

Målt i Supabase `edge_logs` og `postgres_logs` fra 13. december kl. 20:34 til 14. december kl. 20:34 UTC. Reduktion = 1 minus kald pr. døgn divideret med 148.000 (oktober).

| Måling | Nu | 10. november | Mål |
| --- | --- | --- | --- |
| API-kald pr. døgn | 30.351 | ca. 40.400 | højst 29.600 |
| Reduktion mod oktober | 79,5 % | 73 % | 80 % |
| Statement timeouts | 22 | 22 | |
| HTTP 5xx fra API | 22 | 22 | |
| Heraf `retired_shelter_path_hashes_v1` | 22 | 0 | |
| Heraf `get_nearby_shelters_public_v2` | 0 | 21 | |
| Kald til `get_nearby_shelters_public_v2` | 6 | 9.884 | |
| Kald til `shelter_public_v2` | 15.108 | 16.261 | |

De største forbrugere nu: `shelter_public_v2` på slug fra detaljesiderne (14.869, 49 % af alle kald), `get_public_data_revision_v1` (3.565), de to alias-opslag (1.987 og 1.982), `public_plain_path_owner_ids_v1` (1.889) og `public_shelters_in_postcode_v1` (1.452). `pg_stat_statements` er ikke nulstillet siden 19. august og kan derfor ikke vise effekten af rettelserne.

## Høj

### H1. Produktionskontrollen kører hver 8. time, og fejlalarmen ser kun 2 timer tilbage
Efterprøvet mod GitHub Actions og i koden.

| Måling | Værdi | Kilde |
| --- | --- | --- |
| Planlagte kørsler af `production-smoke.yml` | 91 | GitHub Actions, 10. november kl. 01:28 til 14. december kl. 15:33 UTC |
| Median afstand mellem kørsler | 8,4 timer | beregnet af de 90 mellemrum |
| Mellemrum over 8 timer | 55 af 90 | samme |
| Længste mellemrum | 26,5 timer (2. december kl. 15:37 til 3. december kl. 18:04 UTC) | samme |
| Kørsler pr. periode | 41 (10. til 21. november), 28 (22. november til 3. december), 22 (4. til 14. december) | samme |

Cron er `7 * * * *`, altså hver time. GitHub drosler planlagte kørsler, og det bliver værre. Følgerne:

1. `scripts/monitor/product-metrics-health.mjs:3` tæller fejl over 2 timer med en grænse på 25. Med en kørsel hver 8,4 time er cirka 76 % af døgnet udækket (1 minus 2 divideret med 8,4). Den 2. december kl. 09:00 UTC var der 61 `client_error` og 61 `address_search_error` på en time. Ingen kørsel lå inden for to timer, så alarmen kom aldrig.
2. Mellemrummet på 26,5 timer ligger over den hårde grænse på 24 timer (`src/lib/operations/heartbeat-limits.ts:5`). Efter koden har `/api/health` svaret 503 i cirka 2,5 time den 3. december, uden at noget var galt med sitet. Det er udledt af kørselstider, ikke observeret.

Rettelse: lad fejlalarmen se 24 timer tilbage og vurdere hver time for sig, hæv den hårde grænse til 36 timer, og giv kontrollen flere udløsere end GitHubs cron. Ejeropgaven om UptimeRobot (åben siden 1. november) vejer tungere nu, for den er den eneste kontrol, der ikke afhænger af GitHub.

### H2. Dependabot-opdelingen fra november holdt ikke, og grønne produktions-PR'er bliver ikke flettet
Efterprøvet af to uafhængige gennemgange, årsagen er ukendt. #85 (Playwright alene) blev lukket 16. november som "Superseded by #98". Siden har `@playwright/test` og `@axe-core/playwright` ligget i udviklingsgruppen, så #98, #99 og #104 er røde af Firefox-nedbruddet (M9). Produktionsgruppen var grøn i #91 (11. til 30. november), #101 (30. november til 7. december) og #103 (åben siden 7. december), men ingen blev flettet. Syv moderate advarsler i `next` blev derfor rettet i hånden i #100, mens #91 havde stået grøn i 19 dage. 9 af 10 PR-pladser er brugt, heraf 7 på udskudte major-opdateringer.

De ti åbne PR'er er afprøvet lokalt på Node 24.22.3 mod main:

| PR | Ændring | CI | Lokalt | Anbefaling |
| --- | --- | --- | --- | --- |
| #103 | `next` 16.4.6 til 16.5.0, react 19.3.1, supabase-js 2.120.0 med flere | grøn, også browsertest | rent, 245 af 245 | flet nu |
| #102 | `ruff` 0.17.4 til 0.17.6 | grøn | pytest 49 af 49 | flet nu |
| #88 | `@vercel/speed-insights` 1.2.0 til 2.1.1 | grøn | rent, 245 af 245 | flet nu |
| #93 | `@vercel/analytics` 1.5.0 til 2.0.1 | grøn på gammel base | rent, 245 af 245 | flet efter rebase |
| #94 | `dotenv` 16.5.0 til 18.0.9 | grøn på gammel base | rent, 245 af 245 | flet efter rebase |
| #89 | `@types/node` 24 til 26 | grøn på gammel base | rent | luk, repoet kører Node 24 |
| #104 | Playwright 1.65.2 med flere | rød, Firefox-nedbrud | rent, browsertest ikke kørt | hold |
| #87 | `eslint` 9 til 10 | grøn | rent | hold, plugins understøtter ikke 10 |
| #95 | `typescript` 5.8.3 til 7.0.2 | rød | 33 af 245 test fejler | hold (DEPS-01) |
| #86 | `tailwindcss` 3 til 4 | rød, build fejler | build ikke kørt | hold (DEPS-01) |

Ingen af dem lukker et sikkerhedshul. Rettelse: udeluk de to testpakker fra de andre grupper, ignorér de udskudte majors, og flet #102, #103 og #88.

## Mellem

### M1. 410-listen er den eneste kilde til statement timeouts
Målt i produktionen. `retired_shelter_path_hashes_v1` blev kaldt 790 gange på 24 timer, i gennemsnit 1.446 ms og højst 6.493 ms. 22 kald (2,8 %) ramte anon-rollens grænse på 3 sekunder, og 172 tog mindst 2 sekunder. Et enkelt uforstyrret kald tager 578 ms for en liste på 120 hashes. Timeouts kommer i klynger på 2 til 3 i samme millisekund, altså når flere kolde instanser starter samtidig. En kold instans har kun 800 ms (`src/lib/retired-shelter-paths.ts`) og starter derfor ofte uden listen. Det er hypotesen, hyppigheden er ikke målt.

Årsag: rettelsen M4 fra 10. november lod funktionen læse alle læsbare stier og tjekke udelukkelse pr. række. #100 strakte kun genopfriskningen fra 10 minutter til en time.

Rettelse: del listen på tværs af instanser pr. dataversion, og gem 410-stierne i en lille tabel ved publicering, så anon-opslaget bliver billigt. Det fjerner alle 22 timeouts og de fleste af de 790 kald, og dermed bringes døgnets kald under målet på 29.600.

### M2. Importens kvalitetsporte måler ikke det offentlige datasæt
Bekræftet i koden, udløseren er hypotetisk. Portene (`20260821160328_versioned_import_publishing.sql:502-540`) tæller alle cirka 23.600 kandidater og tåler 20 % fald. Intet tjekker de cirka 10.085 rækker, der passerer `shelter_public_v2` (kapacitet mindst 40 og godkendt anvendelseskode).

- Scenarie A: Datafordeler leverer anvendelseskoden tom eller i nyt format. Alle porte passerer, og sitet tømmes. `production-smoke.mjs:229` opdager det først efter publiceringen, og med H1 kan der gå 8 timer.
- Scenarie B: BBR-pagineringen slutter ved 81 %. Kørslen publiceres, cirka 4.500 rækker bliver `missing_from_source`, og de offentlige blandt dem svarer 410 "findes ikke længere".

Rettelse: beregn det kommende offentlige antal inde i publiceringen, og afvis under 97 % af det nuværende eller over 2 % forsvundne, med en manuel tilsidesættelse.

### M3. Timen efter importen er #100's svage periode
Bekræftet i koden fra to sider. `countryMarkersInMemory` (`src/lib/supabase/queries/country-map.ts:135`) har plads til én dataversion. Kort og fliser spørger med den aktuelle version, detaljesiderne med en version, der caches i 3.600 sekunder. I op til en time efter hver import skifter pladsen frem og tilbage, og hver udskiftning læser hele listen igen: 11 sider, fire ad gangen, hver en fuld scanning med sortering. Målt: 23 fulde læsninger på 24 timer i tre klynger, sidelæsninger på 1.862 ms i gennemsnit og højst 5.943 ms. Læsningerne har ingen tidsgrænse, og alle forespørgsler på instansen deler det ventende kald.

Rettelse: behold de to nyeste versioner i hukommelsen, sæt en tidsgrænse på sidelæsningerne, og læs færre sider ad gangen.

### M4. Er databasen nede, fejler kort og søgning, selv om serveren har hele listen
Bekræftet ved kodelæsning. Hvert CDN-miss læser først den aktuelle version (`src/app/api/country-shelters/route.ts:130`, fliseruten `:56,65`), og et fejlet opslag giver 502 med `no-store`. CDN-kopierne lever højst 360 sekunder. Efter cirka seks minutter viser `/kort` fejlpanelet, og `/naer-dig` falder tilbage til et kald, der også er et databasekald. Rettelse: svar fra versionen i hukommelsen med kort levetid, når versionsopslaget fejler.

### M5. Uden net kan gemte resultater kun åbnes efter en fejlet adressesøgning
Bekræftet i koden. Linket ligger inde i fejlblokken (`src/components/AddressSearch.tsx:640-658`), og "Gemt for <adresse>" er ren tekst (`OfflineCopyControl.tsx:110`). En besøgende uden net skal skrive to tegn og vente op til 10 sekunder på, at opslaget fejler. Rettelse: vis linket, når der findes en gemt søgning.

### M6. Koordinater fra BBR grænsetjekkes ikke
Kodestien er efterprøvet (`tools/datafordeler-importer/shelter_importer/datafordeler.py:656-666`). At BBR indeholder sådanne punkter, er en hypotese. `POINT (0 0)` og ombyttede akser accepteres. Én sådan offentlig række kan trække et postnummers gennemsnit uden for tabellens grænse og vælte hele postnummeropdateringen hver dag, registreret som `derived.postal_areas = failed`, som ikke giver alarm. Samme funktion accepterer `1.2.3` som tal, så `float()` kaster en fejl, og én misdannet post stopper hele importen.

### M7. Importjobbet giver hemmelige nøgler til alle installationstrin
Bekræftet som konfiguration. `SUPABASE_SECRET_KEY` og `DATAFORDELER_API_KEY` står på jobniveau (`.github/workflows/datafordeler-import.yml:95-98`), så `uv sync` og `npm ci` med installationsscripts kan læse dem. En kompromitteret pakke fra en grupperet Dependabot-PR ville få fuld databaseadgang. `production-smoke.yml` afgrænser allerede nøglen pr. trin.

### M8. `e2e/search-flow.spec.ts:421` fejler i 13 af 27 browserkørsler
Hyppigheden er bekræftet (10. november til 7. december), årsagen er en hypotese. Testen kræver mindst to søgninger, men der starter kun én, når "0" tastes, før Enter-søgningen går af. Gentagelser skjuler det.

### M9. Firefox-nedbruddet består i Playwright 1.65.0 til 1.65.2
Bekræftet: 5 af 5 kørsler fejler i `e2e/accessibility.spec.ts:43` med "frame.evaluate: Page crashed" inde i axe. Årsagen er stadig ikke undersøgt. Playwright står derfor på 1.62.1.

### M10. #100's datasti har ingen test
Bekræftet ved søgning. `getAppV2PublicCountryMarkersForRevision` og `getAppV2PublicNearbyTile` kaldes aldrig i en test, og `tests/nearby-tile-route.test.ts:20-22` mocker en funktion, ruten ikke længere bruger.

### M11. Én fejlet import skubber dataalderen forbi grænsen på 48 timer
Hypotese, udledt af kørselstider. Planlagte importer starter i median 8,8 timer efter cron i november og 14,9 timer i december. Efter fejlene 15. november og 7. december kom næste publicering cirka 50 timer efter den forrige.

### M12. `main` har ingen branch-beskyttelse
Bekræftet: `protected: false`, ingen regelsæt. `README.md:86` siger, at pull requests skal bestå kvalitetsjobbet, men intet håndhæver det, og hver fletning går i produktion.

### M13. En enkelt 502 gav alarm i 5,4 timer
Bekræftet i loggen. Nærhedstjekket i `scripts/monitor/production-smoke.mjs:184-204` har intet genforsøg, modsat health, fliser og kort.

## Lav

Sikkerhed:
- 410-siden laver et link med koordinater og adresse i URL'en (`src/lib/retired-shelter-page.ts:16`), i strid med regel 8 i forbedringsplanen. Data er den fjernede registrerings, ikke den besøgendes.
- 26 velformede POST til `/api/errors` hver anden time holder produktionsalarmen tændt.
- `/api/health` er ucachet og uden grænse, netop når den svarer 503.
- Ukendte stier under `/beskyttelsesrum/` rammer databasen uden grænse.
- Tidsstyrede rettelser (`effective_from`, `effective_until`) skifter ikke dataversion. Ingen funktion sætter dem i dag.

Database:
- Et postnummer beholder en udelukket adresses position, når de resterende registreringer mangler koordinater (rest af M5 fra november).
- Efter en gendannelse svarer nyere registreringer 410 til næste import.
- `get_country_map_features_public_v1` bruges ikke længere, men anon kan stadig kalde den.
- Hver import omskriver alle cirka 23.600 rækker. 98 ubrugte indekser fylder 22 MB, og `import_shelter_candidates` holder 19 MB fra den fejlede kørsel 7. december.
- Sitemap koster cirka 32 fulde scanninger, og versionsnøglede cacheposter udløber efter 24 timer, også når versionen lever længere.
- `docs/data/schema.md` mangler seks nyere funktioner.

Frontend:
- Efter en fejlet listeindlæsning er "andre registreringer" tom i en time, fordi postnummerfaldet ikke prøves.
- "Viser gemte data" vises over friske data, når den brede søgning fejler i tyndt dækkede områder.
- Knappen på `/kort` hedder "Genindlæs siden", men prøver kun igen.
- `/kort` siger både, at kortet ikke kan bruges med tastatur, og at det kan flyttes med piletasterne.
- `router.push('/naer-dig')` kan hænge uden besked på et hængende net (hypotese).

Drift:
- Filteret mod browserudvidelser fra november fanger ikke "runtime.sendMessage" og `window.ethereum`. 136 klientfejl på 7 dage (7. til 14. december, 37 brugere).
- Keep-alive genaktiverer ikke `application-quality.yml`.
- `scripts/apply-migrations.sh:41` foreslår håndkørte SQL-filer, i modstrid med `README.md:113`.

## Dokumentation, der ikke passer

- `docs/improvement-plan.md`: #84 står som "in review", #90 og #100 mangler.
- `docs/operations/external-monitoring.md:32`: "ofte kun hver 3.-6. time", målt median er 8,4 timer.
- `docs/qa/free-observability.md`: "every hour" og cirka 720 syntetiske hændelser på 30 dage, faktisk cirka 79. Den ugentlige audit og dens label mangler. Blandt accepterede advarsler mangler `public_shelters_in_postcode_v1` og `privacy_contact_cases_reviewed_by_fkey`.
- `README.md:87`: audit er sit eget job og ikke en port.
- `docs/data/country-map.md:49-58`: målingen beskriver en funktion, appen ikke længere kalder.
- `docs/operations/external-dependencies.md`: senest gennemgået 1. november.

## Hvad der holder

- Ingen cachefejl i #100: versionen skiftes i samme transaktion som dataændringen, ruterne nøgler på den aktuelle version, og 409, 429 og fejl er `no-store`.
- Rettelserne fra 10. november holder i koden: H1 (offline-fliser), M4 (410 udelader levende stier, men se M1 her), M5, M6, M7, M8 og M9. Alarmjobbene har åbnet og lukket #96, #97 og #105 i rigtige kørsler.
- Admin: alle sider og handlinger kræver moderator og MFA. Service role bruges kun i `server-only`-moduler. RLS og grants er uændrede, og der er ingen migrationer siden november.
- Importen fejler lukket ved GraphQL-fejl og markører, der ikke flytter sig. Publicering er atomar og kan gentages.
- Workflows: alle actions er låst på SHA, ingen `pull_request_target`, mindste rettigheder.
- Ingen hemmeligheder i git. Klientfejl og analyse renses for koordinater og adresser.

## Ikke dækket

Kortkomponenterne (`ShelterMap`, `ResilientMapTileLayer`), kommunesiderne, samtykkebanneret og mobil-CSS blev ikke gennemgået. Vercels firewall, Supabases auth-indstillinger, egress og UptimeRobot kan ikke læses med de værktøjer, reviewet havde. Vercels fejloversigt rækker kun 7 dage ad gangen, så tallet 62 fra november kan ikke sammenlignes direkte.

## Opfølgning (2026-12-15)

Gennemført 14. og 15. december på branchen `claude/wonderful-bell-8s7g6s`, én commit pr. område. Efter rettelserne: `npm run lint` og `npm run typecheck` rene, `npm test` 273 af 273 (245 før), importerens `pytest` 70 bestået (49 før), `npm audit` uden fund også med udviklingsværktøjer (8 før). Browsertestene for de berørte specs er kørt lokalt i Chromium med 122 bestået og 10 sprunget over. Firefox og WebKit er ikke kørt. Nye migrationer: `20261214120000` til `20261214120400`. De er afprøvet på en lokal Postgres 16.16 med alle 74 migrationer og pgTAP (473 af 473, heraf 98 nye), ikke på Postgres 17 og ikke i produktionen. Intet er kørt i produktionen, og intet er deployet.

| Fund | Status |
| --- | --- |
| H1 Produktionskontrollen kører hver 8. time | Rettet i koden: fejlalarmen ser 24 timer tilbage og fejler, når en enkelt time overstiger grænsen på 25. Den hårde heartbeat-grænse er 36 timer. Kontrollen har to tidspunkter i timen (minut 7 og 37) og starter også efter planlagte og manuelle kørsler af importen og kvalitetsworkflowet. Om afstandene bliver kortere, kan kun ses af rigtige kørsler. En dårlig time holder nu alarmen åben i op til 24 timer. **Ejer:** UptimeRobot er stadig den eneste kontrol uden for GitHub. |
| H2 Dependabot-opdelingen holdt ikke | Rettet i konfigurationen: de to testpakker udelukkes fra de andre grupper, og major-opdateringer af `@types/node`, `typescript`, `tailwindcss` og `eslint` ignoreres med henvisning til DEPS-01. Kan kun bekræftes af Dependabots næste kørsel. **Ejer:** flet #102, #103 og #88. |
| M1 410-listen giver alle statement timeouts | Rettet i to lag. Appen: proxyen henter listen fra sitets egen rute `/api/app-v2/retired-paths`, som læser databasen én gang pr. dataversion og besvares af CDN'et imellem. Databasen: migration `20261214120100` gemmer 410-stierne i en lille tabel, som opdateres ved publicering, gendannelse og moderering, så læsningen tager under 1 ms mod cirka 230 ms lokalt. Applaget virker uden migrationen. Effekten på de 22 timeouts og de 790 kald er ikke målt. |
| M2 Kvalitetsportene måler ikke det offentlige datasæt | Rettet i migration `20261214120000`: publiceringen afvises, når det kommende offentlige antal er under 97 % af det nuværende, eller når mere end 2 % af de nuværende offentlige forsvinder. Porten er slået fra, når intet er offentligt. Tilsidesættelse: `approve_public_set_drop_v1(begrundelse, timer)`, kun service role, gælder én publicering og logges. Et reelt fald over grænserne stopper nu den daglige import, til ejeren godkender. Publiceringen tog 2,7 til 3,4 sekunder på 23.600 syntetiske rækker mod 2,1 til 2,5 før. |
| M3 Timen efter importen | Rettet: de to nyeste dataversioner holdes i hukommelsen, hver sidelæsning har en tidsgrænse på 8 sekunder, og der læses to sider ad gangen i stedet for fire. Valget af to er et skøn ud fra koden, ikke en måling. |
| M4 Kort og søgning fejler, når databasen er nede | Delvist rettet: kort og fliser svarer fra hukommelsen med `s-maxage=60`, når versionsopslaget fejler. Flisernes etiketter kommer stadig fra datacachen, så et cache-miss under et nedbrud giver fortsat 502. |
| M5 Gemte resultater uden net | Rettet: linket "Se gemte resultater for <adresse>" vises, når der findes en gemt søgning. Ikke afprøvet med service workeren aktiv. |
| M6 Koordinater grænsetjekkes ikke | Rettet i importeren: punkter uden for Danmark, ikke-endelige værdier og misdannet tekst giver en registrering uden position. Migration `20261214120200` bruger samme koordinatfilter i begge led af postnummeropdateringen. Et fejlet afledt trin fejler nu importkørslen efter publiceringen og giver dermed alarm. |
| M7 Nøgler til alle installationstrin | Rettet: de to nøgler gives kun til de trin, der bruger dem, og `npm ci` kører med `--ignore-scripts`. |
| M8 Ustabil test i `search-flow.spec.ts` | Rettet: testen venter på forslagene til den nye tekst og kontrollerer sluttilstanden. 4 af 4 lokale kørsler bestod. |
| M9 Firefox-nedbruddet | Ikke undersøgt. Playwright står fortsat på 1.62.1. |
| M10 #100's datasti uden test | Rettet: `tests/server-cache-resilience.test.ts` med 16 test. |
| M11 Én fejlet import skubber dataalderen forbi 48 timer | Delvist: importen er flyttet fra kl. 04:00 til 03:23 UTC. En anden daglig kørsel blev overvejet og fravalgt, fordi hver publicering skifter dataversion, så cacherne ville blive genopbygget to gange i døgnet, og gendannelseshistorikken ville falde fra cirka tre døgn til halvandet. Efter en fejlet kørsel startes importen i hånden. |
| M12 `main` uden branch-beskyttelse | **Ejer.** Kan kun slås til i GitHubs indstillinger. |
| M13 Én 502 gav alarm i 5,4 timer | Rettet: nærhedstjekket har genforsøg. |

Lave fund rettet: 410-sidens link bærer koordinater og adresse i URL-fragmentet, som ikke sendes til serveren (gamle links med forespørgsel virker stadig), `/api/health` kan caches i 10 sekunder ved 503, "andre registreringer" falder tilbage til postnummeret efter en fejlet listeindlæsning, den brede søgning har sin egen tekst, når den fejler ("Listen kan være ufuldstændig"), knappen på `/kort` hedder "Prøv igen", de to tastaturtekster på `/kort` siger det samme, en hængende navigation til `/naer-dig` viser "Åbner resultaterne …" og overgår efter 4 sekunder til et almindeligt sideskift, fejlfilteret afviser udvidelsers beskedfejl og `ethereum`-fejl uden for sitets egne filer, keep-alive dækker `application-quality.yml`, `scripts/apply-migrations.sh` henviser til README, en ugentlig audit ser også kritiske fund i udviklingsværktøjer, `get_country_map_features_public_v1` kan ikke længere kaldes af anon (migration `20261214120400`), en gendannelse sender ikke længere nyere registreringer på 410-listen (migration `20261214120300`, de svarer 404 til næste import), og `docs/data/schema.md` nævner de nyere funktioner. Dokumentationen er rettet på alle punkter under "Dokumentation, der ikke passer".

Lave fund ladt være: grænse for `/api/errors` pr. klient, grænse for ukendte stier under `/beskyttelsesrum/`, tidsstyrede rettelser uden versionsskift, importens omskrivning af alle rækker, de 98 ubrugte indekser og de 19 MB fra den fejlede kørsel 7. december (kræver en ejerbeslutning), sitemappets fulde scanninger og udløbet af versionsnøglede cacheposter efter 24 timer.

Kendte følger af rettelserne:
- Uden for Vercel kunne en forfalsket Host-header forgifte en instans' 410-liste, fordi proxyen henter listen fra forespørgslens egen oprindelse. På Vercel sætter platformen værten.
- Hver modereringsskrivning genberegner nu 410-listen i sin transaktion, cirka 0,6 sekund i produktionen ud fra den målte tid for funktionen.
- En tidsstyret rettelse, hvis datoer passerer uden en skrivning, når først 410-tabellen ved næste import.

**Ejeropgaver:**

1. Flet #102, #103 og #88. Luk #89. #93 og #94 kan flettes efter rebase og grøn CI.
2. Kør migrationerne `20261214120000` til `20261214120400` i produktionen i rækkefølge, efter at CI (pgTAP på Postgres 17 og browsertestene) er grøn, og uden for importvinduet. `120300` kræver `120100`. Appen behøver ikke være deployet før eller efter.
3. Stadig åben fra 1. november: bekræft, at UptimeRobot kontrollerer `https://findbeskyttelsesrum.dk/api/health`.
4. Stadig åben fra 10. november: tjek egress i Supabase-dashboardet.
5. Ny: slå branch-beskyttelse til på `main` med de tre kvalitetsjob som krav.
6. Ny: mål API-kald og statement timeouts igen et døgn efter deploy. Målet er højst 29.600 kald og 0 timeouts.
7. Ny: tilmeld Adressevælgers notifikationsservice før skiftet til personlige tokens.

## Opfølgning (2026-12-16)

PR #106 blev squash-flettet til `main` den 15. december 2026 som `dfb211f` og er i produktion (`/api/health` viser `gitSha` `dfb211f`, bygget 15. december 2026 kl. 21:41 UTC). CI på PR'en var grøn, også pgTAP på Postgres 17 og browsertestene.

Migrationerne `20261214120000` til `20261214120400` er kørt i produktionen den 16. december 2026 mellem kl. 07:11 og 07:27 UTC, i rækkefølge og uden en import i gang. Hver migration blev kørt i sin egen transaktion, som først sammenlignede teksten med repo-filens MD5 og derefter skrev rækken i `supabase_migrations.schema_migrations` med repoets versionsnummer. Ejeropgave 2 ovenfor er dermed løst.

| Kontrol | Før (kl. 07:11 UTC) | Efter (kl. 07:27 UTC) |
| --- | --- | --- |
| Rækker i migrationsloggen | 69, seneste `20261110120300` | 74, seneste `20261214120400`, samme 74 versioner som `supabase/migrations/` |
| MD5 af de fem gemte migrationstekster | | Lig repo-filerne uden afsluttende linjeskift |
| Offentlige registreringer (`shelter_public_v2`) | 10.085 | 10.085 |
| 410-listen (`retired_shelter_path_hashes_v1`) | 120 hashes | 120 hashes, samme MD5 af den sorterede liste, og lig den genberegnede liste |
| Postnumre med position | 1.089 | 1.089 |
| `anon` og `authenticated` kan kalde `get_country_map_features_public_v1` | Ja | Nej |
| `anon` kan læse tabellen `retired_shelter_path_hashes` eller kalde `approve_public_set_drop_v1` | | Nej |
| Triggere, der holder 410-tabellen ajour | 0 | 7 |
| `/api/health` | ok | ok, 10.085 poster |
| `/api/app-v2/retired-paths` | 200, 120 hashes | 200, 120 hashes |

Ikke afprøvet i produktionen: den nye kvalitetsport og 410-triggerne under en rigtig import. Første import efter migrationerne viser det. Afvises den med "Quality gates rejected publication" og en begrundelse om det offentlige antal, er det porten fra `20261214120000`, og `approve_public_set_drop_v1` er vejen forbi efter en vurdering.

Ejeropgaverne 1 og 3 til 7 står uændret, dog har Dependabot selv lukket #86, #87, #89 og #95 og erstattet #104 med #108.

### Første importer efter migrationerne (2026-12-16)

Der kørte ingen import 15. december: kørslen til kl. 04:00 UTC var ikke startet, da fletningen flyttede tidspunktet til 03:23 UTC. Importen blev derfor startet i hånden 16. december 2026. Første forsøg (kørsel 49763937695, kl. 09:27 UTC) stoppede i godkendelsestrinnet, fordi bekræftelsen `SKRIV_PRODUKTION` manglede, og skrev intet. Andet forsøg og dagens planlagte kørsel lykkedes begge.

| Kørsel | Tid (UTC) | Offentlige efter | Offentlige før | Minimum (97 %) | Forsvundne | Højst (2 %) | Resultat |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 49816101709, manuel | 14:10 til 16:17 | 10.084 | 10.085 | 9.783 | 1 | 201 | Publiceret kl. 16:15:57 |
| 49822108261, planlagt | 16:17 til 18:01 | 10.084 | 10.084 | | 0 | | Publiceret kl. 17:59:37 |

Kvalitetsporten fra `20261214120000` og 410-triggerne fra `20261214120100` er dermed set virke under rigtige importer. 410-tabellen gik fra 120 til 123 hashes og var efter begge publiceringer lig den genberegnede liste. Ruten `/api/app-v2/retired-paths` viste stadig 120 seks minutter efter den første publicering og 123 kl. 18:54 UTC. Forsinkelsen følger af, at appen højst genlæser dataversionen hver 3.600 sekunder, så nye 410-stier kan svare 404 i op til en time efter en publicering.

### Måling et døgn efter migrationerne (2026-12-17)

Vindue: 16. december 2026 kl. 07:30 UTC til 17. december 2026 kl. 07:30 UTC. Kilde: Supabase-logs (`edge_logs` og `postgres_logs`), kun læsning. Sammenlignet med målingen 14. december 2026.

| Mål | 14. december | 16. til 17. december | Mål | Opfyldt |
| --- | --- | --- | --- | --- |
| Statement timeouts pr. døgn | 22 | 1 (kl. 18:02:01 UTC, to minutter efter den anden publicering) | 0 | Nej, men 21 færre |
| Kald til `retired_shelter_path_hashes_v1` pr. døgn | 790 | 6 | | |
| API-kald pr. døgn | 30.351 | 50.710 | højst 29.600 | Nej |

Døgnet er ikke normalt: der blev publiceret to gange (kl. 16:15 og 17:59 UTC), og hver publicering skifter dataversion og tømmer de versionsnøglede cacher. Timerne kl. 17:00 til 21:59 UTC gav 25.296 af de 50.710 kald. De øvrige 19 timer gav 25.414 kald, 1.338 i timen, hvilket svarer til cirka 32.100 pr. døgn (25.414 / 19 × 24) og stadig er over målet.

Det største enkeltkald er opslaget af én registrering efter sti i `shelter_public_v2` (detaljesiden): 28.368 kald, 56 % af døgnet. Før deploy var det også størst: 8.142 kald på 13,5 timer den 15. december kl. 08:00 til 21:30 UTC, cirka 14.500 pr. døgn. `get_public_data_revision_v1` blev kaldt 5.233 gange, selv om versionen kun genlæses hver 3.600 sekunder pr. cachepost. Importen selv stod for 467 skrivekald til `import_shelter_candidates`.

Vurdering: 410-rettelsen virker (timeouts 22 til 1, kald 790 til 6). Målet for API-kald er ikke nået, og årsagen ligger ikke i 410-listen, men i detaljesidernes opslag, som læses igen efter hver publicering. Hvilken del der skyldes crawlere, og hvilken del de to publiceringer, kan først ses af et døgn med én import. Den ene timeout er ikke identificeret, fordi loggen ikke har sætningen.

### Kontrolmåling, et døgn med én import (2026-12-18)

Vindue: 17. december 2026 kl. 07:30 UTC til 18. december 2026 kl. 07:30 UTC. Kilde: Supabase-logs, kun læsning. Én publicering i vinduet, kl. 13:03 UTC (import kl. 10:11 til 13:03 UTC, 10.085 offentlige, 0 forsvundne, porten bestået).

| Mål | 14. december | 16. til 17. december (to publiceringer) | 17. til 18. december (én publicering) | Mål |
| --- | --- | --- | --- | --- |
| API-kald pr. døgn | 30.351 | 50.710 | 35.063 | højst 29.600 |
| Statement timeouts pr. døgn | 22 | 1 | 2 | 0 |
| Kald til `retired_shelter_path_hashes_v1` | 790 | 6 | 3 | |
| Detaljesidens opslag efter sti | ikke opgjort | 28.368 | 14.988 (43 %) | |
| `get_public_data_revision_v1` | ikke opgjort | 5.233 | 5.807 (17 %) | |

Målet for API-kald er ikke nået: 35.063 er 18 % over 29.600 (35.063 / 29.600) og 16 % over målingen 14. december. Faldet på de 787 kald til 410-funktionen er dermed opslugt af andet.

Detaljeopslagene ramte 9.851 forskellige stier ud af cirka 10.085 offentlige registreringer, altså næsten hver detaljeside mindst én gang i døgnet, i gennemsnit 1,5 gange (14.988 / 9.851). Det passer med, at noget gennemgår alle detaljesider dagligt, og at hver side læses i databasen igen, når dataversionen er skiftet. Hvem der gennemgår siderne, er ikke undersøgt (det kræver Vercels logs).

Versionsopslaget lå på 170 til 700 kald i timen frem til kl. 22:59 UTC og på 46 til 92 derefter. Med en genlæsning hver 3.600 sekunder pr. cachepost burde tallet være langt lavere, så noget læser versionen uden om cachen. Årsagen er ikke undersøgt.

De to timeouts faldt kl. 20:10:58 og 20:11:04 UTC, samtidig med to svar med status 500 fra `resolve_public_shelter_slug_alias_v1` (kl. 20:10:55 og 20:10:58). Det er en ny kilde, ikke 410-funktionen. Ét tilfælde på et døgn.

Forslag, ikke besluttet: (1) find ud af, hvad der kalder `get_public_data_revision_v1` uden om cachen, da det er op mod 5.000 kald i døgnet og formentlig en lille rettelse, (2) lad detaljesidernes cache være, indtil det er klart, om gennemgangen er en søgemaskine, fordi en længere cache betyder, at en ændret registrering vises senere, (3) hold øje med `resolve_public_shelter_slug_alias_v1` i næste review.

### Versionsopslaget fra kortfliserne (2026-12-18)

Kilden til de 5.807 daglige kald til `get_public_data_revision_v1` er fliseruten `/api/app-v2/nearby/tiles/[tile]`. Loggen viser kaldene i stød på 18 til 20 inden for halvandet sekund (for eksempel 17. december 2026 kl. 13:12:11 og 13:16:18 UTC): en resultatside henter omkring ti fliser på én gang, og hver flise læste den aktuelle version to gange, før og efter. De øvrige direkte læsere (`/api/health`, `/api/country-shelters`, `/api/app-v2/postal-areas` og `/kort`) ligger bag CDN eller korte cacher og forklarer ikke stødene.

Rettet på branchen `claude/wonderful-bell-8s7g6s`, ikke flettet og ikke deployet:

- Fliser, der hentes samtidig på samme serverinstans, deler ét versionsopslag, og svaret genbruges i 5 sekunder. Et fejlet opslag gemmes ikke.
- Kontrollen efter flisen springes kun over, når instansen har listen i hukommelsen, og den liste allerede har bestået kontrollen mod den aktuelle version én gang. En liste, der blev læst, mens versionen skiftede, bliver dermed aldrig brugt uden kontrol (fundet af den automatiske gennemgang af #110). Når kontrollen opdager et skifte, glemmes det delte opslag også.

Ti samtidige fliser koster dermed ét opslag i stedet for tyve, efter at instansens første flise har bekræftet listen. Fire nye test i `tests/nearby-tile-route.test.ts`. `npm run lint` og `npm run typecheck` rene, `npm test` 279 af 279. Effekten i produktionen er ikke målt. Forventningen, som er et skøn, er et fald på nogle tusinde kald i døgnet, hvilket bringer det samlede tal ned omkring målet på 29.600.

### Måling et døgn efter #110 (2026-12-19)

Vindue: 18. december 2026 kl. 18:30 UTC til 19. december 2026 kl. 18:30 UTC. Kilde: Supabase-logs og `app_v2.import_runs`, kun læsning. Én publicering i vinduet, 19. december kl. 10:38 UTC (import kl. 09:28 til 10:38 UTC, 10.085 offentlige, 0 forsvundne, porten bestået). #110 blev deployet 18. december kl. 18:08 UTC. To Dependabot-fletninger (#102 og #103) gav nye deploys 19. december omkring kl. 10:46 til 10:48 UTC, altså inde i vinduet og lige efter publiceringen.

| Mål | 17. til 18. december (før #110) | 18. til 19. december (efter #110) | Ændring | Mål |
| --- | --- | --- | --- | --- |
| API-kald pr. døgn | 35.063 | 35.391 | +328 (+0,9 %) | højst 29.600 |
| `get_public_data_revision_v1` | 5.807 | 2.571 | -3.236 (-56 %) | |
| Detaljesidens opslag efter sti | 14.988 | 18.281 | +3.293 (+22 %) | |
| API-kald uden detaljeopslag | 20.075 | 17.110 | -2.965 (-15 %) | |
| Statement timeouts pr. døgn | 2 | 1 | -1 | 0 |
| Status 500 fra `resolve_public_shelter_slug_alias_v1` | 2 | 0 | -2 | |
| Kald til `retired_shelter_path_hashes_v1` | 3 | 5 | +2 | |

Beregninger: ændring = efter minus før, procent = ændring / før. API-kald uden detaljeopslag = API-kald minus detaljeopslag (35.391 - 18.281 og 35.063 - 14.988).

#110 virker efter hensigten: versionsopslagene er faldet med 3.236 i døgnet, lidt mere end halvdelen. De ligger på 22 til 275 i timen mod 46 til 700 før. Målet på 29.600 er alligevel ikke nået, fordi detaljesidens opslag steg med 3.293 i samme døgn og åd hele gevinsten. 35.391 er 20 % over målet (35.391 / 29.600).

Detaljeopslagene udgør nu 52 % af alle API-kald (18.281 / 35.391) og ramte 11.344 forskellige adresser i API'et. Det tal er talt på hele forespørgslen og kan ikke sammenlignes direkte med de 9.851 stier fra forrige måling. Mønstret er det samme: noget gennemgår stort set alle detaljesider hvert døgn, jævnt fordelt med 280 til 1.350 opslag i timen. Hvem det er, er stadig ikke undersøgt (det kræver Vercels logs).

Den ene timeout faldt 19. december kl. 16:47:50 UTC, tre sekunder efter et svar med status 500 fra `resolve_retired_shelter_v1` (kl. 16:47:47 UTC). Det er igen en ny funktion, hverken 410-funktionen eller `resolve_public_shelter_slug_alias_v1`. Det var døgnets eneste svar med status 500. Hvilken forespørgsel der udløb, fremgår ikke af loggen.

Browsertestene på `main` for `3204adf` endte grønne 18. december kl. 18:21 UTC.

Forslag, ikke besluttet: (1) find ud af, hvem der gennemgår detaljesiderne, i Vercels logs, før cachen ændres, fordi det nu er over halvdelen af alle kald og den eneste post, der kan bringe tallet under 29.600, (2) se på `resolve_retired_shelter_v1` og `resolve_public_shelter_slug_alias_v1` samlet i næste review, da begge har givet én timeout på hver sit døgn.

### Hvem henter detaljesiderne (2026-12-20)

Undersøgt kun med læsning. Samme vindue som målingen ovenfor: 18. december 2026 kl. 18:30 UTC til 19. december 2026 kl. 18:30 UTC.

Brugeragenten kan ikke læses på den nuværende Vercel-plan. Forespørgslen mod Vercels målinger blev afvist med "Observability Plus is required to run this query", og Vercels kørselslog var tom for den seneste time, fordi siden ikke skriver loglinjer. Supabase-loggen viser kun sidens egne serverkald, ikke den besøgende. Hvem der crawler, er derfor stadig ikke navngivet.

Det, kilderne viser:

| Tal | Værdi | Kilde |
| --- | --- | --- |
| Sidevisninger af detaljesider fra besøgende, der har sagt ja til statistik | 223 (90 besøgende) | Vercel Web Analytics |
| Opslag efter sti i `shelter_public_v2` | 18.281 | Supabase-logs |
| Heraf med nutidens faste sti (`registrering-…`) | 15.770 | Supabase-logs |
| Heraf med gammel importsti (for eksempel `aarhus-skejbytoften-230-…`) | 2.511 over 2.443 forskellige stier | Supabase-logs |
| `resolve_shelter_path_alias_v1` | 2.496 | Supabase-logs |
| `resolve_public_shelter_slug_alias_v1` | 2.493 | Supabase-logs |

Fordelingen mellem mennesker og maskiner er ikke målt. De 223 sidevisninger tæller kun besøgende, der har sagt ja til statistik (`src/components/VercelWebMetrics.tsx`), så mennesker uden samtykke mangler, og en sidevisning svarer ikke til ét opslag, fordi opslaget gemmes pr. dataversion. Tallet kan derfor ikke bruges som en øvre grænse. Det, der peger på maskiner, er mønstret i Supabase-loggen: opslagene kommer jævnt hele døgnet, om natten omkring ét hvert sjette sekund, og de dækker over 11.000 forskellige adresser på ét døgn. Det ligner en høflig crawler og ikke et angreb, men det er en hypotese.

Det nye fund er de gamle importstier. Omkring 2.500 forespørgsler i døgnet rammer adresser fra det tidligere stiformat, i alfabetisk rækkefølge efter kommune. Hver af dem koster tre API-kald, før siden kan svare med en permanent viderestilling: et opslag efter stien, som ikke finder noget, og to aliasopslag. Det er 7.500 kald (2.511 + 2.496 + 2.493), eller 21 % af døgnets 35.391. Uden dem ville døgnet have ligget på 27.891 kald (35.391 - 7.500), altså under målet på 29.600. De to timeouts 17. december faldt i netop denne kæde (`resolve_public_shelter_slug_alias_v1`).

De gamle stier faldt fra 78 til 220 i timen før kl. 10 UTC den 19. december til 8 til 69 i timen derefter. Om det skyldes, at crawleren var færdig med sin runde, eller de to deploys kl. 10:46 til 10:48 UTC, kan ikke afgøres af ét døgn.

Hypotese: en søgemaskine genbesøger de gamle adresser, den har i sit indeks, og følger viderestillingerne. I så fald aftager trafikken af sig selv over nogle uger, fordi viderestillingen er permanent.

Forslag, ikke besluttet: (1) se i Google Search Console under Indstillinger, Crawlstatistik, om Googlebot står for omkring 10.000 til 18.000 forespørgsler i døgnet og mange svar med viderestilling. Det er gratis og afgør hypotesen. (2) Mål igen om en uge, før koden ændres. (3) Hvis de gamle stier ikke aftager, kan viderestillingen for en gammel sti gemmes længere end ét dataskifte, så den kun koster kald første gang.

### Måling efter en uge: de gamle stier er ikke aftaget (2026-12-27)

Målt kun med læsning. Vindue: 26. december 2026 kl. 18:30 UTC til 27. december 2026 kl. 18:30 UTC. Én publicering i vinduet (27. december kl. 12:17 UTC) og ingen deploys, produktion kører `2c5ed71` fra 22. december. Vinduet ligger i juledagene, så trafikken fra mennesker er næppe typisk.

| Tal | 18. til 19. december | 26. til 27. december | Ændring | Formel |
| --- | --- | --- | --- | --- |
| API-kald i alt | 35.391 | 46.393 | +31 % | (46.393 - 35.391) / 35.391 |
| `get_public_data_revision_v1` | 2.571 | 2.678 | +4 % | (2.678 - 2.571) / 2.571 |
| Opslag efter sti i `shelter_public_v2` | 18.281 | 22.015 | +20 % | (22.015 - 18.281) / 18.281 |
| Heraf faste stier (`registrering-…`) | 15.770 | 16.677 | +6 % | (16.677 - 15.770) / 15.770 |
| Heraf gamle importstier | 2.511 over 2.443 stier | 5.338 over 4.898 stier | +113 % | (5.338 - 2.511) / 2.511 |
| `resolve_shelter_path_alias_v1` | 2.496 | 5.326 | +113 % | (5.326 - 2.496) / 2.496 |
| `resolve_public_shelter_slug_alias_v1` | 2.493 | 5.323 | +114 % | (5.323 - 2.493) / 2.493 |
| `public_plain_path_owner_ids_v1` | 2.209 | 2.323 | +5 % | (2.323 - 2.209) / 2.209 |
| Statement timeouts | 1 | 1 | 0 | |
| Svar med status 500 og derover | 1 | 1 | 0 | |
| Sidevisninger af detaljesider med samtykke til statistik | 223 (90 besøgende) | 297 (143 besøgende) | +33 % | (297 - 223) / 223 |

Kilder: Supabase-logs (`edge_logs`, `postgres_logs`), `app_v2.import_runs`, `app_v2.dataset_publications`, Vercels deployliste og Vercel Web Analytics. Vercel runder sidevisningerne til hele timer, så det tal dækker kl. 18:00 til 19:00 UTC, 25 timer. Sidevisningerne tæller kun besøgende med samtykke, er ikke en øvre grænse for mennesker, og fordelingen mellem mennesker og maskiner er ikke målt.

Målet på højst 29.600 kald og 0 timeouts er ikke nået: 46.393 kald og 1 timeout.

Hypotesen om, at de gamle stier aftager af sig selv, holder ikke for dette døgn. De er mere end fordoblet, og 5.332 af de 5.338 opslag har det gamle importformat med 12 hex-tegn til sidst. De ramte 4.898 forskellige stier mod 2.443 sidst, så crawleren gennemgår en længere liste, den gentager ikke de samme adresser. Kæden for gamle stier koster nu 15.987 kald (5.338 + 5.326 + 5.323), eller 34 % af døgnet (15.987 / 46.393). Uden den ville døgnet ligge på 30.406 kald (46.393 - 15.987), stadig 806 over målet.

Timeouten kl. 16:43:03 UTC kom tre sekunder efter døgnets eneste svar med status 500, som var fra `resolve_public_shelter_slug_alias_v1` kl. 16:42:59 UTC. Det er samme kæde som de to timeouts 17. december. Timen kl. 15 UTC var døgnets travleste med 5.408 kald og 549 opslag af gamle stier.

Forbehold: ét døgn i juledagene. Stigningen i faste stier og sidevisninger kan være helligdagstrafik. Stigningen i gamle stier kan ikke forklares med det, fordi mennesker ikke kender de gamle adresser. Hvem crawleren er, er stadig ikke navngivet.

Forslag, ikke besluttet: gør kæden for gamle stier billigere i koden, så en sti i det gamle importformat koster ét kald i stedet for tre, og så viderestillingen gemmes på tværs af dataskift. Det fjerner op mod 10.600 kald i et døgn som dette (15.987 - 5.338) og tager trykket af den funktion, der giver timeouts. Crawlstatistik i Google Search Console er stadig den billigste måde at navngive crawleren på.
