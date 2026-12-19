# Widget på iPhone (dagens försäljning)

En widget på hemskärmen som visar dagens försäljning: sålt i dag (med moms, som kunderna
betalade), antal köp, jämförelse med samma tid förra veckan och i går, och varje automat.
Den byggs med den gratis appen **Scriptable** och hämtar siffrorna från Binderlab.

## För ägaren

Inställningar → Widget → **Skapa widget** → **Kopiera skriptet**. Klistra in skriptet i
Scriptable (+ uppe till höger), lägg till en Scriptable-widget på hemskärmen och välj
skriptet. Stegen står på sidan. Nyckeln i skriptet är personlig; spärra den på samma sida.

## API

`GET /api/widget/v1/idag` med `Authorization: Bearer blw_…`.

- Öppen utan session (`src/server/auth/paths.ts`); varje anrop kräver en widgetnyckel
  (`src/server/widget/auth.ts`). Okänd, spärrad och felformad nyckel ger samma 401.
- Nyckeln gäller bara medan personen som skapade den är ägare eller admin (sedan innan
  nyckeln skapades) i en
  organisation som inte är arkiverad eller en demo. Organisationen kommer från nyckeln.
- Svaret (`src/server/widget/model.ts`): `date`, `timeZone`, `totalKr`, `count`, `lastAt`,
  `yesterdayKr` och `lastWeekKr` (samma klockslag), `vsLastWeekPct`, `syncedAt` och
  `machines[]` (`code`, `name`, `kr`, `count`, `lastAt`). Aldrig sparat (`no-store`).
- Räknade köp: `test_purchase_at is null` (ersatta preliminära köp och testmaskinens köp är
  redan testköp). Affärsdagen och klockslaget i organisationens tidszon.
- Gränser: 60 anrop per minut och adress, 20 felaktiga nycklar per 10 minuter och adress (429).

## Nycklarna

`private.widget_tokens` (`20270114000000_widget_nycklar.sql`): bara sha256 och de första tio
tecknen sparas. Ingen klientroll har åtkomst; servern skapar, listar och spärrar efter
rollkontroll (`src/server/widget/manage.ts`, ägare och admin, aldrig i en demo, högst fem
aktiva per person). En spärrad nyckel förblir spärrad (trigger).
