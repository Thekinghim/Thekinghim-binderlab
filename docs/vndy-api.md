# Vndy som automatplattform

Vndy är en egen automatplattform (inte Awish). Binderlab läser Vndys integrations-API
(`https://api.vndy.se/api/v1`, Bearer-token, högst 120 anrop per 60 s) och behandlar
Vndy-automater som Awish-automater: köpen blir order, facken blir saldo, anslutningen och
hälsan syns under Drift och larmar som vanligt.

Koden: `src/server/vndy/`. Migreringar: `20270105005000_vndy_kalla.sql` (enum-värdet, egen
fil) och `20270105005100_vndy.sql` (tabeller, RLS, Vault, RPC:er). Båda får köras om.

## Vad som läses (bara GET)

| Vndy                              | Binderlab                                                           |
| --------------------------------- | ------------------------------------------------------------------- |
| `GET /me`                         | Kundnamn och behörigheter (Datakällor → Vndy)                       |
| `GET /machines`                   | `source_machines` i datakällan "Vndy", anslutning (`awish_*`)       |
| `GET /machines/{id}/slots`        | `vndy_lanes`, inventeringar (`stock_events` källa `vndy`), pris     |
| `GET /machines/{id}/transactions` | `vndy_transactions` och en order per pack (`orders`, provider vndy) |
| `GET /machines/{id}/diagnostics`  | Dörr, temperatur och öppna ärenden (Datakällor, Drift)              |

Köpen: `status=all`, `since=` och sidor med `before=nextBefore`. Varje köp (tradeNo) sparas en
gång per datakälla och varje pack blir en order (`tradeNo:slotNo:n`). De senaste 48 timmarna
läses om varje körning, eftersom Vndy ändrar status efteråt. `DISPENSED` och `COMPLETED` är
köp, `CANCELLED`, `REFUNDED`, `CHARGE_VOIDED` och `PAY_PENDING` är det inte. Belopp i öre, tider
i sekunder sedan 1970.

