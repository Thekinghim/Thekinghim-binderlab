# Nayax: köpen från kortläsaren

Awish registrerar inte alla köp (sedan 4 dec. 2026). Kortläsaren (Nayax) drar pengarna för varje köp, så Nayax
är facit för **betalda** köp. Appen läser in köpen från Nayax och lägger till dem som Awish saknar, utan att
räkna något köp två gånger. Awish är fortfarande källan för saldot i facken och för titeln.

Koden: `src/server/nayax/` (`parse.ts` filen, `match.ts` avstämningen, `reconcile.ts` inläsningen,
`lynx.ts`/`lynx-sync.ts` API:t, `login.ts`/`login-sync.ts` inloggningen, `manage.ts` behörighet). Databasen:
`20270105000000_nayax_kalla.sql`, `20270105000100_nayax.sql` och `20270105000200_nayax_inloggning.sql`.

## Ladda upp en fil (ägare och admin, också från telefonen)

**Datakällor → kortet "Nayax (kortläsaren)" → "Ladda upp köp från Nayax" → välj filen → "Läs in köpen".**
Raden "Awish saknar N köp i dag" på Hem och i Att göra länkar hit (`/datakallor#nayax`).

I Nayax Core: Reports → Transactions (eller Dynamic Transaction Monitor) → välj period → Export → Excel eller CSV.

- **Format:** `.xlsx` eller CSV (`.csv`, `.txt`, `.tsv`; avgränsare `,` `;` tab eller `|` gissas; UTF-8, UTF-16
  eller Windows-1252). `.xls`, PDF och filer över 4 MB nekas med ett svenskt besked.
- **Rubrikraden** söks bland de första 20 raderna (rubriker och rader över tabellen hoppas över). Engelska och
  svenska namn, stora/små bokstäver och skiljetecken spelar ingen roll. Kolumnerna som används:
  transaktions-id, automatens id/namn/serienummer/enhet, avräknat belopp (`Settlement Value`, annars `Paid`/
  `Amount`/`Belopp`, sist auktoriserat belopp), valuta, tid (GMT-kolumnerna först, annars lokal tid i
  organisationens tidszon), status, produkt (`Product(Name,Code)` delas i namn och fack), betalsätt.
  Hela listan: `FIELD_ALIASES` i `parse.ts`.
- **Belopp:** SEK, decimalkomma eller decimalpunkt, tusentalsavgränsare och "kr" tolereras. Har varje belopp i
  filen exakt tre decimaler (`79.000`, `129,500`) är det kronor, inte tusental.
- **Förskjutna tider:** stämmer filens köp med Awishs order (samma automat och belopp, högst 3 min isär) klart
  bättre när tiderna flyttas hela timmar (±1–3 h: lokal tid i en GMT-kolumn, sommartid) nekas hela filen med ett
  besked, så att inga köp räknas dubbelt (`refuseShiftedTimes` i `reconcile.ts`; minst 3 träffar och minst
  dubbelt så många + 2 som utan förskjutning).
- **Datum:** dag först eller månad först avgörs en gång för hela filen; går det inte att avgöra antas dag först
  och en varning visas.
- **Bara avräknade köp räknas:** nekade, avbrutna och okända statusar, 0 kr, annan valuta än SEK och summarader
  hoppas över (räknas i sammanfattningen). Saknas transaktions-id byggs ett ur automat, tid, belopp och ordning.
- **Återbetalningar** (status refund/återbetald eller negativt belopp): köpet markeras som återbetalt och räknas
  inte. Är köpet redan inläst och räknat visas det i sammanfattningen ("kontrollera dem i Order"); ordern ändras
  inte automatiskt.
- **Samma fil igen** (eller en överlappande period): varje transaktion sparas en gång per datakälla
  (`nayax_transactions`, unik på transaktions-id). Sammanfattningen säger "N köp var redan inlästa".

Sammanfattningen efter uppladdningen: nya köp och belopp, köp som fanns i Awish, köp som ersatte ett uppskattat köp
från saldot, köp utan känd vara, köp som väntar på automat, återbetalda, uppskattade köp som Nayax inte har, rader
som inte räknades.

