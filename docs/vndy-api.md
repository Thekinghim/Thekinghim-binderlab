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
köp (`NEEDS_REFUND` delvis), `CANCELLED`, `REFUNDED`, `CHARGE_VOIDED` och `PAY_PENDING` är det
inte. Belopp i öre, tider i sekunder sedan 1970.

Synken körs i `/api/cron/awish` (pg_cron var femte minut) efter Nayax, med en egen tidsgräns.
Vakten (`src/analytics/watch/vndy.ts`) larmar när hämtningen står still eller svarar med fel.

## Sändning till Vndy: AV som standard

`PUT /machines/{id}/slots/{slotNo}/stock` finns i Vndys API-beskrivning, men kroppen är inte
dokumenterad. Därför skickar appen ingenting till Vndy om inte `VNDY_PUSH_ENABLED` är exakt
`true`. Avstängt:

- Påfyllning och inventering sparas i Binderlab; beskedet säger "Vndy uppdateras inte
  härifrån – fyll i antalet i Vndy också". Inget påstår att något skickades.
- Vndys antal i facken är facit och läses var femte minut.
- Behörigheten `slots:write:stock` krävs inte.

Påslaget (efter att Vndy bekräftat kroppen) kan skrivvägen ställas in med
`VNDY_STOCK_WRITE_METHOD`, `VNDY_STOCK_WRITE_PATH` och `VNDY_STOCK_EXPECTED_FIELD`.

## Token och koppling

- `public.vndy_save_token(p_organization_id uuid, p_data_source_id uuid, p_token text)`:
  ägare och admin, token i Vault (`<org>/vndy:<källa>`), bara de fyra sista tecknen i
  `data_sources.config.vndy.token`. Samma mönster som `awish_save_credentials`.
- `private.vndy_read_token(p_data_source_id uuid)`: bara servern.
- `public.vndy_link_machine(p_organization_id uuid, p_vndy_machine_id text, p_machine_id uuid)`:
  ägare och admin kopplar Vndys automat till en automat i Binderlab (en gång, aldrig om).
  Samma koppling går också med "Ny automat hittad" (Datakällor, Att göra).

## Tester

Testerna går mot låtsas-Vndy (`src/server/vndy/testing/fake-vndy.ts`), aldrig riktiga Vndy:
`vitest.db.config.ts` pekar `VNDY_API_BASE_URL` på en stängd port.
