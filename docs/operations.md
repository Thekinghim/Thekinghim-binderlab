# Drift och överlämning

Hur Binderlab drivs i produktion: daglig drift, övervakning och larm, säkerhetskopior,
återställning, nya organisationer, byte av nycklar och incidenter. Miljöerna, variablerna och
den första uppsättningen står i `docs/miljoer.md`. Den här filen beskriver det som händer
efteråt.

| Del               | Var                                                        | Vem tittar                       |
| ----------------- | ---------------------------------------------------------- | -------------------------------- |
| Webb              | Vercel (Production från `main`, Preview per gren)          | Ansvarig för driften             |
| Databas och filer | Supabase (Postgres 16, Auth, Storage), EU-region           | Ansvarig för driften             |
| Fel               | Sentry (när `SENTRY_DSN` finns) och larm på Drift/Att göra | Ägaren i appen, driften i Sentry |
| Schemalagda jobb  | Vercel Cron (`vercel.json`), skyddade med `CRON_SECRET`    | Larm i appen om de misslyckas    |
| E-post            | Resend (`MAIL_PROVIDER=resend`)                            | Utskicksloggen under Rapporter   |

## Daglig drift

Inget behöver göras för hand. Det som körs av sig självt:

| Jobb                  | Schema (UTC)    | Vad                                                                                                                                                                                                                                                                                                                 | Om det misslyckas                                                                                                 |
| --------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/api/cron/larm`      | `7 5 * * *`     | Maskinhälsa, lager, importer, avvikande dag; utskick. Sedan avräkningarna, dagens kontroll om den inte redan har kört, och vakten (se "Vakten" nedan). Vercel Cron                                                                                                                                                  |
| `/api/cron/rapporter` | `17 5 1 * *`    | Utkast för förra månadens rapporter (ingenting skickas)                                                                                                                                                                                                                                                             | Larm `report_drafts:<månad>` + Sentry                                                                             |
| `/api/cron/bokforing` | `39 3,5 * * *`  | Förra månadens bokföringspaket sparas (pg_cron). Två tillfällen: samma underlag ger inget nytt paket                                                                                                                                                                                                                |
| `/api/cron/kontroll`  | `54 3-9 * * *`  | Daglig kontroll (pg_cron), en gång per org från 05:00 lokal tid: samma vinst överallt, Awish = appen, påfyllningar nådde Awish, synk, avräkningar, datahygien. Läser bara. De senare tillfällena är nya försök när den inte har kört                                                                                |
| `/api/cron/vecka`     | `9 5,6,7 * * 1` | Veckosammanfattning (pg_cron), måndag från 07:00 lokal tid: en notis (push) per ägare/admin med knappen på och en telefon med notiser. Sålt och vinst förra veckan mot veckan innan (före butikernas andel), bästa produkten, antal i Att göra. En rad per person och vecka i `weekly_summaries`: aldrig två gånger | Notisen öppnar Veckan (`/veckan`), i Enkel vy Försäljning på engelska; knappen under Notiser och i Enkel vys meny |

**Notis vid varje försäljning.** Awish-cronen (`/api/cron/awish`, var femte minut) skickar sist i körningen en
push till var och en som har slagit på **Notis vid varje försäljning** (Drift → Notiser, av som standard) och har
en telefon med notiser. Notisen kommer alltså upp till cirka fem minuter efter köpet. Ett köp blir "Sålt: titel" med
automat, butik, belopp och tid och packbilden som ikon (Android; iPhone visar alltid appens ikon); flera köp i samma
synk en grupperad notis; fler än 20 en sammanfattning. En notis per organisation och dag: den nya ersätter den förra
på låsskärmen, och Hem visar hela dagen. Notisen är alltid på svenska.

- **Vem:** ägare, admin och läsare, samma roller som får läsa orderna. Påfyllaren får ingen notis (hon ser bara
  summerade antal på Hem, aldrig enskilda köp med tid), butiksportalen och demon aldrig. Bara personen själv kan slå
  på eller av sin notis (en trigger, inte ens ägaren åt någon annan), och tidpunkten sätts av databasen. Beloppet
  syns på låsskärmen. Den som är med i flera organisationer får organisationens namn i notisen.
- **Vilka köp:** bara från Awish-API:t, köpta det senaste dygnet och sparade den senaste timmen. Historik blir ingen
  notis: i källans första import bara köp från de sista 15 minuterna, i senare importer bara köp högst en timme före
  förra importen. **Testköp:** bara köp som redan är markerade som testköp när cronen kör. Ett testköp markeras för
  hand i efterhand, så ett testköp vid automaten ger i praktiken en notis.
- **En gång:** varje order tas om hand en gång (`sale_notifications`, unique per order; raderna rensas efter sju
  dagar) innan något skickas. Ett utskick som misslyckas provas inte igen. Jobbet har högst 12 sekunder (och aldrig
  efter 50 sekunder in i cronens minut): det som inte hinns med tas om hand nästa körning. Högst 500 order per
  organisation och körning; en större hög (bara efter ett långt avbrott) blir två sammanfattningar.
- **Tyst på natten** (22–07) är ett val per person; köp under natten kommer inte senare (de syns på Hem).
- **iPhone:** kräver att Binderlab ligger på hemskärmen och öppnas därifrån.
- **Utloggning** tar bort telefonens push-adress för personen, så att nästa person vid telefonen inte får notiserna.

`/api/cron/bokforing` schemaläggs av pg_cron i Supabase (`binderlab-bokforing`, migreringen
`20261104130000_bokforing_paket.sql`). Paketet sparas i bucketen `bookkeeping`; ändras underlaget
blir det en ny version. Preliminärt när en butik med vinstdelning har order utan inköpspris.

**Butiksrapporten och "Visa detaljer i rapporten".** Utkasten som skapas den 1:a är korta (uträkningen och summor,
en sida) om inte butiken har **Visa detaljer i rapporten** påslaget (Butiker → butiken → Kontakt och rapport). Valet
läses när rapporten skapas och sparas i den: ändras det efteråt står godkända och skickade rapporter kvar som de
är, och ett utkast visas som gammalt tills "Skapa ny version" har körts. Första gången efter driftsättningen av
`20261215000000_rapport_detaljer.sql` gäller det alla utkast som redan låg och väntade: skapa ny version och
godkänn den. Vill en butik ha underlaget per titel: slå på valet, skapa ny version och skicka den.

**Butiksrapporten som underlag för butikens bokföring.** Rapporten visar vilket bolag som betalar (företagsnamn,
org.nr, adress, momsreg.nr), avtalet och momsen. Fyll i **Inställningar → Företaget** före månadens utskick; saknas
företagsnamn eller organisationsnummer säger Rapporter det vid granskningen. Uppgifterna sparas i rapporten när den
skapas. Första gången efter driftsättningen av `20261217000000_rapport_underlag.sql` är alla utkast av
butiksrapporter gamla: skapa ny version och godkänn den. Momsvalet ("Moms tillkommer (25 %)" eller "Visa ingen
momsrad") bestäms tillsammans med revisorn.

**Före utskicket till en butik vars revisor ska ha rapporten** (migreringarna `20261218000000_rapport_vmb.sql`,
`20261218000100_avtalsform.sql` och `20261218000200_rapport_automat.sql`, bara tillägg, och
`20261218000300_portal_vinstdelning.sql`, som byter portalens kontroll mot samma regel som appen): slå på **Vi
säljer med vinstmarginalbeskattning (VMB)** och **Vi äger och driver automaterna i butikerna** under Inställningar
→ Företaget om det stämmer för bolaget, och välj **Avtalsform i rapporten** för butiken (Butiker → butiken →
Kontakt och rapport). Fyll i butikens adress (Butiker) så står den under "Mottagare". Utan vald avtalsform och utan undertecknat kontrakt varnar Rapporter "Rapporten
säger inte vilket avtal som gäller." Är avräkningen redan betald (Butiker → Utbetalning) visar rapporten "Redan
betalt" och "Kvar att betala"; markera den som betald innan rapporten skapas, annars skapa en ny version. Efter
driftsättningen är alla utkast av butiksrapporter gamla igen (underlaget har fått fler uppgifter): skapa ny version.

**Rapporter från före den korta rapporten** (skapade före `20261215000000_rapport_detaljer.sql`, utan sparat val i
`data_snapshot.report.details`). De visas korta, också godkända, och deras sparade PDF (gamla mallen) används inte:
`/rapport/[id]/fil/pdf` skapar en ny PDF vid varje hämtning (headless Chromium, samma väg som första hämtningen av
en ny rapport, 60 s tidsgräns) och sparar den inte. Filen i bucketen `reports` och raden i `report_files` ligger
kvar orörda; de kan inte bytas ut (lagringen saknar regel för uppdatering, `report_files` är skriv-en-gång och
`reports.storage_path` är låst). Rapporter visar "Rapporten har den gamla mallen." för en sådan rapport: tryck
**Dela** (dela-läget) eller **Skapa ny version** och godkänn. Den nya versionen har valet sparat och får sin egen
korta PDF vid godkännandet. Ingen migrering och ingen ändring av data behövs. Kan PDF:en inte skapas (Chromium
startar inte) visas utskriftssidan, som också är kort. Bara en äldre rapport med ett utskick i `report_deliveries`
visas med detaljer och sin sparade PDF.

Kontrollera en gång i veckan (fem minuter):

1. **Drift → Maskinhälsa → Larm**: "Senaste körning" ska vara högst ett dygn gammal (larmjobbet
   körs 05:07 UTC varje dag, `vercel.json`). Står det "Larmjobbet har inte körts" saknas
   `CRON_SECRET` eller cron i Vercel.
2. **Sentry → Issues**: nya ärenden sedan förra veckan (filtrera på `environment:production`).
3. **Datakällor**: "Data till" ska vara färsk för varje källa.
4. **Supabase → Database → Backups**: senaste säkerhetskopian är från i natt.

## Stängda månader, kortavgift och betalda avräkningar

- **Månaden stängs av appen** när sista avräkningen för månaden markeras som betald eller när bokföringsmånaden
  markeras som skickad. Ingen behöver trycka på något. Stängda månader står på Butiker → Utbetalning ("Stängd: …").
- **Något är fel i en stängd månad:** ägaren trycker **Öppna månaden igen** på Utbetalning och skriver varför.
  Rätta, och tryck sedan **Stäng månaden**. Öppningen och anledningen står i `period_closes` och `audit_log`.
  En admin kan stänga men inte öppna.
- **Efter en rättelse i en betald månad** visar Utbetalning "Betalt … Dagens uträkning …" och Att göra får punkten
  "Betald avräkning skiljer sig från dagens uträkning". Tryck **Lägg på nästa avräkning**: skillnaden blir en egen
  rad på butikens nästa obetalda avräkning. Finns ingen obetald än skapas den den 1:a; gör det då. Det betalda
  beloppet ändras aldrig.
- **Rapporten butiken fick säger ett annat belopp:** "Markera som betald" frågar vilket belopp som betalades.
  Välj det som faktiskt gick ut från banken.
- **Kortavgiften** ändras under Inställningar eller med knappen efter en uppladdad Nayax-rapport. Frågan säger
  från vilken dag den gäller (förvalt första dagen som inte är låst). Stängda månader ändras inte.
- **Det nattliga larmjobbet** (`/api/cron/larm`) skapar saknade avräkningar, också för äldre månader där en butik
  sålde, räknar om obetalda och sparar dagens uträkning för betalda (de senaste tolv månaderna).
- **Vid driftsättningen** stängs ingen månad i efterhand: redan betalda månader stängs när nästa avräkning för
  månaden betalas, när bokföringen markeras som skickad, eller med **Stäng månaden** efter att månaden öppnats.
  Vill ägaren låsa gamla månader direkt: markera bokföringsmånaden som skickad.
- **Två SIE-filer:** bokhållaren importerar månadspaketet under Ekonomi → Bokföring. SIE-filen i Rapporter →
  Bokföringsunderlag är ett underlag (det står överst i filen, `#PROSA`). Importeras båda bokförs försäljningen
  två gånger.

