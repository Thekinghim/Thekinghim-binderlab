# Binderlab: så räknas siffrorna

Version av beräkningsreglerna: **1.7.0** (`CALC_VERSION` i `src/domain/profitability.ts`, sparas med varje rapport).

Det här dokumentet beskriver hur panelen och rapporterna räknar fram intäkt, inköp, avgifter, VMB-moms, butiksersättning och vinst. Det är skrivet så att en bokhållare ska kunna räkna efter för hand. Alla exempel nedan finns som automatiska tester i `src/domain/*.test.ts` och kontrolleras vid varje ändring.

## 1. Grundregler

| Regel                  | Innebörd                                                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Belopp i öre           | Alla belopp räknas i hela öre (49,00 kr = 4 900 öre). Decimaltal används aldrig för pengar.                                                                                                                                        |
| Procent i baspunkter   | 1 % = 100 bp, 100 % = 10 000 bp. Provision 10 % = 1 000 bp.                                                                                                                                                                        |
| Affärsdatum            | Varje order har ett datum i svensk tid (Europe/Stockholm). Alla regler (pris, avtal, placering, period) gäller per kalenderdag. Klockslag och tidszoner påverkar inte beräkningen.                                                 |
| Perioder och intervall | Start- och slutdag ingår alltid. "1–30 nov." är 30 dagar. Ett avtal "giltigt till 15 nov." gäller hela 15 nov.                                                                                                                     |
| Avrundning             | Halva öre avrundas uppåt (bort från noll): 122,5 → 123, 122,49 → 122. Avrundning sker **per order** (moms, kortavgift, provision) eller **per butik och månad** (hyra), aldrig på summor. Summor är summor av redan avrundade öre. |
| Ett pack per order     | Varje order är ett sålt pack.                                                                                                                                                                                                      |
| Ordrar ändras inte     | En importerad order ändras eller återbetalas aldrig.                                                                                                                                                                               |

## 2. Varje order för sig

För en order med betalt belopp _B_ (inklusive eventuell moms):

| Post        | Formel                                      | Kommentar                                                                                                                                                                     |
| ----------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Moms        | round(_B_ × momssats / (10 000 + momssats)) | Momsen "ur" ett belopp som inkluderar moms. I dag är momssatsen 0.                                                                                                            |
| Nettointäkt | _B_ − moms                                  | Detta är "intäkt" i panelen.                                                                                                                                                  |
| Kortavgift  | round(_B_ × kortavgift / 10 000)            | På beloppet **inklusive** moms. I dag är kortavgiften 0.                                                                                                                      |
| Provision   | round(netto × provision / 10 000)           | På beloppet **exklusive** moms, enligt det avtal som gällde i den butik där automaten stod den dagen. Vid vinstdelning 0 här: andelen räknas per butik och månad (avsnitt 4). |
| Inköp       | inköpspriset som gällde orderns dag         | Se avsnitt 3. Saknas pris räknas ordern inte in i vinsten (avsnitt 5).                                                                                                        |

**Exempel** (moms 25 %, kortavgift 2,5 %, provision 10 %, order på 49,00 kr):

- Moms = round(4 900 × 2 500 / 12 500) = 980 öre
- Netto = 4 900 − 980 = 3 920 öre
- Kortavgift = round(4 900 × 250 / 10 000) = round(122,5) = 123 öre
- Provision = round(3 920 × 1 000 / 10 000) = 392 öre

Med dagens inställningar (moms 0, kortavgift 0) blir netto = betalt belopp och provisionen 10 % av det betalda beloppet: 490 öre.

**Vilken butik?** Automatens placering avgör: den butik automaten stod i på orderns datum. Flyttar en automat mitt i perioden räknas order före flytten på den gamla butiken och dess avtal, order efter flytten på den nya. Order från en automat som inte var placerad någonstans den dagen (eller som inte är kopplad till någon automat) får ingen provision och ingen hyra, och visas på egna rader (se avsnitt 5).

**En regel för placeringar, överallt.** En automats **första** placering gäller också dagarna före den, tillbaka till automatens första försäljning. Automaten läggs ofta upp och placeras den dag den kopplas till Binderlab, medan försäljningen som importeras går längre tillbaka. Den försäljningen gjordes i butiken där automaten först ställdes, och butiken ska ha sin andel på den. Samma regel gäller på Hem, Lönsamhet, Butiker och Order, och i butiksrapporten, avräkningen, bokföringen och i valet av vilka butiker som ska ha en avräkning (`queryEffectivePlacements` i `src/server/data/core/queries.ts`, `effectivePlacements` och `placedInStore` för panelen). Före version 1.4.0 räknade bara panelen så: rapporten, avräkningen och bokföringen gav butiken ingenting för dagarna före placeringen. Senare placeringar (flyttar) gäller från sitt datum som förut. Testet `test/db/placering-en-regel.test.ts` visar att butikens andel är densamma på panelen, i butiksrapporten, i avräkningen och i bokföringen för en automat med försäljning före sin första placering.

**Kortavgiften gäller från ett datum.** Satsen sparas med startdatum (`organization_settings.card_fee_history`): en order får satsen som gällde orderns dag, och en ändring gäller från sitt datum och framåt. Försäljning före datumet räknas som förut. Förvalt startdatum är första dagen som inte är låst: dagen efter den senaste månad som är stängd, har en betald avräkning eller har skickad bokföring (inget låst = all försäljning). Före 1.4.0 fanns en enda sats för alla datum, så en ändring räknade om all historik. En ändring som skulle ge någon dag i en stängd månad en annan sats nekas av databasen (BL004). Momssatsen är fortfarande en sats för alla datum.

## 3. Inköpspriser

Varje titel har inköpspriser per order (= per pack) med ett **giltig från**-datum. För en order gäller **det senaste priset med giltig från ≤ orderns datum**. Finns inget sådant pris saknar ordern inköpspris.

Det betyder att:

- en prisändring gäller från och med sitt datum; order på själva ändringsdagen får det nya priset,
- gamla perioder räknas alltid med de priser som gällde då, även om priset har ändrats senare,
- ett pris som läggs in i efterhand med ett tidigt giltig från-datum slår igenom direkt på alla order från det datumet, även i gamla perioder (stängda månader skyddas av databasen, inte av beräkningen; appen stänger månaden när dess sista avräkning betalas eller bokföringen markeras som skickad, se avsnitt 31),
- prishistoriken visar varje pris med "giltig till" = dagen före nästa pris.

**Exempel: prisändring mitt i perioden.** Titel A kostar 20,00 kr från 1 sep. och 25,00 kr från 16 okt. Automat 1 står i butik 1 hela oktober, avtal med provision 10 % och hyra 62,00 kr/månad, ingen moms och ingen kortavgift.

| Order | Datum   | Belopp | Inköp                                |
| ----- | ------- | ------ | ------------------------------------ |
| o1    | 5 okt.  | 49,00  | 20,00                                |
| o2    | 10 okt. | 49,00  | 20,00                                |
| o3    | 15 okt. | 49,00  | 20,00 (sista dagen med gamla priset) |
| o4    | 16 okt. | 49,00  | 25,00 (ändringsdagen)                |
| o5    | 20 okt. | 49,00  | 25,00                                |
| o6    | 31 okt. | 59,00  | 25,00                                |

| Post             | Uträkning                   | Öre               |
| ---------------- | --------------------------- | ----------------- |
| Intäkt           | 5 × 4 900 + 5 900           | 30 400            |
| Inköp            | 3 × 2 000 + 3 × 2 500       | 13 500            |
| Avgifter         | 0                           | 0                 |
| Provision        | 5 × 490 + 590               | 3 040             |
| Hyra             | hel månad                   | 6 200             |
| Butiksersättning | 3 040 + 6 200               | 9 240             |
| **Vinst**        | 30 400 − 13 500 − 0 − 9 240 | **7 660**         |
| Marginal         | 7 660 / 30 400 = 25,197 %   | 2 520 bp (25,2 %) |

Samma order med moms 25 % och kortavgift 2,5 %: intäkt 24 320, inköp 13 500, avgifter 763, provision 2 432, hyra 6 200, vinst 1 425, marginal 5,9 %.

## 4. Butiksersättning: vinstdelning, provision och hyra

Butiksersättning = andel av vinsten + provision + hyra.

Ett avtal har ett **underlag** (`store_agreements.commission_base`):

| Underlag             | I formuläret (Butiker)            | Andelen (`commission_bp`) räknas på                  |
| -------------------- | --------------------------------- | ---------------------------------------------------- |
| `profit_after_costs` | **Vinstdelning 50/50** (standard) | vinsten efter kostnader, per butik och månad (nedan) |
| `net_excl_vat`       | Andel av försäljning              | beloppet exkl. moms, per order (provision, nedan)    |

Hyra kan läggas till båda och är tom som standard. Nya villkor skapas med **Skapa avtal** (Avtal, Butiker och Expansion): vinstdelning med 50 % (5 000 bp) och förlusthantering `zero`. "Andel av försäljning" går bara att välja när ett gammalt sådant avtal rättas under Butiker. Databasens standardvärde för underlaget är fortfarande `net_excl_vat`, så att rader som läggs in utan underlag (seed, tester, äldre kod) behåller sin betydelse.

### Vinstdelning (`src/domain/profit-split.ts`)

Räknas per **butik, kalendermånad och avtal** (de dagar i månaden avtalet gällde), på butikens order **med inköpspris**:

| Post            | Formel                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| Försäljning     | Σ belopp **inklusive** moms                                                                                        |
| Återbetalningar | Σ återbetalt till kunder (kundärenden) med återbetalningsdag i avtalets dagar                                      |
| Inköp           | Σ inköp för de sålda packen som andelen räknas på: från 1 nov. 2026 **pris mot kund** (nedan), annars inköpspriset |
| VMB-moms        | 0 (standard); 20 % av (försäljning − återbetalningar − inköp) om positivt bara om avtalet drar av VMB före delning |
| Kortavgifter    | Σ kortavgift per order (avsnitt 2)                                                                                 |
| **Vinst**       | försäljning − återbetalningar − VMB-moms − inköp − kortavgifter                                                    |
| Butikens andel  | round(vinst × andel / 10 000) om vinsten ≥ 0                                                                       |
| Vid förlust     | `zero` (standard): 0 kr. `proportional`: round(vinst × andel / 10 000), negativt                                   |
| Vår andel       | vinst − butikens andel (+ skillnaden mellan pris mot kund och vårt inköpspris, nedan)                              |

- **Pris mot kund i butikens andel (från 1 nov. 2026).** Ägarens beslut: för försäljning från och med **1 november 2026** (`CUSTOMER_PRICE_SHARE_FROM` i `src/domain/profit-split.ts`, det enda stället datumet står i koden; databasens spärr har samma datum i `private.customer_price_share_from()`) räknas raden **Inköp** i vinstdelningen per order på **pris mot kund** (`purchase_prices.customer_price_ore`, leverantörens högre listpris) för den prisperiod som gällde orderns dag. Saknar perioden pris mot kund används vårt inköpspris (`unit_cost_ore`) för den ordern. Före datumet räknas allt på vårt inköpspris, som förut. Allt i tabellen ovan (VMB-moms med avtalets val, vinst, förlustgolvet `zero`, avrundningen) räknas då på det inköpet, och fördelningen på orderna sker efter varje orders vinst på samma inköp (`LedgerEntry.shareCostOre`).
  - **Vår vinst räknas fortfarande på vårt verkliga inköpspris**: vår del = intäkt − vårt inköp − kortavgifter − butikens andel (− hyra, VMB-moms enligt vyn, som förut). Skillnaden (pris mot kund − vårt pris) × antal pack stannar alltså hos oss: med 50 % får butiken hälften av en mindre vinst. Lönsamhet, Hem, Pengar, Butiker, Inköpspriser, Bokföring, delägarrapporten och AI-verktygen läser andelen ur samma liggare och räknar vårt inköp som förut.
  - **Butiken ser aldrig vårt inköpspris.** I butiksrapporten, avräkningen (Att betala, betalning för en egen period), e-posten och portalen är raden Inköp pris mot kund-underlaget och Vinst vinsten på det; vårt inköp och vår marginal finns inte i något som lämnar ut till butiken (`StoreMonthSplit.ourPurchasesOre` finns bara i våra egna vyer). Utan pris mot kund är underlaget vårt inköpspris, enligt avtalet som förut: **då ser butiken vårt inköpspris** i raderna Inköp och Vinst (per pack när månaden bara har en titel), precis som före 1 nov. 2026. Det är ägarens reservregel och accepterat; vill man undvika det ska varje titel som säljs i en butik med vinstdelning ha pris mot kund för perioden från 1 nov. 2026 (i en månad med blandade perioder räknas order före det datum då pris mot kund börjar på vårt pris). Testas i `test/db/kundpris-andel.test.ts`.
  - **Varning när reservregeln används.** Uträkningen ändras inte, men ägaren (och admin) varnas: Att göra och Inköpspriser visar "N sålda titlar saknar pris mot kund" med titlarna och antal order (order de senaste 45 dagarna, tidigast 1 nov. 2026, i butiker med vinstdelning, där prisperioden på orderdagen har inköpspris men inget pris mot kund), med länk till Inköpspriser. Rapporter visar samma varning för den valda butiksrapporten (butik eller samlad, rapportens dagar) innan den godkänns och skickas. Varningen sparas aldrig i rapporten och når aldrig butiken, påfyllaren eller läsaren (`shareCostFallsBack` i `src/domain/profit-split.ts`, `src/domain/share-fallback.ts`, `src/analytics/todos/share-fallback.ts`, `src/server/reports/share-fallback-warning.ts`; testas i `test/db/kundpris-varning.test.ts`).
  - Gäller bara vinstdelning (`profit_after_costs`). Provision på försäljningen och hyra påverkas inte.
  - **Förhandsvisningen på Inköpspriser** ("Kvar per order blir …", butikens andel och vår del) räknas med det pris mot kund som skrivs i formuläret, även när bara pris mot kund ändras (då med vårt pris i dag), så att den visar samma andel som efter sparandet.
  - Pris mot kund lägre än vårt pris (eller 0 kr) används som det står: butikens andel blir då större än på vårt pris. Det är ett angivet pris, inte "saknas".
  - **Redan skapade avräkningar räknas inte om.** En betald avräkning och en betald betalning för en egen period (förskott) står kvar och dras av som förut. En obetald avräkning räknas alltid om med dagens priser (avsnitt 31), så en november-avräkning som inte är betald följer den nya regeln. Ett ändrat pris mot kund läser om andelar och avräkningar som ett ändrat inköpspris.
  - **Stängda månader:** pris mot kund får inte ändras för dagar från 1 nov. 2026 i en stängd månad (databasens spärr `purchase_prices_period_guard`, felkod BL004). Före datumet påverkar priset inga siffror och får ändras som förut.

- **Utan VMB som standard; knapp för att slå på.** Valet **Dra av VMB-moms före delning** (`store_agreements.vmb_before_split`, per avtal) är **av** som standard, även för alla befintliga avtal: butikens andel = andel × (försäljning − återbetalningar − inköp − kortavgifter), utan VMB-avdrag, och en eventuell VMB-moms bärs helt av oss. På = butikens andel räknas på vinsten efter VMB-moms. Valet görs i Skapa avtal och i avtalsformuläret under Butiker, och står i avtalets text (PDF); i butiksrapportens rad "Avtal" och i Bokföringens sammanfattning per butik står VMB bara när valet är på ("… (VMB-moms dras före delning)").
- VMB-momsen är vinstmarginalbeskattningen: 25 % moms på marginalen inklusive moms = 20 % av marginalen (25/125). Den räknas här på butikens månad, inte på hela redovisningsperioden som i momsdeklarationen (Ekonomi → Bokföring, med underskott som förs vidare); ett underskott förs inte vidare mellan månaderna i butiksavräkningen. Uträkningen är densamma överallt (`src/domain/vmb.ts`: `vmbVat`, `vmbChain`, `vmbVatOfMargin`); bokföringen, butiksavräkningen och vår vinst (avsnitt 5) använder den.
- Avrundning: halva öre bort från noll, **en gång** per butik, månad och avtal (inte per order).
- Liggaren fördelar butikens andel på månadens order med inköpspris i proportion till beloppet inkl. moms, med största-restmetoden, så att alla vyer (titel, automat, dag …) summerar exakt till andelen. Order utan inköpspris bär ingen andel.
- Byts avtalet mitt i månaden räknas en vinstdelning per avtal, var och en på sina dagar.
- **Återbetalningar** (kundärenden med återbetalt belopp) dras från butikens försäljning i den månad pengarna gick tillbaka, på butiken där automaten stod den dagen (`refunds` i liggarens indata). Butiken får alltså inte andel av pengar som gått tillbaka till kunden. Fördelningen på orderna sker som förut på beloppet; återbetalningen ändrar bara summan som fördelas.
- **Köp som inte levererades** (från 1.7.0, `src/reports/undelivered.ts`; bara butiksrapporten, den samlade rapporten och avräkningen, och därmed utbetalningen). Ett köp hos Vndy med status NEEDS_REFUND blir order för hela köpet, men oftast kom bara en del av varorna ut. Vndy säger inte per köp vad som levererades, bara per automat och dag i försäljningsrapporten (`deliveredOre`, skulden `owedOre`), som synken sparar i `vndy_daily_totals` (`src/server/vndy/sales-report.ts`, de senaste 45 dagarna, första gången från automatens första köp). Per automat och dag: **ej levererat = min(NEEDS_REFUND-ordernas belopp, max(0, våra räknade Vndy-order − levererat))** (`private.report_vndy_delivery_days`). Dagen är Vndys dag (köpets `created_at_source` i Europe/Stockholm, som rapportens `period`), inte orderns affärsdag. "Räknade Vndy-order" är det Vndy räknar som levererat: räknade order och manuellt markerade testköp (personalens köp är betalda och levererade), men inte köp som återbetalats eller betalsättet "simulated"; NEEDS_REFUND-orderna är aldrig testköp. Saknas dagssumman (inte hämtad) blir avdraget 0 och dagen står i underlaget (`compensation.undelivered.missingDays`); ägaren ser varningen "Dagssumma saknas för N dagar – avdraget kan vara för lågt." i rapportens granskning och på avräkningen (aldrig butiken). Ett svar med `includesAmounts: false` sparas inte. Butiksportalen räknar samma avdrag (`public.portal_undelivered`: bara automat, dag, belopp och skuld). Avdraget hör till butiken där automaten stod köpdagen och till avtalet den dagen:
  - **vinstdelning:** dras från försäljningen som en återbetalning (i `profitSplit` som `refundsOre`, i rapporten som egen rad `undeliveredOre`). Varorna blev kvar i automaten: inköpet för dem dras från inköpen (round(NEEDS_REFUND-ordernas inköp × ej levererat / deras belopp), `undeliveredPurchasesOre`), och kortavgiften för det som aldrig drogs från kunden (ej levererat − skulden) från kortavgifterna (round(ordernas kortavgift × det / deras belopp), `undeliveredCardFeesOre`);
  - **provision:** provisionen räknas inte på beloppet: round((belopp − moms) × provisionssats / 10 000) per automat och dag dras som steget "Köp som inte levererades" (negativt), och `commissionOre` är provisionen efter avdraget;
  - **hyra** och dagar utan avtal påverkas inte.
    Rapporten (PDF, mejl, samlad rapport, avräkningen) visar raden "Köp som inte levererades" med minus och under den "Kunden fick inte varan. Beloppet räknas inte i ersättningen. Varav X kr ska betalas tillbaka till kunder." (X = skulden för raden, högst beloppet, bara när den är större än 0). Ingen lista per köp. Bokföringen, delägarrapporten, panelen och vinstfördelningen räknar med orderna som förut. Exempel (verkligt fall, 11–20 dec. 2026): räknade Vndy-order 28 687 kr varav NEEDS_REFUND 3 615 kr, levererat 26 856 kr: ej levererat = min(3 615, 28 687 − 26 856) = 1 831 kr; butikens försäljning i vinstdelningen blir 26 856 kr. Den dagliga kontrollen lägger tillbaka avdraget när den jämför avräkningen med panelen.