## Automaterna

Nayax automater sparas i `source_machines` för datakällan "Nayax" (`provider = 'nayax'`, en per organisation).
En ny automat kopplas automatiskt när den känns igen: automatens kod (t.ex. `BL-002`) i något av Nayax fält, Awishs
maskinnummer i något fält, eller exakt samma namn. Annars väntar köpen i kön under **Koppla automater** på
Datakällor; när automaten kopplas där stäms de väntande köpen av direkt.

## Avstämningen (`match.ts`, `reconcile.ts`)

För varje nytt avräknat köp med känd automat, i ordning:

1. **Awishs order finns:** samma automat, samma belopp, högst 3 min isär, en mot en (närmast först). Inget nytt
   skapas; köpet markeras `matched_awish`.
2. **En preliminär order från saldot väntar** (datakällan "Saknade köp (från saldot)"): samma automat, tiden i
   `[stock_gap_from − 10 min, ordered_at + 10 min]`, samma belopp eller samma titel (en annan känd titel räknas
   inte). Nayax-köpet blir en order med den preliminära orderns titel och `t45_stock_gap_replace` ersätter den
   preliminära (samma mekanism som när Awishs order kommer sent). Status `replaced_gap`.
3. **Annars en ny order** i datakällan "Nayax" (`status = 'created'`), kort, beloppet och tiden från Nayax.

**Automater med Egen app** (`KIOSK_SELLS` i `reconcile.ts`, före stegen ovan): ett köp i en automat medan
försäljningen lästes från automatens egen app blir ingen order från Nayax. Köpet sparas med `status = 'kiosk'`
(utbetalningen stäms av mot det), och ordern kommer från automaten (`docs/automat-api.md`). Skickade automaten Nayax
transaktions-id med köpet pekar `order_id` på automatens första order för köpet. Fönstret är per enhet: från
`kiosk_devices.orders_from` (ägaren: "Börja läsa försäljning från automaten" under Styrning) och, för en spärrad
enhet, till och med det sista köpet som servern räknade in från den (`orders_until`, satt vid spärren). Köp före
`orders_from` och köp som en spärrad enhet aldrig hann skicka blir vanliga Nayax-order; spärren gör redan markerade
köp efter `orders_until` till `pending` igen, och nästa avstämning gör order av dem. Inget köp räknas alltså två
gånger eller tappas. `public.preliminary_stock_gaps` hoppar över Nayax-order i samma fönster. Ett köp från automaten
som inte gick att räkna in (parkerat, syns under Styrning → Logg) blir varken order från automaten eller från Nayax
förrän ägaren räknar in det igen.

**Titeln** (`title_source`): från Awishs order eller den preliminära ordern; annars produktnamnet i Nayax om det
känns igen (titel eller alias); annars priset, men bara när exakt en titel har det priset i automaten
(`machine_sale_prices`); annars ingen titel ("Okänd vara (Nayax)" i Order). En order utan titel räknas i
försäljningen men drar inget ur lagret förrän Awishs saldo visar vilken vara det var: när saldot för en titel
sjunker i automaten får den äldsta Nayax-ordern utan titel med samma pris (efter förra läsningen) titeln
(`title_source = 'drop'`), i stället för en ny preliminär order.

Avstämningen och Awish-synken tar samma rådgivande lås per organisation (`binderlab:nayax-match:<org>`), så de
missar inte varandra.

## När Awishs order kommer efter Nayax

Triggern `t44_nayax_replace` på `orders` (alla vägar in: synken, CSV, kön): en Awish-order med automat som har
samma belopp som en räknad Nayax-order i samma automat, högst 3 min isär (närmast först, en mot en), ersätter
Nayax-ordern precis som en preliminär order från saldot: Nayax-ordern får `replaced_by_order_id` och
`test_purchase_at` (räknas inte), dess försäljningshändelse tas bort och Awishs order (med titeln) drar packet.
Köpet räknas och dras ur lagret en gång. **Stängd månad:** Nayax-ordern står kvar och Awishs sena order får
`test_purchase_at` i stället.

## Lagret