## Fyll på i telefonen (iPhone)

`/fyll-pa` är mobilsidan vid automaten: automaterna står efter behov (tomma fack först, sedan
lägst fyllnadsgrad), och för varje titel visas `nu/kapacitet` från Awish, hur många pack som
föreslås och hur många som finns hemma. Klar registrerar påfyllningen (samma väg som
Påfyllning: `register_refill_once`), så Vårt lager minskar direkt och Awish-synken drar inte
samma pack en gång till. Fler pack än hemma registreras utan uttag. Utan nät sparas allt i
telefonen och skickas när nätet kommer tillbaka. Ägare, admin och påfyllare.

**Ta med-lista** (överst i Fyll på): innan man åker. Välj automater och se hur många pack av
varje produkt som ska med för att fylla dem, totalt och per automat, mot saldot i lagret man tar
från. Varnar när lagret inte räcker ("Lagret räcker inte. 4 pack saknas."). Räknas i telefonen ur
samma data som resten av Fyll på, så den fungerar utan nät. Mystery packs räknas i hela omgångar.

Efter Klar visas **"Klart! N pack påfyllda"** med Ångra överst på listan. `/fyll-pa` och
`/fyll-pa/<id>` är en och samma rutt (`src/lib/rewrites.ts`): byte mellan listan och en automat
sker i webbläsaren utan att något hämtas. Var de två rutter svarade servern, när en påfyllning
sparades, med en annan rutt än webbläsaren hade, och Next laddade ibland om hela sidan så att
bekräftelsen aldrig syntes. Bekräftelsen ligger dessutom i flikens `sessionStorage` (30 minuter,
lika länge som Ångra), så att den finns kvar om sidan ändå laddas om.

Installera som app (ingen App Store, inga nycklar):

1. Öppna Binderlab i **Safari** på iPhone och logga in.
2. Tryck **Dela** (rutan med pilen) → **Lägg till på hemskärmen** → **Lägg till**.
3. Öppna Binderlab från hemskärmen och **logga in en gång till**: appen på hemskärmen har egna
   cookies, skilda från Safari. Inloggningen ligger sedan kvar (sessionens cookie gäller i 400
   dagar och förnyas när appen används).

Appen startar i Fyll på (`start_url` i `src/app/manifest.ts`). I menyn nås den via Drift →
**Fyll på** och knappen **Fyll på** nere till höger på telefonen. **QR för påfyllning** på en
automats sida (Automater) ger en utskrivbar kod som öppnar Fyll på för just den automaten
(`/fyll-pa/<id>`).

Kapaciteten och de tomma facken kommer från Awish-läsningen (`stock_locations.awish_fill`, var
femte minut). En automat utan Awish visar saldot men inget förslag. Räkna om (per titel) sparar en
inventering i automaten och kräver uppkoppling.

## Vakten: när appen själv har slutat fungera

Larmen och den dagliga kontrollen körs av schemalagda jobb. När ett jobb inte körs säger det ingenting, och
sidorna ser ut som vanligt med gårdagens tal. Vakten (`src/analytics/watch`, `src/server/monitoring/watch.ts`)
räknar därför läget ur det som står i databasen, på två ställen som inte beror på varandra:

- **På Hem och Drift, när sidan öppnas** (ägare och admin). Raden kommer fram även om inget jobb går.
- **Som larm** (`job_failed`, nyckel `watch:<rad>`, kritiskt) från de jobb som går: Awish-synken var femte
  minut och larmjobbet en gång per dygn. Ett jobb som har stannat larmas av ett annat. Larmet stängs när det
  fungerar igen.

| Rad på Hem och Drift                     | När                                                                                             | Larmnyckel             |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------- |
| "Ingen får larm just nu"                 | ingen ägare eller admin har en kanal som fungerar (push med en påslagen telefon, eller e-post)  | `watch:larm-nar-ingen` |
| "Kontrollen har inte körts sedan …"      | ingen schemalagd kontroll på 26 timmar ("Kör kontrollen nu" räknas inte)                        | `watch:kontroll`       |
| "Försäljningen har inte hämtats sedan …" | tre misslyckade hämtningar i rad, eller 30 minuter utan lyckad hämtning, för en Awish API-källa | `watch:synk:<källa>`   |
| "Larmen har inte kontrollerats sedan …"  | ingen lyckad körning av larmjobbet på 26 timmar                                                 | `watch:larmjobb`       |
| "Lagret har inte lästs sedan …" m.fl.    | en Awish-väg fungerar varken via Open API eller webbpanelen, se "Om Awish krånglar" nedan       | `watch:awish:<väg>`    |

**Samma läge överallt (datastatus).** Skalet (sidhuvudets "Uppdaterad", chipet under rubriken på telefonen,
punkten på Mer och raden i Mer/sidomenyn), bannern på Pengar, Butiker, Försäljning, Ekonomi, Lager och
Automater, och Datakällors rubrik räknas med samma regel och gräns som "Försäljningen har inte hämtats"
ovan (`SYNC_MAX_AGE_MINUTES` = 30 min, eller tre fel i rad; `src/analytics/watch/data-status.ts`):
"Gammal data · hämtat 14:10" när hämtningen står still, "Awish svarar inte · senast 14:10" när Awish svarar
med fel. Tiden har datum när den inte är från i dag ("i går 23:10"). Lager och Automater visar "Awish läst
14:50" (gult efter 30 min, rött efter 2 h) och korten "läst för 3 h sedan". På Datakällor blir Awish- och
Nayax-korten röda efter 15 min utan hämtning ("Har inte hämtat sedan 08:12 – schemat går inte"), även när
senaste körningen lyckades.
Tiden som visas är Awish-hämtningen (samma som bannern). En orderlista som laddas upp medan Awish står
still ändrar inte läget, men "Vinst i dag" och rapporterna räknar till uppladdningen (`SyncInfo.syncedAt`,
senaste import från någon källa; `fetchedAt` är tiden som visas). Skalet ritas inte om vid navigering i
appen: bannern skickar sin läsning till skalet, så att chipet och bannern aldrig säger olika saker.

**Gör så här när en rad syns:**

1. _Ingen får larm just nu_: öppna Drift → Notiser i telefonen och slå på notiser. E-post fungerar först när
   en e-postleverantör är inställd (`MAIL_PROVIDER=resend`); utan den står det "E-post är inte påslagen".
2. _Kontrollen har inte körts_: tryck "Kör kontrollen nu" (Inställningar → Kontroll). Raden säger vad schemat
   fick till svar när det går att se ("… men fick fel 500 till svar"). Se "Schemats svar" nedan.
3. _Försäljningen har inte hämtats_: ladda upp orderlistan från Awish i Datakällor så länge. Datakällor visar felet. "Awish svarade inte i tid" betyder att Awish är
   långsamt eller nere; fel inloggning står som det. Körs hämtningen inte alls är det schemat (pg_cron) eller
   `CRON_SECRET`.
4. _Larmen har inte kontrollerats_: Vercel Cron kör inte `/api/cron/larm` (Vercel → Cron Jobs).
5. _Den schemalagda hämtningen från Awish går inte igenom_: de tre senaste anropen från pg_cron till
   `/api/cron/awish` fick inget svar i tid, ett annat fel än 500, eller gick aldrig iväg (adressen eller
   hemligheten saknas i Vault; raden säger vilket). Se "Schemats svar" nedan.
6. _Hämtningen från Nayax är stoppad_ / _Köpen har inte hämtats från Nayax sedan …_: testa inloggningen eller
   kontrollera token i Datakällor → Nayax. Kritiskt när inget sparat sätt hämtar, en varning när det andra
   (token eller inloggningen) fortfarande gör det. Stängs med beskedet "Köpen hämtas från Nayax igen"
   (en arkiverad eller pausad källa stängs utan besked).
7. _Påfyllningen … har inte nått Awish på över ett dygn_: Binderlab försöker inte längre själv. Tryck Försök
   igen i Fyll på eller skriv antalet i Awish. _… nådde inte Awish_ (varning): automaten är inte kopplad i
   Awish eller sändningen är avstängd, så antalet skickas aldrig.

Kritiska larm från vakten (och andra systemlarm) aviseras igen när en varning blir kritisk, och påminns var
sjätte timme så länge de står öppna och inte är kvitterade (inte under de tysta timmarna).

**Vakten utan pg_cron (`/api/cron/vakt`).** GitHub Actions (`.github/workflows/vakt.yml`) anropar vakten var
15:e minut, oberoende av Supabase: står pg_cron, pg_net eller hemligheten i Vault still hörs det inom en
kvart i stället för vid larmjobbet nästa morgon. Kräver hemligheterna `VAKT_APP_URL` och `CRON_SECRET` i
repots Actions-inställningar (samma `CRON_SECRET` som i Vercel; byts den, byt den här också). Utan dem hoppar
jobbet över anropet.

**Schemats svar (`private.cron_calls`).** pg_cron visar "succeeded" så fort anropet är lagt i kö hos pg_net; det
säger ingenting om vad appen svarade, och pg_net rensar svaren efter sex timmar. Varje anrop från pg_cron loggas
därför med svaret (migreringen `20261220110100_cron_svar_och_fler_tillfallen.sql`), 30 dagar bakåt:

```sql
select job, called_at, answered_at, status_code, timed_out, left(error, 200) as fel
from private.cron_calls
where job = 'kontroll' order by called_at desc limit 10;
```

AI, bokföringen, kontrollen och veckan svarar 202 direkt och kör jobbet efter svaret (ADR 34): hur jobbet gick
står på raden `<jobb>:run` (start i `called_at`, klar i `answered_at`, 200 eller 500 och felet). Vakten larmar
(`watch:jobb:<jobb>`) när ett jobb inte har gått igenom på 48 timmar (veckan: 8 dygn, Awish-synken: en timme):

```sql
select job, called_at, answered_at, status_code, left(error, 200) as fel
from private.cron_calls
where job like '%:run' order by called_at desc limit 20;
```

`status_code` 200 = routen svarade; 202 = anropet togs emot och jobbet körs efter svaret; 401/503 = `CRON_SECRET` stämmer inte eller saknas; `timed_out` = inget svar
inom tidsgränsen (300 s, 60 s för synken); `answered_at` tom efter tio minuter = inget svar alls. En rad utan
`request_id` med `error` ifyllt betyder att anropet aldrig gick iväg: adressen eller hemligheten saknas i
Vault (`20270105004100_b4_cron_call_orsak.sql`).