- **Kortavgifterna** är den modellerade avgiften (Inställningar, `card_fee_bp`), inte de faktiska avgifterna i utbetalningsfilerna. Sätt avgiften till den verkliga effektiva satsen innan första utbetalningen till en butik.
- **Delmånad är preliminär.** Förlustgolvet och avrundningen gäller hela månaden. En vy över en period som bara täcker en del av månaden (t.ex. "senaste 30 dagarna") räknar vinstdelningen på de dagarna och markerar den (`StoreMonthSplit.partialMonth`); den kan skilja från butiksrapporten för hela månaden, som alltid är den som gäller.
- **Butiksrapport med eget datum** (Rapporter → Period → Eget datum, t.ex. 15–31 okt.; högst ett år, till högst i dag). Vinstdelningen räknas som vanligt **per kalendermånad och avtal** på intervallets dagar, som i liggaren (Butiker, Lönsamhet för samma datum): förlusthanteringen och avrundningen gäller varje månad för sig, och över ett månadsskifte står ett andelssteg per månad. En förlust i en månad kvittas alltså inte mot vinst i en annan. Provisionen räknas per order som vanligt. Hyran räknas per kalendermånad för intervallets dagar (round(månadshyra × dagar / dagar i månaden), ett hyressteg per månad). Jämförelsen görs mot lika många dagar närmast före (`previousPeriod`). Ett intervall som är exakt en hel månad blir den vanliga månadsrapporten. Bokföringsunderlaget kan också ha eget datum (inom ett räkenskapsår).
- **Delägarrapport med eget datum** (Rapporter → Delägare → Eget datum, t.ex. 1–15 nov.; samma gränser). Uträkningen är exakt densamma som för en månad, bara på intervallets dagar: samma liggare som Lönsamhet för samma datum (vinst = intäkt − inköp − avgifter − butiksersättning för order med inköpspris, hyran per dag), och vinstfördelningen med `allocateToOwners` enligt ägarandelarna som gällde periodens sista dag. Lagervärdet gäller periodens sista dag. Jämförelsen görs mot lika många dagar närmast före och mot samma datum i fjol; utvecklingen slutar med månaden där intervallet slutar (sista månaden räknas till och med slutdatumet), och rekordmånad utses inte. Ett intervall som är exakt en hel månad blir den vanliga månadsrapporten. Ett eget datum ersätter aldrig månadens rapport (olika perioder).
- **Bokföringen** (`buildAccountantReport`) räknar `profitSplitUnpricedOrders`: order utan inköpspris i butiker med vinstdelning. Är det fler än 0 säger slutsatsen att butikernas andel inte är färdigräknad och inte ska bokföras förrän priserna finns.
- **Saknat inköpspris stoppar butiksrapporten.** Har någon av butikens order i månaden inget inköpspris räknas rapporten inte (aldrig med en gissning): förhandsvisningen och "Skapa utkast" visar en rad, t.ex. "Butiksrapporten kan inte räknas: 3 order saknar inköpspris (Mystery Pack Premium). Lägg in priserna under Inköpspriser.", med länk till Inköpspriser.
- Butiksportalen ser inga inköpspriser. Där står andelen som "i månadsrapporten" tills rapporten är godkänd; den godkända rapporten visar hela uträkningen.
- Butiksrapporten visar avtalet ("50 % av vinsten efter kostnader, giltigt från …"; med avtalets val på "… (VMB-moms dras före delning) …") och tabellen Försäljning, (Återbetalningar), VMB-moms (bara när avtalet drar av den), Inköp, Kortavgifter, Vinst, Er andel 50 %, (Hyra). Raden "Er ersättning" (andel + hyra) visas bara när det finns hyra eller provision; annars är den samma tal som "Er andel". Inköp och vinst visas bara som månadens summor för butiken, aldrig per titel eller automat. Tabellen står i både den korta rapporten (standard) och rapporten med "Visa detaljer i rapporten"; valet ändrar bara vad som visas utöver uträkningen (titlar och service), aldrig siffrorna (se `docs/product.md`).
- Avtalsmallen (`src/reports/contract-pdf.ts`) skriver samma definition. Med `proportional` bär butiken sin andel av en förlust den månaden; förlusten förs inte vidare till kommande månader.
- **Uppskattningar per order** (prisändring i Expansion, `price-change.ts`): butikens nya andel = nuvarande andel + andel × (ny ordervinst − nuvarande ordervinst), ordervinst = belopp − VMB-moms − inköp − avgift, där inköpet är andelens underlag (pris mot kund från 1 nov. 2026). Månadens förlustgolv räknas inte om. Med vyknappen drar vårt nya bidrag VMB-moms: orderns del av månadens VMB-moms + 20 % av ändringen i orderns marginal (aldrig under 0).
- **Nya platser** (Expansion, `estimate.ts`): utan erbjuden hyra används liknande platsers faktiska ersättning (som redan är vinstdelning). Med erbjuden hyra räknas villkoren som vinstdelning 50 % + hyra: andel × max(0, täckningsbidrag) på platsens hela underlag, utan VMB-avdrag som nya avtal (med `vmbBeforeSplit` på: andel × max(0, täckningsbidrag − VMB-moms)). Fältet "Erbjuden provision" finns inte längre.

**Exempel** (kortavgift 2 %, vinstdelning 50 %): två pack à 199,00 kr (inköp 130,00 kr) och ett à 249,00 kr (inköp 165,00 kr).

| Post           | Uträkning               | Öre        |
| -------------- | ----------------------- | ---------- |
| Försäljning    | 2 × 19 900 + 24 900     | 64 700     |
| Inköp          | 2 × 13 000 + 16 500     | 42 500     |
| VMB-moms       | standard: dras inte     | 0          |
| Kortavgifter   | 398 + 398 + 498         | 1 294      |
| Vinst          | 64 700 − 42 500 − 1 294 | 20 906     |
| Butikens andel | 50 % av 20 906          | **10 453** |
| Vår andel      | 20 906 − 10 453         | 10 453     |

Med avtalets val "Dra av VMB-moms före delning" på: VMB-moms 20 % av (64 700 − 42 500 = 22 200) = 4 440, vinst 64 700 − 4 440 − 42 500 − 1 294 = 16 466, butikens andel 8 233.

Förlust: ett pack à 100,00 kr med inköp 130,00 kr ger marginal −30,00 kr, ingen VMB-moms och vinst −30,00 kr; butiken får 0 kr (`zero`).

**Exempel med pris mot kund** (november 2026, ingen kortavgift, vinstdelning 50 %): två pack à 200,00 kr av titel A (vårt pris 100,00 kr, pris mot kund 120,00 kr) och ett à 300,00 kr av titel B (vårt pris 150,00 kr, pris mot kund 180,00 kr).

| Post                           | Uträkning                                     | Öre        |
| ------------------------------ | --------------------------------------------- | ---------- |
| Försäljning                    | 2 × 20 000 + 30 000                           | 70 000     |
| Inköp (underlaget, butiken)    | 2 × 12 000 + 18 000                           | 42 000     |
| Vinst (underlaget)             | 70 000 − 42 000                               | 28 000     |
| Butikens andel                 | 50 % av 28 000                                | **14 000** |
| Vårt inköp (bara våra vyer)    | 2 × 10 000 + 15 000                           | 35 000     |
| **Vår del**                    | 70 000 − 35 000 − 14 000                      | **21 000** |
| Som förut (utan pris mot kund) | andel 50 % av 35 000 = 17 500; vår del 17 500 |            |

Butiken ser Försäljning 700 kr, Inköp 420 kr, Vinst 280 kr, Er andel 50 % 140 kr. Samma försäljning i oktober 2026 ger andelen 175 kr (vårt pris), med eller utan pris mot kund.

### Provision (andel av försäljning)

Räknas per order (avsnitt 2) med avtalet för orderns butik och dag. Byts avtalet mitt i månaden får order före bytet den gamla satsen och order efter bytet den nya. Avtal utan provision (bara hyra) ger provision 0.

### Hyra

Hyran räknas **per butik och kalendermånad**, för de dagar i månaden som ligger i den valda perioden och där ett avtal med hyra gällde:

> hyra = round( Σ (månadshyra × antal dagar med den månadshyran) / antal dagar i månaden )

- En hel månad med samma avtal ger exakt månadshyran (även februari).
- Delmånad räknas per dag: 10–20 nov. (11 dagar) med 1 000 kr/månad = round(100 000 × 11 / 30) = 36 667 öre.
- Byts avtalet mitt i månaden vägs hyrorna efter dagar och avrundas en gång. 1–15 nov. 30 000 kr/mån och 16–30 nov. 45 000 kr/mån: (3 000 000 × 15 + 4 500 000 × 15) / 30 = 3 750 000 öre.
- En period över månadsskiftet ger en hyra per månad: 20 okt.–10 nov. med 310 kr/mån = 12 000 öre för oktober (12 av 31 dagar) och 10 333 öre för november (10 av 30 dagar).
- Hyran gäller enligt avtalet, oavsett om automaten sålde något. Avtal med bara provision ger ingen hyra.

Eftersom hyran avrundas per butik och månad kan två halvor av en månad tillsammans skilja ett öre från hela månaden. Månadsrapporter räknar alltid hela månader och påverkas inte.

### Fördelning av hyran på order

Hyran för en butik och månad fördelas på butikens order den månaden (inom perioden) **i proportion till nettointäkten × den månadshyra som gällde orderns dag**, så att varje order bär sin del. En order på en dag då butiken inte hade något hyresavtal (till exempel före ett byte från bara provision till hyra) bär alltså ingen hyra, och efter en hyreshöjning mitt i månaden bär en krona försäljning mer hyra än före. Gäller samma hyra hela månaden blir det helt enkelt i proportion till nettointäkten. Fördelningen görs med **största-restmetoden** så att delarna summerar exakt till hyran:

1. Varje order får heltalsdelen av hyra × orderns vikt / summa vikter, där vikt = netto × dagens månadshyra.
2. De öre som blir över delas ut ett i taget till de order som har störst rest. Lika rest: den order som kommer först i datumordning (sedan order-id).

Exempel: hyra 62,00 kr på fem order à 49,00 och en à 59,00 (netto 30 400). 6 200 × 4 900 / 30 400 = 999,34 och 6 200 × 5 900 / 30 400 = 1 203,29. Heltalsdelarna blir 5 × 999 + 1 203 = 6 198; de två öre som är över går till de två första orderna à 49,00 (rest 0,34 är större än 0,29). Resultat: 1 000, 1 000, 999, 999, 999, 1 203 = 6 200.

Har alla order på dagar med hyra nettointäkt 0 fördelas hyran efter dagens månadshyra (lika när hyran är densamma).

**Exempel: avtalsbyte mitt i månaden.** Butik 1 har bara provision t.o.m. 4 nov. och 300 kr/mån i hyra från 5 nov. Perioden är 1–10 nov., så hyran blir 30 000 × 6 / 30 = 6 000 öre. Order: 4 nov. 59,00, 5 nov. 49,00 och 10 nov. 59,00. Ordern 4 nov. har vikt 0 (ingen hyra den dagen). De andra har vikterna 4 900 × 30 000 och 5 900 × 30 000, det vill säga 4 900 : 5 900. 6 000 × 4 900 / 10 800 = 2 722,2 och 6 000 × 5 900 / 10 800 = 3 277,8 → 2 722 + 3 277 = 5 999; öret går till den största resten → 0, 2 722 och 3 278.

### Ej fördelad hyra

Ej fördelad hyra är hyra som inte bärs av någon order med inköpspris:

- en butik har hyra en månad men inga order på dagar med hyra den månaden i perioden, eller
- hyran har fördelats på en order som saknar inköpspris (avsnitt 5).

Den är ändå en kostnad för perioden och dras alltid från vinsten. Den visas som:

- en egen rad **"Ej fördelad hyra"** (nyckel `unallocated`) per titel och per automat,
- på **butikens rad** i vyn per butik,
- på **månadens rad** i vyn per månad,
- **per dag och per vecka på de dagar den gäller**: butik-månadens hyra fördelas på avtalets dagar i perioden (vikt = månadshyran den dagen, största rest, så att summan är exakt butik-månadens hyra), och hyran på en order utan pris ligger på orderns dag. Staplarna per dag och vecka summerar därför exakt till periodens vinst; ingen rest ligger utanför dem.

## 5. Lönsamhet

### Vinst och marginal

> vår vinst (standard) = intäkt − inköp − avgifter (− VMB-moms med vyknappen "Med VMB"), FÖRE butikernas andel
>
> vår del (med "Visa butikernas andel" eller vald butik) = vår vinst − butikernas andel (butiksersättning = provision/vinstdelning per butikens eget avtal + hyra)
>
> marginal = round(vinst × 10 000 / intäkt) bp

Marginalen visas inte (–) när intäkten är 0. **På Hem** heter talen likadant i hjältekortet, nyckeltalen (det enda telefonen visar) och Resultat (datorn): "Vinst" och "Vår marginal" före andelen, "Vår del" och "Marginal efter andel" efter den, med en decimal ("27,9 %"), och med andelen dragen står fotnoten "Vinst och marginal är efter butikernas andel (Efter andel är valt)." Hem har vyknappen som två lägen vid talen, **Före andel** och **Efter andel** (samma val som "Visa butikernas andel" på de andra sidorna), och ägare och admin ser dessutom "Butikernas andel X kr · period" (aldrig läsaren, påfyllaren eller en demo). Perioden står under marginalen, eftersom periodvalet sparas per webbläsare (en arbetsdag). Etiketten säger vilken marginal det är (`hemShareLabels` i `src/app/(app)/_hem/v2/hero-model.ts`, testas i `test/db/consistency-andel.test.ts`). Samma vinst och marginal visas på Hem, Lönsamhet (vattenfall, nyckeltal, tabeller, CSV och utvecklingen per dag/vecka/månad), Butiker, Automater, Enhetsekonomi, Expansion, Värde, Ekonomi (fasta kostnader), i Att göra/Värt att veta och i AI-svaren.

**Vyknappen "Visa butikernas andel"** (standard **av**): av = vår vinst och marginal före butikernas andel; andelen syns inte och avgifterna innehåller den aldrig. På = varje butiks andel enligt dess eget avtal dras (summerad), visas som "Butikernas andel" och vinsten heter "Vår del"; vattenfallet får steget "Till butikerna". En **vald butik** (`?butik=`, butikens sida) drar alltid just den butikens andel, med villkoren i etiketten ("Sega gubben 50 % av vinsten"). Ett automatfilter är ingen vald butik. En källa: `Settings.deductStoreShare` (`src/domain/store-share.ts`), satt av `loadDomainInputFor` från förfrågans läge (`requestStoreShareState`): först adressens `?andel=1/0` (proxyn skickar det i en egen header), sedan **personens sparade val** (`profiles.store_share_view`, samma på datorn och telefonen), sedan kakan `binderlab-andel` (bara innan något val har sparats; en sådan kaka sparas på personen första gången appen laddas), annars av. Knappen sparar valet på personen och skriver kakan som snabb kopia, så valet gäller på alla sidor och enheter (`test/db/hem-andel.test.ts`, `e2e/35-hem-andel.e2e.test.ts`). Utan flaggan (avräkningar, butiksrapporter, revisors- och delägarrapporter, bokföring, portalen) dras andelen som förut: det butikerna ska ha ändras aldrig. Testas i `src/domain/store-share.test.ts` och `test/db/consistency-andel.test.ts` (alla sidor, båda lägena, fyra sorters avtal, mot SQL-facit och avräkningarna).

**Vyknappen "Med VMB"** (kontextraden bredvid period och filter, standard **av**): av = omsättning och vinst före VMB-moms; på = vinsten och marginalen efter VMB-moms i alla vyerna ovan, och vattenfallet får steget VMB-moms. Valet står i URL:en (`?vmb=1`, följer med mellan sidor som perioden) och minns per användare i webbläsaren. Knappen ändrar bara vår vinst: butikens andel följer avtalets val (avsnitt 4) och Bokföringen följer sin egen knapp "VMB i bokföringen" (standard av, avsnitt Bokföringen nedan), oberoende av vyknappen. Delägar- och bokföringsrapporterna räknas utan knappen (vinst före VMB-moms; VMB-momsen står i Bokföringen när "VMB i bokföringen" är på).

**Avstämning** (per butik med vinstdelning 50 %, testas i `src/domain/vmb.test.ts` och `test/db/consistency-vmb.test.ts`):

> vår vinst = försäljning − återbetalningar − inköp − kortavgifter − butikens andel (− VMB-moms med vyknappen)
>
> butikens andel = 50 % × (försäljning − återbetalningar − inköp − kortavgifter − VMB-moms om avtalet drar av den)

Exempel (64 700 sålt, 42 500 inköp, VMB-moms 4 440): avtal på, vy av: andel 8 880, vinst 13 320; avtal på, vy på: 8 880 och 8 880; avtal av, vy av: 11 100 och 11 100; avtal av, vy på: 11 100 och 6 660.

### VMB-moms på vår vinst (`src/domain/ledger.ts`, `src/domain/vmb.ts`)

Bolaget är momsregistrerat. Appen räknar **utan VMB som standard; knapp för att slå på** (vyknappen "Med VMB" här, "VMB i bokföringen" i Bokföringen). VMB räknas som **vinstmarginalbeskattning, samlad per kalendermånad**, och kräver momssats 0 i Inställningar (annars skulle momsen räknas två gånger). Bokföringen kräver momssats 0 även utan VMB (annars skulle momsen bokas som försäljning). Med vyknappen "Med VMB" på dras VMB-momsen från vår vinst (`Settings.vmb` sätts av förfrågan, `vmbApplies`; proxyn läser `?vmb=1`). Med knappen av, eller med en annan momssats, är VMB-momsen på vår vinst 0 och steget visas inte.