- En Nayax-order med titel får sin försäljningshändelse (−1) vid Nayax tid (`t50_sale_event`), som alla order.
- Ersätter den en preliminär order tas den preliminära händelsen bort (t45); en inventering mellan tiderna räknar
  som förut.
- **Inga preliminära order när Nayax täcker automaten:** har Lynx API hämtat köpen de senaste 10 minuterna och är
  automaten kopplad skapar Awish-synken inga "saknade köp från saldot" där (Nayax har dem). Skillnaden blir en
  vanlig inventering. Med bara filuppladdning skapas preliminära order som förut, och filen ersätter dem.
- Stängda månader ändras aldrig: en ny order i en stängd månad blir en sen order som alla andra.
- **Köp som Awish saldo inte har visat** (`UNSEEN_BY_AWISH` i `reconcile.ts`): en Nayax-order som inte ersatte en
  preliminär order från saldot och inte fick titeln av en minskning, en `nayax-bild:…`-order, och Awishs sena order
  som ersatt en sådan Nayax-order. Står Awish fack still (som sedan 2026-12-04) visar Awish fler pack än saldot
  efter de köpen. Två regler i Awish-synken (`src/server/awish/stock.ts`), båda de senaste 7 dagarna
  (`AWISH_CATCH_UP_DAYS`):
  - **Ingen påhittad påfyllning:** skillnaden upp till antalet sådana köp efter senaste inventeringen
    (`salesUnseenByAwish`) dras inte ur vårt lager som "Awish-påfyllning". Inventeringen skrivs som förut (Awish
    antal; "Preliminärt saldo" i `docs/berakningar.md` visar saldot minus köpen).
  - **Awish kommer ikapp:** sjunker Awish saldo senare för titeln förklaras minskningen först av sådana köp som en
    inventering redan skrivit över (`overwrittenSalesUnseenByAwish`), sedan av Nayax-köp utan titel med samma pris
    (de får titeln). Bara resten blir preliminära order. Köpen räknas alltså en gång.

## Nayax API (Lynx), automatiskt

**Datakällor → Nayax (kortläsaren) → "Nayax API (automatiskt var femte minut)" → klistra in token → "Spara
token" → "Testa anslutningen".**

Token: Nayax Core → ditt namn uppe till höger → Account Settings → Security and Login → User Tokens → Add Token →
Lynx Token. Lynx API kan behöva slås på av Nayax support för kontot.

- Token sparas i Vault (`public.nayax_save_token`, ägare och admin; hemligheten `<org>/nayax:<datakälla>`). Bara
  de fyra sista tecknen syns (`config.nayax.token.tokenLast4`). Servern läser den med
  `private.nayax_read_token` (bara systemrollen).
- Cron-rutten `/api/cron/awish` (var femte minut) hämtar först Nayax (högst 10 s): automaterna
  (`GET /operational/v1/machines`, sidor om 100) och de senaste köpen per automat
  (`GET /operational/v1/machines/{id}/lastSales`). Bara okända transaktions-id läses in, med samma avstämning som
  filen. Sedan körs Awish-synken med resten av tiden.
- Status i `data_sources.config.nayax.lynx`: `lastOkAt` (bara när varje automats köp hämtades; en hämtning som
  tidsgränsen avbröt sätter `lastPartialAt`), antal automater, eller `lastError`/`lastErrorKind`.
  Efter 429 (för många anrop) väntar hämtningen 5 min. Felmeddelanden innehåller aldrig token.
- "Hämta nu" kör samma hämtning direkt.
- `NAYAX_LYNX_BASE_URL` (miljövariabel) byter adressen, för tester och en låtsasserver. Standard:
  `https://lynx.nayax.com/operational`. Testerna använder `src/server/nayax/testing/fake-lynx.ts` och anropar
  aldrig Nayax.

## Nayax-inloggning (automatiskt)

För när ägarens Lynx-token ger 403 (användaren saknar Lynx-rollen) och ingen vill ladda upp filer: appen loggar in
hos Nayax med ägarens eget användarnamn och lösenord och hämtar köpen var femte minut.

