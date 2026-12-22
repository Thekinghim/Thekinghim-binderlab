# Egen app: enhetens API (Binderlab Automat)

Binderlabs egen app körs på Android-enheten i automaten. Den säljer själv (också utan nät)
och synkar med Binderlab över fem vägar under `/api/automat/v1/`. I appen och på
Datakällor heter funktionen **Egen app**; fliken på automaten heter **Styrning**.

Koden: `src/server/kiosk/` (signatur, auth, händelser, publicering), vägarna i
`src/app/api/automat/v1/*/route.ts`, tabellerna i
`supabase/migrations/20270110000100_automat_enheter.sql`.

## Säkerhet i korthet

- **Ingen session.** Proxyn släpper igenom `/api/automat/v1/` (src/server/auth/paths.ts).
  Skyddet är signaturen. Vägarna kör med systemrollen (dokumenterat undantag i
  docs/miljoer.md) och skriver bara till enhetens egen organisation och automat.
- **Nyckel:** ECDSA P-256 (secp256r1). Enheten skapar nyckelparet själv (Android Keystore) och
  skickar den publika nyckeln som SPKI DER i base64 vid kopplingen. Andra kurvor och
  Ed25519 avvisas.
- **Signatur:** `SHA256withECDSA`, DER-kodad, base64 i rubriken `x-automat-signature`.
- **Kanonisk text** (rader med `\n`, ingen avslutande radbrytning):

  ```
  BLA1
  <METOD>                 POST eller GET
  <sökväg+fråga>          t.ex. /api/automat/v1/config?have=3
  <x-automat-timestamp>   millisekunder sedan 1970 (heltal)
  <x-automat-nonce>       16–64 tecken [A-Za-z0-9_-], ny för varje anrop
  <sha256(kropp)>         hex, gemener; tom kropp = sha256 av ""
  <enhets-id eller "pair">
  ```

- **Rubriker:** `x-automat-device` (enhets-id, saknas vid /pair), `x-automat-timestamp`,
  `x-automat-nonce`, `x-automat-signature`.
- **Klockan:** högst 5 minuters skillnad. Vid 401 för klockan svarar servern `serverTime`
  (ms); enheten räknar om sin förskjutning och försöker igen.
- **Uppspelning:** varje nonce gäller en gång per enhet (sparas 10 minuter).
- **Gränser:** 120 anrop/min per enhet, 600/min per IP, 20 felaktiga signaturer/min,
  10 kopplingsförsök per 10 minuter och IP. 429 har `retry-after`.
- **Okänd, spärrad eller arkiverad:** alltid samma 401 "Okänd eller spärrad enhet.", så att
  svaret inte avslöjar vad som finns.
- **Avstängning:** `KIOSK_API_ENABLED=false` (eller 0/off/no/nej) ger 503 på alla vägar.

## Koppla en automat

1. Ägaren eller admin väljer automaten under Datakällor → Egen app och trycker **Visa kod**.
   Koden är 8 tecken Crockford base32 (visas `XXXX-XXXX`, gäller 15 minuter, en gång) och
   en QR-kod `binderlab-automat://pair?u=<appens adress>&c=<kod>`. Databasen sparar bara
   `sha256("binderlab-automat-pair:" + kod)`. O läses som 0, I och L som 1, bindestreck och
   mellanslag ignoreras.
2. Appen skickar `POST /pair` (signerad med den nya nyckeln, enhets-id `pair`):

   ```json
   {
     "code": "K7Q2-M9XA",
     "publicKey": "<SPKI base64>",
     "appVersion": "1.4.0",
     "mode": "REAL",
     "deviceLabel": "Lenovo M10",
     "nextSeq": 1
   }
   ```

   `nextSeq` är nästa seq appen kommer att skicka (för en app som sålt innan kopplingen).
   Svar 201: `{ deviceId, keyCode, machine: { code, name }, config: { revision } }`.
   Fel: 400 koden gäller inte, 401 fel signatur (fem fel bränner koden), 409 automaten har
   redan en enhet eller nyckeln används redan.

3. Appen visar **nyckelkoden** (`keyCode`, 6 tecken: de första 30 bitarna av
   sha256(SPKI) i Crockford base32). Binderlab visar "Automaten visar koden ABC123 – stämmer
   den?". **Ja, koppla** bekräftar enheten; **Nej, spärra** spärrar den. En obekräftad enhet
   får skicka hjärtslag men inga händelser (403) och får tomma inställningar.