Per kalendermånad i den valda perioden, på order **med inköpspris**:

> marginal = Σ belopp inkl. moms − återbetalningar till kunder (återbetalningsdagen) − Σ inköp − underskott från förra månaden
>
> VMB-moms = 20 % av marginalen (= 25/125), avrundad till hela ören (halva bort från noll), om marginalen är positiv; annars 0 och underskottet (−marginal) förs till nästa månad

- **VMB i bokföringen** (Ekonomi → Bokföring, `bookkeeping_settings.vmb_enabled`, standard **av**; knappen "VMB i bokföringen" slår på det, ägare och admin). Av: månadspaketet (SIE 4, PDF, Excel) bokför försäljningen på kontot för försäljning utan VMB (förslag 3000) och resultatet = försäljning − återbetalningar − inköp − kortavgifter − butikernas andel; ingen VMB-moms, ingen rad för utgående moms VMB och inget underskott som förs vidare. På: VMB som nedan (3211/2616, samlad beräkning, underskott förs vidare). PDF:ens rubrikrad säger "med VMB" eller "utan VMB". En månad som markerats som skickad behåller valet den skickades med (ögonblicksbilden; skickade före valet = på). Ändras valet tas nya versioner av de sparade paketen för månader som inte är skickade fram (efter svaret, annars av det schemalagda jobbet eller nedladdningen). En skickad månad med sparat paket får aldrig en ny version (varken av jobbet, nedladdningen eller knappen); ändrade siffror syns som "ändrad sedan skickad", och "Ångra skickad" ger en ny version. Bokföringen kräver momssats 0 i Inställningar, med eller utan VMB.
- **Samma uträkning som Bokföringen** (`vmbVat`/`vmbChain`). För en avslutad hel månad, utan order utan inköpspris och med "Inköpsvärde sålda pack" som underlag, är Lönsamhetens VMB-moms exakt Bokföringens med "VMB i bokföringen" på (testas i `test/db/consistency-vmb.test.ts`).
- **Perioden:** momsen räknas på periodens marginal. Underskottet förs vidare mellan periodens månader och börjar på 0 vid periodens början (ett underskott från före perioden räknas inte; det gör Bokföringen).
- **Preliminär:** täcker perioden bara en del av en månad, eller är en månad i perioden inte slut, är VMB-momsen preliminär (`vmbPreliminary`). Lönsamhet skriver då en rad under vattenfallet ("VMB-momsen är preliminär: perioden är inte en avslutad månad.") och Hem skriver "efter VMB-moms (preliminär)" under vinsten. Den moms som redovisas är Bokföringens, för hela månaden.
- **Fördelning:** månadens VMB-moms fördelas på månadens order med inköpspris i proportion till max(0, belopp − inköp), med största-restmetoden (lika rest: datum, sedan order-id). Därför summerar alla vyer (titel, automat, butik, dag, vecka, månad) exakt till periodens VMB-moms. Order utan inköpspris bär ingen VMB-moms (de ingår inte i vinsten).
- **Filter:** med butiks- eller automatfilter bär urvalets order sin del av hela organisationens VMB-moms (samma fördelning som utan filter, `vmbByOrder`), så att en butiks sida visar samma VMB-moms och vinst som butikens rad. Momsen räknas inte på urvalets egen marginal (VMB redovisas samlat för bolaget).
- **Avstämning (vyknappen på):** försäljning (order med inköpspris) = vår vinst efter återbetalningar + butiksersättning + VMB-moms + inköp + kortavgifter + återbetalningar, exakt på öret. Med knappen av faller VMB-momsen bort ur båda leden.
- **Mot butikens andel (vyknappen på, avtalet drar av VMB):** vid 50/50 är vår vinst efter återbetalningar lika med butikens andel utom för vinsten på order före avtalets startdag (den är helt vår), öresavrundningen per butik och månad och att vår VMB-moms är samlad medan butikens räknas per butik och månad.

**Exempel** (moms 0, kortavgift 0, vinstdelning 50 %, vyknappen på): två pack à 199,00 kr (inköp 130,00 kr) och ett à 249,00 kr (inköp 165,00 kr) i november.

| Post             | Uträkning                                          | Öre    |
| ---------------- | -------------------------------------------------- | ------ |
| Intäkt           | 2 × 19 900 + 24 900                                | 64 700 |
| VMB-moms         | 20 % av (64 700 − 42 500 = 22 200)                 | 4 440  |
| Inköp            | 2 × 13 000 + 16 500                                | 42 500 |
| Butiksersättning | 50 % av (64 700 − 4 440 − 42 500), avtalet på      | 8 880  |
| Vinst            | 64 700 − 4 440 − 42 500 − 8 880                    | 8 880  |
| Fördelning       | vikter 6 900 : 6 900 : 8 400 → 1 380, 1 380, 1 680 |        |

Med en återbetalning på 50,00 kr i oktober och ett pack à 100,00 kr (inköp 130,00 kr) i oktober blir oktobers marginal 10 000 − 5 000 − 13 000 = −8 000: ingen VMB-moms och 8 000 i underskott till november, vars VMB-moms blir 20 % av (22 200 − 8 000) = 2 840.

### Order utan inköpspris

**En order utan inköpspris räknas inte in i vinsten.** Annars skulle vinsten se för hög ut (inköpet saknas). Orderns intäkt, moms, kortavgift och provision hålls därför utanför: i varje rad gäller intäkt, inköp, avgifter och provision **bara prissatta order**.

**Hyran dras däremot alltid i sin helhet.** Hyran är en fast kostnad som butiken ska ha oavsett vad som såldes. Den andel av hyran som fördelats på en order utan pris dras därför från vinsten som **ej fördelad hyra** (avsnitt 4). Annars skulle en saknad inköpspris kunna göra vinsten bättre: i version 1.0.0 gjorde en enda såld order utan pris i en butik med 1 500 kr/mån vinsten 1 500 kr högre än om ingenting alls hade sålts. Nu blir vinsten densamma, −1 500 kr, i båda fallen.

Order utan pris redovisas separat:

| Fält                             | Innehåll                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Order utan pris                  | antal                                                                        |
| Intäkt utan pris                 | deras nettointäkt (och moms separat)                                         |
| Avgifter och provision utan pris | deras kortavgift och provision (ingår inte i vinsten)                        |
| Hyra utan pris                   | deras andel av hyran; **ingår i vinsten** via ej fördelad hyra (informativt) |

Provisionen räknas alltså på alla order (butiken ska ha sin ersättning), men den del som hör till order utan pris ingår inte i vinsten. På så sätt går allt ihop:

- betalt belopp = moms + intäkt + moms utan pris + intäkt utan pris
- all hyra i perioden = hyra (prissatta order + ej fördelad hyra); hyra utan pris är en del av den ej fördelade hyran

Panelen visar hur stor del av intäkten som saknar pris:

> andel utan pris = round(intäkt utan pris × 10 000 / (intäkt + intäkt utan pris)) bp

**Exempel.** Titel A har pris 20,00 kr; titel B och C saknar pris. November, butik 1 med provision 10 % och hyra 100,00 kr. Fyra order av A à 49,00, tre av B à 59,00 och en av C à 129,00. Nettointäkt totalt 50 200, varav 30 600 utan pris: **61,0 % av intäkten saknar inköpspris** (titel B och C). Hyran 10 000 fördelas på alla åtta order; A:s fyra order bär 3 904 och B:s och C:s order 6 096. Raden för A visar vinsten 19 600 − 8 000 − 1 960 − 3 904 = 5 736 öre. B och C visar vinst 0. Raden "Ej fördelad hyra" visar −6 096. Totalt: 19 600 − 8 000 − 1 960 − 10 000 = **−360 öre**.

### Vyer: per titel, automat, butik, dag, vecka och månad

Alla vyer bygger på samma orderliggare (en rad per order med alla belopp ovan). Därför gäller alltid:

- **summan av raderna = totalen**, exakt på öret, för varje kolumn och i varje vy,
- **totalen är densamma** i alla vyer.

Särskilda rader:

| Nyckel        | Var            | Innehåll                                                            |
| ------------- | -------------- | ------------------------------------------------------------------- |
| `unallocated` | titel, automat | ej fördelad hyra                                                    |
| `no-machine`  | automat        | order vars automat i källan inte är kopplad                         |
| `no-store`    | butik          | order från en automat som inte var placerad i någon butik den dagen |

Tidsvyerna (dag, vecka, månad) visar alla dagar/veckor/månader i perioden, även de utan försäljning. Veckor följer ISO 8601 (måndag–söndag, vecka 1 är veckan med årets första torsdag; 2026 har 53 veckor). Veckor och månader som bara delvis ligger i perioden markeras som delvisa.

### Vattenfall

Intäkt → VMB-moms → Inköp → Avgifter → Butiksersättning → Vinst, för prissatta order (steget VMB-moms bara med vyknappen "Med VMB"). Butiksersättningen innehåller all hyra i perioden (även ej fördelad). Avdragen visas som negativa belopp och summerar till vinsten. Bredvid visas intäkten utan pris som "ingår inte".

## 6. Nyckeltal

| Nyckeltal             | Formel                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Intäkt                | Σ nettointäkt (alla order)                                                                     |
| Antal order           | antal order (= antal pack)                                                                     |
| Snittorder            | round(intäkt / antal order)                                                                    |
| Marginal              | round(vinst × 10 000 / intäkt) för prissatta order (efter VMB-moms med vyknappen)              |
| Förändring            | round((nu − före) × 10 000 / \|före\|) bp; visas inte när föregående värde är 0                |
| Största bidragsgivare | raden med störst vinst och dess andel av totala vinsten (visas inte när totala vinsten är ≤ 0) |

## 7. Per titel (sidan Inköpspriser)

För varje titel och vald period, med _n_ = antal order av titeln:

| Post                | Formel                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Snittpris           | round(Σ netto / _n_)                                                                           |
| Aktuellt inköpspris | priset som gäller periodens sista dag                                                          |
| Kvar per order      | round((Σ netto − Σ kortavgift − VMB − _n_ × aktuellt inköpspris) / _n_), före butikens andel   |
| Vår del             | round((Σ netto − Σ kortavgift − Σ provision − Σ hyra − VMB − _n_ × aktuellt inköpspris) / _n_) |
| Butikens andel      | kvar per order − vår del (provision eller vinstdelning + hyra, så att talen går ihop exakt)    |
| Varav hyra          | round(Σ fördelad hyra / _n_)                                                                   |
| Förlustvarning      | vår del ≤ 0                                                                                    |

Med vyknappen "Visa butikernas andel" av och ingen vald butik visas bara kvar per order (före andelen): ingen provision och ingen hyra dras, och kolumnerna för andel, hyra och vår del döljs. Med knappen på eller en vald butik visas butikens andel (hyran ingår, som i Lönsamhet) och vår del.

VMB = med vyknappen "Med VMB" 20 % av max(0, Σ netto − _n_ × aktuellt inköpspris), annars 0.

"Kvar per order" svarar på frågan: vad lämnar nästa sålda pack med dagens inköpspris? Därför används det aktuella priset för alla order i perioden. Snittet av de priser som faktiskt gällde visas också.

Provisionen och hyran är de som faktiskt gällde för titelns order i perioden. Säljs titeln i butiker med olika avtal blir "kvar per order" därför ett snitt över butikerna, vägt efter var titeln faktiskt såldes (till exempel 12 % i en butik och 8 % i en annan). Det är avsiktligt: siffran beskriver titeln som den säljs i dag. Lönsamheten per butik finns i vyn per butik.

**Exempel.** Kortavgift 2,5 %, provision 10 %. Titel B säljs för 49,00 och kostar 48,00: (9 800 − 246 − 980 − 9 600) / 2 = −513 öre per order, alltså **förlustvarning**. Titel A (inköp 20,00): (19 600 − 492 − 1 960 − 8 000) / 4 = 2 287 öre per order.

## 8. Lagerprognos

- Försäljningstakt = sålda pack / antal dagar i fönstret (t.ex. de senaste 7 eller 28 dagarna, kortat om automaten eller titeln är nyare än fönstret).
- Dagar kvar = golv(i lager / takt): hela dagar som lagret räcker. 10 pack och 3 pack/dag → 3 dagar.
- Beräknat tomt = i dag + tak(i lager / takt): dagen då sista packet väntas säljas. 10 pack och 3 pack/dag → om 4 dagar.
- Är takten 0 visas ingen prognos.

### Saldot i automaterna (Lager)

Saldo per plats (titel i automat) = senaste inventeringen + alla händelser efter den (påfyllning, svinn, försäljning
−1 per order). Varifrån inventeringen kommer:

1. **Awish (facit).** Synken läser automatens fack (`Products`) var femte minut (varje schemalagd körning) och vid "Synka nu", för varje
   automat som är kopplad under Datakällor. Facken grupperas per vara (samma namnregel som orderimporten: NFKC,
   blanktecken ihopslagna, gemener; titeln via alias, okänd vara blir ny titel). Antal = summan av
   `current_inventory` i varans fack. Skiljer det sig från saldot, eller har platsen aldrig inventerats, skrivs en
   inventering med källan Awish (`stock_events.source = 'awish'`) vid lästiden. Samma antal ger ingen ny händelse.
   En titel med saldo på platsen som Awish inte listar inventeras till 0 och räknas som utgången (en avslutad
   sortimentsperiod i går om den saknar period). Sortimentet (`machine_slots`) följer Awish från i dag: antal fack per
   titel = antal kanaler; en planerad fördelning från ett senare datum och en genomförd sortimentsändring samma dag
   lämnas orörda. En tom lista från Awish ändrar inget.
2. **Inventering eller påfyllning i Binderlab.**
3. **Ingen av dem: "Saldo okänt".** En plats med bara försäljning visas aldrig som tom. Den räknas inte som Kritisk,
   Låg eller OK, ger inget påfyllningsförslag och står som "Saldo okänt" (antal platser i sidhuvudet, med
   knappen "Koppla Awish" till Datakällor). Samma regel (`isKnownStock` i `src/server/data/core/queries.ts`)
   gäller Att göra, Drift (besöksplanen och maskinhälsan), larmen, Automater, inköpsförslagen och assistenten:
   bara platser med känt saldo räknas.

**Exempel.** Facken A1 (3 st) och A2 (2 st) har "Surging Sparks", saldot i Binderlab är −2 (två order, aldrig
inventerat): inventering 5 från Awish, saldot blir 5. Nästa läsning med A1 = 1: inventering 3. En order efter
läsningen drar 1 (saldo 2) tills nästa läsning.

### Saknade köp från saldot (Awish missar order)

Awish har perioder då köp inte registreras: kortläsaren drar pengarna och automaten lämnar ut packet (Awish saldo i
facket sjunker), men ordern kommer aldrig i Awish orderlista (4 dec. 2026: 15 köp hos Nayax, 8 i Awish). Utan
regeln nedan skulle inventeringen från Awish tyst sänka saldot och köpet saknas i försäljningen.

**Regeln** (`src/server/awish/stock-gap.ts`, i `applyMachineStock` i `src/server/awish/stock.ts`). Synken läser
orderna först och facken sedan, så efter orderna ska det väntade saldot vara lika med Awish. Är Awish **lägre** blir
varje saknat pack en **preliminär order** i datakällan "Saknade köp (från saldot)" (`provider = 'awish_stock_gap'`,
en per organisation, skapas första gången): kort, beloppet = priset i automaten (varans pris i samma läsning,
annars `machine_sale_prices`), tiden = lästiden, automat och titel satta, `orders.stock_gap_from` = automatens förra
läsning (köpet skedde mellan de två läsningarna). Ordernumret (`saldo:<plats>:<titel>:<lästid>:<n>`) är bestämt av
läsningen, så en omkörning skapar inget nytt. Bara när allt detta gäller:

- orderna lästes färdigt i samma körning (de nyaste orderna, `headComplete`), annars kan en minskning vara en vanlig
  order som inte hunnit hämtas; Uppdatera i Fyll på (bara facken) räknar aldrig,
- organisationen är ingen demo,
- automaten har lästs förut och titeln har ett räknat saldo där (aldrig första läsningen),
- titeln står kvar i automaten med kapacitet > 0 (en borttagen vara, t.ex. 20 → 0, är ingen försäljning),
- titeln är inte del av ett produktbyte eller namnbyte, automaten väntar inte på en sändning till Awish
  (`unsentRefillTitles`, uppskjutet byte) och titeln är inte ny i läsningen,
- högst 3 pack per titel och läsning (fler blir en vanlig inventering), och priset är känt,
- titeln har inte tappat ett fack sedan förra läsningen (`lostChannelTitles`: ett borttaget fack är ingen
  försäljning, även när titeln finns kvar i ett annat fack),
- saldot för titeln på automaten har inte ändrats i appen sedan förra läsningen (påfyllning, justering,
  inventering, flytt; allt utom försäljning och Awishs inventeringar): Awish kanske inte visar ändringen än.
  En ändring räknas efter sin tid eller när den sparades (en påfyllning från Fyll på offline sparas senare
  med en tidigare tid). Undantag: en sändning till Awish gick fram (`awish_push`, loggad innan läsningen
  började) efter titelns senaste ändring i appen, titeln är inget mystery pack och saldot före läsningen ryms
  i facken (högst kapaciteten). Sändningen höjde då facken till vårt saldo, så en minskning efteråt är ett
  köp (t.ex. ett köp som Awish saknar direkt efter en påfyllning i appen),
- Awish har inte lämnat ut något i automaten utan försäljning sedan förra läsningen (10 min marginal): testköp
  (`PAY_TEST`), hämtkod (`PAY_PICK_UP_CODE`), gratisköp och okända statusar importeras aldrig som order men sänker
  saldot (`nonSaleVendSince`). Då räknas inget saknat köp i automaten i den läsningen.

I alla undantagen blir skillnaden en vanlig inventering, som före regeln.

**Ordningen i lagret.** De preliminära orderna skrivs i samma transaktion, efter produktbytena och **före**
inventeringarna. Varje order får sin försäljningshändelse (−1, triggern `t50_sale_event`) vid lästiden, så saldot
blir exakt Awish och ingen inventering skrivs för titeln. Uttaget för påfyllning (Awish högre än saldot) räknas på
saldot före läsningen och påverkas aldrig: här är Awish lägre.

**När Awishs order kommer senare** (`20270104000100_saknade_kop.sql` med rättningarna i `20270104000200_saknade_kop_rattningar.sql`, triggern `t45_stock_gap_replace` på
`orders`, gäller alla vägar in: synken, importen, CSV, koppling i kön). En riktig order som får automat och titel
ersätter den äldsta väntande preliminära ordern med samma automat och titel där orderns tid ligger i
`[stock_gap_from − 10 min, ordered_at + 10 min]`. I samma transaktion:

