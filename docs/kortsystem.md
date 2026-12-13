# Kortsystem: Nayax och Loomis Pay

Två system drar pengarna i automaterna och betalar ut dem: **Nayax** (kortläsaren, standard) och **Loomis Pay**
(kortterminal). Appen håller isär dem så att det går att se vad som såldes och vad som kom in från vart och ett.

Koden: `src/lib/card-provider.ts` (värdena), `src/server/accounting/card-providers.ts` (vyn och utbetalningen från
Loomis), `src/app/(app)/ekonomi/_components/card-providers.tsx` (fliken). Databasen:
`20270109000000_kortsystem.sql`. Testerna: `test/db/kortsystem.test.ts`.

## Automaten

`machines.payment_provider` (`nayax` eller `loomis`, standard `nayax`). Ägare och admin väljer det under
**Automater → automaten → Redigera → Kortsystem**. Det finns ingen historik: en automat som byter kortsystem tar med
sig sina gamla köp till det nya.

## Utbetalningen

`payouts.provider` (`nayax` eller `loomis`, standard `nayax`). Allt som läses in eller skrivs in på de gamla vägarna
(Nayax-rapporten, CSV-filen, "Vad betalade Nayax?", Pengar → Utbetalningar) är Nayax.

En utbetalning från Loomis Pay skrivs in för hand under **Ekonomi → Kortsystem → Lägg in utbetalning från Loomis**
(belopp, dagen pengarna kom, första och sista dag). Referensen blir `Loomis 2026-11` (hel månad) eller
`Loomis 2026-11-03 till 2026-11-09`. Den får ligga på samma dagar som en utbetalning från Nayax, men inte på samma
dagar som en annan från Loomis. Den går inte att ändra, bara arkivera. Ingen rapport från Loomis Pay läses in än.

## Fliken Kortsystem (ägare, admin och läsare)

Per kortsystem för den valda perioden, och per månad:

- **Sålt** = betalt belopp (inkl. moms, före kortavgift) för köpen i automater med kortsystemet. Köp utan känd
  automat räknas som Nayax. Testköp räknas inte.
- **Inkommet** = utbetalningarna vars dag (dagen pengarna kom, annars periodens sista dag) ligger i perioden.

## Vad som gäller Nayax och inte Loomis

- **Avstämningen** (Ekonomi → Avstämning) och frågan "Vad betalade Nayax?": bara Nayax utbetalningar, och köpen i
  automater med Loomis Pay räknas inte i det som väntas från Nayax.
- **Pengar → Utbetalningar**: bara Nayax utbetalningar får en uträkning (butiker, partner, moms). Perioden som
  räknas ut för en ny utbetalning ("äldsta obetalda försäljningen först") och "väntat för perioden" räknar inte med
  Loomis-automaternas köp. Själva uträkningen tar som förut med all försäljning.
- **Kassaflödet och bokföringen** ser bara Nayax utbetalningar.

Kvar att bestämma när Loomis Pay rapport finns: inläsning av rapporten, avstämning av Loomis utbetalningar mot
köpen, och hur pengarna från Loomis ska fördelas (butiker, partner, moms), bokföras och visas i kassaflödet.