Awish-synkens svar har tiden per steg (`timings`, ms; `null` = hoppades över för att tiden tog slut). Hela
körningen har en gemensam tidsgräns på 52 s; vakten och utskicken av larm körs direkt efter synken.

**Varför kontrollen inte kördes (19 nov. 2026).** I produktionen hade den schemalagda kontrollen aldrig startat:
frågan som listar organisationerna hade körts 8 gånger, men frågan som inleder en kontroll bara en gång (den
som kördes för hand den 7 nov.). Anropet 03:37 UTC (då inget ska köras på vintern, klockan är 04:37) nådde alltså
databasen; anropet 04:37 UTC, som ska köra kontrollen, gjorde det aldrig. Bokföringsjobbet hade samma mönster
(7 körningar på 15 dagar), medan synken (var femte minut) och AI-jobbet gick varje gång. Routen, hemligheten och
adressen är desamma, och kontrollen går igenom lokalt på några sekunder. Det som skiljer är att funktionen
hade legat fryst en timme med en öppen anslutning till databasen: en sådan anslutning kan vara död utan att
processen vet det, och en fråga på den blir hängande tills funktionen dödas efter 300 s, utan att något sparas.
**Det är den troliga orsaken, inte en bevisad:** svaret från 04:37 var redan rensat när det undersöktes. Åtgärderna
gäller oavsett: varje cron-route kontrollerar först att anslutningen svarar och byter ut en död
(`freshServiceDb`), lediga anslutningar stängs efter 20 s, kontrollen anropas varje timme 03:54–09:54 UTC (före 9 jan.: :52) och
dessutom av larmjobbet (Vercel Cron), en kontroll som hänger sparas som fel inom 150 s och larmar
(`job:kontroll`), och svaren loggas så att orsaken går att läsa nästa gång. **Efter driftsättningen:** läs
`private.cron_calls` för `kontroll` morgonen efter. Står det `timed_out` eller fel där är orsaken en annan än
anslutningen, och raden säger vilken.

**"Sidan kunde inte laddas" med Fel-id 82476278 (10–11 dec. 2026).** Samma Fel-id på olika sidor (/automater,
/inkopspriser) och olika byggen: felet kommer inte från sidans kod. Funktionen frystes medan poolen (postgres.js)
öppnade anslutningar till databasen. När nästa förfrågan tinade den löpte anslutningarnas tidsgräns
(`connect_timeout`, 10 s) ut i samma ögonblick, och postgres.js avvisade sedan varje fråga i poolen direkt med
`write CONNECT_TIMEOUT` i stället för att försöka igen. Skalet (`(app)/layout.tsx`) föll, och då visas
`app/error.tsx`. Fel-id 82476278 = det felet (stacken har bara bibliotekets rader, så id:t är detsamma överallt).
Åtgärd (`src/db/client.ts`): en timer märker när processen legat fryst och byter ut poolen innan nästa
förfrågan når den, och `withRls` försöker en gång till på en ny pool när anslutningen inte gick att få innan
transaktionen börjat (inget har körts då). Lokalt återskapat genom att frysa next-server (SIGSTOP) medan en
ny anslutning öppnas, vänta längre än 10 s och sedan skicka en ny förfrågan.

**Poolen efter en frysning och mot poolern (15 dec. 2026).** Två ändringar i `src/db/client.ts` efter att den
dagliga kontrollen fallerat varje morgon sedan 21 nov. ("Blev inte klar på 60 sekunder" för samma kontroller,
fast frågorna tar millisekunder):

- **`retireAfterThaw`: den gamla poolen pensioneras, den stängs inte.** När frysningsvakten slår till pekar
  `getServiceDb()` om till en ny pool för nytt arbete, men den gamla får inget `end()`. Förut revs den efter 10 s,
  och ett jobb som redan höll den (cron-routerna tar poolen en gång, t.ex. den dagliga kontrollen) fick sina frågor
  avbrutna eller avvisade mitt i, med bara en del av stegen sparade. En sen timer betyder dessutom inte alltid en
  frysning (en händelseloop som varit upptagen i fem sekunder ser likadan ut). Den gamla poolen kör klart det den
  har; lediga anslutningar stängs efter 20 s (`idle_timeout`) och en död anslutning faller på TCP-keepalive.
  Kostnaden för ett falskt larm är bara några anslutningar till under en stund.