1. `replaced_by_order_id` sätts på den preliminära ordern (sätts bara av databasen),
2. dess försäljningshändelse tas bort (ett kontrollerat undantag i `private.forbid_mutation`): den riktiga orderns
   händelse är minskningen nu, så packet dras en gång och saldot blir som om ordern kommit i tid. Undantag: ligger
   en inventering mellan den riktiga orderns tid och den preliminära händelsen (Awishs ordertid före en läsning
   som inventerade titeln) räknar inventeringen bort den riktiga händelsen; då står den preliminära händelsen kvar,
   annars blev saldot ett pack för högt och nästa läsning skapade ett nytt saknat köp,
3. den preliminära ordern räknas inte: `test_purchase_at` sätts, **samma mekanism som testköp**. Allt som utesluter
   testköp (intäkt, vinst, butikens andel, avräkning, bokföring, rapporter, assistentens vyer, prognos,
   `portal_sales`, `close_period`) utesluter den då, utan en ny regel på varje ställe. Order visar "Ersatt av Awish"
   i stället för "Testköp", och den kan inte ångras (`set_test_purchase` nekar).

**Stängd månad.** Är den preliminära orderns dag i en stängd månad ändras den inte (månadens siffror står kvar).
Den riktiga ordern sparas som en sen order (`late_in_closed_period`) och får i stället `test_purchase_at`, så att
köpet räknas en gång. Har ägaren redan markerat den preliminära ordern som testköp räknas den riktiga (annars räknades
köpet inte alls). Lagret följer samma regel som ovan.