En spärrad enhet slutar synka (401) men automaten fortsätter sälja. Att koppla igen kräver en
ny kod **och en ny nyckel**: fingeravtrycket är unikt över alla enheter, också spärrade.

## Vägarna

| Väg              | Metod | Kropp (max) | Svar                                                                                                           |
| ---------------- | ----- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `/pair`          | POST  | 4 KB        | se ovan                                                                                                        |
| `/heartbeat`     | POST  | 8 KB        | `{ serverTime, configRevision, ackedSeq, confirmed, features, pendingCommands, pendingRelease, updateWindow }` |
| `/events`        | POST  | 256 KB      | `{ ackedSeq, serverTime }`                                                                                     |
| `/config?have=N` | GET   | –           | inställningarna, eller `{ revision, unchanged: true }` (båda med `serverTime`)                                 |
| `/config/ack`    | POST  | 64 KB       | `{ ok, revision, commands, decisions, serverTime }`                                                            |
| `/commands`      | GET   | –           | `{ serverTime, commands }` (bekräftad enhet)                                                                   |
| `/commands`      | POST  | 2 MB        | `{ serverTime, results, unknown }` (bekräftad enhet)                                                           |
| `/release`       | GET   | –           | `{ serverTime, release }` (bekräftad enhet)                                                                    |
| `/ping`          | GET   | –           | 204, rubriken `x-automat-server-time` (osignerad)                                                              |

Varje felsvar har `error` (svensk text) och `code`: `disabled` (503), `too_large` (413),
`invalid` (400), `clock` (401, med `serverTime`), `unknown_device` (401), `bad_signature`
(401), `replay` (401), `rate_limited` (429), `unconfirmed` (403), `conflict` (409), `bad_code`
(400, koppling), `live_device` (409, koppling), `key_in_use` (409, koppling), `not_found` (404)
och `server_error` (500).

### Hjärtslag

```json
{
  "appVersion": "1.4.0",
  "mode": "REAL",
  "latch": { "vend": null, "payment": null },
  "lastFault": null,
  "outboxLen": 0,
  "lastSeq": 41,
  "appliedRevision": 3,
  "uptimeS": 3600
}
```

Synk del B lägger till (alla valfria): `versionCode`, `versionName`, `androidVersion`,
`sdkInt`, `boardFirmware`, `temperatureC`, `wifiRssi`, `wifiLinkMbps`, `freeStorageMb`,
`screen`, `idle`, `busyReason`, `deferredEvents`, `configRevision`, `otaState`,
`clockTrusted`, `clockOffsetMs`, `safeMode`, `capabilities` och `readerState`. Ett nytt fält
med ett värde som inte stämmer blir null; det ger aldrig 400 (livstecknet är enhetens enda väg
in). `versionCode` och `versionName` sparas på enheten, resten som hälsa (JSON, högst 8 kB) och
visas under Styrning → Läge. Ett stickprov sparas högst var 5:e minut (`kiosk_heartbeats`,
gallras efter 30 dagar).

Svaret:

```json
{
  "serverTime": 1765900000000,
  "configRevision": 4,
  "ackedSeq": 41,
  "confirmed": true,
  "features": [
    "commands.v1",
    "release.v1",
    "events.price_changed",
    "events.ota",
    "media.sha256",
    "errors.code",
    "ping.v1"
  ],
  "pendingCommands": 1,
  "pendingRelease": { "releaseId": "<uuid>", "versionCode": 12 },
  "updateWindow": { "from": "03:00", "to": "05:00", "tz": "Europe/Stockholm" }
}
```

- `features`: vad servern kan. Enheten använder en ny väg eller händelsetyp bara när den
  står här. En typ under `events.*` listas först när den finns i både koden och databasens
  kontroll.
- `pendingCommands`: enhetens kommandon som väntar (`queued`, `delivered`, `deferred`,
  `running`, inte utgångna), plus kommandon som avbrutits under de senaste 12 minuterna efter
  att automaten hämtat dem (så hämtar automaten listan igen och släpper dem). 0 för en
  obekräftad enhet.
- `pendingRelease`: en version som ägaren godkänt för automaten, som inte är pausad eller
  indragen och som är nyare än livstecknets `versionCode` (annars den senast sparade). Null för
  en obekräftad enhet.
- `updateWindow`: nattfönstret för appbyten (ägarens beslut: 03–05 svensk tid, bara när ingen
  handlar).

