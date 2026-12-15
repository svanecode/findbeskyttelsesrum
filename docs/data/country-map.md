# Landskortets dataflow

Landskortet er et gratis, orienterende kort over den samme publicerede BBR-læsemodel som resten af siden. Kortet bruger fortsat OpenStreetMaps offentlige standardtiles ansvarligt og har kommuneoversigten som fallback, hvis kortbaggrunden ikke kan hentes.

Den nationale afgrænsning går til 15,3° øst, så hele Bornholm indgår. Registreringer øst for 15° er gyldige danske data og må ikke filtreres fra som koordinatafvigelser.

## Kortobjekter efter zoom

`GET /api/country-shelters?format=features&revision=…&north=…&south=…&east=…&west=…&zoom=…` er den eneste aktive kortkontrakt.

- Zoom 5–9: Serveren samler alle registreringer i deterministiske geografiske celler. Celler med flere registreringer returneres som klynger med antal, samlet kapacitet og grænser.
- Zoom 10–18: Serveren returnerer de konkrete offentlige registreringer i det synlige område.
- En enkelt registrering i en lav-zoom-celle returneres som en almindelig markør.
- Alle svar er begrænset til højst 5.000 kortobjekter og oplyser både antallet i området og eventuel afkortning.

Klyngning erstatter den tidligere udtynding. En klynge repræsenterer derfor alle offentlige registreringer i cellen; ingen registreringer vælges tilfældigt fra.

## Hvor beregningen sker

Siden 30. november 2026 beregnes kortobjekterne i appen (`src/lib/maps/country-map-features.ts`), ikke i databasen. Listen over alle offentlige registreringer med koordinater læses én gang pr. datarevision fra `app_v2.country_marker_public_v2`, i sider a 1.000 rækker, som gemmes i Next.js' datacache under revisionen. Hver serverinstans holder desuden den samlede liste i hukommelsen for den aktuelle revision. Et kortkald koster derfor ingen databaseforespørgsel ud over revisionsopslaget og rate limit.

Baggrund: Den offentlige visning er `security_barrier`, så Postgres kan ikke bruge et indeks på kortudsnittet. Hvert kald til `get_country_map_features_public_v1` læste og filtrerede alle cirka 23.600 registreringer (cirka 250 ms, uanset udsnit), og under belastning ramte kaldene grænsen på 3 sekunder for anonyme forespørgsler. Den 30. november 2026 gav det 14 fejl på 2.922 kald.

- Første kortkald efter en ny revision henter hele listen (målt til cirka 5 sekunder for 10.086 registreringer). Derefter svarer serveren fra cache.
- Reglerne for celler, klynger, rækkefølge og afkortning er de samme som i databasefunktionen. En sammenligning af otte udsnit mod produktionsdata gav ens svar, bortset fra klyngecentre, der kan afvige på 9. decimal.
- Nærhedsfliserne (`/api/app-v2/nearby/tiles/…`) og detaljesidernes "i nærheden" skæres ud af samme liste. Før var hver flise sin egen læsning af visningen med samme omkostning som et kortkald.
- Databasefunktionen `get_country_map_features_public_v1` findes stadig, men appen kalder den ikke længere. Den kan fjernes i en senere migration.

## Browseradfærd

Browseren henter et bufferområde omkring det synlige kort (20 % margen), rundet udad til et fast gitter pr. zoomniveau. En gittercelle er cirka to kortfliser bred og et helt multiplum af serverens afrunding, så besøgende, der ser på samme område, sender identiske URL'er, som CDN'et kan genbruge i op til fem minutter. Små panoreringer inden for bufferen udløser ingen ny forespørgsel. Ved en reel område- eller zoomændring:

1. Forespørgslen forsinkes kort, så afsluttede kortbevægelser samles.
2. En forældet forespørgsel afbrydes.
3. De eksisterende kortobjekter bliver stående, mens det nye område hentes.
4. Serveren afrunder området igen og svarer ud fra listen for den aktuelle offentlige datarevision.
5. Hvis revisionen er ændret efter sidens indlæsning, svarer API'et med den nye revision, og browseren prøver automatisk igen.

## Sikkerhed og drift

- Appen læser kun `app_v2.country_marker_public_v2` med den offentlige nøgle.
- Basetabellen er fortsat utilgængelig for anonyme brugere.
- API'et validerer koordinater og zoom, og svaret er begrænset til 5.000 kortobjekter.
- Ukendte queryparametre, manglende viewport, manglende revision og det historiske fulde markørformat afvises.
- Et vellykket svar kan deles af CDN'et i fem minutter; fejl er `private, no-store`. Listen i servercachen er nøglet på den monotone datarevision. En ny import, korrektion, eksklusion eller rollback skifter revisionen.
- En lokal og delt databasebaseret rate limit beskytter endpointet uden en betalt cachetjeneste.
- Den syntetiske produktionskontrol kræver, at landsvisningen returnerer klynger med konsistente totaler.

## Historisk lokal måling af databasefunktionen

Målingen her gælder databasefunktionen `get_country_map_features_public_v1`, som appen ikke har kaldt siden 30. november 2026 (#100). I dag læser appen `app_v2.country_marker_public_v2` én gang pr. datarevision og beregner celler og klynger i `src/lib/maps/country-map-features.ts`, se "Hvor beregningen sker" ovenfor. Tallene siger derfor intet om de nuværende svartider.

En isoleret Postgres 15-kørsel med 10.000 offentlige testregistreringer gav ved zoom 7:

- 10.000 repræsenterede registreringer
- 272 kortobjekter
- cirka 70 KB JSONB mod cirka 3,0 MB for den fulde markørliste
- cirka 42 ms databasekørsel i den kolde, syntetiske test

Tallene var en regressionsbaseline for databasefunktionens kontrakt. De er bevaret som historik og skal ikke bruges som mål for den nuværende løsning.