**Vem ser vad.** Ägare och admin ser orderna i Order med etiketten "Från saldot" (detaljvyn: "Från saldot - Awish
saknar ordern") och raden "Awish saknar N köp i dag - räknade från saldot" i Att göra och på Hem. Läsaren ser
etiketten i Order. Påfyllare och butiker ser inget nytt: de läser inte order eller datakällor; butiken ser köpet
som en vanlig försäljning i sin portal (samma siffra som avräkningen). Försäljningsnotisen skickas bara för
Awish-API:ts order, inte för preliminära. Täckningen per automat (`sales_data_until_rows`) räknar inte datakällan
från saldot.

**Exempel.** Awish läses 15:30 (Surging Sparks 4) och 15:35 (2), inga order däremellan: två preliminära order à
79 kr vid 15:35, saldot 4 − 2 = 2 = Awish, ingen inventering. 15:40 kommer Awishs order (köpt 15:33): den äldsta
preliminära ersätts, försäljningen är 2 × 79 kr (en preliminär + en riktig), saldot fortfarande 2.

**Köp från Nayax** (`docs/nayax.md`). Kortläsarens köp läses in från en fil (Datakällor → Nayax) eller Lynx API.
Ett avräknat köp som Awish har (samma automat, samma belopp, högst 3 min isär) ger inget nytt. Annars ersätter det
en väntande preliminär order i fönstret ovan (via `t45_stock_gap_replace`, titeln från den preliminära), eller blir
en ny order i datakällan "Nayax". Kommer Awishs order senare ersätter den Nayax-ordern (`t44_nayax_replace`, samma
mekanism: `replaced_by_order_id` och `test_purchase_at`, händelsen tas bort). Har Lynx hämtat köpen de senaste
10 minuterna och är automaten kopplad skapas inga preliminära order där. En Nayax-order utan titel drar inget ur
lagret förrän saldot sjunker för en titel med samma pris; då får den titeln i stället för en ny preliminär order. Köp från Nayax som
Awish saldo inte har visat (stillastående fack) dras inte ur vårt lager som "Awish-påfyllning", och när Awish saldo
senare kommer ikapp blir minskningen inga nya preliminära order (`docs/nayax.md`, Lagret).

### Preliminärt saldo (tillfälligt, medan Awish inte registrerar köp)

Sedan 2026-12-04 registrerar Awish inga köp och fackens saldo står still. Köp från Nayax läggs in i "Saknade köp
(från saldot)" med ordernummer `nayax-bild:…` (senare en egen Nayax-källa), men Awish-synken inventerar ändå med
Awish oförändrade antal, så saldot blir för högt. Lager, automatens sida och Fyll på visar därför
**preliminärt = saldot − köpen, minst 0**, med etiketten "Preliminärt" och förklaringen "Awish har inte registrerat
N köp. Siffran är Awish saldo minus köpen från Nayax." Fyll på räknar förslaget från det preliminära antalet.

Ett köp räknas (`public.preliminary_stock_gaps`, `src/domain/preliminary-stock.ts`) när ordern är `nayax-bild:…`
eller i en `nayax`-källa, har automat och titel, inte är testköp eller ersatt av Awishs order, är lagd efter stoppet
(`PRELIMINARY_STOCK_SINCE`), en inventering har skrivit över dess försäljningshändelse (eller den saknar en), och
ingen inventering gjord i appen ligger vid eller efter köpet (så länge Awish-synken inte skrivit över den med ett
annat antal; en påfyllning är ett tillägg och nollställer inget). Synkens egna saknade köp
(`saldo:…`) räknas aldrig: Awish antal efter dem är redan lägre. Stängs av med `PRELIMINARY_STOCK_ENABLED` i
`src/lib/preliminary-stock.ts`. En `nayax-bild:…`-order är en preliminär order (med `stock_gap_from`): när samma
köp läses in från Nayax (fil eller Lynx, samma automat och belopp inom fönstret) ersätter Nayax-ordern den, så att
köpet räknas en gång (`docs/nayax.md`).

### Vårt lager (centrallagret)

Vårt eget lager har en egen flik, **Vårt lager** (`/vart-lager`, ägare, admin och läsare; ägare och admin skriver).
Blocket under Prognos & inköp, "Vårt lager & beställ", finns kvar och länkar dit.

| Tal               | Formel                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Antal hemma       | centrallagrets saldo (senaste inventering + händelser efter den). Att skriva antalet = en inventering      |
| + Inköp           | en `receipt`-händelse med det antal som kom hem                                                            |
| I automater       | Σ automaternas kända saldon för titeln (Awish eller inventering), en plats under 0 räknas som 0            |
| Sålt 7 d          | sålda pack de senaste 7 dagarna t.o.m. i dag, alla automater                                               |
| Räcker            | samma som Prognos & inköp: antal hemma / alla automaters takt (14 hela dagar t.o.m. i går), hela dagar     |
| Tar slut inom 7 d | status Kritisk eller Låg: slut och behövs, räcker inte till veckans besök, eller räcker kortare än 7 dagar |
| Värde, inköpspris | Σ max(0, antal hemma) × inköpspriset som gäller i dag (öre). Titlar utan pris räknas inte (visas)          |

**Påfyllning dras automatiskt (Awish).** När Awish-synken läser en automat som redan har lästs förut och en titel
som har ett räknat saldo där har **fler** pack än saldot, är ökningen en påfyllning från vårt lager:

    uttag = Awish antal − max(0, saldot i automaten)      (bara om > 0)

Uttaget skrivs i samma transaktion som inventeringen, som en `adjustment` med negativt antal, `source = 'awish'`
och noteringen "Awish-påfyllning <kod> <butik>". Aldrig vid automatens första läsning, aldrig för en titel som
inte har räknats i automaten än, aldrig vid minskning (försäljning) eller samma antal. En påfyllning som redan
registrerats i appen från vårt lager har höjt saldot, så Awish visar samma antal och uttaget blir 0. Varje
automat räknas för sig. Vårt lager får bli negativt (det är det verkliga värdet för bokföringen): raden visas då
med "Räkna om".

**Synken före Klar.** Registreras påfyllningen i appen först EFTER att synken dragit den (påfyllaren fyller,
synken går, sedan trycks Klar, eller kön skickas senare) räknar `register_refill` av: Awish-uttag för samma
automat och titel som sparades före påfyllningen, inte redan använts och gjordes från 30 minuter före till
2 timmar efter påfyllningens tid täcker den först. Från vårt lager dras bara resten; utan uttag läggs det Awish
drog tillbaka ("Återfört Awish-uttag <kod>"). Migreringen `20261104202000_vart_lager_avrakning_awish.sql`.
Begränsning: två påfyllningar av samma titel i samma automat inom 30 minuter, där bara den andra registreras i
appen, räknas som en.

**Exempel.** 40 Surging Sparks hemma. Sega gubben (BL-001) hade 3, Awish visar 15: uttag 12, hemma 28. Nästa
läsning 11 (fyra sålda): inget. Påfyllaren registrerar +5 i appen (hemma 23, automaten 16), Awish visar 16:
inget uttag.

### Flera egna lager (Hemma, Kontoret …)

Vårt lager kan bestå av flera egna lager (`stock_locations` med `kind = 'warehouse'`). Migreringen
`20261104210000_flera_lager.sql`. Ägare och admin skapar, byter namn på och tar bort lager i Vårt lager
("+ Nytt lager", "Ändra"). Det första lagret heter Hemma (ett ensamt lager med ett allmänt namn som
"Centrallager" döptes om; historiken är orörd). `is_central` är **standardlagret**: det som används när inget
annat är valt (inleverans från en beställning, påfyllning utan val, automat utan eget val).

| Tal / regel           | Formel                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| Vårt lager (överallt) | Σ över alla egna lager per titel (Prognos & inköp, besöksplanen, Att göra, dagar kvar, AI, värdet)    |
| Antal i ett lager     | lagrets saldo; att skriva antalet = en inventering i det valda lagret ("Alla": sidan frågar vilket)   |
| Flytta                | `transfer_out` (−n) i det ena och `transfer_in` (+n) i det andra, samma `transfer_group_id`; summan   |
|                       | oförändrad. Aldrig fler än det finns i lagret man flyttar från. Ångra = samma antal tillbaka, en gång |
| Ta bort ett lager     | bara när alla titlar har 0 pack där; det sista lagret kan inte tas bort; Ångra tar tillbaka det       |
| Fylls på från         | automatens lager (`stock_locations.refill_source_id`), annars standardlagret                          |

**Påfyllning.** I Fyll på och Påfyllning väljs lagret med "Från: Hemma ▾" (standard: automatens "Fylls på
från", annars det användaren valde sist, annars standardlagret). `register_refill` drar ur det valda lagret
(`p_from_location`), annars automatens lager. **Awish** drar en påfyllning ur automatens "Fylls på från".
Registreras samma påfyllning sedan i appen från ett annat lager läggs Awish-uttaget tillbaka i det lager det
drogs ur och hela antalet dras ur det valda: packen dras aldrig två gånger. Alla uttag ur egna lager för en
titel tar samma lås (`private.lock_own_stock`).

## 9. Enhetsekonomi per automat

| Post                    | Formel                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| Vinst                   | automatens vinst i perioden (efter VMB-moms med vyknappen; samma som i vyn per automat)                         |
| Aktiva månader          | Σ per kalendermånad (dagar då automaten var placerad / dagar i månaden). En hel månad = 1, 15 av 30 dagar = 0,5 |
| Vinst per månad         | round(vinst / aktiva månader)                                                                                   |
| Avskrivning per månad   | round(investering / avskrivningstid i månader), linjärt                                                         |
| Ackumulerad avskrivning | round(investering × hela månader sedan investeringen / avskrivningstid), högst hela beloppet                    |
| Bokfört värde           | investering − ackumulerad avskrivning                                                                           |
| Återbetalningstid       | investering / vinst per månad, i månader med en decimal; visas inte om vinsten per månad är ≤ 0                 |

Ej fördelad hyra ingår inte i automatens vinst (den hör inte till någon automat). Det gäller även hyran på automatens order utan pris, eftersom de orderna inte heller räknas in i automatens intäkt.

**Exempel.** En automat säljer ett pack om dagen i sep.–nov. (91 order × 29,00 kr kvar = 2 639,00 kr på exakt 3 månader = 879,67 kr/månad). Inköp 20 000 kr med 36 månaders avskrivning och installation 1 000 kr: avskrivning 555,56 kr/månad, ackumulerat per 30 nov. (2 hela månader) 1 111,11 kr, återbetalningstid 21 000 / 879,67 = 23,9 månader.

## 10. Fördelning mellan ägare

Ägarandelarna ska summera till 100 % (10 000 bp). Varje ägare utom den med störst andel får belopp × andel avkortat till helt öre; ägaren med störst andel får resten. Summan stämmer alltid exakt, och de öre som avrundningen ger över hamnar hos den största andelen.

Exempel: 999,99 kr fördelat 60/30/10 → 30 % = 299,99 kr (av 299,997), 10 % = 99,99 kr (av 99,999), 60 % = 600,01 kr.

## 11. Kontroller

Beräkningarna kontrolleras automatiskt (`npm test`, `npm run test:domain:tz`):

- **Avstämning:** 200 slumpade men återskapbara scenarier (prisändringar, avtal som byts mitt i månaden, automater som flyttar, butiker utan order, saknade priser, moms och kortavgift från 0 till höga värden, stora belopp). För varje scenario och vy kontrolleras att raderna summerar exakt till totalen, att totalen är densamma i alla vyer och att den stämmer med en fristående, enklare uträkning dag för dag.
- **Handräkningar:** exemplen i det här dokumentet.
- **Tidszon:** samma beräkningar ger identiska resultat när servern går i UTC, Europe/Stockholm och Asia/Shanghai.
- **Ordning:** resultatet beror inte på i vilken ordning orderna läses in.

## 12. Det som inte ingår (i version 1.7.0)

- Moms på hyra och provision (butikens faktura) räknas inte. Försäljningens moms: utan VMB som standard; med VMB när "VMB i bokföringen" är på (avsnitt 5 och Bokföringen); den ingående momsen på övriga kostnader hanteras i bokföringen.
- Kortavgiften räknas på alla order oavsett betalsätt, med satsen som gällde orderns dag. Vinstdelningen använder samma modellerade avgift, inte de verkliga avgifterna från utbetalningsfilerna.
- Svinn, lagerjusteringar och frakt ingår inte i inköpet; inköp = inköpspris × antal sålda pack.
- Avskrivningar och investeringar ingår inte i vinsten i lönsamhetsvyerna, bara i enhetsekonomin.

## 13. Ändringar

| Version | Ändring                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.7.0   | Köp som inte levererades: vinstdelningen drar också inköpet för varorna som inte levererades och kortavgiften för det som aldrig drogs; Vndys dag (köpets tid) och manuellt markerade testköp räknas mot dagssumman; portalen drar samma avdrag. Ersätter 1.6.0 (som togs tillbaka).                                                                                                                                                                                                                             |
| 1.6.0   | Butiksrapporten, den samlade rapporten och avräkningen räknar butikens ersättning på det Vndy levererade: köp som inte levererades (per automat och dag min(NEEDS_REFUND-order, max(0, räknade order − levererat enligt Vndys dagssumma))) dras från vinstdelningens försäljning som en återbetalning och från provisionens underlag (avsnitt 4). Egen rad "Köp som inte levererades" med skulden till kunder. Bokföringen och panelen ändras inte.                                                              |
| 1.5.0   | Vinstdelning: för försäljning från och med 1 nov. 2026 räknas inköpet i butikens andel på pris mot kund för prisperioden (vårt inköpspris när perioden saknar pris mot kund); vår vinst räknas på vårt inköpspris, så skillnaden stannar hos oss (avsnitt 4). Butiken ser underlaget på pris mot kund, aldrig vårt pris. Före datumet, utan vinstdelning och utan pris mot kund ändras inga siffror. Pris mot kund är låst i stängda månader från datumet.                                                       |
| 1.4.0   | En regel för placeringar: en automats första placering gäller från automatens första försäljning också i butiksrapporten, avräkningen och bokföringen (förut bara i panelen), se avsnitt 2. Kortavgiften gäller från ett datum i stället för alla datum. Bokföringsunderlagets SIE bokför återbetalningar. Siffrorna ändras bara för automater med försäljning före sin första placering och för organisationer som daterat en ändrad kortavgift.                                                                |
| 1.3.0   | Allt räknas utan VMB som standard; knapp för att slå på. Vyknappen "Med VMB" (standard av): på drar VMB-momsen, samlad per kalendermånad med underskott som förs vidare inom perioden, som egen post från vår vinst i alla vyer, vattenfallet och nyckeltalen (avsnitt 5). Avtalets val "Dra av VMB-moms före delning" (standard av, även befintliga avtal). Bokföringens knapp "VMB i bokföringen" (standard av). En gemensam uträkning för Bokföringen, butiksavräkningen och vår vinst (`src/domain/vmb.ts`). |
| 1.2.0   | Vinstdelning: avtal med underlaget `profit_after_costs` ger butiken en andel av vinsten efter VMB-moms, inköp och kortavgifter, per butik och månad (avsnitt 4). Förlusthantering `zero` (standard) eller `proportional`. Provision på försäljningen räknas som förut.                                                                                                                                                                                                                                           |
| 1.1.0   | Hyran på order utan inköpspris dras från vinsten som ej fördelad hyra (tidigare låg den utanför vinsten, så att en saknad inköpspris kunde göra vinsten bättre). Totalen ändras bara när det finns order utan pris i butiker med hyra.                                                                                                                                                                                                                                                                           |
| 1.1.0   | Hyran fördelas efter netto × den månadshyra som gällde orderns dag. Order på dagar utan hyresavtal bär ingen hyra. Hyran per butik och månad och totalen ändras inte, bara fördelningen mellan raderna när avtalet byts mitt i månaden.                                                                                                                                                                                                                                                                          |
| 1.0.0   | Första versionen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## 14. Återbetalningar från kundärenden (`src/domain/refunds.ts`)

Ett kundärende (sidan Inkorg) kan ha ett återbetalt belopp i öre och en återbetalningsdag.
Återbetalningen räknas som en **separat justering** av lönsamheten, inte som en del av
`profitability()`:

> vinst efter återbetalningar = vinst − återbetalt
>
> marginal efter återbetalningar = round(vinst efter återbetalningar × 10 000 / intäkt) bp

- Återbetalningen räknas på **återbetalningsdagen** (affärsdatum), på ärendets automat och
  titel. För butik gäller placeringen den dagen. Bara belopp större än 0 räknas.
- Intäkt, inköp, avgifter och butiksersättning **ändras inte**: ordern är betald och
  importerad, och provisionen räknas på det betalda beloppet enligt avtalet. Därför är
  `profitability()`, `CALC_VERSION` (1.1.0) och alla befintliga totaler oförändrade, och
  alla befintliga tester gäller.
- `applyRefunds(rader, återbetalningar, period, gruppering)` lägger justeringen på
  lönsamhetsrader med samma nycklar (automat, titel, butik eller total). En återbetalning vars
  nyckel saknar rad (t.ex. en automat utan försäljning i perioden) får en egen rad med intäkt
  och vinst 0, så att summan av justeringarna alltid är lika med alla återbetalningar i
  perioden. Ärenden utan automat, titel eller placering hamnar på nyckeln `none`.
- En återbetalning i en stängd månad kan inte läggas till, ändras eller flyttas (databasen,
  BL004), precis som inköpspriser och lagerhändelser.

**Exempel.** Avsnitt 3: intäkt 30 400 öre och vinst 7 660 öre i oktober. En kund fick inget
pack och fick 49,00 kr tillbaka 20 okt.: vinst efter återbetalningar 7 660 − 4 900 = **2 760
öre**, marginal 2 760 / 30 400 = 9,08 % (908 bp). Testerna finns i `src/domain/refunds.test.ts`.

Sidan Lönsamhet visar justeringen som en egen rad under vattenfallet, se avsnitt 17.

## 15. Maskinhälsa: tystnad och importerad försäljning (`src/analytics/health`)

Misstänkt fel härleds ur försäljningen så länge leverantörens maskindata saknas: en automat är
misstänkt fel när sannolikheten för noll försäljning under tystnaden är under 1 % (Poisson,
samma veckodag och timme de senaste 8 veckorna, minst 20 order).

Tystnaden räknas **från senaste försäljning till senaste importerade försäljning i automatens
datakälla**, inte till nu:

> tystnadens slut = min(nu, täckning) där täckning = `sales_data_until.data_until`

- Awish CSV (uppladdning för hand): täckningen är den senaste ordern i källan, i någon automat.
  Filen innehåller all försäljning fram till exporten, så den senaste ordern är en säker undre
  gräns. En automat som är tyst medan andra automater i samma fil säljer larmar alltså; alla
  automater i en källa larmar inte bara för att dagens fil inte är uppladdad.
- Automatiska källor (gRPC): täckningen är senaste hämtningen (eller ordern, om den är senare).
- Automater utan order de senaste 70 dagarna får organisationens senaste täckning.
- Tystnaden börjar vid automatens senaste order oavsett titel (`last_order_at`): en order vars
  titel inte matchats finns inte bland lagrets försäljningshändelser, men automaten har sålt.
- När täckningen slutar före nu står det i förklaringen: "Försäljningen från … är importerad
  till och med …; tystnaden är bedömd fram till dit."

Datat självt bedöms av importregeln: är den senaste försäljningen från en CSV-källa äldre än
36 timmar blir det ett datalarm (`import_failed`, varning) "Försäljningen från … är inte
importerad sedan …". Avvikande dag (i går) bedöms bara när varje källa har försäljning eller en
lyckad import efter midnatt i dag.

Begränsning: en organisation med en enda automat i en CSV-källa kan inte skilja en tyst
automat från en fil utan ny försäljning; där fångar datalarmet efter 36 timmar problemet.
Testerna finns i `src/analytics/health/coverage.test.ts` och `test/db/drift-alerts.test.ts`.

### Butikens strömtider (`src/analytics/health/power.ts`)

Vissa butiker stänger av strömmen till automaten på natten. Awish ser då automaten som offline
varje natt. Ägaren eller admin anger tiderna per butik (Butiker → butiken → Kontakt och rapport →
"Strömmen till automaten"), t.ex. av 21:00 och på 10:00, lokal tid. Inga tider = strömmen är
alltid på (som förut).

- En offlineperiod som börjar medan strömmen är av enligt tiderna (räknat från 20 minuter före
  av-tiden, så att en butik som stänger av lite tidigt också räknas) är **strömmen av** tills
  strömmen gått på igen plus **30 minuter** (automaten startar och kopplar upp sig). Ingen
  offlinehändelse, alltså inget larm, ingen notis och ingen extra körning av larmjobbet.
- Är automaten inte tillbaka när marginalen är slut är det ett avbrott **från på-tiden**
  ("offline sedan 10:00"), som larmar direkt.
- Ett avbrott som börjar medan strömmen är på (t.ex. 15:00) larmar som förut och ligger kvar
  på natten. Ett riktigt avbrott göms aldrig.
- Fladder: en offlineperiod slutar först när automaten varit online i 20 minuter. Går den
  offline igen före dess fortsätter samma period, utom när strömtiderna förklarar det nya
  avbrottet (20 minuter före av-tiden till marginalen efter på-tiden): då börjar en ny period.
  En kort blink 20:30 och sedan strömmen av 21:00 larmar alltså inte hela natten.
- Ett öppet offlinelarm stängs när automaten inte längre räknas som offline, också när det är
  för att tiderna sparats (eller för att automaten kom tillbaka en stund före av-tiden). En
  automat som kommer tillbaka inom marginalen ger inget larm.
- Samma tider varje dag. Stänger butiken av mer än 20 minuter före den sparade av-tiden, eller
  slår på strömmen mer än 30 minuter efter på-tiden, larmar det. Spara därför den tidigaste
  av-tiden och den senaste på-tiden.
- Av-tid efter midnatt fungerar (av 01:00, på 07:00). Tiderna är väggtid: natten när sommartiden
  börjar är avbrottet en timme kortare, när den slutar en timme längre.
- Drift, Automater och automatens sida visar "Strömmen av" (grått) med "Strömmen av (enligt
  butikens tider), på 10:00"; fel och tom automat visas som vanligt.
- Fyll på påminner efter en påfyllning som skickats till Awish: "Starta om automaten så visar
  skärmen de nya antalen." (skärmen läser antalen när den startar), också när antalen går fram
  först vid "Försök igen" eller bara till en del av facken. Inte för butiker med ström dygnet
  runt, eller när Awish redan hade rätt antal.

Testerna finns i `src/analytics/health/power.test.ts` och `test/db/strom-tider.test.ts`.

## 16. Att göra (`src/analytics/todos`)

Att göra räknas om vid varje sidvisning ur order, lager, priser, rapporter, avtal och larm.
Varje punkt har en stabil nyckel (samma orsak ger samma nyckel) och ett fingerprint
(orsakens tillstånd). En avbockning gäller så länge fingerprintet är oförändrat.

| Punkt              | Regel                                                                                                                        | Nivå                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Påfyllning         | Lagret räcker under **2,5 dagar** vid snittförsäljningen de **14** senaste hela dagarna (t.o.m. i går)                       | nu under 1 dag, annars snart                       |
| Tyst automat       | Ingen försäljning på **48 timmar**, räknat fram till importens slut som på Drift (`salesDataUntil`)                          | nu                                                 |
| Larm               | Öppet, okvitterat larm om automat (fel, misstänkt fel, ur drift) eller import; inte "titel nära slut" (= påfyllning)         | kritiskt: nu, varning: snart                       |
| Rapportutkast      | Utkast (senaste versionen, inte godkänd, inte skickad), en punkt per rapportmånad                                            | som utskicket                                      |
| Rapport att skicka | Förra månadens rapport till varje aktiv mottagare, senast månadens sista dag                                                 | försenad: nu, 0–3 dagar kvar: snart, annars senare |
| Avtal              | Påminnelse **90 dagar** före sista uppsägningsdag (`contractReminders`, samma som sidan Avtal); uppsagt eller utgånget avtal | ≤ 7 dagar: nu, ≤ 30 dagar: snart, annars senare    |
| Saknat inköpspris  | Titel med försäljning de senaste **30** dagarna utan inköpspris                                                              | minst 10 % av intäkten: snart, annars senare       |
| Möjlig dubblett    | Två titlar med nästan samma namn                                                                                             | senare                                             |

**Belopp i risk** ("I risk 7 d") är bara påfyllning och tysta automater: intäkt per dag ×
(7 − dagar som lagret räcker). En titel utan inköpspris säljer som vanligt (bara vinsten blir
ofullständig) och räknas inte dit.

**Ordning.** Nivån väger alltid tyngst (nu, snart, senare). Inom en nivå sorteras punkterna
efter brådskevärdet:

> brådska = nivå × 10¹² + kronor i risk de närmaste 7 dagarna + förlorad intäkt (öre)

Förlorad intäkt är `@/analytics/lost-sales` för titeln i automaten de senaste 14 hela dagarna
(samma som Prognos visar). Den ändrar bara ordningen och underlaget ("Förlorat 14 d"), inte
nivån och inte "I risk 7 d", så att samma intäkt aldrig räknas två gånger. Menyns räknare och
listan har alltid samma punkter.

**Utgångna titlar.** En titel som har gått ur sortimentet i en automat (alla perioder i
`machine_slots` har slutat och ingen börjar senare, läst via `lager_slot_periods`) fylls inte på
utan säljs ut. Den ger ingen påfyllningspunkt, räknas inte i menyns räknare och planeras inte i
besöksplanen. Regeln är en (`@/analytics/todos/assortment`) och gäller Lager, Drift och Att göra.

**Dagar med tiondelar.** Att göra visar "räcker 0,4 d" med en decimal eftersom gränsen är
2,5 dagar; lagerprognosen (avsnitt 8) visar hela dagar till slutdatum.

**Avbockade.** Listan "Avbockade" visar bara punkter vars orsak finns kvar (punkten skulle stå
i listan utan avbockningen). En avbockning vars orsak är löst döljer inget och visas inte.

**Larm och tyst automat.** Ett öppet larm om en automat som redan står som tyst automat blir
ingen egen punkt (samma orsak). Det avgörs innan avbockningarna tas bort: bockar ägaren av
punkten för den tysta automaten döljs också larmet för automaten i Att göra, tills automaten
säljer igen eller punkten får ett nytt fingerprint. Larmet syns fortfarande på Drift.

**Samma takt överallt.** Påfyllningspunkten, larmet "Titel nära slut" på Drift, matrisen på
Lager och besöksplanen räknar takten på de 14 hela dagarna t.o.m. i går och slutdatumet som
`stockoutDate(i går, saldo, takt)`. Saldot är dagens. Besöksplanen (`weeklyVisitPlan`, samma
för Lager, Drift och Besöksplan) drar försäljning från saldot bara för dagarna från i dag till
besöket, så ett besök i dag får samma packlista som Lagers påfyllningslista.

**Filter.** Hem och Att göra filtrerar med samma regel (`todoInScope`): punkter med automater
följer automaten (och butiken den står i), punkter om en butik (avtal, rapport till butiken)
följer butiken, med bara automatfilter automatens butik. Övriga punkter gäller hela
organisationen.

**Länken till ett rapportutkast** pekar ut det första utkastet för månaden (typ och butik i
adressen), så att Rapporter öppnar just det utkastet i granskningen. Övriga utkast för månaden
står i arkivet på samma sida.

Testerna finns i `src/analytics/todos/*.test.ts` (bland annat `integration.test.ts` för avtal,
utkast, larm och förlorad försäljning) och `test/db/integration-fas7.test.ts`.

## 17. Lönsamhet efter vinsten: återbetalningar och fasta kostnader

Under vattenfallet visar Lönsamhet två avdrag som egna rader. Vattenfallet, tabellerna och
nyckeltalen ändras inte.

> vinst efter återbetalningar = vinst − återbetalningar (avsnitt 14)
>
> resultat = vinst efter återbetalningar − fasta kostnader i perioden

- **Fasta kostnader** (`fixed_costs`, sidan Ekonomi) periodiseras över de dagar de gäller och
  fördelas med `profitabilityWithFixedCosts` (`@/analytics/cashflow`): gemensamma kostnader
  efter nettointäkt per automat (alla order, även utan inköpspris), kostnader för en viss
  automat på den automaten.
- **Automatfilter:** automatens återbetalningar och automatens del av fördelningen, räknad på
  hela organisationen (annars skulle automaten bära alla gemensamma kostnader). Automaten går
  före butiken när båda står i adressen (filtret i skalet lägger alltid till automatens butik).
- **Butiksfilter:** butikens återbetalningar (placeringen på återbetalningsdagen). Fasta
  kostnader fördelas per automat, inte per butik, och visas inte med butiksfilter.
- Per automat summerar vinst, återbetalningar, fasta kostnader och resultat till totalen
  (testas i `src/app/(app)/lonsamhet/_lib/result.test.ts`).

**Vinst på Hem.** Hem visar vinsten (efter VMB-moms med vyknappen) men före återbetalningar och fasta kostnader
("Vinst före fasta kostnader"), samma som raden "Vinst" här och vattenfallets slut. Resultatet efter fasta
kostnader finns här och på Ekonomi.

**Exempel.** Två automater, moms och kortavgift 0, provision 10 %: m1 vinst 300 kr, m2 150 kr.
Återbetalt 40 kr (m1) och 25 kr (m2). Försäkring 300 kr/mån gemensam, service 90 kr/mån på m2.
Vinst 450 − återbetalningar 65 = 385 kr; fasta kostnader 300 (fördelas 200 + 100 efter
intäkten 1 000 : 500) + 90 = 390 kr; resultat **−5 kr**.

**Var reglerna står i koden.** Gränserna är standardvärden i `TODO_DEFAULTS`
(`src/analytics/todos/context.ts`): `refillWindowDays: 14`, `refillThresholdCentidays: 250` (2,5 dagar i
hundradelar), `staleHours: 48`, `unpricedWindowDays: 30` och `contractReminderDays` = 90 (`CONTRACT_DEFAULTS`
i `src/analytics/contracts/contracts.ts`). Horisonten för "I risk 7 d" är `HORIZON_DAYS = 7`. Reglerna per
punkt: `refill.ts` (påfyllning), `stale-machine.ts` (tyst automat, intäkt per dag de 14 dagarna t.o.m. senaste
försäljningsdag × 7), `missing-price.ts` (andel ≥ `MISSING_PRICE_SOON_BP` = 10 % ger "snart"; kronor i
risk = intäkt utan pris × 7 / 30, räknas inte in i "I risk 7 d"), `contracts.ts` (`CONTRACT_NOW_DAYS = 7`,
`CONTRACT_SOON_DAYS = 30`), `reports.ts` (`REPORT_SOON_DAYS = 3`) och `alerts.ts`.

## 18. Förlorad försäljning (`src/analytics/lost-sales`)

Hur mycket intäkt som uteblev för att en titel var slutsåld i en automat. Visas på Prognos & inköp, på Hem
("Slutsålt kostade ca … i oktober", via `lostSalesSummary` i `src/server/purchasing/lost-sales-summary.ts`) och
som ordning och underlag ("Förlorat 14 d") i Att göra.

Per titel × automat och dag:

| Läge                                                              | Bedömning                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Saldo > 0 vid dagens början                                       | fanns                                                                        |
| Saldo ≤ 0 vid dagens början, ingen påfyllning under dagen         | slutsåld hela dagen                                                          |
| Saldo ≤ 0 vid dagens början, påfylld under dagen                  | påfyllningsdag, räknas som en halv slutsåld dag (`refillDayShareBp` = 5 000) |
| Saldo ≤ 0 men order samma dag                                     | fanns (lagret saknar en registrering); dagen listas som avvikelse            |
| Dagen då sista packet säljs                                       | räknas inte (försiktigt)                                                     |
| Saldot okänt (före första inventering eller efter negativt saldo) | heuristik, se nedan                                                          |

- **Saldot** räknas ur lagerhändelserna som vyn `stock_levels`: senaste inventering plus alla händelser efter den
  (`stock.ts`, `replayStockDaily`).
- **Heuristik när saldot är okänt:** minst 2 dagar i rad utan försäljning av titeln, där takten före säger minst
  3 pack (då är chansen under 5 % att det blir 0 av en slump), och automaten sålde andra titlar minst hälften av
  dagarna. Takten måste bygga på minst 7 dagar med data. Kostnaden för dessa dagar redovisas också separat
  (`heuristicLostRevenueOre`).
- **Takt före** = sålda pack / dagar med data de 28 dagarna före periodens första dag (`rateWindowDays`);
  slutsålda dagar räknas inte.
- **Kostnad** = takt × slutsålda dagar (viktade) × snittpris exkl. moms, avrundat en gång per period.
  Bruttoresultat = kostnaden − takt × dagar × inköpspriset som gällde periodens första dag.
- **Långa perioder:** efter 28 slutsålda dagar i rad (`maxOpenDays`) antas titeln vara borttagen ur sortimentet,
  och dagarna därefter kostar inget.
- **Per månad:** periodens kostnad fördelas på månaderna efter slutsålda dagar med största-restmetoden, så att
  månaderna summerar exakt till totalen.

- **Ordning inom dagen:** händelserna ordnas på tidpunkt, sedan `seq`, som vyn `stock_levels`. Tidpunkten måste
  vara ISO 8601: `queryMachineStockEvents` formaterar den i databasen (`to_char … 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`),
  som `queryOrders`. Med Postgres textformat ordnades händelserna bara på `seq` och förlorad försäljning blev för låg
  (rättat i fas 7, `test/db/prestanda.test.ts`).
- **Titeldagar:** summan av slutsålda dagar över alla titlar och automater. En titel slutsåld i två automater samma
  dag är två titeldagar, så totalen kan bli fler än periodens dagar. Perioder som varken kostar dagar eller kronor i
  analysperioden (titlar som togs ur sortimentet före den) räknas inte i texten och visas inte på Prognos.

Standardvärdena står i `LOST_SALES_DEFAULTS` (`lost-sales.ts`). Testerna: `lost-sales.test.ts`.

## 19. Prognos (`src/analytics/forecast`)

Försäljningsprognos per titel × automat för de kommande 4 veckorna (`FORECAST_DEFAULTS.horizonDays = 28`), med
osäkerhetsintervall och träffsäkerhet. Allt räknas i heltal (tusendelar av pack, bp), så samma historik ger alltid
exakt samma prognos.

1. **Historik:** 8 veckor t.o.m. `asOf` (`historyWeeks`). Bara dagar då titeln gick att köpa räknas: automaten i
   drift, serien har startat och dagen är inte slutsåld enligt avsnitt 18 (`stockoutUnavailableDays` i
   `lost-sales/unavailable.ts`). En slutsåld dag är alltså inte efterfrågan 0. En serie startar vid första kända
   saldo över 0 i lagret, tidigast vid första ordern i datan (`src/server/purchasing/series-start.ts`).
2. **Veckodagsfaktorer:** takten per veckodag delat med snittakten, krympt mot 1,0 med 2 "snittdagar" per veckodag
   (`weekdayPriorDays`) och skalade så att snittet är exakt 1,0.
3. **Nivå:** viktat glidande medel av veckorna (vikt 1 för den äldsta, 8 för den senaste) på veckodagsjusterade dagar.
4. **Trend:** takten i senare halvan minus den tidigare, per vecka. Räknas bara när båda halvorna har minst 7 dagar
   och 10 pack, och är begränsad till ±30 % av nivån (`maxTrendBp = 3 000`).
5. **Prognos för dag h** = (nivå + trend × tid sedan nivåns medelpunkt) × veckodagsfaktor, minst 0.
6. **Intäkt** = antal × snittpris exkl. moms de senaste 28 dagarna (seriens, annars titelns i alla automater),
   avrundat per dag.
7. **Intervall (80 %):** summan ± z × √varians med z = 1,282. Dagsvariansen är den största av backtestens
   residualvarians och prognosen själv (Poisson-golv). För k dagar är variansen k × dagsvariansen; serier summeras
   som oberoende.
8. **Träffsäkerhet** (`backtest.ts`): 6 rullande ursprung à 7 dagar, en vecka isär. WAPE = Σ|prognos − utfall| /
   Σ utfall, MAPE per vecka, bias (positiv = för hög) och jämförelse med att gissa snittet de 7 dagarna före.
   Sidan visar WAPE som "fel/dag".

Testerna: `forecast.test.ts` och `purity.test.ts` (samma resultat i tre tidszoner).

## 20. Inköpsplan och lagervärde (`src/analytics/purchasing`)

Periodisk beställning: en order kan läggas var 7:e dag (`reviewPeriodDays`), med servicenivå 95 %
(`serviceLevelBp = 9 500`, z = 1,645) och standardledtid 7 dagar (`PURCHASING_DEFAULTS` i `plan.ts`).

1. **Leverantör:** titelns leverantörsartikel med lägst pris per pack, sedan kortast ledtid. Ledtid = artikelns,
   annars leverantörens standard, annars 7 dagar.
2. **Behov** = prognosen (avsnitt 19, summerad per titel över automaterna, `demandFromForecast`) dag för dag under
   ledtid + intervall, plus säkerhetslager.
3. **Säkerhetslager** = z × √((ledtid + intervall) × dagsvarians), med prognosens dagsvarians.
4. **Lagerposition** = centrallager + lager i automater + beställt som väntas inom ledtid + intervall. Negativa
   saldon räknas som 0. Utkast räknas inte som beställt (`includeDraftOrders: false`).
5. **Antal:** saknade pack avrundade uppåt → minst minsta order → uppåt till hela boxar. Saknas 13,2 pack med
   minsta order 24 och box 12 blir det 24; saknas 25 blir det 36.
6. **Täckning:** dagar som lagerpositionen räcker; senaste beställningsdag = väntat slut − ledtid. Tar lagret slut
   före leverans även vid beställning i dag är raden sen.

**Lagervärde** (`valuation.ts`): (centrallager + automater) × det inköpspris som gäller i dag, annars
leverantörsartikelns pris; titlar utan båda räknas som 0 och listas. Kapitalbindning = lagervärde + kvar att ta emot
på öppna inköpsorder × radens pris. Testerna: `purchasing.test.ts`, `test/db/prognos-inkop.test.ts`.

## 21. Avstämning mot utbetalningar (`src/analytics/reconciliation`)

Per utbetalning från leverantören, med perioden i affärsdagar i datakällans tidszon:

> väntad utbetalning = försäljning − avgifter − återbetalningar
>
> skillnad = utbetalt − väntad utbetalning

- **Försäljning** = betalt belopp för våra order med affärsdatum i perioden. En dag som redan täcks av en tidigare
  utbetalning räknas bara där.
- **Avgifter** = Σ round(belopp × avgift / 10 000) + fast avgift per order (domänens `cardFees`; båda är 0 i dag).
- **Återbetalningar** = kundärendenas `refunded_ore` med `refunded_on` i perioden.
- **Uppdelning:** skillnaden delas upp i avvikelser som summerar exakt till den: dubbletter i vår import, sedan (med
  leverantörens specifikation per order) dubbel utbetalning, beloppsavvikelse, tidszon, annan period och saknade
  order; utan specifikation tidszon för order nära midnatt (bara om det minskar skillnaden, märkt som slutsats),
  överlappande perioder och saknade order om resten är exakt ett antal order à ett vanligt pris. Avgiftsavvikelse
  och rest inom toleransen (standard 0 öre) är avrundning; resten är oförklarad.
- **Utredd avvikelse:** servern räknar om avvikelsen och sparar sitt eget fingerprint i `deviation_reviews`.
  Ändras avvikelsen gäller inte utredningen längre.

Testerna: `reconcile.test.ts`, `common.test.ts`, `test/db/ekonomi.test.ts`.

## 22. Kassaflöde och fasta kostnader (`src/analytics/cashflow`)

Per månad eller vecka, faktiskt (datum ≤ i dag) och prognos (datum > i dag). In: utbetalningar. Ut: inköp,
butiksersättning och fasta kostnader.

- **Utbetalningar:** faktiska på `paid_on`. Väntade följer rytmen och fördröjningen i de registrerade
  utbetalningarna (med färre än två antas en per månad): känd försäljning + snittet de senaste 28 dagarna
  (`forecastWindowDays`) × dagar kvar − avgifter, avrundat en gång per period. En passerad utbetalningsdag utan
  registrerad utbetalning läggs som försenad dagen efter i dag. **Utan källa för utbetalningar** (ingen inläst
  utbetalning och ingen uppladdad utbetalningsfil, `queryHasPayoutSource`; utbetalningarna från Nayax hämtas inte
  automatiskt) är en passerad utbetalning okänd, inte försenad: den läggs inte in (`payoutsTracked: false`), bara
  kommande prognostiseras. Ekonomis rubrik visar då bara en neutral rad ("Inga utbetalningar inlästa. Ladda upp
  rapporten från Nayax.") och ingen väntad eller saknad utbetalning.
- **Butiksersättning** för månad M = provision (`storeCompensation`) + hyra (`rentByStoreMonth`), betald månad
  M + 1 (`storeCompensationLagMonths`). Faktiska butiksbetalningar ersätter den beräknade ersättningen för sin
  butik och månad.
- **Inköp:** betalda på sitt datum; planerade som prognos (en delvis mottagen inköpsorder delas i mottaget och rest)
  plus påfyllnad av lagret i försäljningstakt.
- **Fasta kostnader** (`fixed-costs.ts`): betalas i förskott på startdagen och sedan var 1, 3 eller 12 månad på
  samma dag (kapad till månadens sista dag; 31 jan → 28 feb → 31 mars). Varje betalning periodiseras på de dagar
  den avser: round(belopp × dagar i perioden / dagar betalningen avser). I lönsamheten bärs kostnader med automat av
  den automaten och övriga fördelas efter nettointäkt med största-restmetoden (avsnitt 17).

Begränsning: kassaflödet tar inte emot kända återbetalningar som egen post (faktiska utbetalningar är redan netto).
Testerna: `cashflow.test.ts`, `fixed-costs.test.ts`.

## 23. Enhetsekonomi sida vid sida (`src/analytics/expansion/unit-economics-compare.ts`)

Bygger på domänens `unitEconomics` (avsnitt 9) och lägger till, per automat:

| Post              | Formel                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Intäkt per dag    | round(intäkt för prissatta order / aktiva dagar)                                           |
| Vinst per dag     | round(vinst före avskrivning / aktiva dagar)                                               |
| Flottans snitt    | Σ vinst / Σ aktiva dagar (viktat efter automatdagar)                                       |
| Mot snitt         | round((automatens − snittet) × 10 000 / \|snittet\|) bp                                    |
| Avkastning per år | vinst per månad × 12 / investering, bp (`annualReturnBp`); visas inte utan investering     |
| Rang              | efter vinst per dag, 1 = bäst; lika → lägst id; automater utan aktiva dagar får ingen rang |

Aktiva månader räknas exakt som bråk med gemensam nämnare 377 580 (`MONTH_LCM`, minsta gemensamma multipel av 28–31),
så en hel kalendermånad är exakt 1. Sidan Enhetsekonomi och Expansion räknar från första ordern när skalets period
börjar tidigare.

## 24. Expansion: uppskattning för en ny plats (`src/analytics/expansion`)

1. **Likhet** (`similarity.ts`): butikstyp 40 %, ort 25 %, öppettimmar per vecka 20 % och yta 15 %
   (`DEFAULT_SIMILARITY_WEIGHTS`). Typ och ort matchar 100 % eller 0; timmar och yta 100 % − |a − b| / max(a, b).
   Ett okänt värde ger 0 för attributet.
2. **Underlag** (`estimate.ts`, `SITE_ESTIMATE_DEFAULTS`): butiker med minst 28 automatdagar, högst 10 % av
   intäkten utan inköpspris och minst 60 % likhet; de 3 mest lika.
3. **Takt per plats:** vinst (efter VMB-moms med vyknappen) och intäkt per automatmånad med samma regel som enhetsekonomin. Anges
   villkor för den nya platsen ersätts platsens provision och hyra med dem; VMB-momsen på vår vinst är kvar.
4. **Förväntat värde** = snittet viktat efter likhet; intervallet = lägsta och högsta platsens takt.
5. **Återbetalningstid** = investering / vinst per månad i tiondels månader (bästa fallet från högsta vinsten, sämsta
   från lägsta; vinst ≤ 0 → återbetalas inte). Avkastning per år som i avsnitt 23.
6. Resultatet märks alltid "Uppskattning". Pipelinen (`pipeline.ts`) sorterar leads med uppskattning först, sedan
   kortast återbetalningstid, högst vinst per månad och id. Scenariot "ny automat" (`src/analytics/scenarios`)
   använder samma regler.

## 25. Effekt mot utgångsläget (`src/analytics/effect`)

| Mått                       | Enhet   | Bättre | Värde per månad                                       |
| -------------------------- | ------- | ------ | ----------------------------------------------------- |
| `profit_per_machine_month` | öre     | högre  | räknas: round(vinst × dagar i månaden / automatdagar) |
| `stockout_days_month`      | dagar   | lägre  | mätvärde (`effect_measurements`)                      |
| `refill_hours_month`       | minuter | lägre  | mätvärde                                              |
| `admin_hours_month`        | minuter | lägre  | mätvärde                                              |

- **Utgångsläget** (`baselines`) gäller en hel månad. En pågående månad jämförs med utgångsläge × dagar hittills /
  dagar i månaden.
- **Förbättring** = värde − utgångsläge (högre är bättre) eller utgångsläge − värde (lägre är bättre); i procent mot
  utgångsläget (visas inte när det är 0).
- **I kronor:** vinst = förbättring per automatmånad × automatmånader; tid = minuter × timkostnad / 60
  (`effect_settings.hourly_cost_ore`); slutsålda dagar = dagar × värde per dag (inställt, annars månadens vinst per
  automat och dag).
- Vinst per automat räknas från första ordern, så dagar utan data räknas inte som automatdagar.

Utan ett utgångsläge som beställaren själv registrerat finns ingen jämförelse att lita på; se `docs/product.md`.
Testerna: `effect.test.ts`, `test/db/expansion-service.test.ts`.

## 26. Skapa avtal: placeringsavtal från mallen (`src/reports/contract-pdf.ts`, `src/server/contracts`)

**Skapa avtal** (knappen överst på Avtal; från en butik eller en rad i pipelinen: `/avtal?skapa=store:{id}` eller `/avtal?skapa=lead:{id}`) tar två uppgifter, butik (eller plats i pipelinen) och startdag, och gör i en transaktion:

| Steg    | Vad                                                                                                                                                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Butik   | Vald butik, eller en ny butik från platsens uppgifter (namn, adress, kontakt, typ, ort). Platsen kopplas till butiken och flyttas till steget Avtal.                                                                                                                                        |
| Avtal   | `contracts`: "Placeringsavtal", gäller från startdagen tills vidare, uppsägningstid 1 månad, `template` = `placering-vinstdelning-v1`, status utkast.                                                                                                                                       |
| Villkor | `store_agreements` från startdagen tills vidare: `profit_after_costs`, `commission_bp` 5 000, `loss_treatment` `zero`, ingen hyra (villkor som skrivs om samma dag behåller sin hyra, och avtalet skriver ut den), kopplat till avtalet. Butiksrapporten räknar med det direkt (avsnitt 4). |
| Äldre   | Villkor som gäller tills vidare och började före startdagen avslutas dagen före. Villkor som börjar samma dag skrivs om. Villkor som börjar senare, eller har en egen slutdag efter startdagen, stoppar (ändras under Butiker).                                                             |
| PDF     | Mallen skrivs ut med Chromium (`renderHtml`) och sparas i bucketen `contracts` som avtalsfilen. Går det inte sparas avtalet ändå och skrivs ut från `/avtal/{id}/mall`.                                                                                                                     |

- **Ett avtal per butik.** Har butiken redan ett öppet avtal från mallen (inte arkiverat, inte uppsagt, tills vidare) stoppar klicket: "{butik} har redan ett avtal ({status}). Öppna det under Avtal."
- **Förval:** listan börjar med platser i steget Avtal eller Möte, sedan butiker utan avtal; butiker med avtal står sist med "(har avtal)". Har butiken öppna villkor som är andel av försäljningen föreslås deras startdag som "Gäller från", så att ett klick ("Skapa ändå") skriver om dem till vinstdelning bakåt.
- **Startdag före i dag** räknar om butikens ersättning bakåt och kräver ett extra klick ("Skapa ändå"). Stängda månader ändras inte (databasen stoppar).
- **Parter:** organisationens namn och organisationsnumret från Ekonomi → Bokföring (saknas det står en tom rad). Butikens namn, adress, kontakt, e-post och telefon; tomt blir en rad att fylla i.
- **Avtalets ersättning** står i klartext: Butiken får 50 % av vinsten, vinst = försäljning inklusive moms − inköpspris för sålda varor − kort- och betalningsavgifter, per kalendermånad (VMB-moms dras inte före delningen, standard; med avtalets val på står "− moms enligt vinstmarginalbeskattning (VMB)" i definitionen); negativ vinst ger 0 kr (förlusten förs inte vidare). Återbetalningar till kunder dras från försäljningen. Med `proportional` står i stället att butiken bär sin andel av förlusten den månaden (förs inte vidare). Hyra står bara med om villkoren har hyra.
- **Övriga villkor:** vi äger och sköter automat och varor (påfyllning, lager, service, kundärenden); butiken ger plats och el; rapport och utbetalning senast den 15 i månaden efter; vi försäkrar automat och varor, butiken ansvarar för skador den vållar, ingen ansvarar för indirekta skador; tills vidare med 1 månads uppsägning, omedelbar uppsägning vid väsentligt avtalsbrott som inte rättas inom 14 dagar, automaten hämtas inom 14 dagar.
- **Status:** utkast → skickat (`sent_at`, "Markera skickat") → signerat (`signed_at`, när den signerade kopian laddas upp eller "Signerat utan fil"). Avtal som registrerats för hand (`template` null) har ingen status.
- **Mallen är inte juridiskt granskad.** Dialogen säger det tills första avtalet är skapat: låt Talenom läsa den en gång. En ändrad mall får ett nytt namn (`-v2`), så att varje avtal visar vilken text det skapades med.

Testerna: `src/reports/contract-pdf.test.ts`, `src/server/contracts/plan.test.ts`, `test/db/avtal-mall.test.ts`.

## 27. Vad Binderlab gett dig (`src/analytics/value`, sidan `/varde` och månadsrapporten `/rapport/varde`)

Sidan visar för en kalendermånad (`?manad=ÅÅÅÅ-MM`, standard förra månaden) vad Binderlab gett ägaren, räknat ur data som redan finns. Allt är **försiktigt räknat**: när något är osäkert räknas det inte. Bara ägare och admin ser sidan, och bara den egna organisationens data (RLS). En pågående månad räknas till och med i går. Antagandena står på sidan under "Så räknas det" och i rapporten, och alla konstanter finns på ett ställe: `src/analytics/value/assumptions.ts`.

### Slutsålt undvikt (`refills.ts`)

Per automat och titel spelas lagerhändelserna upp i tidsordning (samma saldoregler som avsnitt 8 och förlorad försäljning).

| Begrepp              | Regel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Påfyllning i tid     | En påfyllning (`refill`) när saldot strax före var > 0. Saldo ≤ 0: **efter tomt**. Okänt saldo: räknas inte. Flera påfyllningar av samma titel i samma automat samma dag räknas som en.                                                                                                                                                                                                                                                                                                      |
| Räddade pack         | Efter en påfyllning i tid med saldot _S_ före: de pack som säljs efter påfyllningen utöver _S_ (de hade annars mött ett tomt fack). Bara de första **7 dagarna** från dagen facket hade blivit tomt räknas (`SAVED_SALES_MAX_DAYS`).                                                                                                                                                                                                                                                         |
| När räkningen slutar | Vid nästa inflöde (påfyllning, mottagning, flytt in), en positiv justering, en inventering som visar fler pack än väntat (en påfyllning som inte registrerats) eller en försäljning som gör saldot negativt (packet fanns inte enligt lagret och räknas inte). Räddade pack blir aldrig fler än påfyllningen. En andra påfyllning samma dag är samma besök: var facket tomt vid dagens första påfyllning räddar inte heller den andra något. Svinn ändrar inte _S_ (ger färre räddade pack). |
| Kronor               | Räddade pack × snittpriset utan moms för titeln i automaten (annars titelns snitt i alla automater). Pack utan snittpris räknas inte i kronor.                                                                                                                                                                                                                                                                                                                                               |
| Tomt kostade         | Förlorad försäljning när facket var tomt, exakt som avsnitt 18 (samma siffra som på Inköp).                                                                                                                                                                                                                                                                                                                                                                                                  |

**Vad siffran inte säger.** Slutsålt undvikt är försäljning utan moms, inte vinst, och gäller alla påfyllningar i tid, även de som hade gjorts utan Binderlab. Därför står det "påfyllning i tid räddade", inte "Binderlab räddade", i rubriken; sidan och rapporten säger samma sak under "Så räknas det".

**Exempel.** 10 pack inventerade 1 okt., ett pack säljs varje dag 1–20 okt. Påfyllning +10 den 9 okt. på morgonen: 2 pack kvar, alltså i tid. 9 och 10 okt. säljs de 2 som fanns; 11–17 okt. räknas som räddade (7 pack), 18–20 okt. räknas inte. 7 × 49 kr = 343 kr. Påfyllningen 25 okt. (0 kvar) är efter tomt. Andel i tid: 1 av 2 = 50 %.

### Tid sparad (`time.ts`, RPC `varde_automation_counts`)

Antal uppgifter i månaden × minuter per uppgift. Antalen räknas i databasen (organisationens tidszon):

| Uppgift                | Räknas som en gång                                                                                                                              | Minuter | I stället för att                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------- |
| Påfyllning registrerad | automat och dag med minst en påfyllning (`stock_events` kind `refill`)                                                                          | 5       | skriva upp påfyllningen och räkna lagret för hand   |
| Awish uppdaterad       | automat som Binderlab satte i Awish efter en påfyllning (`automation_log`)                                                                      | 3       | logga in på Awish och skriva in antal per fack      |
| Butiksavräkning        | butiksavräkning som räknats fram (`store_settlements`, skapad)                                                                                  | 20      | räkna ut butikens andel i Excel                     |
| Bokföringsunderlag     | bokföringspaket som skapats (`bookkeeping_packages`)                                                                                            | 60      | sammanställa försäljning och inköp till bokföringen |
| Larm skickat           | larm som gått iväg (`alert_deliveries` sent/partial), varje larm en gång oavsett antal mottagare och påminnelser, i månaden det först gick iväg | 5       | själv kolla om en automat står still                |
| Rapport till butik     | rapport som skickats (`report_deliveries` sent/delivered), varje rapport en gång oavsett antal mottagare                                        | 15      | ta fram och mejla siffror till butiken              |

Tiden blir kronor bara om ägaren angett en timkostnad (Effekt): round(minuter × timkostnad / 60). Awish-push loggas från och med denna version (`automation_log`, migreringen `20261111000000_varde.sql`); tidigare pushar räknas inte. Att larm och rapporter räknas en gång var kom med `20261111000100_varde_rakna_en_gang.sql`.

### Marginal och utveckling (`margin.ts`)

Samma regler som Lönsamhet och Inköpspriser (`profitabilityViews`):

- **Försäljning** = nettointäkt utan moms för order med inköpspris.
- **Kvar efter inköp** = försäljning − inköp − kortavgifter − VMB-moms: hela beloppet, **före** butikens andel (som "Kvar per order" på Inköpspriser).
- **Per butik** visas också butikens andel (provision + hyra) och vår del = kvar efter inköp − butikens andel. Butikens andel visas bara per butik.
- **Per automat** och **per månad** (sex månader bakåt). Order utan inköpspris ingår inte och anges separat.
- **Förändring** = changeBp(nu, månaden före). Pågår månaden jämförs samma dagar månaden före (1–10 nov. mot 1–10 okt.).

**Exempel.** 10 order à 49 kr i oktober med inköp 20 kr, provision 10 %: försäljning 490 kr, kvar efter inköp 290 kr, butikens andel 49 kr, vår del 241 kr. September 5 order: kvar 145 kr. Förändring +100 %.

### Bästa åtgärder (`actions.ts`)

Högst tre förslag, värderade i kronor per månad där det går:

| Förslag            | Villkor                                                                      | Värde                                    |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------- |
| Fyll på tidigare   | slutsålt kostade minst 50 kr i månaden för titeln i automaten                | förlorad försäljning i månaden           |
| Höj priset         | minst 3 prissatta order och negativt kvar efter inköp i månaden              | förlusten                                |
| Flytta titlar      | sortimentsrådet (Marknad) säger "ändra" för automaten, de senaste 28 dagarna | väntad effekt per vecka × 4              |
| Lägg in inköpspris | order utan inköpspris i månaden                                              | inget (vinsten går inte att räkna), sist |

Först väljs det bästa av varje sort (så att listan blir varierad), sedan fylls listan på efter värde.

Testerna: `src/analytics/value/value.test.ts`, `src/app/(app)/varde/_lib/view.test.ts`, `test/db/varde.test.ts`.

## 28. Automat-ranking och Bästa sortiment (`src/analytics/ranking`)

Automater visar rangordningen, Hem en rad med minst två automater, och varje automats sida Bästa sortiment. Talen gäller hela dagar med data i den valda perioden (standard 30 dagar; i dag räknas inte). Vinsten är **före** butikernas andel; med "Visa butikernas andel" eller en vald butik dras andelen, som på övriga sidor.

### Automat-ranking (`fleet.ts`)

Vinst och intäkt per dag och aktiva dagar är samma tal som Enhetsekonomi (avsnitt 23). Pack per dag = order / aktiva dagar. Slutsålt per automat = summan av automatens slutsålda dagar och förlorade intäkt enligt förlorad försäljning (avsnitt 18); går det inte att räkna visas det inte.

| Omdöme                            | Villkor                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| För ny                            | färre än 14 aktiva dagar: inget omdöme, räknas inte i medianen                                       |
| Tjänar dåligt: överväg att flytta | minst 14 dagar och förlust per dag, eller högst 50 % av medianen (när medianen är över 0)            |
| Bäst                              | högst vinst per dag bland dem med minst 14 dagar (minst två sådana), över 0 och inte "tjänar dåligt" |
| Tjänar bra                        | övriga med minst 14 dagar och minst medianen                                                         |
| Tjänar mindre än vanligt          | övriga med minst 14 dagar under medianen ("… kr/dag mindre än en vanlig automat")                    |
| Inget att jämföra med än          | bara en automat har 14 dagar: ingen median                                                           |

Medianen räknas över automaterna med minst 14 aktiva dagar (jämnt antal: medelvärdet av de två mittersta). På sidan heter den "en vanlig automat" ("40 kr/dag mer än en vanlig automat"). Slutsålda dagar summeras över automatens titlar ("Titlar slutsålda 3,5 dagar") och kan därför vara fler än periodens dagar.

Arkiverade automater visas inte och räknas inte heller i medianen eller omdömena, även om de har order i perioden. Omdömet handlar om vinsten i perioden: en automat som är ur drift just nu (maskinhälsan, som på Drift) visar "Ur drift nu" i stället för omdömet på Automater.

**En enda automat** jämförs med sig själv perioden innan (lika lång, bara när den ligger helt inom datan och har minst 14 aktiva dagar): vinst per dag minst 10 % upp = "Går bättre än förra perioden", minst 10 % ner = "Går sämre", annars "Går som förra perioden". Utan förra period sägs att det inte finns något att jämföra med.

**Exempel.** Vinst per dag 400, 200, 180 och 40 kr: medianen är 190 kr. 400 kr är "Bäst", 200 kr "Tjänar bra", 180 kr "Tjänar mindre än vanligt", 40 kr (under 95 kr) "Tjänar dåligt: överväg att flytta".

### Bästa sortiment (`assortment.ts`)

Per titel i automaten:

- **Sortimentsdagar** = dagar i perioden då titeln fanns i automatens sortiment (`machine_slots`). Saknas sortimentet för titeln: från titelns första order i automaten i perioden.
- **Dagar i lager** = sortimentsdagar − slutsålda dagar (avsnitt 18). En slutsåld titel säljer inget, men är inte en dålig titel.
- **Pack per dag** = sålda pack / dagar i lager. **Vinst per dag** = Σ vinst för prissatta order / dagar i lager.
- Talen är **säkra** först med minst 14 dagar i lager. Är perioden kortare än 14 dagar ges inga omdömen eller förslag, och det sägs.
- **Nu** är i dag, inte periodens sista dag: med en äldre period byts inget ut som redan är borta, och inget föreslås som redan finns i automaten.
- **Står still**: titeln finns i sortimentet nu, har säkra tal, och sålde inget alls eller högst 25 % av medianen för automatens titlar (medianen kräver minst tre titlar med säkra tal).
- **Förslag** ("Byt ut X: säljer 0,1/dag. Prova Y: säljer 6/dag i 2 andra automater."): Y finns inte i automaten nu, finns i sortimentet i minst en annan automat i dag med säkra tal där, och säljer minst dubbelt så mycket per dag som X, minst 0,1 pack per dag och mer än gränsen för "står still" i den här automaten. Talet för Y = Σ pack / Σ dagar i lager över de andra automaterna. Högst tre förslag, varje titel föreslås en gång. Finns inget att föreslå sägs varför.
- **Mystery packs** fylls bara på när facket är tomt, med en hel omgång. De visas med sina tal men byts aldrig ut och föreslås aldrig.

Laddarna (`src/app/(app)/automater/_lib/ranking-data.ts`) läser order, lagerhändelser och sortiment en gång för hela organisationen: lika många frågor med 1 som med 10 automater (`test/db/automat-ranking.test.ts`).

Testerna: `src/analytics/ranking/*.test.ts`, `src/app/(app)/automater/_lib/ranking.test.ts`, `assortment-view.test.ts`, `test/db/automat-ranking.test.ts`, `e2e/14-automat-ranking.e2e.test.ts`.

## 29. Mystery-kalkylen (`src/domain/mystery-cost.ts`, sidan Vårt lager → Mystery packs)

Vad ett mystery pack kostar, räknat på innehållet (receptet) och dagens inköpspriser på delarna:

- omgångens kostnad = Σ (antal × delens inköpspris i dag)
- kostnad per pack = omgångens kostnad / omgångens storlek, avrundat till hela öre
- vinst per pack = pris utan moms − kortavgift − kostnad per pack (`unitMargin`, samma formler som liggaren, före butikens andel och utan VMB)
- marginal = vinst per pack / pris utan moms

Priset i automaten räknas som i Prisråd (avsnitt 30): det lägsta av automaternas senaste betalda pris de senaste 30 dagarna, och kalkylen säger i vilken automat när priserna skiljer sig ("lägst, i BL-002"). Utan köp på 30 dagar används det senaste köpet. Kalkylen och Prisråd visar därför alltid samma pris. Saknar en del inköpspris är kostnaden okänd (ingen gissning). Sidan visar kalkylen för det sparade innehållet, och redigeraren räknar om den för varje ändring innan något sparas.

**Sålda mystery packs räknas med titelns eget inköpspris** (`purchase_prices`), precis som alla andra titlar. Kalkylen ändrar aldrig det priset av sig själv. När kalkylen inte är titelns pris i dag (en del har bytt pris eller innehållet är ändrat) visas "Mystery pack premium kostar nu 213 kr, inte 174 kr" på Mystery packs, på Inköpspriser och i Att göra (`mystery-cost`), med två val för ägare och admin:

- **Uppdatera priset från i dag**: ett nytt inköpspris från i dag. Allt som redan är sålt behåller sitt pris.
- **Rätta priset**: samma rättelse som på Inköpspriser (alla perioder som inte ligger i en stängd månad får det nya priset). Knappen frågar först ("Ja, rätta priset"), eftersom det inte går att ångra.

**Saknar mystery-packet inköpspris helt** finns inget gammalt pris att behålla. Då finns en enda knapp, "Lägg in priset 192 kr", som lägger in priset för allt som redan är sålt (samma rättelse som Rätta priset; ligger allt sålt i stängda månader läggs priset in från i dag). Att göra visar då en punkt, kalkylens, och inte också "Lägg in inköpspris".

Ett andra tryck på samma knapp (dubbeltryck, två flikar) ger samma läge och inget fel: inget skrivs och inget loggas en gång till.

Beloppet räknas på servern (`updateMysteryCostFor`); sidan skickar bara med vad den visade, och en inaktuell sida nekas. `mystery_packings.cost_per_pack_ore` är som förut kostnaden när packningen gjordes (visas under Senast packat) och används inte i vinsten.

## 30. Prisråd (`src/domain/price-advice.ts`, Lönsamhet och Att göra)

En produkt "tjänar för lite" när marginalen **före butikernas andel** är under organisationens mål (`organization_settings.target_margin_bp`, standard 25 %, 1–90 %, ändras av ägare och admin på Lönsamhet):

- priset i automaten = senaste betalda köpet de senaste 30 dagarna (per automat; det lägsta om automaterna har olika pris)
- inköpspriset = det som gäller i dag
- marginal = (pris utan moms − kortavgift − inköpspris) / pris utan moms

"Höj till X kr" är det lägsta priset över dagens, i hela kronor som slutar på 5 eller 9, där marginalen når målet (inköp 220 kr och mål 25 % ger 295 kr). Titlar utan köp på 30 dagar eller utan inköpspris får inget råd. Lönsamhet visar listan och Att göra en enda punkt ("2 produkter tjänar för lite", `price-advice`); båda räknar på hela organisationen i dag, oavsett sidans period och filter. Det är bara ett råd: priset ändras i automatens system.

Har automaterna olika pris säger raden var det låga priset finns och när det senast såldes där ("Säljs för 249 kr i BL-002 (senast 14 okt)"). En automat som inte har sålt titeln sedan priset höjdes har kvar sitt gamla pris i rådet tills den säljer igen eller köpet är äldre än 30 dagar; raden visar då vilken automat det gäller.

## 31. Stängda månader, betalt mot dagens uträkning och äldre avräkningar

### Månaden stängs av appen (`src/server/periods`)

- En månad stängs när den är klar: när **sista avräkningen** för månaden markeras som betald (alla butiker som hade en automat har en avräkning, minst en är betald och ingen med ett belopp är obetald), eller när **bokföringsmånaden markeras som skickad**. Den innevarande månaden stängs aldrig.
- I en stängd månad stoppar databasen (BL004) ändringar av inköpspriser, avtal, placeringar, lager, återbetalningar, fasta kostnader, testköp och kortavgift. Beskedet står på enkel svenska: "Oktober 2026 är stängd. Inköpspriset kan inte ändras där. Ägaren kan öppna månaden igen under Butiker → Utbetalning."
- **Awish-synken och sena order fungerar som förut:** en order som kommer in till en stängd månad sparas och flaggas (`orders.late_in_closed_period`). Den ändrar månadens belopp med dagens underlag, och syns då som en skillnad mot det som betalades (nedan). Försäljningshändelser i lagret stoppas inte.
- **Ångra** betald eller skickad öppnar månaden igen om appen stängde den och inget annat håller den stängd (betalda avräkningar eller skickad bokföring). Bara ägaren öppnar: för en admin ligger månaden kvar stängd.
- **Öppna månaden igen** (Butiker → Utbetalning, bara ägaren) kräver en anledning, som sparas på stängningen (`period_closes.reopened_reason`) och i ändringsloggen. **Stäng månaden** (ägare och admin) stänger den igen efter rättelsen.

### Betalt mot rapporten mot dagens uträkning (`src/server/settlements`)

För en betald avräkning jämförs tre belopp:

| Belopp           | Var det kommer ifrån                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Betalt           | Avräkningens låsta belopp, eller rapportens belopp när ägaren betalade det (`paid_amount_ore`)                          |
| Rapporten        | `compensation.totalOre` i den senast godkända butiksrapporten för samma butik och hela månaden                          |
| Dagens uträkning | Månadens avräkning räknad nu med dagens priser, order, avtal och placeringar (samma uträkning som en obetald avräkning) |

- **Skillnad = dagens uträkning − betalt − det som redan lagts som rättelse.** 0 = inget att göra.
- Skillnaden visas på Butiker → Utbetalning, i Att göra ("Betald avräkning skiljer sig från dagens uträkning") och i den dagliga kontrollen (varning under Avräkningar). Att göra läser det belopp som det nattliga jobbet sparat (`live_amount_ore`); sidan Utbetalning räknar när den öppnas.
- **Lägg på nästa avräkning** lägger skillnaden som en egen rad, "Rättelse för oktober 2026: Betalt 8 388,08 kr, rätt belopp 9 178,28 kr", på butikens närmast följande obetalda avräkning. Raden ingår i beloppet, står i avräkningens PDF och syns i butiksportalen. Inget läggs till av sig självt. Det betalda beloppet ändras aldrig. Rättelsen kan tas bort så länge avräkningen den ligger på är obetald.
- **Markera som betald** när rapporten butiken fick säger ett annat belopp än dagens uträkning: appen frågar "Vilket belopp har du betalat?". Väljer ägaren rapportens belopp står skillnaden kvar och kan läggas på nästa avräkning.
- Butikens andel i bokföringen räknas som förut ur försäljningen, inte ur avräkningarna, så en rättelse bokförs inte två gånger: den hör till månaden den rättar.

**Exempel (Sega gubben, oktober 2026).** Betalt 8 388,08 kr. Godkänd rapport 8 072,18 kr. Inköpspriser för oktober rättades efter betalningen, och dagens uträkning ger 9 178,28 kr. Skillnad 9 178,28 − 8 388,08 = 790,20 kr till butiken, som läggs som en rad på novemberavräkningen.

### Avräkningar för äldre månader

Avräkningar skapas (jobbet och knappen på Utbetalning) för förra månaden **och för varje äldre avslutad månad där en butik sålde men saknar avräkning**, också när månaden är stängd (en månad kan stängas av att bokföringen skickas medan en butik saknar avräkning; butiken ska ha sina pengar ändå, och avräkningen ändrar inget i månaden). Bara månader från och med organisationens första avräkningsmånad räknas: det som såldes innan appen började avräkna har betalats utanför appen. De äldre månaderna står på Utbetalning och i Att göra. Förut skapades och listades bara förra månaden: en butik vars avräkning inte gick att räkna i tid (saknat inköpspris under vinstdelning) eller vars automat kopplades i efterhand föll bort när månaden bytte.

## 32. Betalning för en egen period (`src/server/settlements/advance.ts`, Butiker → Utbetalning)

Ägaren betalar butiken från mitten av en månad till mitten av nästa. **Betalperioden är den 14:e till och med den 13:e** ("14 dec.–13 jan.", ADR 33): nästa period börjar dagen efter den förra slutade och slutar senast i går (`src/domain/store-payment-period.ts`). Förut var perioderna 14:e–14:e ("14 okt.–14 nov."), så den 14:e kom med två gånger. Avräkningarna finns per kalendermånad och skapas först när månaden är slut. **Registrera betalning** (ägare och admin) sparar en betalning med dag, belopp, perioden den gäller och en anteckning (`store_payments`). Den delas upp per kalendermånad när den registreras. Delarna sparas och ändras aldrig; en felaktig betalning tas bort och registreras igen.

### Regeln för uppdelningen

Perioden delas i kalendermånader och delarna fylls i tur och ordning:

1. Varje månad **utom den sista** får det appen själv räknar att butiken ska ha för just de dagarna, högst det som är kvar av betalningen:
   - Täcker dagarna hela månadens andel (hela månaden, eller allt butiken fick i månaden ligger inom dagarna) och har månaden en avräkning: avräkningens belopp. För en **betald** avräkning det som betalades (rapportens belopp när ägaren valde det), minus det andra betalningar redan lagt på månaden. Betalningen räknas då som **samma pengar** som betalningen av avräkningen, aldrig som pengar till.
   - Annars butikens andel för dagarna, räknad med samma uträkning som avräkningen och butiksrapporten för ett eget datum. För en betald avräkning samma andel av det som betalades.
   - Går dagarna inte att räkna (saknat inköpspris) eller är månaden inte slut delas betalningen inte: ägaren får registrera en betalning per månad.
2. Den **sista** månaden får resten.

Ingen fördelning efter antal dagar. Förhandsvisningen visar delarna innan något sparas, och registreringen sparar bara om delarna är desamma som ägaren såg.

Perioden förväljs till nästa betalperiod för butiken och får inte sluta i dag eller senare ("Perioden kan sluta senast i går – i dag är inte slut än."). Har dagarna redan en registrerad betalning till butiken säger förhandsvisningen vilka ("14 nov. finns redan med i betalningen 14 okt.–14 nov. (betald 16 nov.)"), men hindrar inget. En månad blir ändå inte betald två gånger i det tysta: en månad som inte är den sista får högst det som är kvar av avräkningen efter de andra betalningarnas delar, och blir den sista månaden för mycket syns det på avräkningen.

**Exempel (riktigt fall, påhittat namn).** Automaten placerades 14 okt., vinstdelning 50 %. Oktoberavräkningen är 8 388,08 kr och markerad som betald 16 nov. Ägaren betalade 10 089,32 kr den 16 nov. för 14 okt.–14 nov. Oktober får 8 388,08 kr (samma pengar som oktobers avräkning, inget ändras där), november får resten: **1 701,24 kr i förskott för 1–14 nov.** När novemberavräkningen skapas 1 dec. står "Redan betalt i förskott 1 701,24 kr (1–14 nov., betalt 16 nov.)" och "Kvar att betala" = novemberavräkningen − 1 701,24 kr.

### Avdraget

- På en **obetald** avräkning dras förskotten för månaden av: Kvar att betala = avräkningen (räknad nu) − förskotten. Summan på Utbetalning, Hem och Att göra är det som är kvar.
- Täcker förskotten hela avräkningen (förskott ≥ belopp) blir den **betald med betalningarna** (`paid_from_payments`): betalt belopp = förskotten, dagen = den senaste betalningens dag (aldrig före månaden). Det händer när betalningen registreras, när avräkningen skapas, när det nattliga jobbet räknar om obetalda, och när beloppet ändras av "Räkna om", "Lägg på nästa avräkning" eller "Ta bort rättelsen". Trycker ägaren "Markera som betald" på en avräkning som förskotten täcker (beloppet har sjunkit under dagen) blir den också betald med betalningarna, inte med beloppet: dialogen säger "… har redan fått betalt" och hur mycket för mycket det blev. Bara registreringen och "Markera som betald" stänger månaden; skapandet, jobbet och omräkningarna stänger aldrig något.
- Databasen tillåter `paid_from_payments` bara när butikens betalningar för månaden tillsammans är minst avräkningens belopp (BL081). En sådan avräkning utan någon betalning kvar (t.ex. borttagen direkt i databasen) kan ångras som vanligt.
- Avräkningens PDF (ägarens och butikens) visar förskotten på en obetald: "Redan betalt i förskott −1 701,24 kr (1–14 november 2026, betalt 16 november 2026)" och "Kvar att betala"; det stora beloppet är det som är kvar. På en betald står en rad om att förskottet ingår i det som betalades.
- **För mycket betalt**: skillnaden blir en vanlig "betald mot dagens uträkning"-skillnad (avsnitt 31), "Butiken har fått 5,00 kr för mycket", som kan läggas på nästa avräkning. Inget räknas två gånger: `paid_amount_ore`, rättelser och förskott hänger ihop i samma betalda belopp.
- En **betald** avräkning drar aldrig av något: det som betalats i förskott ingår i det som betalades. Markeras en delvis förskottsbetald avräkning som betald för hand är det betalda hela avräkningen (förskottet och resten).
- En betalning som skulle ge en redan betald sista månad mer än det som återstår av det betalda nekas ("November är redan betald. Betalningen är … mer …").

### Ta bort

"Ta bort" (frågar först) tar bort betalningen. Avräkningar som var betalda med den blir obetalda igen (och betalda på nytt om andra betalningar fortfarande täcker dem). Ligger en sådan avräkning i en **stängd månad** tas inget bort förrän ägaren öppnat månaden. En avräkning betald med betalningar ångras inte för sig ("Ta bort betalningen under Betalningar").

### Butiksrapporten, portalen och exporten

- Butiksrapportens "Redan betalt" tar med delarna för rapportens månader med sina dagar: "Redan betalt 16 nov. 2026 (för 1–14 nov. 2026)". En del som ligger helt inom rapportens dagar räknas av helt; en del utanför räknas inte av; en del som delvis överlappar räknas av med högst rapportens belopp, och en mening säger det. För en betald avräkning är avräkningens egen rad det betalda minus rättelserna minus förskotten. Blir det under 0 (avräkningen betalades med betalningarna och bar en rättelse för en tidigare månad, så en del av förskottet betalade rättelsen) räknas förskotten för månaden ned med det, senaste betalningen först. Rättelsen räknas för sin egen månad, och summan av "Redan betalt" över flera månader är alltid det som faktiskt betalades.
- Butiksportalen ser delarna för sin egen butik (`portal_store_payments`, utan anteckningen) och "på väg till er" är det som är kvar.
- Bokföringen ändras inte: butikens andel bokförs som förut ur försäljningen. "Exportera all data" har `butiksbetalningar.csv`.

### Slutreglerad (`store_payments.settled_in_full`)

Butiken och ägaren kan komma överens om att en betalning är **slutbeloppet för hela sin period** ("Slutreglerad" på betalningen, eller "Slutbetalning för perioden" när den registreras; ägare och admin, med en fråga först). Då räknas varje del som att den täcker det appen räknar att butiken ska ha för just de dagarna, räknat med dagens underlag **varje gång** (aldrig fryst, så det stämmer också om inköpspriser ändras senare):

- En månad som ligger helt inom perioden har ingen "Butiken ska ha X till".
- En månad som bara delvis ligger inom perioden: kvar = månadens avräkning − appens andel för de täckta dagarna (inte − det som betalades för dem).
- Skillnaden mot appens uträkning (täckt − betalt för hela perioden) visas en gång, på betalningen och bara för ägaren: "Uppgjort enligt överenskommelse: 2 781 kr lägre än appens uträkning". Den är aldrig en skuld.
- Det som sparas som betalt på en avräkning är alltid det som faktiskt betalades; slutregleringen läggs till när det jämförs (`settledAdjustment`). Samma regel i Utbetalning, Hem och Att göra, utbetalningarnas saldon, kontrollen och butiksrapporten.
- Har skillnaden för en månad redan lagts som rättelse på en senare avräkning går det inte att slutreglera förrän rättelsen är borttagen.
- Butiken ser aldrig att en betalning är slutreglerad. Portalen och butiksrapporten visar delen som "Redan betalt" med det belopp den räknas som (sparat i `settled_cover` när betalningen markeras och när obetalda avräkningar räknas om), så att "Kvar" är det ägaren betalar.

## 33. V2: automatens läge och förlorad vinst per dag (`src/analytics/fleet-status`, `src/server/data/v2/fleet.ts`)

Hem, Automater, Rutt och menyns räknare i V2 läser samma flottläge (en rad per aktiv automat), så att alla visar samma status och samma tal.

### Läget (en status per automat, första som stämmer)

1. **Offline**: maskinhälsan säger offline (avsnittet om maskinhälsa). Aldrig när strömmen är av enligt butikens tider (räknas då som strömmen av, som förut).
2. **Tom**: pack i automaten = 0.
3. **Fyll på i dag**: minst ett fack tomt, eller fyllnaden ≤ 25 % (`LOW_FILL_BP`, prototypens värde).
4. **Startklar**: ny automat med steg kvar (Startklar-listan, bara ägare och admin).
5. **Ström av**: strömmen är av just nu enligt butikens tider.
6. **Tom om N d**: tom inom 3 dagar (`SOON_DAYS`) med nuvarande takt.
7. **I drift**: allt annat.

Listorna sorteras: offline, tom, fyll på i dag, startklar, tom om N d, i drift och sist ström av (planerat och lugnt); lika status sorteras på dagar till tom och sedan kod.

- **Pack och fyllnad**: Awish-läsningen (`stock_locations.awish_fill`): Σ pack ÷ Σ kapacitet, tomma fack = Σ tomma kanaler. Utan Awish-läsning används lagret i appen och fyllnaden är okänd ("Fyllnaden är okänd"). Vndy-automater läses på samma sätt, med kapaciteten från Fack i Vndy.
- **Takt**: sålda pack de 14 hela dagarna t.o.m. i går (samma fönster som besöksplanen), ur försäljningen i lagret, så att den fungerar för påfyllaren.
- **Tom om** = pack ÷ takt, nedåt till hela dagar. Säljer automaten inte tar den inte slut (inget "tom om").

### Förlorad vinst per dag (Kräver åtgärd)

Ungefär hur mycket vinst per dag som går förlorad tills någon gör något, i öre (`lossProfitPerDayOre`). Vinst per dag kommer från automat-rankingen (avsnitt 28, 30 dagar, samma vinst som övriga sidor; med "Visa butikernas andel" efter andelen).

| Läge             | Förlorad vinst per dag                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offline          | Automatens vinst per aktiv dag.                                                                                                                                 |
| Tom              | Automatens vinst per aktiv dag.                                                                                                                                 |
| Fack tomma       | Σ över titlarna som är slut: titelns takt × vinst per pack. Vinst per pack = automatens vinst per dag ÷ sålda pack per dag (snittet) när titelns egen inte ges. |
| Tom inom 1 dag   | Minst hälften av automatens vinst per dag (prototypens regel).                                                                                                  |
| Startklar        | Medianens vinst per dag ("en vanlig automat").                                                                                                                  |
| Pris med förlust | (vinst per pack vid föreslaget pris − nu) × pack per dag (`priceLossPerDayOre`, prisrådet avsnitt 30).                                                          |
| Ström av         | 0.                                                                                                                                                              |

Gäller flera regler tas den största, aldrig mer än automatens hela vinst per dag. Negativ vinst räknas som 0. Raden visar "tappar ca X kr vinst/dag" först från 5 kr (`LOSS_SHOW_MIN_ORE`). Påfyllaren får samma ordning men aldrig talet: servern räknar ingen ekonomi för roller utan ekonomi (fälten finns inte i svaret).

## 34. V2: dagens rutt, gränsen per dag (`organization_settings.route_*`, `src/server/data/v2/route.ts`)

- **Dagens gräns** (ägarbeslut b, byggt som inställning): högst `route_max_stops` besök (standard 6) och `route_max_packs` pack (standard 350) per dag, på besöksdagarna `route_weekdays` (standard mån–fre, som förut). Alla roller läser gränsen via `route_settings()`; ägare och admin ändrar den.
- **Första versionen** av dagens rutt är besöksplanens dag för i dag (samma plan som Att göra, Drift och Lager) med flottans läge per stopp. Ett stopp är **klart** när automaten fyllts på i dag (påfyllning eller flytt in på automatens plats, i organisationens tidszon). **Brist** = Σ `shortBy` per titel över dagens stopp.
- Partnerns lager (ägarbeslut a): `stock_locations.held_by = 'partner'` med `partner_store_id`. Standard är oförändrat: eget lager, och "Fylls på från" utan val = Hemma.

### Rutt i V2 (`src/analytics/visits/plan.ts`, `src/server/data/v2/route-model.ts`)

- **Packgränsen**: en dag med fler stopp än `route_max_stops` eller fler pack än `route_max_packs` flyttar sitt minst brådskande stopp till närmaste tidigare dag med plats (stopp och pack), annars nästa senare dag. När små dagar slås ihop måste även den sammanslagna dagen hålla packgränsen. Ett ensamt stopp som är större än gränsen behåller sin dag. Samma plan används på Hem, Rutt, Att göra, Drift, Lager och i assistenten.
- **Ändringar i dagens rutt** (`route_day_changes`): Hoppa över, Till i morgon och Lägg till, högst en gällande per automat och dag (en ny ändring ångrar den förra). Ångra sätter `undone_at`, och den ersatta ändringen kan läggas tillbaka. "Till i morgon" från i går räknas med i dag. Hem → Lägg i rutten använder samma tjänst (`rutt/_lib/service.ts`).
- **Körsträcka och tid "ca"**: planens sträcka (fågelväg med återresa från standardlagret) × 1,25. Tid = km ÷ 65 km/h + 18 min per påfyllning + 12 min per kontroll (offline). Visas inte när en butik saknar koordinater eller när rutten ändrats för hand.
- **Ersättare**: saknas en titel hemma föreslås titeln vi har mest kvar av hemma efter dagens packlista, i hela fack, aldrig mystery pack eller arkiverade titlar, i ruttordning så att samma pack inte föreslås två gånger (`src/analytics/visits/substitutes.ts`).
- **Räddar ca X kr/dag**: Σ förlorad vinst per dag (avsnitt 33) över dagens stopp. Bara ekonomiroller.

## 35. V2: Hem, Pengar, Butiker, Vårt lager och Automater

Sidorna läser samma laddare, så att samma tal syns överallt: Lönsamhets modell för perioden (`loadMoneyProfit`, som Hem läser som `loadHemProfit`, samma minne per förfrågan), underpresterarna (`loadMoneyWorst`), månadens mål (`loadMoneyGoal`), att betala (`loadMoneyPay`) och Vårt lager (`loadVartLagerFor`).

- **Vinst per automat och dag** (Hem): periodens vinst ÷ automatdagar, där en automatdag är en dag en automat var i drift (inte arkiverad, `activeFrom` ≤ dag ≤ `activeTo`). En automat som kom till mitt i perioden räknas bara för sina dagar.
- **Vinst per dag i tjänst** (Pengar, tabellen 12 månader): månadens vinst ÷ dagar automaten var aktiv den månaden. "Alla" = flottans vinst per kalenderdag.
- **Titelns trend** (Mest sålda på Hem): sålda per dag de senaste 7 dagarna mot periodens snitt per dag, i bp. Visas bara när perioden är längre än 7 dagar.
- **När säljer vi mest**: köpen per veckodag × tvåtimmarsblock i organisationens tidszon, per vecka (periodens dagar ÷ 7, minst 1). "I dag" använder de senaste 30 dagarna som mönster.
- **Från intäkt till vinst** (Pengar): intäkt → (VMB) → inköp → kortavgift → vinst före butikernas andel (som Hem) → butikernas andel → (återbetalningar, gratis-pack) → fasta kostnader → "Kvar efter allt". Ur Lönsamhets brygga och `resultAfterProfit`.
- **Vem pengarna är till** (Hem direkt under hjältekortet och Pengar, bara ägare och admin, samma kort och period): periodens försäljning inkl. moms delad som en utbetalning från Nayax för exakt periodens dagar (`splitPayout`, samma underlag som Utbetalningar via `loadAllocationInputsTx`, men utan tidigare utbetalningar: inga skulder, underskott eller rättelser). Försäljning = Min andel + partner (inköpet tillbaka + andel av vinsten) + en rad per butiksbolag eller butik utan bolag (avräkningens uträkning) + moms att spara + kortavgift + återbetalningar, exakt i öre. Betalar ägaren återbetalningarna själv dras de från Min andel. Raderna i kronor avrundas kumulativt så att de summerar till försäljningen i kronor (`src/server/data/v2/analytics/split-model.ts`). En butik vars andel inte går att räkna (SHARE_UNKNOWN, t.ex. order utan inköpspris under vinstdelning) räknas som 0 i summan men visas som "Kan inte räknas" (med "Lägg in priset" när inköpspris saknas), inte som 0 kr; bolagets rad säger hur många butiker som inte kan räknas än.
- **I dag** jämförs inte med hela i går på Pengar (en halv dag mot en hel ser ut som ett ras); Hem visar "i dag mot samma tid en vanlig samma veckodag" (intäkt, `_hem/pace.ts`).
- **Att betala** (Hem, Pengar, Butiker): obetalda avräkningar som inte är spärrade, minus förskott (samma urval som Butiker → Utbetalning). Sista dag = `payoutDueDate`.
- **Lagervärde**: hemma (Σ max(0, hemma) × dagens inköpspris) + i automaterna (Σ max(0, i automaten) × samma pris), bara titlar med pris.
- **Senaste händelser** (Vårt lager): en påfyllning, inventering, inleverans, flytt, packning eller ett produktbyte som skrivit flera rader visas som en rad.
- **Produktbyte i Awish** (`src/server/awish/product-swap.ts`): när ett fack byter titel mellan två läsningar flyttas det som försvann av den gamla titeln tillbaka till automatens "Fylls på från", och den nya titeln tas därifrån, innan räkningen. Inget byte vid första läsningen eller när en sändning till Awish väntar. Svinn: ägare och admin kan i efterhand märka en rad med saknade pack som "Det var ett produktbyte" (packen tillbaka till lagret en sekund före räkningen, en gång per räkning).
- **Automatens historik** (Automater → Historik): påfyllningar per person, inventeringar, produktbyten, offline-larm och installation. Inga belopp, alla roller.

## 36. Målandel för butikerna: pris mot kund räknas automatiskt (`src/domain/customer-price-target.ts`, Inköpspriser)

Från 1 nov. 2026 räknas butikens andel vid vinstdelning på **pris mot kund** (§ om pris mot kund). Ägaren kan låta appen räkna pris mot kund så att butikerna får en bestämd andel s av den **verkliga** vinsten (försäljning − kortavgift − vårt inköpspris): "Butikerna får [33] % av vinsten" på Inköpspriser (ägare och admin; av tills ägaren slår på det, aldrig i demon).

    Pn       = P × (1 − kortavgift)                 P = priset i automaten med moms
    kundpris = Pn − (s / c) × (Pn − inköp)          c = avtalets andel, s = målandelen

avrundat till hela kronor (halva uppåt). 33 % (3 333 bp) betyder exakt en tredjedel. Exempel med kortavgift 4 %, avtal 50 %, en tredjedel: 179 kr och inköp 90 kr ger 117 kr; 299 kr och 145,36 kr ger 193 kr; 59 kr och 25 kr ger 36 kr.

- **Priset i automaten** läses ur Awish när facken läses (synken var femte minut) och sparas per automat och titel (`machine_sale_prices`). Har automaterna olika pris för samma titel används det pris flest automater har (vid lika många det högsta). "Ändra vara" i appen sparar det nya priset direkt.
- **Avtalet**: bara automater i butiker med vinstdelning (andel över 0, utan VMB före delningen). Har butikerna olika andel används den vanligaste, och titeln visas som en varning på Inköpspriser (butiker med en annan andel får inte målet). Målandelen måste vara lägre än avtalets andel, annars hoppas titeln över (kundpriset vore vårt eget inköpspris).
- **Förlust** (Pn ≤ inköp): kundpriset blir Pn uppåt till hela kronor, så att butikens del blir 0 kr utan att vårt inköpspris syns. Titeln visas som en varning.
- **Saknas** pris i automaten (titeln står bara i lagret) eller inköpspris hoppas titeln över och visas på Inköpspriser.
- **När**: efter varje läsning av facken, när ett inköpspris läggs till eller rättas, när priset ändras i "Ändra vara", när inställningen slås på och med "Räkna om nu". Skiljer det avrundade kundpriset sig från det som gäller skrivs det: på dagens prisperiod om den är daterad i dag, annars som en ny prisperiod i dag (affärsdag i organisationens tidszon) med samma inköpspris och anteckningen "Pris mot kund räknat automatiskt". Äldre perioder och stängda månader ändras aldrig (databasens spärr stoppar en titel utan att stoppa de andra). En körning i taget per organisation; samma körning två gånger ändrar inget. Ändringarna loggas i ändringsloggen som andra prisändringar.
- **Butikerna** ser inget av detta: inställningen och priserna i automaterna läses bara av ägare, admin och läsare, och butiken ser som förut "50 % av vinsten" räknat på pris mot kund.