Alla fält är valfria. `appliedRevision` flyttas aldrig bakåt (en ominstallerad app som
rapporterar 0 ändrar den inte). En bekräftad enhet markerar automaten online (samma anslutning som
Awish och Vndy: `source_machines`); utan livstecken på 10 minuter blir den offline i
cron-jobbet `/api/cron/awish`, och offlinelarmet gäller som för andra automater.
`configRevision` är 0 för en obekräftad enhet.

### Händelser

```json
{
  "sentAtMs": 1765900000000,
  "events": [
    {
      "seq": 42,
      "eventId": "<uuid>",
      "kind": "count",
      "occurredAt": 1765899990000,
      "payload": { "slot": "A1", "quantity": 7 }
    }
  ]
}
```

- Högst 200 per anrop. `seq` är strikt ökande per enhet från 1 (eller `nextSeq`).
- Svaret `ackedSeq` är det högsta seq där allt till och med det är sparat. Appen tar bort
  händelser med seq ≤ ackedSeq ur sin kö.
- **Idempotent:** samma (seq, eventId) igen är redan sparat. Samma seq med ett annat
  eventId (eller samma eventId med en annan seq) kvitteras ändå, sparas inte och loggas som
  `event_conflict` för granskning. Samma eventId på en ny seq fyller den seq med en
  platshållare (`fault`, räknas inte in). Kön fastnar aldrig.
- En **spärrad** enhets händelser som ännu inte räknats in räknas aldrig in (de parkeras med
  noteringen "Enheten är spärrad"), inte heller de som skickades före spärren.
- **Förgiftad händelse** (t.ex. okänt fack): sparas och kvitteras, räknas inte in, och
  felet står på händelsen (`projection_error`). Den hindrar inte senare händelser.
- Klockan: ligger `sentAtMs` mer än 2 minuter från serverns tid flyttas `occurredAt` med
  samma skillnad.
- Typer i I1: `count` (`slot`, `quantity`), `refill` och `waste` (`slot`, `n`,
  `quantityAfter`), `slot_stop`/`slot_start` (`slot`, `reason`), `machine_stop`/`machine_start`,
  `boot` (`planogram`: facken som appen har; importeras bara om automaten saknar fack i
  Binderlab), `fault`, `review_local`, `command_result`, `order` (se Försäljning nedan).
  Köpets `quantityAfter`
  (`{ "A1": 6, "A2": 3 }`: fackens antal efter köpet) in i facken; utan det blir fackens antal
  gamla efter ett köp och lagret ändras då med fackets ändring i stället för titelns summa.
  `refill`/`waste` utan `quantityAfter` på ett fack med okänt antal lämnar antalet okänt.
- Synk del B: `price_changed`, `product_changed` (se Ändrat på automaten nedan) och
  `ota_downloaded`, `ota_installing`, `ota_installed`, `ota_rolled_back`, `ota_failed` (se
  Appversioner). `fault` kan vara strukturerad: `{ code, severity, active, slot, latch,
message, details }`; Styrning visar de senaste felen, nyast först, och ett fel är aktivt
  tills en senare `fault` med samma kod och fack säger `active: false`.

### Inställningar

`GET /config?have=N`. Kroppen:

```json
{ "schema": 1, "revision": 4, "publishedAt": "…", "fingerprint": "<sha256 hex>",
  "machine": { "code": "BL-001", "name": "…", "stopped": false, "stoppedReason": null },
  "slots": [ { "code": "A1", "motorAddr": 1, "motorSlot": 1, "titleId": "<uuid>",
               "title": "…", "name": "…", "priceOre": 6900, "capacity": 10, "hidden": false,
               "stopped": false, "category": "booster", "isPopular": false, "isNew": false,
               "imageUrl": null, "imageSha256": "<sha256 hex, bara med en bild>" } ],
  "commands": [ … ],
  "decisions": [ { "orderRef": "<köp-id>", "decision": "REFUND_APPROVED",
                   "decidedAt": "…" } ],
  "theme": null }
```

- `imageUrl` och `imageSha256`: titelns packbild (Tema → packbild) när den finns, annars
  hemsidans standardbild för titeln (`/automat-bilder/…`, src/server/kiosk/standard-images.ts). Utan bild
  är `imageUrl` null och `imageSha256` saknas (så att avtrycket för fack utan bild inte ändras).
