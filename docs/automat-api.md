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
   { "code": "K7Q2-M9XA", "publicKey": "<SPKI base64>", "appVersion": "1.4.0",
     "mode": "REAL", "deviceLabel": "Lenovo M10", "nextSeq": 1 }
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

| Väg | Metod | Kropp (max) | Svar |
| --- | --- | --- | --- |
| `/pair` | POST | 4 KB | se ovan |
| `/heartbeat` | POST | 8 KB | `{ serverTime, configRevision, ackedSeq, confirmed }` |
| `/events` | POST | 256 KB | `{ ackedSeq }` |
| `/config?have=N` | GET | – | inställningarna, eller `{ revision, unchanged: true }` |
| `/config/ack` | POST | 64 KB | `{ ok, revision, commands }` |

### Hjärtslag

```json
{ "appVersion": "1.4.0", "mode": "REAL", "latch": { "vend": null, "payment": null },
  "lastFault": null, "outboxLen": 0, "lastSeq": 41, "appliedRevision": 3, "uptimeS": 3600 }
```

Alla fält är valfria. `appliedRevision` flyttas aldrig bakåt (en ominstallerad app som
rapporterar 0 ändrar den inte). En bekräftad enhet markerar automaten online (samma anslutning som
Awish och Vndy: `source_machines`); utan livstecken på 10 minuter blir den offline i
cron-jobbet `/api/cron/awish`, och offlinelarmet gäller som för andra automater.
`configRevision` är 0 för en obekräftad enhet.

### Händelser

```json
{ "sentAtMs": 1765900000000,
  "events": [ { "seq": 42, "eventId": "<uuid>", "kind": "count", "occurredAt": 1765899990000,
                "payload": { "slot": "A1", "quantity": 7 } } ] }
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

### Inställningar

`GET /config?have=N`. Kroppen:

```json
{ "schema": 1, "revision": 4, "publishedAt": "…", "fingerprint": "<sha256 hex>",
  "machine": { "code": "BL-001", "name": "…", "stopped": false, "stoppedReason": null },
  "slots": [ { "code": "A1", "motorAddr": 1, "motorSlot": 1, "titleId": "<uuid>",
               "title": "…", "name": "…", "priceOre": 6900, "capacity": 10, "hidden": false,
               "stopped": false, "category": "booster", "isPopular": false, "isNew": false,
               "imageUrl": null } ],
  "commands": [ … ],
  "decisions": [ { "orderRef": "<köp-id>", "decision": "REFUND_APPROVED",
                   "decidedAt": "…" } ],
  "theme": null }
```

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
{ "revision": 4, "fingerprint": "<samma som i config>", "status": "applied",
  "commands": [ { "id": "<uuid>", "status": "applied", "quantityAfter": 9 } ],
  "decisions": [ { "orderRef": "<köp-id>", "applied": true } ] }
```

Ett beslut kvitteras en gång (`decision_acked_at`); svaret räknar de nya kvittenserna i
`decisions`.

Godtar varje version vars avtryck stämmer (en äldre version som appen just tillämpat
också), annars 409. Kvittensen sparas en gång; kommandon avgörs bara från `pending` (eller
ett kommando som gick ut efter att det publicerats: appen har hämtat och utfört det), så en
upprepad kvittens ändrar ingenting. Inventeringar (`count`) har aldrig `expectedQuantity`:
antalet är absolut, och köp efter att kommandot skapades får inte göra det till en konflikt.
Kommandon för ett arkiverat fack skickas aldrig (koden kan ha fått ett nytt fack).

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
{ "id": "<köp-id>", "startedMs": 0, "timestampMs": 0, "slotCode": "A1", "name": "…",
  "priceOre": 6900, "result": "OK", "fault": null, "mode": "REAL",
  "items": [ { "code": "A1", "name": "…", "priceOre": 6900, "result": "DELIVERED" } ],
  "paidOre": 6900, "deliveredOre": 6900, "refundOre": 0, "decidedMs": null,
  "nayaxTransactionId": "…", "quantityAfter": { "A1": 6 } }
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