**Datakällor → Nayax (kortläsaren) → "Nayax-inloggning (automatiskt)" → användarnamn och lösenord → "Spara och
testa inloggning".** Under knappen syns läget (vilken väg som fungerar, senaste inloggning, senaste hämtning,
stoppad eller inte) och utfallet per väg (Lynx, Nayax-appen). "Testa inloggning" provar de sparade uppgifterna igen,
"Stoppa" stoppar hämtningen, "Ta bort inloggningen" tömmer hemligheterna.

**Ägarens test** (`testNayaxLogin` i `login-sync.ts`), ett försök per väg och knapptryck:

1. Lynx: `POST https://lynx.nayax.com/operational/v1/signin` med `{usr, pwd}` (ett anrop). Fel uppgifter ger
   HTTP 200 `{"ok":false,"minutesToUnlock":0}`. Ett lyckat svar är inte dokumenterat: token söks i nycklarna
   `token`/`accessToken`/`access_token`/`jwt` (också nästlat) och i svarshuvudet `Authorization`.
2. Med en token: `GET /v1/machines`. Fungerar det sparas vägen **`lynx-login`**.
3. Nayax-appen (MoMa): `POST https://moma-api.nayax.com/v1/auth/signin` med `{username, password}` (ett anrop),
   sedan `GET v1/machines`. Provas **bara** när Lynx gav 401/403 på automaterna, eller när Lynx svarade utan att
   neka uppgifterna (inget token, 404, 5xx, nätverksfel). **Aldrig** efter fel uppgifter, spärr, tvåsteg, captcha
   eller 429 från Lynx. Ett svar vars text säger fel uppgifter ("Invalid username or password", "Login failed" …)
   räknas som fel uppgifter också utan `ok:false`. Fungerar det sparas vägen **`moma`**.
4. Hämtningen direkt efter ett lyckat test loggar aldrig in igen (ger den 401 väntar den på nästa körning).
5. Fungerar ingen väg stoppas hämtningen (`halted`) med beskedet.

Ett nytt test nekas utan anrop när kontot är spärrat hos Nayax (`lockedUntil`, från `minutesToUnlock`; också med
samma användarnamn sparat igen), inom 30 s från förra försöket och medan en inloggning pågår (`signInLeaseUntil`).
Allt det kontrolleras atomiskt i databasen när försöket tas (dubbelklick, två flikar, "Stoppa" mitt i ett test,
nya uppgifter mitt i ett test). Försöket räknas direkt (`lastSignInAt`) och `lastSignInOk` blir `null` tills det är
klart: dör processen mitt i en inloggning loggar cron aldrig in automatiskt efteråt, ägaren testar igen.

**Hämtningen** (`pollAllNayaxLoginSources`, i `/api/cron/awish` efter token-hämtningen inom samma 10 s): bara
källor med en lyckad inloggning som inte är stoppade. Automaterna och de senaste köpen per automat via den sparade
vägen (Lynx `lastSales` eller MoMa `GET v1/machines/{id}/last-sales`), sedan samma inläsning som Lynx API
(`fetchAndImport` i `lynx-sync.ts`: bara okända transaktions-id per datakälla, samma avstämning mot Awish och
preliminära order). MoMa-fälten: `transactionId`, `machineId`, `productName`, `settlementValue` (annars
`authorizationValue` när `settled` är sant; `settled: false` räknas inte), `currencyCode`, `authorizationTime`
(UTC; `machineAuthorizationTime` bara med tidszon), produktkoden → fack (0 = A1, 1 = A2, 10 = A11, 20 = A21).
`config.nayax.login.lastOkAt` räknas som täckning precis som Lynx API (inga preliminära order från saldot).

**Automatisk inloggning** (aldrig annars):

- bara när sessionen har gått ut (JWT `exp`/`expiresIn`, eller 401) **och** förra inloggningen lyckades, inget är
  stoppat och ingen spärr gäller;
- högst en gång per 6 timmar (`lastAutoSignInAt`, kontrolleras atomiskt i databasen, så två körningar samtidigt
  loggar inte in två gånger). En körning som får 401 med en gammal session glömmer bara just den sessionen
  (`private.nayax_clear_session(källa, token)`), aldrig en ny som en annan körning nyss sparade;
