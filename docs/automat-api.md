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

Alla fält är valfria. En bekräftad enhet markerar automaten online (samma anslutning som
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
  `event_conflict` för granskning. Kön fastnar aldrig.
- **Förgiftad händelse** (t.ex. okänt fack): sparas och kvitteras, räknas inte in, och
  felet står på händelsen (`projection_error`). Den hindrar inte senare händelser.
- Klockan: ligger `sentAtMs` mer än 2 minuter från serverns tid flyttas `occurredAt` med
  samma skillnad.
- Typer i I1: `count` (`slot`, `quantity`), `refill` och `waste` (`slot`, `n`,
  `quantityAfter`), `slot_stop`/`slot_start` (`slot`, `reason`), `machine_stop`/`machine_start`,
  `boot` (`planogram`: facken som appen har; importeras bara om automaten saknar fack i
  Binderlab), `fault`, `review_local`, `command_result`. `order` sparas men räknas in först
  med försäljningsimporten (nästa steg).

### Inställningar

`GET /config?have=N`. Kroppen:

```json
{ "schema": 1, "revision": 4, "publishedAt": "…", "fingerprint": "<sha256 hex>",
  "machine": { "code": "BL-001", "name": "…", "stopped": false, "stoppedReason": null },
  "slots": [ { "code": "A1", "motorAddr": 1, "motorSlot": 1, "titleId": "<uuid>",
               "title": "…", "name": "…", "priceOre": 6900, "capacity": 10, "hidden": false,
               "stopped": false, "category": "booster", "isPopular": false, "isNew": false,
               "imageUrl": null } ],
  "commands": [ … ], "decisions": [ … ], "theme": null }
```

- Från kopplingen äger Binderlab priserna. `priceOre` 0 betyder "säljs inte" (facket saknar
  titel och namn, eller pris).
- **En tom `slots` rensar aldrig enhetens egen fackplan.** Den betyder "Binderlab har inga
  fack än" (t.ex. före första `boot`).
- `fingerprint` är sha256 av den kanoniska JSON-kroppen (sorterade nycklar) **utan**
  `revision` och `publishedAt`, så att två versioner med samma innehåll har samma avtryck.

### Kvittens

```json
{ "revision": 4, "fingerprint": "<samma som i config>", "status": "applied",
  "commands": [ { "id": "<uuid>", "status": "applied", "quantityAfter": 9 } ] }
```

Godtar varje version vars avtryck stämmer (en äldre version som appen just tillämpat
också), annars 409. Kvittensen sparas en gång; kommandon avgörs bara från `pending`, så en
upprepad kvittens ändrar ingenting.

## Kvar att veta

- Försäljning (`order`) räknas in i nästa steg (I2): order med Nayax transaktions-id när
  enheten skickar det; Nayax-köp i samma tidsfönster hoppas över.
- `stock_events` för kommandon och manuella räkningar skrivs i I2; i I1 uppdateras bara
  fackens antal.
- Tema per automat och "kopiera från en annan automat" kommer i ett senare steg
  (`kiosk_machine_controls.theme_id` finns, utan koppling).
- Kopplingskodens hash har ett domänprefix (`binderlab-automat-pair:`), så att en hash inte
  kan återanvändas från något annat sammanhang.