- `serverTime` (ms) ligger utanför avtrycket och läggs till efter det; enheten tar bort det innan
  den jämför eller kvitterar.
- `decisions`: beslut som ägaren fattat under Att göra → Att granska och som enheten ännu
  inte kvitterat (`REFUND_APPROVED` eller `NO_REFUND`). De följer med i varje ny version tills
  kvittensen säger att de är tillämpade.

- Från kopplingen äger Binderlab priserna. `priceOre` 0 betyder "säljs inte" (facket saknar
  titel och namn, eller pris).
- `name` är Binderlabs titel när facket har en (`title`), annars namnet som enheten själv skickade
  i sin fackplan vid `boot`, annars "Fack A1". Enhetens eget namn används alltså bara tills en
  titel valts i Styrning.
- **En tom `slots` rensar aldrig enhetens egen fackplan.** Den betyder "Binderlab har inga
  fack än" (t.ex. före första `boot`).
- `fingerprint` är sha256 av den kanoniska JSON-kroppen (sorterade nycklar) **utan**
  `revision` och `publishedAt`, så att två versioner med samma innehåll har samma avtryck.
- **Vad en ny version innehåller** (`reason`): `planogram` (Styrning → Skicka) och `pairing`
  tar facken och priserna ur utkastet och behåller det skickade temat; `theme` (Tema → Skicka)
  tar dessutom automatens sparade tema. `stop`, `command` och `decision` utgår från den senast
  skickade versionen och byter bara stoppen, kommandona och besluten. Ett sparat men inte skickat
  pris eller tema följer alltså aldrig med utan förhandsvisning.

### Kvittens

```json
{
  "revision": 4,
  "fingerprint": "<samma som i config>",
  "status": "applied",
  "commands": [{ "id": "<uuid>", "status": "applied", "quantityAfter": 9 }],
  "decisions": [{ "orderRef": "<köp-id>", "applied": true }]
}
```

Ett beslut kvitteras en gång (`decision_acked_at`); svaret räknar de nya kvittenserna i
`decisions`.

Godtar varje version vars avtryck stämmer (en äldre version som appen just tillämpat
också), annars 409. Kvittensen sparas en gång; kommandon avgörs bara från `pending` (eller
ett kommando som gick ut efter att det publicerats: appen har hämtat och utfört det), så en
upprepad kvittens ändrar ingenting. Inventeringar (`count`) har aldrig `expectedQuantity`:
antalet är absolut, och köp efter att kommandot skapades får inte göra det till en konflikt.
Kommandon för ett arkiverat fack skickas aldrig (koden kan ha fått ett nytt fack).

## Fjärrkommandon (synk del B)

Styrning → Fjärrstyrning (ägare och admin; kontrollerat på servern, läsaren ser loggen):
**Synka nu**, **Starta om appen**, **Starta om automaten** (skriv automatens kod),
**Testa fack** (välj fack, bekräfta), **Återuppta efter fel**, **Läs diagnostik**,
**Hämta loggar** och **Skärmbild**. Ett klick är ett kommando (idempotensnyckel), högst ett
öppet kommando per typ (och fack) åt gången, och gränser per automat: omstart 3 per timme,
appomstart 6 per timme, test 1 per fack per 10 minuter, skärmbild 10 och loggar 6 per timme.

`GET /commands` (signerad, tom kropp): enhetens öppna kommandon som inte gått ut, äldst först,
högst 20. Första gången ett kommando hämtas blir det `delivered`.

```json
{
  "serverTime": 1765900000000,
  "commands": [
    {
      "id": "<uuid>",
      "kind": "test_vend",
      "args": { "slot": "A1" },
      "status": "delivered",
      "createdAt": 1765899000000,
      "expiresAt": 1765906200000
    }
  ]
}
```

`upload_logs` och `screenshot` har `args.upload = { url, method: "PUT", headers, maxBytes,
expiresAt }`: en kortlivad signerad adress till den privata bucketen `kiosk-device-uploads`
(ny vid varje hämtning). Loggar: zip, högst 20 MB. Skärmbild: png, högst 5 MB. Webben visar
skärmbilden och länkar loggarna genom `/automater/<kod>/styrning/fil/<id>` (innehållet
kontrolleras först). Loggarna och skärmbilder över 4 MB svarar 302 till en signerad adress som
gäller i 60 sekunder (en funktion kan inte svara med så stora kroppar). Kan adressen inte
skapas för ett kommando (fel i lagringen) lämnas just det kommandot ute ur svaret; de andra
skickas som vanligt. En APK-adress kan aldrig skriva över en fil som redan finns.