- **`max_pipeline: 1` mot poolern i transaktionsläge** (port 6543 eller `?pgbouncer=true`, `maxPipelineFor`).
  postgres.js skickar annars nästa fråga på en anslutning som redan väntar på svar (pipelining, upp till 100
  frågor) när poolen är full. Genom Supavisor har sådana staplade frågor blivit hängande utan svar (jfr
  [porsager/postgres#970](https://github.com/porsager/postgres/issues/970)): kontrollen, som körde flera
  frågor samtidigt i en pool med tre anslutningar, fick sina köade frågor hängande medan de som fick en ledig
  anslutning gick igenom på under 100 ms. Med `max_pipeline: 1` väntar en fråga på en ledig anslutning i stället.
  Direkta anslutningar (port 5432, lokalt och i testerna) har standardvärdet.

Kontrollen själv körs nu en kontroll i taget, var och en med egen tidsgräns (20 s schemalagt, 4,5 s med "Kör
kontrollen nu" eftersom sidan har `maxDuration` 60 s). Förra resultatet läses med en gräns på 3 s, och
resultatraden sparas på en egen anslutning (`openOwnServiceDb`) om poolen inte svarar inom 4 s, så att raden
alltid sparas även när poolen är full av frågor som hänger.

## Om Awish krånglar

Binderlab pratar med Awish på två sätt: **Open API** (gRPC, synken var femte minut: order, automater, fack,
kontots slutdag, kampanjer, gratis-pack) och **webbpanelen** (e-post och lösenord i Datakällor: påfyllningar,
varor, fack). Varje väg sparar efter varje försök vilken väg som fungerade (`public.awish_path_health`,
`src/server/awish/health.ts`). Vakten, Datakällor ("Om Awish krånglar") och Kontroll läser raderna, så ett fel
går aldrig tyst. Fungerar reservvägen blir det bara en lugn rad, ingen push.

| Symptom                                             | Binderlab gör själv                                                                                                                                                | Ägaren gör                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Open API ger internt fel (13) för facken            | Läser facken via webbpanelen (samma kapacitet). Drift och Datakällor visar "via webbpanelen". Ingen push.                                                          | Inget. Pågår det över ett dygn varnar Kontroll: kontakta Awish.                                                    |
| Varken Open API eller webbpanelen svarar för facken | Visar senaste läsningen ("Senast kända HH:MM"). Larm efter 30 min: "Lagret har inte lästs sedan …" (`watch:awish:stock`).                                          | "Testa reservvägen" i Datakällor. Påfyllningar sparas som vanligt.                                                 |
| Orderna hämtas inte                                 | Försöker var femte minut; markören flyttas aldrig vid fel, så inget tappas. Banner på Hem och larm efter 30 min (`watch:synk:<källa>`).                            | "Synka nu", eller ladda upp orderlistan från Awish (CSV) i Datakällor. API:t hämtar resten sedan, utan dubbletter. |
| Automaternas status (Machines) svarar inte          | Använder senast kända automater; synken av order och fack fortsätter. Inga falska offline-larm. Varning efter 30 min, kritiskt efter 2 h (`watch:awish:machines`). | Synka nu. Titta i Awish om en automat verkligen står still.                                                        |
| Påfyllningar når inte Awish                         | Sparar alltid i Binderlab först och försöker igen själv. Larm när något har väntat över 60 min (`watch:awish:push`).                                               | "Försök igen" i Fyll på, eller skriv antalet i Awish.                                                              |
| Inloggningen till webbpanelen fungerar inte         | Slutar försöka i 6 timmar (så att Awish-kontot inte låses). Larm direkt: "Inloggningen till webbpanelen fungerar inte".                                            | Byt lösenord i Datakällor → Awish → Ändra inloggning.                                                              |
| Kontots slutdag kan inte läsas                      | Läser den via webbpanelen i stället; försöker igen efter en timme. En känd slutdag skrivs aldrig över med "ingen" eller en oläslig text.                           | Inget. Kontroll varnar efter 48 h.                                                                                 |
| Open API hänger (inget svar, inget fel)             | Automaterna får högst en fjärdedel av synkens tid, orderna resten utom 3/8 som alltid hålls för facken. Svarar ingen av dem läses facken direkt via webbpanelen.   | Inget. Larmen för automater och order går som vanligt.                                                             |
| En automat läses inte, de andra gör det             | Varning efter 30 min: "En automat har inte lästs från Awish sedan …" (`watch:awish:stock`). Hem visar tiden för den automat som lästes längst sedan.               | Titta i Datakällor om automaten finns i Awish.                                                                     |
| Webbpanelen svarar 429 (för många anrop)            | Inget nytt försök i samma körning; brytaren pausar i 5 min. Påfyllningen väntar och skickas sedan.                                                                 | Inget.                                                                                                             |
| Kampanj: svaret från Awish försvann                 | Nästa försök läser Awishs lista först. Finns kampanjen redan räknas den som visad (ingen dubblett). En rad som fastnat som "skickas" i 10 min försöks igen.        | Inget.                                                                                                             |

**Larm och push.** En push per väg när den slutar fungera (nyckel `watch:awish:<väg>`, en öppen åt gången), och en
när den fungerar igen ("Lagret läses från Awish igen", "Alla påfyllningar har nått Awish", "Försäljningen hämtas
från Awish igen"), till dem som fick larmet. Samma öppna larm aviseras inte igen. `alerted_at` på hälsoraden visar
att larmet är öppet.

**Brytaren.** En väg som felar hoppas över (direkt till reserven) en tid, och provas sedan en gång:

| Fel                                                  | Brytaren öppen |
| ---------------------------------------------------- | -------------- |
| Awish internt fel, nere, för långsamt, konstiga data | 15 min         |
| Webbpanelen: för många anrop (429)                   | 5 min          |
| Inloggningen fungerar inte, Awish har ändrat något   | 6 h            |

Facken byter till webbpanelen direkt vid internt fel (13); vid "nere" eller "för långsamt" först efter två fel i rad
(automaterna och orderna i samma körning räknas), så att en kort hicka inte flyttar alla läsningar i 15 minuter.

**Tidsgränser.** Varje anrop till Awish har ett tak som aldrig går förbi funktionens tid: synken 40 s (av 60), en
påfyllning 25 s + 5 s per extra automat (högst 45 s), ny vara, ändra vara och fack 45 s, kampanjerna i cron till 57 s.
Cronen kör i ordningen synk → nya försök med påfyllningar (till 50 s) → vakten → offlinelarm → försäljningsnotiser →
kampanjer.

**Påfyllningar som aldrig försvinner.** Automaten markeras som väntande _innan_ något skickas till Awish; markeringen
tas bort när sändningen gick fram. Stoppas funktionen mitt i står automaten kvar som väntande: nästa läsning av facken
sänker inte saldot, och den automatiska körningen försöker igen (5, 10, 20, 40, 60 min). Automatiska försök görs bara
för sändningar som felade det senaste dygnet; äldre väntar på "Försök igen" i Fyll på. Ett nytt försök med en
skrivning läser facket först och skickar inte igen om det har ändrats (då gick det första fram), så ett sålt pack
läggs aldrig tillbaka.

**Läget i databasen** (ägaren eller Claude, med organisationens id):

```sql
select path, active_route, last_success_at, last_error_kind, last_error_code, failing_since
from awish_path_health
where organization_id = '<org-uuid>'
order by path;
```

`active_route`: `open_api` (som vanligt), `webbpanelen` (reservvägen), `senast_kanda` (ingen väg, senaste datan
visas), `ingen`. `failing_since` tom = någon väg fungerar. `fallback_since` (migreringen
`20261229200000_kontroll_awish_vagar.sql`) = på reservvägen sedan. För påfyllningar, varor och fack är webbpanelen
den vanliga vägen, så där är `fallback_since` alltid tom och Kontroll varnar inte.

**Det som inte går att lösa helt, och planen:**

1. **Orderna när Awish är helt nere.** Det finns ingen annan källa. Plan B: bannern och uppladdningen av orderlistan;
   API:t hämtar resten när Awish svarar. Framöver: Nayax API som egen källa.
2. **Automaternas status utan Open API.** Webbpanelen visar den inte. Binderlab visar "senast kända" och larmar inte
   falskt om automater som står still.
3. **Skrivningar när webbpanelen är helt nere.** Kö, nya försök och larm. Inget i Binderlab går förlorat.
4. **Gratis-pack och kampanjer när Open API inte tar emot skrivningar.** Webbpanelen har ingen motsvarighet; görs för
   hand tills det fungerar.
5. **Awish ändrar sitt API** (`changed`). Brytaren i 6 h, ett larm, och koden måste ändras.

## Felövervakning och larm

Fel som användaren inte ser själv, eller som händer när ingen är inloggad, ska både nå den som
driver tjänsten (Sentry) och den som äger verksamheten (larm i appen). Koden finns i
`src/server/monitoring`.

| Händelse                                                                                 | Larm i appen (`alerts`)                                                                           | Sentry-händelse (taggar)                                                         | Stängs när                                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Import misslyckas (uppladdning, inte fel i filen)                                        | `import_failed`, nyckel `import:<källa>`, kritiskt                                                | `area=import`, `kind=import_failed`, källans id                                  | nästa lyckade import från källan                                                       |
| Rapportutskick: en mottagare fick inte mejlet                                            | `report_failed`, nyckel `report:<rapport>`, kritiskt                                              | `area=report`, `report_id`                                                       | rapporten, eller en nyare version av den (typ, månad, butik), skickats till alla valda |
| Rapportutskick avbryts (PDF eller mejl)                                                  | samma som ovan                                                                                    | samma, med felet                                                                 | samma                                                                                  |
| Månadsutkasten (schemalagt) misslyckas                                                   | `report_failed`, nyckel `report_drafts:<ÅÅÅÅ-MM>`, varning                                        | `area=report`, `job=rapporter`                                                   | jobbet går igenom, eller de saknade utkasten har skapats för hand under Rapporter      |
| Jobbet för månadsutkast kraschar för en organisation                                     | `job_failed`, nyckel `job:rapporter`, kritiskt                                                    | `area=job`, `job=rapporter`                                                      | nästa lyckade körning (de andra organisationerna körs ändå)                            |
| Larmjobbet misslyckas för en organisation                                                | `job_failed`, nyckel `job:larm`, kritiskt                                                         | `area=job`, `job=larm`                                                           | nästa lyckade körning                                                                  |
| Den schemalagda kontrollen går inte att köra (fel, eller inte klar på 150 s)             | `job_failed`, nyckel `job:kontroll`, kritiskt                                                     | `area=job`, `job=kontroll`                                                       | nästa lyckade körning                                                                  |
| En butik går inte att räkna när avräkningarna skapas eller räknas om                     | `job_failed`, nyckel `job:avrakningar`, varning (kritiskt när hela körningen föll)                | `area=job`, `job=avrakningar`                                                    | nästa körning utan fel                                                                 |
| En schemalagd kampanj startar inte i en automat                                          | `job_failed`, nyckel `job:kampanjer`, varning                                                     | `area=job`, `job=kampanjer`                                                      | Försök igen under Kampanjer, eller kampanjen stängs av                                 |
| Kontrollen, hämtningen eller larmjobbet har stannat, eller ingen nås av larm             | `job_failed`, nyckel `watch:<rad>`, kritiskt (se Vakten)                                          | ingen                                                                            | när det fungerar igen                                                                  |
| En order återbetalas i Awish efter importen, eller en betald order går inte att läsa     | `order_attention`, nyckel `order_refund:<källa>:<order>` / `order_error:<källa>:<order>`, varning | ingen                                                                            | återbetalningen införd på ett ärende / ordern finns i försäljningen                    |
| Ett jobb körs inte alls (cron av, fel `CRON_SECRET`, Vercel nere) eller tar för lång tid | inget (appen kör ju inte)                                                                         | Sentry Cron Monitors: `binderlab-larm`, `binderlab-rapporter`, `binderlab-awish` | nästa lyckade incheckning                                                              |

- **Var det syns**: Drift → Larm (med underlag) och Att göra (okvitterade, kritiska och
  varningar). Ägare, admin och läsare ser larmen. Påfyllaren ser bara larm om automater och
  lager.
- **Vem får larmen**: ägare och admin har en larmprenumeration från start (push och e-post, varningar och
  kritiska, tyst 22–07 där kritiska släpps igenom). Raden skapas med medlemskapet
  (`20261220110000_larm_standardprenumeration.sql`), och larmjobbet använder samma standard för en ägare eller
  admin utan rad. Läsare och påfyllare får larm först när de sparar en prenumeration själva. Systemlarm som inte
  går att välja under Notiser (misslyckat jobb, misslyckad rapport, order att hantera) går till ägare och admin
  även när de har valt enskilda typer. Push går fram först när personen har slagit på notiser på en telefon, och
  e-post först när en e-postleverantör är inställd: utan den hoppas kanalen över med "E-post är inte påslagen"
  (`src/server/mail/can-send.ts`) och inget står som skickat. Under ett larm på Drift står hur många utskick som
  har gått fram ("Inget utskick har gått fram till någon."), inte hur många aviseringar som räknats.
- **Aviseringar**: ett nytt systemlarm läggs i utskickskön (`alert_deliveries`) till dem som
  prenumererar under Drift → Notiser, med samma regler som övriga larm (typ, lägsta
  allvar, tysta timmar; kritiska larm går igenom tysta timmar om prenumerationen tillåter
  det). Larmjobbet skickar kön en gång per dygn (05:07 UTC), även när utvärderingen
  för organisationen misslyckas; däremellan utvärderas larmen och kön skickas efter varje
  Awish-synk (var femte minut, pg_cron) för organisationer där det behövs, t.ex. när en automat
  går offline (`src/server/awish/offline-alerts.ts`). Offline medan strömmen är av enligt butikens
  strömtider (plus 30 minuter efter på-tiden) larmar inte, se berakningar.md avsnitt 15. Samma öppna larm aviseras inte igen. Påfyllaren får aldrig systemlarm
  (`src/server/monitoring/notify.ts`).
- **När jobben inte körs alls**: larmen i appen förutsätter att appen kör. Därför checkar båda
  cron-routerna in hos Sentry Cron Monitors (`src/server/monitoring/cron-monitor.ts`) när
  `SENTRY_DSN` finns: "in_progress" när ett behörigt anrop börjar, sedan "ok" eller "error".
  Monitorerna skapas automatiskt vid första incheckningen med schemat från `vercel.json`
  (`binderlab-larm` varje dag 05:07 UTC, marginal 5 min; `binderlab-rapporter` den 1:a 05:17 UTC,
  marginal 30 min; `binderlab-awish` var femte minut via pg_cron, marginal 5 min). Uteblir en incheckning, till exempel för att `CRON_SECRET` är fel (401)
  eller saknas (503) eller cron är avstängt, skapar Sentry ett ärende. **Vid överlämning:**
  Sentry → Crons → kontrollera att båda monitorerna finns efter första körningen, och lägg en
  larmregel (Alerts → "Cron monitor missed or failed check-in") som mejlar och sms:ar den som
  har driften.
- **Samma problem är ett larm**: högst en öppen rad per nyckel; nya fel räknar upp
  "förekomster" i stället för att skapa nya rader.
- **Misslyckad import**: importens transaktion rullas tillbaka (inga order sparas). Felet
  sparas som en rad i `imports` med status `failed` (syns i Datakällor), och larmjobbet körs
  direkt för organisationen så att regeln `import_failed` skapar larmet med vanliga
  aviseringar. Fel i filen (saknade kolumner, tom fil, fel behörighet) är inga driftfel: de
  visas för användaren och ger inget larm.
- **Sentry** får bara id:n och antal, aldrig e-postadresser (meddelandet och `extra` tvättas
  innan de skickas, och `beforeSend` tar dessutom bort e-post, cookies och token ur hela
  händelsen; båda testas i `src/server/monitoring/sentry.test.ts`). Varje händelse väntar
  högst 2 s på att skickas (`Sentry.flush`), eftersom Vercel fryser funktionen när svaret är
  skickat. Samma sorts fel grupperas till ett ärende (fingeravtrycket innehåller inte
  feltexten). Utan `SENTRY_DSN` skickas ingenting, men larmen i appen skrivs
  ändå. Fel som kastas ut ur en route eller sida fångas av `onRequestError`
  (`src/instrumentation.ts`).
- **Systemroll**: larmen skrivs med `getServiceDb()` (användare får bara kvittera larm). Det
  är ett systemjobb i den mening som `docs/miljoer.md` beskriver: organisationen kommer alltid
  från den verifierade sessionen eller jobbet, och inget läses tillbaka till användaren.
- **Tester**: `test/db/monitoring.test.ts` (import, utskick, utkast, larmjobbet, RLS),
  `test/db/monitoring-closing.test.ts` (nya versioner, utkast för hand, fel per organisation i
  månadsjobbet, aviseringar), `src/server/monitoring/sentry.test.ts` (Sentry med och utan DSN,
  tvätt) och `cron-monitor.test.ts` (incheckningarna), samt
  `e2e/06-felovervakning.e2e.test.ts`: ett framkallat databasfel i ett riktigt anrop till
  `/api/cron/larm` och i en riktig import genom gränssnittet ger larm på Drift och i Att göra,
  och nästa lyckade körning stänger jobblarmet.
- **Inte testat här**: Sentry mot en riktig DSN (ingen nätåtkomst i utvecklingsmiljön). Gör
  det en gång vid överlämningen: sätt `SENTRY_DSN` i Preview, ladda upp en trasig fil eller
  kör `/api/cron/larm` och se att händelsen och incheckningen kommer in.

Kontrollera att Sentry tar emot händelser efter att `SENTRY_DSN` satts eller bytts: Sentry →
Project Settings → Client Keys, och se att händelser från `environment:production` kommer in
(Sentry visar också "Waiting for events" tills den första händelsen kommit).

## Säkerhetskopior

Två oberoende kopior, eftersom de skyddar mot olika saker:

| Kopia                         | Skyddar mot                                                       | Hur                                                            | Behålls               |
| ----------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------- | --------------------- |
| **Supabase PITR**             | Felaktiga ändringar och borttag: återställ till en sekund         | Supabase → Project Settings → Add-ons → Point in Time Recovery | 7 dagar (eller mer)   |
| **Supabase dagliga backuper** | Samma, med en punkt per dygn                                      | Ingår i Pro-planen                                             | 7 dagar               |
| **Egna dumpar** (`db:backup`) | Att projektet eller kontot försvinner, och återställningsövningar | `npm run db:backup` mot produktionen, lagras utanför Supabase  | 12 månader (se nedan) |

Rekommendation: Pro-plan med PITR i produktionsprojektet. Ta en egen dump en gång i veckan och
den 1:a varje månad (efter att månadens rapporter skickats), kryptera den och lägg den utanför
Supabase (t.ex. en bucket hos en annan leverantör med versionshantering). Behåll veckodumpar i
åtta veckor och månadsdumpar i tolv månader. Bokföringsunderlaget ska enligt bokföringslagen
sparas i sju år; det gör bokföringsbyrån med SIE-filerna, inte den här kopian.

### Ta en egen dump

```sh
# Mot produktionen: anslutning i "session mode" (port 5432 på pooler.supabase.com), som
# migreringarna. Läser bara; skriver aldrig till källan.
npm run db:backup -- --url "$PROD_DATABASE_URL" \
  --schemas public,private,supabase_migrations,auth \
  --out backups/binderlab-$(date +%F).dump
```

Skriptet (`scripts/db/backup.ts`, logiken i `scripts/db/backup-lib.ts`):

1. Öppnar en läsande transaktion och exporterar en ögonblicksbild (`pg_export_snapshot`).
2. Kör `pg_dump --format=custom --snapshot=…`, så att dumpen är exakt den ögonblicksbilden även
   om appen skriver under tiden.
3. Räknar antal rader och en kontrollsumma per tabell i samma ögonblicksbild och skriver dem i
   `<fil>.manifest.json` (format `binderlab-backup/2`, med servrar, versioner och senaste
   migrering, utan lösenord). Kontrollsumman är en md5 per rad (raden som text), summerad, så
   den kräver konstant minne oavsett tabellens storlek och beror inte på radernas ordning.
   Manifest från den första versionen (`/1`) läses inte; ta en ny dump.

Kräver `pg_dump` i samma eller nyare version som servern (16). Sätt `PG_BIN_DIR` om den inte
ligger i `PATH`. Lösenordet lämnas till `pg_dump` via miljön, aldrig på kommandoraden.

**Det som inte ingår i dumpen:** filerna i Supabase Storage (`imports`, `reports`,
`contracts`). Databasen innehåller bara sökvägarna. Kopiera buckets separat (Supabase →
Storage, eller S3-gränssnittet med `aws s3 sync`), samma dag som dumpen. Rapporternas PDF kan
skapas om från ögonblicksbilden i `reports.data_snapshot`; importfilerna och avtalen kan inte
det.

## Återställning steg för steg

Återställ alltid till en **ny** databas och byt sedan. Skriptet vägrar skriva över en
befintlig databas.

### A. En felaktig ändring i produktionen (vanligast): PITR

1. Bestäm tidpunkten strax före felet (ändringsloggen `audit_log` visar vem och när).
2. Supabase → Database → Backups → Point in Time → välj tidpunkten → Restore. Projektet är
   nere under återställningen (minuter till en timme beroende på storlek). Allt som skrivits
   efter tidpunkten försvinner, så notera först det som ska göras om (t.ex. dagens påfyllningar
   under Lager och importer under Datakällor).
3. Kör kontrollerna under D.

Gäller felet bara några rader: återställ i stället en egen dump till en lokal databas (B) och
kopiera tillbaka just de raderna med `psql` som en vanlig ändring, så att resten av
produktionen inte rullas tillbaka.

### B. En egen dump till en ny databas (testat, lokalt och i CI)

```sh
# 1. Återställ till en NY databas på samma server som DATABASE_URL och kontrollera.
npm run db:restore -- --file backups/binderlab-2026-11-02.dump --target binderlab_aterstalld

#    Återställer binderlab från 2026-11-02T12:58:32Z (migrering 20261102181500) …
#      Skapar binderlab_aterstalld …
#      pg_restore binderlab-2026-11-02.dump → binderlab_aterstalld …
#    Kontroll OK: 67 tabeller och 11 108 rader har samma antal och kontrollsumma som när
#    kopian togs.

# 2. Peka appen på den (lokalt: DATABASE_URL i .env.local) och kontrollera enligt D.
```

- Kontrollen jämför varje tabells antal rader och kontrollsumma (md5 per rad, summerad) med
  manifestet. Skiljer något sig avslutas skriptet med kod 2 och listar tabellerna.
- `pg_restore` körs med `--single-transaction` och `--exit-on-error`: antingen kommer allt
  tillbaka eller ingenting. Behörigheter (`grant`), RLS-policyer och triggrar följer med.
- Misslyckas `pg_restore` (trasig eller avbruten dump) tas den nyss skapade databasen bort
  igen, så att nästa försök inte stoppas av "finns redan". Kan den inte tas bort säger
  felmeddelandet det; ta då bort den för hand.
- Mot en annan server: `--target-url <url>`; för en server som inte är lokal krävs
  `--allow-remote`, och `--no-owner` om rollerna heter annorlunda där.
- Testat av `test/db/backup-restore.test.ts` (körs med `npm run test:db`, också i CI): seedens
  verksamhet dumpas, återställs till en ny databas, och antal rader och kontrollsummor stämmer i
  alla tabeller; behörigheter, policyer och triggrar är desamma; en ändrad rad och två värden
  som bytt plats upptäcks men inte en annan radordning; en trasig dump lämnar ingen databas
  efter sig; och återställningen vägrar skriva över en befintlig eller en fjärrdatabas.

### C. Hela Supabase-projektet är borta

1. Skapa ett nytt Supabase-projekt (EU) och gör inställningarna i `docs/miljoer.md` ("Det här
   måste beställaren göra", punkt 1).
2. Återställ den senaste egna dumpen enligt Supabases guide för att flytta en databas
   (roller, schema och data med `psql`/`pg_restore` mot den direkta anslutningen). Användarna
   finns i schemat `auth`, som ingår i dumpen ovan; kontrollera efteråt att inloggning fungerar
   för en ägare. Kör `npm run db:restore -- --file … --target-url <ny> --allow-remote
--no-owner` om projektet är tomt, annars schema för schema enligt guiden.
3. Kopiera tillbaka Storage-filerna till buckets med samma namn och sökvägar.
4. Uppdatera `DATABASE_URL`, `SUPABASE_*` och `NEXT_PUBLIC_SUPABASE_*` i Vercel och GitHub
   (environments `development`/`production`) och driftsätt.
5. Kontrollera enligt D. Detta steg är inte övat mot ett riktigt Supabase-projekt från
   byggmiljön (nätverket är stängt); öva det en gång när produktionen finns.

### D. Kontroller efter en återställning

1. `npm run db:migrate` mot databasen: inga migreringar ska saknas (eller kör de som saknas).
2. Logga in som ägare: Hem visar samma intäkt som före felet för en period som inte berörs.
3. Datakällor: "Data till" stämmer; ladda upp senaste orderlistan igen (dubbletter ändrar
   inget, bara nya order läggs till).
4. Drift: larmjobbet kör ("Senaste körning" uppdateras vid nästa körning 05:07 UTC, eller direkt
   med `curl -H "Authorization: Bearer …" …/api/cron/larm`).
5. Kör e2e-testerna mot en kopia om tid finns (`npm run test:e2e`, se nedan).

## Nya organisationer

En ny operatör (eget bolag) får en egen organisation. Data delas aldrig mellan organisationer
(RLS på varje tabell, `organization_id` i varje rad).

1. **Användaren**: bjud in personen i Supabase (Authentication → Users → Invite) eller låt en
   befintlig ägare bjuda in via Inställningar → Användare. Nya konton kan inte registrera sig
   själva.
2. **Organisationen**: personen loggar in och kommer till **Kom igång** (`/kom-igang`) eftersom
   hen inte är med i någon organisation. Där skapas organisationen
   (`create_first_organization`: databasen nekar den som redan är med i en organisation eller
   har ett butikskonto). Den som skapar blir ägare.
3. **Kom igång-listan** leder vidare i ordning: första butiken, avtalet med butiken, automaten
   och dess placering, datakällan, första importen och inköpspriserna. Bjud sedan in fler
   användare under Inställningar → Användare (ägare, admin, läsare, påfyllare) och lägg in
   mottagare för rapporterna under Rapporter.
4. **Kontrollera** att Drift visar en körning av larmjobbet (senast nästa morgon 05:07 UTC) och att Hem visar
   försäljningen efter första importen.

En ägare med flera bolag kan skapa fler organisationer och byta mellan dem i sidomenyn.

## Byte av nycklar

Byt en hemlighet direkt om den kan ha läckt, och annars enligt tabellen. Ordningen är alltid:
skapa den nya → lägg in den där den används → driftsätt → kontrollera → ta bort den gamla.

| Hemlighet                                    | Var den används                                                                  | Hur den byts                                                                                                                                                                                                                                                                                                            | Följder                                                                                              | Intervall      |
| -------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------- |
| Databasens lösenord (`DATABASE_URL`)         | Vercel, GitHub environments                                                      | Supabase → Database → Reset password; uppdatera Vercel (Production och Preview) och GitHub `development`/`production`; driftsätt                                                                                                                                                                                        | Kort avbrott mellan återställning och driftsättning                                                  | Årligen        |
| `SUPABASE_SECRET_KEY`                        | Vercel (servern)                                                                 | Supabase → API Keys → skapa ny secret key; lägg in; driftsätt; ta bort den gamla                                                                                                                                                                                                                                        | Inga                                                                                                 | Årligen        |
| JWT-signeringsnyckel (Supabase Auth)         | Supabase; appen läser JWKS                                                       | Supabase → JWT Keys → skapa standby-nyckel → rotera; den gamla ligger kvar för verifiering tills sessionerna gått ut, återkalla sedan                                                                                                                                                                                   | Inga (appen hämtar JWKS)                                                                             | Årligen        |
| `CRON_SECRET`                                | Vercel och Supabase Vault (`binderlab_cron_secret`, pg_cron → `/api/cron/awish`) | Vault är källan. Supabase SQL-redigeraren: `delete from vault.secrets where name = 'binderlab_cron_secret';` och kör sedan `scripts/deploy` (slumpar ett nytt i databasen, lägger samma i Vercel och driftsätter). Byt aldrig bara i Vercel: nästa deploy skriver tillbaka Vault-värdet, och pg_cron får 401 tills dess | Awish-synken och cron får 401 mellan bytet och driftsättningen                                       | Vid behov      |
| `RESEND_API_KEY`                             | Vercel                                                                           | Resend → API Keys → ny nyckel (bara "sending access"); lägg in; driftsätt; ta bort den gamla                                                                                                                                                                                                                            | Inga                                                                                                 | Årligen        |
| `ANTHROPIC_API_KEY`                          | Vercel (Assistenten)                                                             | Anthropic Console → ny nyckel; lägg in; driftsätt; ta bort den gamla                                                                                                                                                                                                                                                    | Inga                                                                                                 | Årligen        |
| `VAPID_PRIVATE_KEY` / `VAPID_PUBLIC_KEY`     | Vercel (push)                                                                    | `npx web-push generate-vapid-keys`; byt båda samtidigt                                                                                                                                                                                                                                                                  | Alla push-prenumerationer slutar gälla; var och en slår på push igen under Drift → Larminställningar | Bara vid läcka |
| `SENTRY_AUTH_TOKEN`                          | Vercel (bygget)                                                                  | Sentry → Settings → Auth Tokens → ny token (project:releases); byt; återkalla den gamla                                                                                                                                                                                                                                 | Inga                                                                                                 | Årligen        |
| `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN`      | Vercel                                                                           | Sentry → Client Keys → ny nyckel; byt båda; inaktivera den gamla                                                                                                                                                                                                                                                        | Inga (DSN är inte hemlig men kan missbrukas för skräp)                                               | Vid behov      |
| Datakällans inloggning (Awish, `secret_ref`) | Supabase Vault, `{organisation}/awish_grpc:{datakälla}`                          | Byt AppSecret/AppKey hos Awish (Developer Center) och spara de nya under Datakällor → Awish                                                                                                                                                                                                                             | Schemalagd import misslyckas tills den är bytt (larm)                                                | Enligt Awish   |
| `DEV_AUTH_SECRET`                            | Bara lokalt och i CI                                                             | `openssl rand -base64 48` i `.env.local`                                                                                                                                                                                                                                                                                | Lokala sessioner loggas ut                                                                           | Vid behov      |

Efter ett byte på grund av läcka: gå igenom `audit_log` och Supabase → Logs för perioden, och
skriv en incidentanteckning (nedan).

## Incidenthantering

**Allvar**

| Nivå | Exempel                                                                 | Svar                   |
| ---- | ----------------------------------------------------------------------- | ---------------------- |
| 1    | Data från en organisation syns för en annan; läckt hemlighet; allt nere | Direkt, även kvällstid |
| 2    | Inloggning eller import fungerar inte; rapporter kan inte skickas       | Samma arbetsdag        |
| 3    | En sida fungerar inte; ett larm som borde komma kommer inte             | Inom en vecka          |

**Gång**

1. **Upptäck**: Sentry-ärende, larm på Drift (`job_failed`, `report_failed`,
   `import_failed`), Vercel → Deployments/Logs, eller en användare som hör av sig.
2. **Bekräfta och avgränsa**: vilka organisationer, sedan när (Sentry "First seen", larmets
   "Sedan", `alert_runs.error`, `imports` med status `failed`)? Kvittera larmet på Drift så att
   andra ser att någon tar hand om det.
3. **Begränsa**:
   - Felaktig driftsättning: Vercel → Deployments → föregående → "Promote to Production"
     (tar under en minut). Databasmigreringar rullas inte tillbaka automatiskt; skriv en ny
     migrering som rättar.
   - Läckt hemlighet: byt den enligt tabellen ovan, först.
   - Misstänkt dataläcka mellan organisationer (nivå 1): sätt Vercel-projektet i underhåll
     (Deployment Protection eller en tom sida), behåll loggar, och kör
     `npm run test:db -- test/db/rls-isolation.test.ts test/db/redteam-isolering.test.ts` mot
     en kopia.
   - Felaktiga data: återställ enligt "Återställning" (A eller B).
4. **Åtgärda** med ett test som visar felet (enhet, databas eller e2e), sedan rättningen.
5. **Efteråt**: skriv en kort anteckning (vad hände, påverkan, tidslinje, orsak, åtgärd, vad
   som ändras) i `docs/incidenter/ÅÅÅÅ-MM-DD-kort-namn.md`. Vid personuppgiftsincident (t.ex.
   en annan organisations kunder eller kontaktuppgifter) ska den personuppgiftsansvarige
   anmäla till IMY inom 72 timmar.

**Vanliga fall**

| Symtom                                  | Troligen                                                  | Gör                                                                                |
| --------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| "Larmjobbet har inte körts" på Drift    | `CRON_SECRET` saknas eller cron avstängt                  | Vercel → Settings → Cron Jobs; `curl -H "Authorization: Bearer …" …/api/cron/larm` |
| Sentry: "missed check-in" för en cron   | Jobbet anropas inte, eller svarar 401/503 (`CRON_SECRET`) | Vercel → Logs för `/api/cron/*`; jämför `CRON_SECRET` i Vercel med hemligheten     |
| Larm `job:larm`                         | Databasfel eller trasig data för en organisation          | Läs felet i larmet och `alert_runs.error`; Sentry-ärendet har stackspåret          |
| Larm `job:rapporter`                    | Oväntat fel i månadsjobbet för en organisation            | Sentry-ärendet; skapa utkasten under Rapporter (då stängs månadens utkastlarm)     |
| Larm `import:<källa>` efter uppladdning | Lagringen (bucket `imports`) eller databasen svarade inte | Ladda upp igen; inget sparades. Kvarstår: Supabase → Storage och Logs              |
| Larm `report:<id>`                      | Resend nekar (domän, kvot) eller Chromium för PDF saknas  | Resend → Logs; skicka igen under Rapporter (bara de som inte fått den skickas)     |
| Larm `report_drafts:<månad>`            | Saknade konton för SIE eller en butik utan avtal          | Skapa utkasten under Rapporter; felet står i larmet                                |
| Inloggning misslyckas för alla          | Supabase Auth nere eller JWT-nyckel återkallad            | status.supabase.com; Supabase → JWT Keys                                           |

## Personuppgifter och biträden

Binderlab är i första hand ett verktyg för försäljning och ekonomi, men det lagrar personuppgifter om användare,
butikskontakter och ibland kunder. Den som driver panelen är personuppgiftsansvarig; tjänsterna nedan är biträden.
**Inga personuppgiftsbiträdesavtal (DPA) är tecknade än**, och ingen konsekvensbedömning är gjord.

**Vad som lagras** (kolumnnamn ur databasen):

| Vem                       | Uppgifter                                                                                 | Var                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Användare                 | E-post, lösenordshash (Supabase Auth), visningsnamn, roll, vem som gjort vad              | `auth.users`, `profiles`, `memberships`, `invitations`, `audit_log` |
| Användare                 | Frågor till assistenten och svaren                                                        | `assistant_logs`                                                    |
| Användare                 | Telefonnummer för sms-larm, push-endpoint och webbläsarens user agent                     | `alert_subscriptions.phone`, `push_subscriptions`                   |
| Butikskontakter           | Namn, e-post, telefon, adress; mottagare av rapporter och vart varje rapport skickats     | `stores`, `report_recipients`, `report_deliveries`                  |
| Leverantörer och platser  | Kontaktnamn, e-post och telefon; kontaktuppgifter för tänkbara platser                    | `suppliers`, `expansion_leads`                                      |
| Delägare                  | Namn och andel                                                                            | `owner_shares.holder_name`                                          |
| Kunder (bara kundärenden) | Kontaktuppgift (högst 200 tecken) och beskrivning som skrivs in för hand i ett kundärende | `incidents.customer_contact`, `incidents.description`               |
| Avtal                     | Avtalsfilerna kan innehålla namn och underskrifter                                        | Storage-bucket `contracts`                                          |

Orderna från Awish innehåller inga uppgifter om köparen (tid, belopp, betalsätt, titel och automat). Fritextfälten
(anteckningar) kan innehålla vad som helst som någon skriver in.

**Biträden och vad de får:**

| Tjänst                                       | Får                                                                                                                                                                                                          | Region och att göra                                                                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supabase (Postgres, Auth, Storage)           | Allt ovan                                                                                                                                                                                                    | Projekt i en EU-region (`docs/miljoer.md`). Teckna Supabases DPA.                                                                                             |
| Vercel (webb och cron)                       | Allt som passerar en förfrågan, loggar                                                                                                                                                                       | Funktionerna (sidor, server actions, API och cron) körs i London: `"regions": ["lhr1"]` i `vercel.json` (se nedan). Teckna Vercels DPA.                       |
| Anthropic (Claude API)                       | Assistentens frågor i fritext, organisationens namn, frågarens roll och verktygens resultat (titlar, automater, butiksnamn och belopp; inga e-postadresser eller telefonnummer)                              | Behandlas utanför EU. Teckna Anthropics DPA (ingår i de kommersiella villkoren), informera användarna, och sätt inte `ANTHROPIC_API_KEY` förrän det är klart. |
| Resend (e-post)                              | Mottagarens adress och mejlets innehåll (rapporter, larm)                                                                                                                                                    | Välj EU-region för avsändardomänen. Teckna Resends DPA.                                                                                                       |
| Sentry (fel)                                 | Felhändelser utan e-postadresser, cookies, Authorization-rubriker och inbjudningstoken (`sendDefaultPii = false` och `scrubEvent` i `src/server/observability/sentry-options.ts`); användarens id finns kvar | Använd EU-regionen (`ingest.de.sentry.io`, som i `.env.example`). Teckna Sentrys DPA.                                                                         |
| Web Push (Google, Mozilla, Apple, Microsoft) | Krypterade aviseringar till användarens enhet                                                                                                                                                                | Innehållet är krypterat från servern till enheten.                                                                                                            |

**Region för Vercels funktioner.** `vercel.json` sätter `"regions": ["lhr1"]` (London, eu-west-2). Alla serverfunktioner, alltså
sidorna, server actions, API-routerna och cron-jobben, körs där. Utan inställningen kör Vercel
funktionerna i USA (`iad1`), och då skulle varje förfrågan med personuppgifter (användare,
butikskontakter, kundärenden) behandlas utanför EU. Inställningen i filen gäller före den i Project
Settings → Functions, så den följer med varje driftsättning och varje Preview.

- Funktionerna ligger i samma region som produktionens Supabase-projekt (eu-west-2, London), så
  att varje fråga mot databasen stannar i regionen. Flyttas databasen ska funktionerna följa med.
- Byt inte region utan att uppdatera tabellen ovan och `docs/decisions.md` (ADR 26). Testet
  `src/app/api/cron/vercel-cron.test.ts` kontrollerar att regionen ligger i EU.
- Vercels CDN serverar statiska filer från närmaste kant (globalt); de innehåller inga
  personuppgifter.

**Lagringstider.** Ekonomiska rader (order, lagerhändelser, utbetalningar, rapporter, godkännanden) raderas inte och
ska sparas i 7 år enligt bokföringslagen. Rådata från importen (`import_rows`) ska gallras efter 24 månader. Databasen
har spärren för gallring (`private.purge_allowed()`, bara databasägaren), men **inget jobb som gallrar är byggt**:
inget raderas efter 7 år eller 24 månader, och `assistant_logs`, `audit_log`, `alert_deliveries` och
`report_deliveries` har ingen lagringstid alls. Bestäm lagringstider för dem, och för användare och butikskontakter
som slutat, innan panelen tas i drift för fler operatörer.

**Den registrerades rättigheter.** Det finns ingen funktion för att lämna ut eller radera en persons uppgifter. En
användare tas bort ur organisationen under Inställningar → Användare, men kontot i Supabase Auth, profilen, frågorna i
`assistant_logs` och spåren i `audit_log` finns kvar och får hanteras för hand i Supabase.

## Inför en visning

En visning för ledning, köpare eller investerare görs lokalt eller i Preview med demon, så att de riktiga siffrorna
inte syns.

1. Återställ utvecklingsdatabasen: `npm run db:reset -- dev && npm run db:seed && npm run db:seed-demo`. Den tar bort
   testposter från bygget (bland annat ett rapportutkast för september med `calc_version` "integrationstest" som inte
   får godkännas, och utgångslägen på Effekt som inte kommer från beställaren).
2. Logga in som `demo@binderlab.local` (Nordljus Automater AB (demo)) eller, för verksamhetens egen försäljning,
   `agare@binderlab.local`. Lösenord `binderlab-dev`.
3. Demon har redan larm: `db:seed-demo` kör larmjobbet en gång för demoorganisationen. För att köra jobbet igen
   (till exempel för Binderlab-organisationen), sätt `CRON_SECRET` (minst 16 tecken, `openssl rand -hex 24`) i
   `.env.local`, starta om dev-servern och kör
   `curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3200/api/cron/larm`. Utan hemligheten svarar routen
   503 och gör ingenting; med fel hemlighet 401.
4. Visa i den här ordningen: Hem → Att göra → Lönsamhet → Prognos & inköp → Drift på mobilen → Rapporter (en
   butiksrapport som PDF) → Ekonomi. Siffrorna och hur de räknas står i `docs/product.md` och `docs/berakningar.md`.
5. Kör `next dev` (inte `next start`: dev-inloggningen spärras i ett produktionsbygge). Next.js dev-indikator är
   avstängd (`devIndicators: false` i `next.config.ts`), så inget ligger över sidomenyn eller mobilmenyn.
6. Säg att demon är påhittad: alla namn, telefonnummer (PTS serier för fiktiva nummer) och siffror kommer från
   `src/seed/demo/catalog.ts`, och utgångsläget på Effekt (+119 % i oktober) är också påhittat.
7. Återställ demon efter visningen om någon har skapat rapporter, inbjudningar eller ändrat något:
   `npm run db:seed-demo -- --aterstall`. Har någon gått med via en inbjudan (till exempel ett butikskonto i
   portalen) vägrar återställningen tills den medlemmen är borttagen ur demoorganisationen (`docs/demo.md`).

## Överlämning till en ny ägare

Checklista när panelen lämnas över (till en köpare eller en ny driftansvarig):

| Steg            | Vad                                                                                                                                                                  | Var                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Kod             | Repot, med `main` som produktion. Läs `README.md`, `docs/architecture.md` och `docs/decisions.md` först.                                                             | GitHub                      |
| Konton          | Överför eller bjud in den nya ägaren i Vercel, Supabase (båda projekten), Sentry, Resend, GitHub och Anthropic Console. Ta bort tidigare personers åtkomst efteråt.  | Respektive tjänst           |
| Hemligheter     | Byt alla hemligheter enligt "Byte av nycklar" ovan när de tidigare ägarna inte längre ska ha åtkomst.                                                                | Vercel, GitHub environments |
| Ägare i appen   | Bjud in den nya ägaren som `owner` under Inställningar → Användare och ta bort eller nedgradera de tidigare. Databasen ser till att det alltid finns minst en ägare. | Appen                       |
| Säkerhetskopior | Kontrollera PITR och dagliga backuper, och flytta de egna dumparna till den nya ägarens lagring.                                                                     | Supabase, extern lagring    |
| Övervakning     | Larmregeln för Sentry Cron Monitors och prenumerationerna under Drift → Larminställningar ska gå till den nya driftansvarige.                                        | Sentry, appen               |
| Leverantörer    | Avtal och kontaktpersoner hos Awish (orderlista, framtida API), automatleverantörens utbetalningar och bokföringsbyrån (SIE-serie och startnummer).                  | Utanför appen               |
| Prova           | Kör kontrollerna under "Återställning steg för steg", D, och e2e-testerna mot en kopia.                                                                              | Lokalt eller Preview        |

Kända brister och vad som återstår står sist i `README.md`.

## Testmaskin

En automat som bara används för att testa (den kan stå i en butik men säljer inget på
riktigt) markeras som **Testmaskin** (`machines.is_test`, migreringen
`20270113000000_testmaskin.sql`). Ägare och admin slår på och av den under Automater →
automaten → Redigera → "Testmaskin". Ändringen loggas i `audit_log`.

En testmaskin:

- larmar aldrig (offline, tyst, tom, gammal data från Awish, saknade köp, misslyckad sändning),
- står aldrig under Kräver åtgärd, i Fyll på, i Dagens rutt eller i Att göra,
- räknas inte som i drift ("1 i drift", "Alla N automater", målet Automater i drift,
  menyns räknare) och inte i vinstlistan, omdömet, "tappar ca X kr vinst/dag" eller prognoserna,
- syns i listan på Automater med den grå etiketten "Testmaskin" i stället för status och omdöme.

Köp som görs medan automaten är testmaskin blir **testköp** (`orders.test_purchase_at`, samma
regel som "Markera som testköp" i Order), satt av databasen när ordern sparas (triggern
`t12_test_machine`). De syns i Order med etiketten "Testköp" och på automatens egen sida, men
räknas inte i intäkt, vinst, butikens andel, avräkning, utbetalning, bokföring, rapporter eller
Hem, och ger ingen notis "Sålt: …". Lagret dras som vanligt (packet har lämnat automaten). Köp
från tiden innan automaten blev testmaskin ändras inte, och ett köp som blivit testköp blir
inte vanligt igen när testmaskinen slås av: ägaren kan ångra enskilda testköp i Order.

Larm som är öppna när automaten blir testmaskin stängs tyst av nästa körning av larmjobbet
(ingen "löst"-avisering). Vndy-varor utan titel i en testmaskin står inte i Att göra.

Utan att logga in i appen: GitHub → Actions → **Testmaskin** → Run workflow. Välj miljö
(development eller production), skriv organisationens id eller slug och automatens kod, och
välj `on` eller `off`. Flödet kör `scripts/db/set-test-machine.ts` med miljöns `DATABASE_URL`
(samma hemlighet som `migrate.yml`). Organisationen och koden måste träffa exakt en automat,
annars ändras inget. Production bara från grenen `main`. Lokalt:
`npx tsx scripts/db/set-test-machine.ts --org <id eller slug> --code <kod> --value on`.
Ändringen loggas i `audit_log` utan aktör (skriptet kör utan inloggad användare); se
GitHub-körningen för vem som startade den.

## Påfyllare i butiken (QR-kod och PIN-kod)

Personal i en butik kan få ett eget konto som bara fyller på deras automat (rollen
`machine_refiller`, migrationerna `20261228000000_butikspafyllare_roll.sql` och
`20261228000100_butikspafyllare.sql`).

**Skapa kontot (ägare eller admin):** Automater → automaten → kortet _Påfyllare i butiken_ →
_Lägg till påfyllare_ → Namn, Mobilnummer, bocka för automaterna → _Skapa konto_. PIN-koden
visas en gång tillsammans med kontots QR-kod (`<appens adress>/m/<hemlig nyckel>`). _Skriv ut
QR-koden_ och sätt den på automaten; _Kopiera meddelande_ ger ett sms att skicka till personen.

**Personen:** skannar QR-koden och skriver bara PIN-koden (nyckeln sparas i en httpOnly-cookie
på telefonen). Utan QR-koden: `/m` och mobilnummer + PIN-kod. Väljer sedan en egen PIN-kod och
kommer till `/pafyll`: en skärm med antal att lägga i per pack, _Klart_ och
_Ångra_ (30 minuter). Inga priser, ingen försäljning, inga andra automater.

**Hantera:** på samma kort: _Ny PIN-kod_ (låser upp ett låst konto och loggar ut telefoner som
var inloggade; ett avstängt konto förblir avstängt), _Skriv ut ny QR-kod_ (ny nyckel, den gamla
QR-koden slutar gälla direkt), _Stäng av_ / _Slå på_ och _Ändra automater_. Raden syns inte under
Inställningar → Användare och kan inte tas bort därifrån (databasen nekar). Inte i Enkel vy.

**Säkerhet:**

- PIN-koden sparas bara som scrypt-hash och QR-nyckeln (32 slumpade byte) bara som sha256 i
  `private.phone_logins` (ingen klient kan läsa tabellen). Var 5:e fel låser 15 minuter, från
  10 fel ett dygn i taget (ägaren låser upp med _Ny PIN-kod_); under 10 fel glöms fel som är
  äldre än ett dygn. Dessutom 10 försök per IP och 5 per konto per 15 minuter.
- Ny PIN-kod och avstängning tar bort användarens sessioner i `auth.sessions` och sätter
  `sessions_valid_after`: en äldre token nekas i databasen (`iat`) och av servern
  (`sessionIsLive`).
- En påfyllare kan inte skapa en egen organisation (`create_organization` /
  `create_first_organization` svarar BL062).
- Sessionen är en vanlig Supabase-session för en egen användare (`tel-…@binderlab.invalid`,
  kan inte logga in med e-post). Kontot gäller 90 dagar efter senaste användning; avstängt
  spärras direkt i databasen (`private.staff_active`) och användaren bannas i Supabase.
- Rollen finns i ingen tabellpolicy: allt går genom `staff_my_machines()`,
  `staff_fill_data()` och påfyllningsfunktionerna, som kontrollerar automaten
  (`membership_machines`). Testerna: `test/db/butikspafyllare.test.ts`.

**Var packen tas från:** sätt automatens _Fylls på från_ (Vårt lager) till butikens eget lager
och flytta dit packen som skickas. Påfyllningarna dras då därifrån. Räcker det inte sparas
påfyllningen ändå, utan uttag, med noteringen "Butikens lager räckte inte – kontrollera
lagret". Utan eget butikslager spåras butikens påfyllningar inte i något lager.

## Utbetalningar från Nayax

Pengar → Utbetalningar (`/pengar/utbetalningar`, ägare och admin) säger exakt vem som ska ha
vad av varje klumpsumma från Nayax: butikerna (eller bolaget som äger dem), partnern
(inköpet tillbaka + andelen av vinsten), momsen att spara och det som blir kvar till ägaren.

- **Lägg in:** ladda upp rapporten (CSV, Excel, PDF eller foto) eller skriv in dag och
  belopp. Okända kolumner får ett kolumnsteg som kommer ihåg filen. Ett foto eller en skannad
  PDF läses av AI (`AI_PAYOUT_MODEL`, samma nyckel och månadstak som assistenten, högst 20
  per dygn, aldrig i demon i produktion); inget sparas förrän ägaren trycker "Stämmer, spara".
- **Period:** står den inte i rapporten räknar appen ut den: dagen efter den senast täckta
  dagen och framåt, tills det vi väntar oss (försäljning − återbetalningar − beräknad
  kortavgift) ligger närmast beloppet. Antagandet står på utbetalningen.
- **Regeln** (`src/domain/payout-split.ts`): vinst = belopp − butikernas andel − vårt inköp −
  momsen att spara − återbetalningar ägaren gjort själv (Inställningar: "Återbetalningar till
  kunder", standard "Jag betalar själv"); partnern = inköpet + andelen av vinsten (avkortat till helt öre); ägaren
  får resten. Raderna blir alltid exakt beloppet. Butikens andel räknas med samma uträkning
  som månadsavräkningen. Partneravtalet och momsläget ställs in under Inställningar →
  Partneravtal (standard: moms "Automatiskt", som bokföringen).
- **Betala:** "Markera som betald" för en butik skapar en vanlig butiksbetalning kopplad till
  raden, så att månadsavräkningen blir betald med betalningarna och butiken ser den i
  portalen. Det butiken har kvar räknas mot ALLA dess betalningar och avräkningar, även de
  som gjorts under Butiker → Utbetalning: inget betalas två gånger. Första betalningen låser
  uträkningen, och allt före den. När månadens avräkning finns och alla
  dagar i månaden är täckta läggs skillnaden som "Justering" på nästa utbetalning, så att
  summan för månaden blir exakt avräkningen. "Ladda ner betallista" ger en CSV för banken.
- **Varje natt** (`/api/cron/larm`): utkasten räknas om, saknade sammanfattningar skrivs, utkast
  äldre än 30 dagar tas bort och obetalda belopp påminns om efter `payout_reminder_days`
  dagar (larmet `payout_unpaid` i Att göra och som notis).
- **Om något ser fel ut:** öppna utbetalningen och "Varför?" på raden. Ett nytt inköpspris
  räknar om obetalda utbetalningar direkt; en betald utbetalning ändras aldrig, skillnaden
  för partnern och momsen läggs som "Rättelse" på nästa utkast (butikerna rättas mot
  månadsavräkningen). Fel utbetalning: ångra betalningarna (notisen eller raden) och arkivera
  utbetalningen på Ekonomi. Databasen stoppar arkivering så länge något är betalt från den,
  eller en senare utbetalning är betald; en ny utbetalning före en betald går inte heller.
- **Start:** "Utbetalningar från och med" (Inställningar → Partneravtal). Organisationer som
  hade utbetalningar när funktionen kom in börjar den dagen; äldre utbetalningar räknas inte
  och syns inte som att betala.
- **Filer:** högst 10 MB och 20 000 rader; Excel kontrolleras mot zip-bomber innan den läses.
  Efter kolumnsteget sparas bara de valda kolumnerna, och filens rader tas bort när
  utkastet sparas eller kastas. En sammanställning med flera utbetalningar läggs in en i
  taget ("1 av 3 – Stämmer, nästa"); en rad "Totalt"/"Summa" räknas aldrig.

## SIE-filen till Fortnox (mejlas av sig själv)

Ekonomi → Bokföring → "Skicka till Fortnox av sig själv": adressen hos SIE-importen och första månaden. Jobbet
`/api/cron/bokforing` (en gång per dygn) mejlar filen när månaden är slut och paketet är klart. Månaden står sedan som
skickad. Inställning och variabler: docs/miljoer.md, Ekonomi.

| Raden under månaden                           | Betyder                                                                | Gör                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| "SIE-filen mejlas … vid nästa körning"        | Paketet är klart, nattens körning har inte gått än                     | Inget, eller "Skicka SIE-filen nu"                                                     |
| "SIE-filen mejlas … när kostnaderna är klara" | Paketet är preliminärt (order utan inköpspris hos en vinstdelad butik) | Lägg in inköpspriserna                                                                 |
| "SIE-filen mejlades till Fortnox 2 jan."      | Mejlet lämnade appen                                                   | Inget. Kontrollera i importtjänsten att filen togs emot                                |
| "SIE-filen kunde inte mejlas: …"              | Brevlådan nekade (t.ex. fel applösenord)                               | Rätta felet, titta i Fortnox att verifikatet saknas, "Skicka SIE-filen igen"           |
| "Oklart om SIE-filen kom fram"                | Körningen avbröts mitt i utskicket                                     | Titta i Fortnox. Saknas verifikatet: "Skicka SIE-filen igen". Finns det: gör ingenting |

- **Inget skickas två gånger av sig självt.** Efter ett fel eller ett avbrott väntar månaden på ägarens tryck, eftersom
  ett verifikat som bokförs dubbelt är värre än ett som dröjer.
- **Mejlad är inte samma sak som bokförd.** Appen vet att mejlet lämnades, inte vad importtjänsten gjorde med filen.
  Första gången: kör importtjänsten i testläge eller med manuellt godkännande.
- **Ändras siffrorna efteråt** visas "Ändrad sedan den skickades". Filen mejlas inte igen; bokför skillnaden för hand.
- **Månader före startmånaden** och månader som markerats som skickade för hand mejlas aldrig.
- **Importera inte samma månad för hand** (månadspaketets SIE-fil) när den har mejlats.

## E2E-tester

Sex flöden plus felövervakningen går genom webbläsaren med Playwright-biblioteket (inte
`@playwright/test`) och vitest mot en körande server:

| Fil                 | Flöde                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `01-inloggning`     | fel och rätt lösenord, rollen i kontomenyn, utloggning, läsaren når inte Datakällor                                                                                                  |
| `02-import`         | körningens orderlista: förhandsvisning, 12 nya order, ordern under Order, andra gången 0 nya                                                                                         |
| `03-pafyllning`     | påfyllaren på 375 px: registrera, nytt saldo, ingen ekonomi (och Lönsamhet, Ekonomi, Inköpspriser, Rapporter skickar vidare)                                                         |
| `04-prisandring`    | nytt inköpspris: Lönsamhet och Hem (seedens fasta period i adressen) ändras, ändringsloggen                                                                                          |
| `05-rapportutskick` | mottagare, utkast, godkännande (PDF), utskick, mejlet i utkorgen med PDF och hälsning; mottagaren pausas efteråt                                                                     |
| `06-felovervakning` | framkallat databasfel i `/api/cron/larm` och i en import genom gränssnittet: larm på Drift och i Att göra, påfyllaren ser det inte (375 px, mörkt), nästa körning stänger jobblarmet |
| `07-fyll-pa`        | Fyll på på iPhone 15 (Playwrights `devices["iPhone 15"]`): automaten med tomma fack först, −, Klar, toasten "Sparat – …", vårt lager och automaten i databasen                       |

Varje test kontrollerar att sidan inte haft sidfel eller konsolfel (t.ex. Reacts
hydreringsfel), utom en kort lista kända och ofarliga (`ALLOWED_CONSOLE_ERRORS` i
`e2e/support/browser.ts`). Inga väntetider utan villkor.

Servern under test ska ha en egen databas, eftersom testerna ändrar data:

```sh
# 1. En egen server: kopierar arbetskatalogen till ../binderlab-e2e (egen .env.local med
#    DATABASE_URL=…/binderlab_e2e, CRON_SECRET och MAIL_PROVIDER=outbox) och startar
#    next dev på 3210. Förra kopians kod tas bort först, så borttagna filer inte testas.
npm run e2e:server

# 2. Testerna (E2E_RESET=1 återställer och seedar binderlab_e2e först):
E2E_DATABASE_URL=postgres://postgres@127.0.0.1:54322/binderlab_e2e \
E2E_CRON_SECRET="$(grep ^CRON_SECRET= ../binderlab-e2e/.env.local | cut -d= -f2)" \
E2E_OUTBOX_DIR=../binderlab-e2e/.data/outbox E2E_RESET=1 \
npm run test:e2e
```

| Variabel             | Vad                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `E2E_DATABASE_URL`   | Databasen som servern använder (krävs): lokal, "e2e" eller "test" i namnet, inte den i `.env.local` |
| `E2E_BASE_URL`       | Serverns adress (standard `http://localhost:3210`; port 3200, den vanliga dev-servern, vägras)      |
| `E2E_CRON_SECRET`    | Serverns `CRON_SECRET`, för att köra larmjobbet (i CI samma som `CRON_SECRET`)                      |
| `E2E_RESET`          | `1` = återställ och seeda databasen före testerna                                                   |
| `E2E_OUTBOX_DIR`     | Serverns utkorg för mejl (standard `.data/outbox`)                                                  |
| `E2E_SCREENSHOT_DIR` | Skärmbilder (standard `.data/e2e`)                                                                  |
| `E2E_TIMEOUT_MS`     | Väntetid per steg (standard 60 000; dev-servern kompilerar vid behov)                               |

Skydden i `e2e/global-setup.ts` och `e2e/support/fixture.ts`:

- Databasen måste vara lokal, ha "e2e" eller "test" i namnet och får inte vara samma som
  `DATABASE_URL` i `.env.local`; `E2E_RESET=1` raderar den annars inte.
- Servern måste använda den databasen: påfyllaren får ett nytt lösenord för varje körning och
  loggar in innan testerna börjar. Läser servern en annan databas stoppas körningen med ett
  tydligt fel.

**Data mellan körningar.** CI börjar alltid från en nyss seedad databas. Lokalt går testerna
att köra flera gånger mot samma databas utan att den försämras: importen använder körningens
egen orderlista (12 rader ur seedens CSV med nya ordernummer) i den fasta källan "E2E-import",
priset ersätter samma dags pris, mottagaren pausas efter utskicket, felen tas bort efter testet.
Varje körning lägger alltså till 12 order, 3 misslyckade importrader, ett pris, en rapportversion
och en pausad mottagare. Kör med `E2E_RESET=1` när du vill börja om.

**Kopian i `../binderlab-e2e`.** `node_modules` är hårda länkar till projektets (Turbopack
följer inte en symlänk utanför projektet), och länkas om när `package-lock.json` ändrats. Kör
aldrig `npm install` i kopian: det skriver i projektets filer.

Paketet `playwright` är inte ett beroende: lokalt finns det globalt, i CI installeras det i
jobbet `e2e` (`.github/workflows/ci.yml`), som återställer och seedar en Postgres-container,
startar servern på 3210 och laddar upp skärmbilder, utkorg och serverlogg. CI-jobbet kör
`next dev`: dev-inloggningens spärr stoppar den i ett produktionsbygge (`next start`), och
bygget kontrolleras av jobbet `build`. Jobbet har inte körts på GitHub än; första körningen
kan behöva längre `E2E_TIMEOUT_MS` eller `testTimeout` (300 s) om dev-servern kompilerar
långsamt.

### "Error in the HTTP2 framing layer" på bokföringen, kontrollen och veckan (dec. 2026)

pg_net (libcurl) återanvände anslutningen från Awish-synken (*/5) när jobbet gick två minuter
efter den: servern hade stängt den oanvända anslutningen, och anropet nådde aldrig appen
(ingen `<jobb>:run`-rad, ingen kontrollrad). Alla lyckade anrop kom efter ett misslyckat
Awish-anrop. Jobben går därför fyra minuter efter synken (:39, :54, :09), när libcurl öppnar
en ny anslutning (20270109000300_cron_tider_efter_awish.sql). Ett nytt jobb i pg_cron ska
inte läggas 1–2 minuter efter ett annat anrop till appen.