- ett försök. Misslyckas det (fel uppgifter, tvåsteg, spärr, nätverk, vad som helst), eller ger den nya sessionen
  401, stoppas hämtningen (`halted`). Inga fler anrop till Nayax förrän ägaren trycker "Testa inloggning" eller
  sparar nya uppgifter.

Mellan två automatiska inloggningar (sessionen gick ut inom 6 timmar) görs inga anrop alls; kortet säger när nästa
automatiska inloggning tidigast görs.

**Tvåsteg, captcha, spärr:** kringgås aldrig. Svaret granskas efter `minutesToUnlock > 0`, nycklar som
`mfaRequired`/`otp`/`totp`/`twoFactor…` och texter om tvåstegsverifiering eller captcha (före en token i samma
svar). Beskedet: "Nayax kräver tvåstegsverifiering – be Nayax-supporten om API-behörighet."

**Hemligheter:** användarnamn och lösenord i Vault via `public.nayax_save_login` (ägare och admin; hemligheten
`<org>/nayax-login:<datakälla>`), sessionstoken i `<org>/nayax-session:<datakälla>`. Servern läser dem med
`private.nayax_read_login`/`private.nayax_read_session` (bara systemrollen). `config.nayax.login` har bara
användarnamnet och läget. Inga besked, loggar eller importnamn innehåller lösenord eller token.
`public.nayax_delete_login` tömmer båda hemligheterna.

`NAYAX_LYNX_BASE_URL` och `NAYAX_MOMA_BASE_URL` byter adresserna (tester). Testerna använder
`src/server/nayax/testing/fake-nayax-login.ts` och anropar aldrig Nayax.

## Vem ser vad

- **Ägare och admin:** kortet på Datakällor (också Nayax-inloggningen), `nayax_transactions` (RLS), etiketten "Från Nayax" i Order (detaljvyn
  säger att Awish saknade köpet, eller "Ersatt av Awish").
- **Läsare:** etiketten i Order (läser order som förut), inte kortet eller transaktionerna. Läsare kan läsa
  `data_sources.config` som förut (RLS), alltså användarnamnet till Nayax men aldrig lösenordet.
- **Påfyllare, butiker:** inget nytt. Butiken ser köpet som en vanlig försäljning i sin portal.
- **Demo:** kortet säger att kopplingarna är avstängda; uppladdning, token, inloggning och hämtning nekas.
- Assistenten: kolumnen `fran_nayax` i `assistant.orders`.

## Kända begränsningar

- Exakta kolumnnamn i Nayax Core-exporten är inte bekräftade mot en riktig fil; tolkaren är tolerant och nekar med
  ett svenskt besked när belopp eller tid/transaktions-id saknas.
- Hur många köp `lastSales` returnerar, token-livslängd och Lynx gränser för anrop är okända. Hämtas köpen sällan
  kan äldre köp missas; ladda då upp en fil för perioden.
- En preliminär order från saldot som Nayax inte har (under en period Nayax täcker) tas inte bort automatiskt; den
  räknas och visas i sammanfattningen.
- En titel gissad från priset kan bli fel om två varor byter pris.
- "Awish kommer ikapp" förbrukar inte köpen: inom 7 dagar förklarar samma köp från Nayax en senare minskning av
  samma titel i automaten igen, så att ingen preliminär order skapas för den. Köpet kommer då med nästa fil eller
  Lynx-hämtning (Nayax är facit), inte från saldot.
- Fylls automaten på medan Awish saldo står still och köp från Nayax väntar, dras bara skillnaden utöver köpen ur
  vårt lager.
- Nayax-inloggningen bygger på odokumenterade svar: Lynx lyckade inloggning och MoMa-API:t (nyckelnamnen i
  inloggningen, listornas form, fälten i köpen) är inte bekräftade mot riktiga Nayax. Koden läser svaren defensivt;
  ett okänt svar blir ett besked, inte en gissning.
- Lever sessionen kortare än 6 timmar blir det glapp i hämtningen (högst en automatisk inloggning per 6 timmar).
  MoMa `v1/users/renew-token` används inte (formen är okänd).