`POST /commands`: `{ "results": [ { "id", "status", "at", "reasonCode", "detail", "result" } ] }`
med `status` `running`, `deferred`, `succeeded`, `failed` eller `unsupported`, högst 50 svar.
Svaret `{ serverTime, results: [ { id, status } ], unknown: [ id ] }` visar det sparade läget.
Bara steg framåt; ett avslutat läge är slutgiltigt (samma svar igen gör ingenting, ett annat
avslut loggas och ignoreras). Ett avslut för ett kommando som gått ut eller avbrutits sparas
ändå (automaten gjorde något). Ett id från en annan enhet listas som okänt.

Utgång: synka 10 minuter, diagnostik och skärmbild 15 minuter, loggar 1 timme, omstarter, test
och återuppta 2 timmar. Avbryt går före `running`.

Pengar: inget kommando lämnar ut varor för ett köp. **Betalspärren släpps aldrig på
distans**: "Återuppta efter fel" släpper bara utmatningsspärren (med `expectedFault`), och
servern nekar kommandot medan betalspärren är satt (köpet avgörs under Att granska).

## Ändrat på automaten (synk del B)

Priser kan ändras både i Binderlab och i automatens servicemeny. `price_changed`
`{ slot, priceOre, previousPriceOre, source: "device", at, basedOnRevision }`:

- Tiden är `occurredAt`, men aldrig senare än när servern tog emot händelsen. En händelse med
  `clockTrusted: false` vinner aldrig (sparas bara som automatens pris).
- Har Binderlab publicerat ett annat pris för facket efter versionen automaten utgick från
  (`basedOnRevision`, annars den senaste versionen före ändringen) släpper automaten sin
  ändring (servern vinner), så utkastet står kvar och automatens pris sparas för sig.
- Är händelsen (`occurredAt`) nyare än utkastets senaste prisändring skrivs priset i utkastet
  (`kiosk_slot_prices`) med källan automaten och tiden; Styrning visar "Ändrat på automaten
  <tid>". Inget publiceras av sig själv; prisvakten körs som vid en ändring i webben.
