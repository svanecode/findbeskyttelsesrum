# Gratis uafhængig produktionsovervågning

Den interne produktionskontrol kører i GitHub Actions. En ekstern monitor skal derfor kontrollere den samme kæde uden at være afhængig af GitHub. Den valgte gratis opsætning er UptimeRobot Free, som understøtter HTTP-kontrol med fem minutters interval.

## Det monitoren skal kontrollere

Opret én HTTP-monitor med disse værdier:

- URL: `https://findbeskyttelsesrum.dk/api/health`
- Interval: 5 minutter
- Forventet HTTP-status: `200`
- Valgfrit keyword: `"status":"ok"`
- Alarm: projektets driftsmail

Endpointet returnerer `503`, når kode-, database-, datasæt- eller driftskontrollen er degraded. Det omfatter også et manglende, fejlet eller mere end 36 timer gammelt betroet produktionsheartbeat. Et heartbeat, der blot er forsinket, giver `200` med `"warnings": ["trusted_operational_heartbeat_is_late"]`, fordi GitHub ofte afvikler planlagte workflows flere timer for sent. En almindelig besøgende kan ikke oprette dette heartbeat.

Der sendes ingen adresse, koordinater, rapporttekst eller brugeridentifikation til monitoren. Monitoren læser kun et offentligt, aggregeret sundhedsresultat.

## Aktivering

1. Opret eller brug en eksisterende gratis UptimeRobot-konto.
2. Opret HTTP-monitoren ovenfor.
3. Bekræft alarmmailen.
4. Kontrollér, at monitoren er grøn efter en gennemført `Production smoke monitoring`-kørsel.
5. Udløs en kontrolleret fejl i et ikke-produktionsmiljø eller brug monitorens indbyggede testalarm til at verificere alarmkanalen.
6. Registrér dato, kontoansvarlig og alarmmodtager i den private driftslog. Skriv aldrig adgangskoder eller API-nøgler i repositoryet.

## Fejlretning

Ved en alarm læses `/api/health` først. Feltet `degradationReasons` angiver den konkrete årsag. Hvis årsagen begynder med `trusted_operational_heartbeat_`, kontrolleres GitHub-workflowet og repositoryets secrets. En ny succesfuld produktionskontrol opretter et frisk heartbeat og gør endpointet grønt igen. Årsagen `rate_limit_hash_secret_missing` betyder, at `RATE_LIMIT_HASH_SECRET` mangler eller er kortere end 32 tegn i Vercel; så afviser kontakt- og rapportformularerne alle indsendelser, indtil den er sat og deployet. Monitoren skal kalde endpointet uden queryparametre; en URL med queryparametre får `400`. `/api/health/live` er en billig liveness-kontrol uden databasekald og kan bruges til at skelne en utilgængelig deployment fra en deployment med degraderede data eller driftskontroller; den erstatter ikke den fulde `/api/health`-monitor.

GitHub afvikler planlagte kørsler efter bedste evne. Fra 10. november til 14. december 2026 var workflowet planlagt hver time, men kørte kun 91 gange. Medianafstanden mellem to kørsler var 8,4 timer, 55 af 90 afstande var over 8 timer, og den længste var 26,5 timer (2. til 3. december). Siden 14. december 2026 har workflowet derfor to planlagte tidspunkter i timen (minut 7 og 37), og det starter også, når en planlagt eller manuel kørsel af importen eller kvalitetsworkflowet er færdig. Om det giver kortere afstande, kan kun ses af de kommende kørsler.

Et heartbeat ældre end 8 timer (`HEALTH_MAX_OPERATION_AGE_MINUTES`, standard 480) giver en advarsel. Et heartbeat ældre end 36 timer (`HEALTH_MAX_OPERATION_HARD_AGE_MINUTES`, standard 2160) giver `503`. Grænsen var 24 timer indtil 14. december 2026 og blev overskredet af en forsinket kørsel, uden at noget var galt på siden. Et workflow, der helt holder op med at køre, opdages derfor inden for halvandet døgn, uden at monitoren alarmerer ved almindelige forsinkelser.

UptimeRobot er ikke en del af applikationens funktionalitet. Hvis leverandøren ændrer gratisvilkår, kan monitoren flyttes til en anden gratis tjeneste uden kodeændring, så længe den kontrollerer samme URL og HTTP-status.