- `NEEDS_REFUND` (kortet drogs, minst ett pack kom inte ut): bara de utlämnade packen blir order
  (de första packen i köpets ordning, beloppet efter styckpriset; `vndy_transactions.delivered_units`).
  Antalet kommer från `unitsDelivered`, `deliveredAny: false` (inget pack) eller `owedNow` (öre som
  ska betalas tillbaka; bara när exakt ett antal stämmer). Fälten finns i Vndys adminvy ("Refund owed
  3/4"), men **integrations-API:t (v1) har inte skickat dem** (produktionen 11–15 dec. 2026: inget
  NEEDS_REFUND-köp fick ett antal). Okänt antal: köpet väntar (inga order, kortet visar "ska
  återbetalas") och läses om varje körning i högst 30 dagar, tills antalet syns eller Vndy satt
  slutstatus: `DISPENSED` ("Mark as delivered" i Vndy) ger alla pack, `REFUNDED`/`CHARGE_VOIDED`
  inga order. Återbetalningen efter ett känt antal gäller resten, så orderna står kvar.
- Rättelse (från 15 dec. 2026; 12–15 dec. räknades hela NEEDS_REFUND-köpet): ett räknat
  `NEEDS_REFUND` prövas om vid varje läsning. En order för ett pack som inte kom ut räknas inte
  längre (`test_purchase_at`, som ett återbetalt köp; `vndy_order_products.not_delivered_at`), och
  försäljningen tas tillbaka i saldot med en ny rad (`stock_events` adjustment +1, källan `vndy`,
  noteringen "Vndy: packet kom inte ut (köp …)", samma tid som försäljningen). Kommer packet ut ändå
  ångras rättelsen (−1, "kom ut ändå"). En order i en stängd månad ändras inte; köpet räknas i
  kortets "återbetalda eller inte utlämnade i en stängd månad" (`refund_open`). Migrering
  `20270110000000_vndy_ej_utlamnat.sql`.
- Belopp per pack: Vndys `finalPrice` är **radens summa** (styckpris efter kampanj × antal), inte
  styckpriset (bekräftat i produktionens köp). Styckpriset räknas fram (`vndyUnitPrices`); tidigare
  fördelades köp med olika antal per vara fel mellan packen (summan stämde).
- Ett köp som väntar läses om högst 30 dagar; sedan blir det `stale` (syns i kortet).
- Betalsättet `simulated` (testköp i Vndy) blir order markerade som testköp (ingen intäkt,
  packet dras ur saldot). En automat med `isSimulated` läses utan köp.
- Den första läsningen hämtar hela historiken. Installationens testköp har normalt
  betalsättet `simulated`; andra köp före kopplingen räknas som vanliga köp.

Facken: ett tomt svar (för en automat som hade fack) eller ett fack utan antal räknas inte;
inget räknas ner till 0. Påfyllning bara i Vndy (Vndy högre än saldot) blir en inventering och
dras ur automatens "Fylls på från" som för Awish (noteringen "Vndy-påfyllning …"). En ändring
i appen hålls kvar (högst 24 h) tills Vndy visar den, så att samma pack inte dras två gånger.

Synken körs i `/api/cron/awish` (pg_cron var femte minut) efter Nayax, med en egen tidsgräns.
Vakten (`src/analytics/watch/vndy.ts`) larmar när hämtningen står still eller svarar med fel.

## Sändning till Vndy: PÅ som standard

Efter en påfyllning, inventering, svinn eller ångra i appen (Fyll på, Lager, Att göra,
personalens /pafyll) skickas antalet i facken till Vndy (`src/server/vndy/push.ts`). Beskedet säger "Sparat och
skickat till Vndy (N fack)", eller att det inte gick fram och att appen försöker igen.
`VNDY_PUSH_ENABLED=false` (eller `0`, `off`, `no`, `nej`) stänger av sändningen; då säger
beskedet "Vndy uppdateras inte härifrån – fyll i antalet i Vndy också", och en påfyllning i
appen hålls kvar tills Vndy visar den (högst 24 timmar).

### Skrivanropet (bekräftat mot riktiga Vndy 2026-12-06)

```
PUT /machines/{machineId}/slots/{slotNo}/stock
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: <8–128 tecken av A–Z, a–z, 0–9, _ och ->

{"quantity": <heltal 0–999>, "expectedQuantity": <antalet vi läste>}
```

| Svar | Kropp                                                                   | Binderlab                                       |
| ---- | ----------------------------------------------------------------------- | ----------------------------------------------- |
| 200  | `{quantity, previousQuantity, state: "stored", catalogRefresh, …}`      | Facket skrivet (svaret ska matcha anropet)      |
| 409  | `{error: "quantity_changed", currentQuantity}`                          | Facket ändrades (köp): läs om och räkna om      |
| 400  | `{error: "invalid_quantity"}` / `{error: "idempotency_key_required"}`   | Felaktigt anrop: skickas aldrig om (`rejected`) |
| 429  | skrivgränsen (30 per 60 s, `ratelimit-*`-huvuden, skild från läsningen) | Väntar till nästa försök                        |

- **Alltid jämför-och-sätt.** `expectedQuantity` skickas alltid. Token har också
  `lanes:overwrite` (skulle tillåta att utelämna det), men Binderlab skriver aldrig över utan
  jämförelse.
- **Antalet kontrolleras före anropet**: heltal 0–999, annars skickas inget. En titel vars mål
  blir över 999 i ett fack skickas inte alls: automaten väntar (`rejected`, "Antalet för … blir
  över 999 …") och saldot står kvar tills antalet rättats.
- **En sändning i taget per automat** (lånet i `private.vndy_push_locks`, högst 10 min). En
  andra sändning (Fyll på, Försök igen, cron) väntar upp till 15 s på den första; annars svarar
  den "En annan sändning till Vndy pågår" och cron tar automaten strax.
- **Bara det som ändrats i appen skrivs.** Planen tar bara titlar med ändringar i appen som
  Vndy inte har fått (påfyllning, inventering, svinn, ångra; `unsentVndyChanges` i
  `src/server/vndy/stock.ts`). En titel som bara ändrats hos Vndy (någon fyllde på i Vndys
  egen admin) rörs aldrig; nästa läsning tar in den som vanligt. Planen låser automatens
  lagerplats medan saldot läses och sparar den högsta händelsen (`vndy_pushes.planned_seq`):
  en ändring som sparas medan sändningen pågår är inte skickad, hålls kvar och skickas i nästa
  sändning.
- **Målet per titel** (`vndyTitleTarget` i `src/server/vndy/plan.ts`), fördelat på titelns fack:
  - inventering: det räknade antalet (saldot, med köp som lästs in efter inventeringen avdragna);
  - annars Vndys antal nu + ändringarna i appen, minus det som redan skrivits för dem (i den här
    sändningen och i sändningar som inte gick hela vägen), men aldrig förbi saldot och aldrig
    åt andra hållet (en påfyllning sänker aldrig Vndy, svinn höjer aldrig). Ett köp som
    Binderlab inte läst in än står därför kvar, och en påfyllning som redan finns i Vndy (en
    samtidig sändning, en skrivning som gick fram utan svar, eller någon som också fyllt i den
    i Vndy) läggs aldrig till en gång till.
- **Idempotency-Key** är densamma för samma försök: sändningens id (raden i `vndy_pushes`),
  facket, det gamla och det nya antalet och försöket (`bl_<id>_<fack>_<från>_<till>_<försök>`).
  Svarar Vndy inte (timeout, bruten anslutning) skickas samma anrop med samma nyckel en gång
  till: gick det första fram svarar Vndy samma 200 utan en andra skrivning. En senare sändning
  har alltid nya nycklar: den läser facken på nytt, och `expectedQuantity` stoppar en skrivning
  som redan gått fram (en gammal nyckel skulle kunna ge ett gammalt 200 utan att något skrevs).
- **409 (oftast ett köp under sändningen).** Köpen och facken läses om (köpet blir en order och
  dras från saldot) och planen görs om med samma regel (det som redan skrivits i sändningen är
  avdraget), en gång, med nya nycklar. Ett andra 409 lämnar automaten väntande ("Facket ändrades
  i Vndy igen under sändningen"), och cron försöker igen om 5 minuter med en ny läsning.
- **Skrivgränsen** (30 per 60 s): klienten räknar skrivningarna (och läser `ratelimit-remaining`
  / `ratelimit-reset`) och slutar innan gränsen; cron delar en klient per token i hela körningen.
  Det som inte hinns med väntar till nästa försök.

### Väntande sändningar

Utfallet sparas i `vndy_pushes` (facken från och till, inga kronor). Gick det inte fram försöker
cron (`/api/cron/awish`) igen efter 5, 10, 20, 40 och 60 min (saknad adress, nekad behörighet
eller nekat anrop: 60 min; efter 429 minst Vndys väntetid), högst ett dygn.

En sparad påfyllning eller inventering markerar automaten som väntande direkt (`error_kind`
`pending`, nytt försök om 2 min) innan appen skickar antalet i nästa anrop. Stängs telefonen
före sändningen tar cron den. Cron tar också automater med ändringar som ingen sändning har
planerats efter (äldre än 2 min), t.ex. om en annan sändning pågick. Svinn och ångra i en
Vndy-automat skickas direkt (Vndy kan sänkas; annars skulle nästa läsning efter
kvarhållningen räkna de gamla packen som en påfyllning och dra dem ur lagret). Under tiden:

- påfyllningen hålls kvar i saldot: Vndys gamla antal skriver inte över den;
- kortet Vndy under Datakällor visar "Väntar: antalet gick inte fram till Vndy …" per automat,
  med **Försök igen** (ägare och admin; `retryVndyPush`);
- vakten larmar (`vndy:push:<källa>`, kritisk) när en automat har väntat i mer än 30 min, och
  larmet syns på Drift och i Att göra. Det stängs när sändningen gått fram;
- Fyll på visar automaten som väntande (`public.vndy_push_pending`, ägare, admin och
  påfyllare, som `awish_push_pending`; en färsk `pending`-rad visas inte de första 5 min) med
  Försök igen. `retryAwishPush` går till Vndy för en Vndy-automat, och "försök alla" tar också
  Vndy-automaterna. Texterna säger "automaten", inte Awish.
- en automat som kopplats bort från källan räknas inte (vakten, kortet, Fyll på).

Behörigheten `slots:write:stock` krävs när sändningen är påslagen (kortet säger till om den
saknas).

## Fackvakt: kapacitet, räknestatus och historik per fack

Migrering `20270107000000_fack_vakt.sql`, koden `src/server/vndy/lane-model.ts` (regler),
`lane-history.ts`, `lane-settings.ts` och `lanes-view.ts`.

- **Kapacitet.** Vndy vet inte hur många pack som får plats i ett fack. Ägaren, admin eller
  påfyllaren skriver in den per fack (automatens sida → Lager → "Fack i Vndy", eller Fyll på →
  "Ändra fack", `/fyll-pa/<automat>/fack`). Synken skriver titelns kapacitet till
  `stock_locations.awish_fill` (summan över titelns fack; saknas den för något fack är den 0 =
  okänd, så att Fyll på aldrig säger "Fullt" på halva uppgifter). När kapaciteten sparas skrivs
  den direkt. Fyll på visar då "Fullt", "Fyll alla" och "ta med N st" som för Awish.
  Kapaciteten skickas **inte** till Vndy än: `PUT /machines/{id}/slots/{n}/par` (behörigheten
  `slots:write:par`) är ett senare steg.
- **Räknestatus.** `raknat`, `uppskattat` eller `behover_raknas`, som ett märke i Fyll på och på
  automatens sida. En inventering av titeln i automaten (Lager eller Fyll på → "Fel antal i
  automaten?") gör titelns fack `raknat`, eller `uppskattat` med rutan "Uppskattat, inte räknat
  exakt" (rutan visas bara för Vndy-automater). Ett köp som Vndy markerar `NEEDS_REFUND` gör
  köpets fack `behover_raknas` och ger raden "Räkna fack 51 i BL-007" i Att göra (ägare, admin,
  påfyllare; länken går till automaten i Fyll på, där antalet räknas). Bara när köpets status
  ändras, bara för ett köp som är högst 48 timmar gammalt (den första läsningen av en automat läser
  hela historiken) och bara när köpet är nyare än fackets senaste räknestatus. Raden försvinner när
  facket räknats eller statusen ändrats. Orsaken `needs_refund` och köpet (`count_trade_no`) sätts
  bara av servern; en användare kan inte skriva dem (`20270107000200_fack_vakt_granskning.sql`).
  Kapaciteten räknas över alla titelns fack, även fack som saknade antal i senaste läsningen.
- **Historik.** Varje läsning av facken (synken och sändningens egen läsning) jämförs med förra
  läsningen innan `vndy_lanes` skrivs över. Ny vara, nytt pris, dolt, tillgängligt, nytt eller
  borttaget fack sparas med källan "Utanför Binderlab" (ett nytt pris från "Priser i Vndy" får
  källan "Binderlab", se Priser nedan). Antalet:
  köpen sedan förra läsningen och våra sändningar (`vndy_pushes`, från 15 minuter före förra
  läsningen, varje sändning en gång per fack) förklarar ändringen. Vår sändning ger en rad med
  källan "Binderlab" och sändningens id; mitt i en sändning (läsningen efter ett 409) finns raden i
  `vndy_pushes` inte än, så skrivningarna skickas med till läsningen. Ett oförklarat hopp på minst
  3 pack (till exempel att någon nollar facket i Vndy som nödstopp, eller fyller på där) ger en
  rad "Utanför Binderlab", men **inget larm och ingen Att göra-punkt**. Vanliga köp ger inga rader.
  `NEEDS_REFUND` ger raden "köp avbrutet" (källan "Köp", köpets tid, en gång per köp och fack); i
  antalet räknas bara den utlämnade delen (`delivered_units`), och är den okänd blir ett hopp i
  facket ingen rad. En sändning som skrev samma fack före och efter ett 409 förklaras helt (resten
  läggs till på sändningens rad). Pågår en sändning till automaten (lånet i
  `private.vndy_push_locks`), eller sparades en efter att läsningen började, sparar synken varken
  facken eller historiken (nästa läsning tar det). Blev läsningen av köpen inte klar sparas inga
  hopp i antalet den gången. Att Vndy sätter facket otillgängligt när det säljs slut (eller
  tillgängligt vid påfyllning) ger ingen rad. Historiken visas på automatens sida, bara för ägare
  och admin (priserna). Rader äldre än 400 dagar tas bort.
- **Kvar att veta:** att nolla facket i Vndy som nödstopp och sedan fylla på igen läses fortfarande
  som en Vndy-påfyllning av saldot (dras ur lagret, se Facken ovan). Fackvakten nollar aldrig
  något och lägger inte till något sådant.

## Prisvakt

Migrering `20270107000100_prisvakt.sql`, koden `src/server/vndy/price-guard.ts` (läser och larmar),
`price-guard-model.ts` (reglerna) och `price-ack.ts` ("OK, avsiktligt").

- **När:** efter varje läsning av facken i synken och efter varje sändning (som läser facken),
  inte vid "Testa anslutningen". Kastar aldrig. Larm för automater som inte längre läses från
  Vndy (okopplade eller avvecklade) stängs vid varje synk.
- **Vilka fack:** inte dolda, med vara och pris, där varan är kopplad till en titel, i en automat som
  inte är avvecklad. Antalet används inte: ett nollat eller påfyllt fack ändrar aldrig vakten.
- **Regel 1, under inköpspris:** priset i facket (öre) är lägre än titelns inköpspris
  (`purchase_price_periods`, dagens datum i organisationens tidszon). Kritiskt när priset är under
  halva inköpspriset, annars en varning. Priset i Vndy är med moms och inköpspriset utan; momsen är 0
  i dag, så regeln är snäll om moms läggs till.
- **Regel 2, långt under vanligt pris:** bara när regel 1 inte slår till. Det vanliga priset är det
  vanligaste priset för titeln i organisationens andra automater (`machine_sale_prices`) och i
  automatens andra fack med samma titel. Larmar när priset är högst hälften av det. Varning.
- **Larmet:** `public.alerts`, typen `price_guard`, familjen `system`, nyckeln
  `price_guard:<automat>:<fack>`. Rubriken "Fack 51 i BL-007: priset i Vndy avviker – kontrollera"
  och texten har inga belopp och säger inget om inköpspriset (läsaren ser systemlarmen; påfyllaren
  ser inte familjen). Varför (under inköpspris eller långt under vanligt pris) står bara på
  automatens sida, för ägare och admin. Ägare och admin
  aviseras. Länken går till automatens sida, fliken Lager, vid facket, där ägaren ser priset och
  inköpspriset. Larmet blir en punkt i Att göra ("Kontrollera priset").
- **Stängs** vid nästa läsning när facket inte längre avviker: nytt pris, ny vara, facket dolt eller
  borta. "OK, avsiktligt" (`vndy_price_acks`, ägare och admin) gäller varan och priset just då och
  stänger larmet direkt; byts varan eller priset larmar vakten igen.
- **Kampanjer:** Vndy visar kampanjpriset bara på köpen (`finalPriceOre`), aldrig i facket, så
  kampanjer kan inte räknas bort billigt. Godkänn priset i stället.
- **Vakten skriver inget till Vndy** och stoppar inget i automaten. Priset ändras under "Priser i
  Vndy" (nedan); facken läses igen efteråt, så att larmet stängs direkt.

## Priser: försäljningspriset från Binderlab

Migrering `20270108000000_vndy_priser.sql`, koden `src/server/vndy/price-set.ts` (läser, skriver,
loggar), `price-set-model.ts` (reglerna) och åtgärderna `previewVndyPrice`/`saveVndyPrice` i
`src/app/(app)/automater/[automat]/fack-actions.ts`. Kortet "Priser i Vndy" på automatens sida,
fliken Lager (under "Fack i Vndy").

- **Vem:** bara ägare och admin (servern kontrollerar rollen i åtgärden och i `price-set.ts`).
  Påfyllare, butiker och läsare ser aldrig kortet eller några kronor. Demon nekas
  (`DEMO_MESSAGES.integrations`) och har inga Vndy-automater.
- **Per vara och automat:** priset sätts för Vndys `productId` i automaten. Alla synliga fack med
  varan får priset (t.ex. fack 13 och 14); dolda fack ändras inte (visas i förhandsvisningen).
- **Förhandsvisning först:** facken läses i Vndy och visas med gammalt → nytt pris, inköpspriset
  (`purchase_price_periods`, i dag) och marginalen. Prisvaktens regler ger varningar (under
  inköpspris, kritiskt under hälften; högst hälften av det vanliga priset) men stoppar inte.
  Planen får ett fingeravtryck; "Skicka till Vndy" läser facken igen och skickar inget om
  något ändrats ("Förhandsgranska igen").
- **En skrivning i taget per automat:** samma lån som sändningen av antal
  (`private.vndy_push_locks`).
- **Upp till 1000 kr:** ett anrop per fack, en nyckel per ändring och fack
  (`bp_<ändring>_<fack>_<pris>`); svarar Vndy inte skickas samma anrop med samma nyckel en gång
  till. Nekar Vndy mitt i skickas resten inte, och beskedet säger vilka fack som fick priset.

  ```
  PUT /machines/{machineId}/slots/{slotNo}/price
  Idempotency-Key: <8–128 tecken>

  {"price": <heltal öre 1–100000> | null}     (null = varans pris)
  ```

  Fel: 400 `{"error": "invalid_price", …}` (`rejected`, skickas aldrig om). Klienten kontrollerar
  priset innan något skickas.

- **Över 1000 kr: planogrammets utkast.** `GET …/planogram/draft` (revision och det som ligger i
  utkastet), `PATCH …/planogram/draft` med `{revision, slots: [{slotNo, productId, price}]}`
  (aldrig `available`: ger 400 "available cannot be staged here") och `POST …/planogram/draft/apply`,
  båda med nyckel (`bpd_<ändring>_stage` / `_apply`). Bara när utkastet är tomt; annars stoppar
  förhandsvisningen ("Planogrammets utkast i Vndy har ändringar …"). Efter PATCH läses utkastet
  igen och tillämpas bara om det innehåller exakt våra fack, vart och ett med vårt pris och
  vår vara (eller ingen varuändring): andras ändringar tillämpas aldrig. Annars sägs att vårt
  pris kan ligga kvar i utkastet utan att gälla. Binderlabs egen spärr: högst 10 000 kr.
- **Efteråt:** facken läses igen och sparas (`vndy_lanes`, historiken med källan "Binderlab"
  för prisraderna) och prisvakten körs, så att ett larm för facket stängs direkt. Visar Vndy ett
  annat pris efteråt sägs det i beskedet. Svarade Vndy inte (två gånger) men facket visar det
  nya priset räknas det som sparat (`error: "confirmed_after_read"` i loggen): läsningen
  avgör, inte svaret.
- **Tiden:** hela sändningen har 45 s (`PRICE_SEND_BUDGET_MS`, räknat från start, väntan på
  lånet inräknad). Tar tiden slut skickas inget mer, utfallet blir `partial`/`failed` och facken
  läses som vanligt. Automatens sida har `maxDuration` 90 s, så att loggen alltid avslutas.
- **Loggen:** `public.vndy_price_changes`, en rad per ändring: vem (`actor_id`), när, automaten,
  varan, det nya priset, vägen (`slot`/`planogram`), facken
  (`[{slotNo, from, to, ok, after, error}]`) och utfallet (`pending`, `ok`, `partial`, `failed`).
  Bara ägare och admin läser; servern skriver med systemrollen.
- Skrivgränsen (30 per 60 s) gäller också priserna; högst 20 fack per ändring.

## Token och koppling

- `public.vndy_save_token(p_organization_id uuid, p_data_source_id uuid, p_token text)`:
  ägare och admin, token i Vault (`<org>/vndy:<källa>`), bara de fyra sista tecknen i
  `data_sources.config.vndy.token`. Samma mönster som `awish_save_credentials`.
- `private.vndy_read_token(p_data_source_id uuid)`: bara servern.
- `public.vndy_link_machine(p_organization_id uuid, p_vndy_machine_id text, p_machine_id uuid)`:
  ägare och admin kopplar Vndys automat till en automat i Binderlab (en gång, aldrig om).
  Samma koppling går också med "Ny automat hittad" (Datakällor, Att göra).
- Tabellerna (`vndy_products`, `vndy_transactions`, `vndy_order_products`, `vndy_lanes`,
  `vndy_pushes`, `vndy_price_changes`) läses bara av ägare och admin; servern skriver med
  systemrollen.

## Tester

Testerna går mot låtsas-Vndy (`src/server/vndy/testing/fake-vndy.ts`), aldrig riktiga Vndy:
`vitest.db.config.ts` pekar `VNDY_API_BASE_URL` på en stängd port. Låtsas-Vndy följer
skrivkontraktet ovan: nyckeln krävs (400), samma nyckel ger samma svar utan ny skrivning, 409
`quantity_changed` med `currentQuantity`, 400 `invalid_quantity` och 30 skrivningar per 60 s.
Den kan också spara en skrivning utan att svara (timeout), göra ett köp just före en
skrivning (409) och köra en funktion just före nästa skrivning (`beforeNextWrite`, t.ex. en
påfyllning i appen mitt i en sändning). Priserna: `PUT …/slots/{n}/price` (400 `invalid_price`
utanför 1–100000 öre, nyckeln krävs, samma nyckel ger samma svar) och planogrammets utkast
(GET/PATCH/apply, 409 `revision_conflict` vid fel revision, 400 för `available`). `writes`,
`dropNextWriteResponse`, `dropWriteResponses` (så många svar i rad tappas, även på en upprepad
nyckel) och `beforeNextWrite` gäller också pris- och utkastskrivningarna.

Miljön: `VNDY_API_BASE_URL` (bara tester och låtsasservern) och `VNDY_PUSH_ENABLED`
(påslaget om inte `false`). De tidigare `VNDY_STOCK_WRITE_METHOD`, `VNDY_STOCK_WRITE_PATH` och
`VNDY_STOCK_EXPECTED_FIELD` finns inte längre (skrivvägen är bekräftad).