- Är händelsen äldre står Binderlabs pris kvar och automatens pris sparas för sig ("Binderlabs
  pris är nyare"); händelsen får den noteringen.
- Ett pris som sparas i webben efteråt stämplas som webbens och vinner; nästa publicering tar
  det till automaten.
- `product_changed` `{ slot, changes: { name, hidden, capacity, category, isPopular, isNew } }`
  följer samma regel för facket: fält som Binderlab publicerat om efter automatens version tas
  inte; resten skrivs tillsammans, eller inget när utkastet är nyare.
- Ett okänt fack ger ett fel på händelsen (som andra händelser). Samma händelse två gånger
  räknas en gång (seq).

## Appversioner (synk del B)

Automater → Appversioner (ägare och admin; läsaren ser): ladda upp en APK direkt från
webbläsaren till den privata bucketen `kiosk-apk` (signerad adress, aldrig genom en route).
Servern läser sedan filen: paketnamnet (måste vara `se.binderlab.automat`), `versionCode`,
`versionName`, signerarens certifikat (sha256 av DER, ur v3- eller v2-signaturblocket) och
filens sha256. Ingen nedgradering: `versionCode` måste vara högre än alla tidigare. En annan
signerare än förra versionens kräver ett uttryckligt ja.

**Godkänn för <automat>** skapar ett byte; ett annat väntande byte för automaten avbryts. En
version som redan misslyckats på automaten godkänns inte igen (automaten provar den aldrig
igen); ladda upp en ny version. En `ota_*` med ett `releaseId` som inte är en känd version (även
`"unknown"`) sparas med en notering och parkeras inte.
Livstecknet visar då `pendingRelease` och enheten hämtar:

```json
{
  "serverTime": 1765900000000,
  "release": {
    "releaseId": "<uuid>",
    "versionCode": 12,
    "versionName": "0.3.0",
    "apkUrl": "https://…signerad…",
    "apkUrlExpiresAt": 1765900900000,
    "sha256": "<64 hex>",
    "sizeBytes": 12345678,
    "signerSha256": "<64 hex>",
    "approvedAt": 1765890000000
  }
}
```

`apkUrl` gäller 15 minuter; enheten frågar igen för en ny. `release` är null när inget
godkänt, opausat byte är nyare än enhetens version.

Läget per automat: `approved` → `ota_downloaded` (hämtad, väntar på nattfönstret 03–05) →
`ota_installing` → installerad (`ota_installed` eller ett livstecken med den nya
`versionCode`). `ota_rolled_back` (återställd till förra versionen, med orsak) och
`ota_failed` gör bytet misslyckat; likaså om automaten installerat i mer än 15 minuter och
fortfarande rapporterar den gamla versionen. Ett misslyckat byte **pausar versionen för alla
automater** tills ägaren trycker Återuppta. **Avbryt** går innan installationen börjat.
Händelserna flyttar aldrig ett byte bakåt.

## Lagret (steg 2)

Automaten är sanningen för antalet per fack. Lagret ändras bara av typade händelser och
kvitterade kommandon, aldrig av att ett antal gick upp eller ner (`src/server/kiosk/stock.ts`):

- `count` (händelse eller kommando): titelns antal i automaten är summan av titelns levande
  fack. En `stock_events`-räkning (källa `kiosk`) skrivs när summan skiljer sig från saldot.
  Summan används bara när varje annat fack med titeln har ett antal som är nyare än titelns
  senaste köp (två minuters marginal); annars blir räkningen saldot + fackets ändring, så att
  köp som redan dragits inte läggs tillbaka. Ett fack med titeln men utan känt antal ger
  ingen räkning från summan.
- `refill` n: räkningen och n pack ur lagret (justering −n, källa `kiosk`, noteringen
  `Automat-påfyllning <kod> <plats>`), från kommandots lager eller automatens "Fylls på från".
  En påfyllning i appen (`register_refill`) inom två timmar kvittas åt båda hållen, så att
  samma pack inte dras två gånger. Kvittningen sparas (`kiosk_events.app_refill_netted`), så
  att en påfyllning i appen bara kvittas en gång.
- `waste` n: svinn −n (källa `kiosk`) och räkningen.
- Ett kommando blir en lagerhändelse först när kvittensen säger `applied`. `conflict` (automatens
  antal var inte `expectedQuantity`) skriver ingen; automatens antal sparas i facket.
- Kommandon från Lager (`origin` `lager`) har redan sin händelse i appen; kvittensen skriver
  ingen till. De skapas bara när titeln ligger i exakt ett fack i automaten, och bara för den
  del av påfyllningen som `register_refill` inte kvittade mot automatens egen påfyllning (den
  finns redan i automaten).
- En händelse i en stängd månad sparas nu, med noteringen `Sen uppladdning, hände <datum>`.
- `stock_locations.awish_fill` skrivs per titel med `slot_codes` (aldrig `slot_nos`, som är
  Vndys facknummer), så att Lager och Fyll på ser automatens fyllnad.

Webben: Automater → automaten → Styrning (ägare och admin; läsaren ser sidan utan knappar).
Påfyllaren skickar antal under Fyll på → Fack och ser inga kronor.

## Försäljning (steg 3)

`order`-händelsens payload är appens OrderEntry (`src/server/kiosk/orders-model.ts`):

```json
{
  "id": "<köp-id>",
  "startedMs": 0,
  "timestampMs": 0,
  "slotCode": "A1",
  "name": "…",
  "priceOre": 6900,
  "result": "OK",
  "fault": null,
  "mode": "REAL",
  "items": [{ "code": "A1", "name": "…", "priceOre": 6900, "result": "DELIVERED" }],
  "paidOre": 6900,
  "deliveredOre": 6900,
  "refundOre": 0,
  "decidedMs": null,
  "nayaxTransactionId": "…",
  "quantityAfter": { "A1": 6 }
}
```

- **Från när:** ägaren slår på "Börja läsa försäljning från automaten" under Styrning
  (skriver automatens kod; går bara en gång, `kiosk_devices.orders_from`). Köp före det har
  Nayax redan räknat och blir aldrig order ("före försäljningsimport"). Köpets egen tid avgör
  (`max(timestampMs, startedMs)`, samma som orderns tid), inte händelsens: en senare
  beslutsrad (`REFUND_APPROVED`/`NO_REFUND`) för ett köp före `orders_from` blir varken order
  eller kundärende.
- **Nayax räknas inte dubbelt:** Nayax-köp på automaten från `orders_from` får status `kiosk`
  och blir ingen order. Spärras enheten slutar fönstret vid det sista köpet som servern räknade
  in från den (`kiosk_devices.orders_until`); Nayax-köp efter det blir order som vanligt, också
  de som redan hade status `kiosk`. Har köpet `nayaxTransactionId` kopplas Nayax-raden till
  köpets order. Preliminärt saldo räknar inte heller Nayax i fönstret (`docs/nayax.md`).
- **Parkerade köp:** ett köp som inte går att räkna in (fel innehåll, eller fem misslyckade
  försök) syns under Styrning → Logg och blir ingen order förrän ägaren trycker "Försök räkna
  in igen" (den kopplade enhetens parkerade händelser prövas igen). Fackens antal efter köpet
  (`quantityAfter`) sparas ändå.
- **Testköp** (`mode` `SIMULATOR`, `TEST_OK`, `TEST_FAILED`) sparas men blir aldrig order.
- **Order:** en per sålt pack (`DELIVERED` och `UNCERTAIN`; ett osäkert pack räknas som sålt),
  ordernummer `<köp-id>:<plats>`, idempotent. `paidOre` fördelas på packen efter pris.
  Ordern drar lagret (som alla order). Ett köp i en stängd månad flyttas till nu med
  noteringen `Sen uppladdning, hände <datum>`. `FAILED`, `CANCELLED`, `VOIDED` blir inga order.
- **Att granska:** ett köp med `NEEDS_REVIEW` visas för ägare och admin under Att göra. De
  godkänner en återbetalning (valda pack; blir ett kundärende med det första valda packets
  order och titel, återbetalas i Nayax) eller avslår. Beslutet går tillbaka till enheten i `decisions` och kan inte ändras.
- **Beslut i automaten:** ett köp med `REFUND_APPROVED`/`NO_REFUND`, eller en händelse
  `review_local` (`{ "orderRef", "decision", "decidedAt"?, "note"? }`), sparas som automatens
  beslut om Binderlab inte redan har ett. En godkänd återbetalning blir ett kundärende.

## Skärmens tema (steg 4)

`theme` i inställningarna är `null` (enheten behåller sitt eget tema) eller appens
ScreenTheme (`ui/theme/ScreenTheme.kt`) med samma fältnamn
(`src/server/kiosk/theme-model.ts`):

```json
{ "themeId": "<uuid>", "themeUpdatedAt": "…",
  "colors": { "background": "#FF0B1220", "…": "…", "spotlightAlpha": 0.5 },
  "radii": { "badge": 6, "button": 10, "card": 12, "tile": 14, "hero": 18, "cta": 16, "dock": 22 },
  "tagline": { "sv": "…", "en": "…" },
  "hero": { "enabled": true, "intervalMs": 7000, "transitionMs": 900, "heightFraction": 0.21,
            "maxHeightDp": 300,
            "banners": [ { "id": "next-hit", "label": {…}, "headline": {…}, "accentWord": {…},
                           "subline": {…}, "gradient": ["#FF0B1426", "…"],
                           "packs": ["https://…/kiosk-media/<org>/<sha256>.webp"],
                           "decor": "CARD" } ] },
  "attract": { "enabled": true, "afterIdleMs": 60000, "panelIntervalMs": 6000,
               "headline": {…}, "accentWord": {…}, "subline": {…}, "button": {…} },
  "images": [ { "url": "https://…", "sha256": "<hex>", "contentType": "image/webp" } ] }
```

- Färger är `"#AARRGGBB"` (blir `Long` 0xAARRGGBB i appen). 24 färger plus `spotlightAlpha`.
- `packs` är adresser till **våra egna uppladdade bilder** i den publika bucketen
  `kiosk-media` (aldrig appens eller webbens `packs/`-bilder). `images` listar varje bild en
  gång med sha256, så att enheten kan spara bilden och se när den ändrats. En banner utan pack
  tar enhetens första pack i lager (som `HeroSettings.forStock`).
- Ett tema per automat. Webben: Automater → automaten → Styrning → Tema (ägare och admin
  ändrar och skickar; läsaren ser). Temat kan kopieras från en annan automat. "Skicka till
  automaten" ger en ny version med `reason` `theme` efter samma förhandsvisning som Styrning.
- Enheten byter tema när den tillämpar versionen (när ingen handlar), som resten av
  inställningarna.

## Kvar att veta

- Kopplingskodens hash har ett domänprefix (`binderlab-automat-pair:`), så att en hash inte
  kan återanvändas från något annat sammanhang.
