# Binderlab: vad panelen löser

## Problemet

En operatör med varuautomater för samlarkortspack (Pokémon med flera) har automater utställda i butiker. Butiken får
provision och ibland hyra. Automatleverantörens system (Awish) visar bara en orderlista. Allt annat görs för hand:
vad som sålt, vad som tjänades efter inköp och butikens ersättning, vilka automater som snart är tomma, vad butiken ska
ha i månaden, vad bokhållaren behöver och om en automat har slutat fungera.

Följden är att vinsten per automat inte är känd förrän i efterhand, att titlar tar slut innan någon märker det, att
månadsrapporterna tar tid och att det inte går att säga om en ny plats lönar sig.

## För vem

| Vem                 | Använder                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ägaren (operatören) | Hela panelen: Hem, Att göra, Lönsamhet, Prognos & inköp, Rapporter, Ekonomi, Expansion, Assistenten                                                                     |
| Delägare (läsare)   | Samma siffror utan att kunna ändra; delägarrapporten                                                                                                                    |
| Påfyllaren          | Lager, Att göra (bara påfyllning), fältläget i mobilen med besöksplan och packlista; ser aldrig belopp                                                                  |
| Butiken             | Butiksportalen: egen försäljning, ersättningen steg för steg, godkända månadsrapporter, felanmälan. Mest sålda titlar och snittköp bara med "Visa detaljer i rapporten" |
| Bokhållaren         | Bokföringsunderlag med SIE 4 och Excel, utbetalningar avstämda mot försäljningen                                                                                        |

## Vad panelen gör

- **Hem och Lönsamhet:** intäkt, vinst och marginal efter inköp och butiksersättning för valfri period, per titel,
  automat, butik, dag, vecka och månad. Order utan inköpspris räknas inte in i vinsten och pekas ut.
- **Inköpspriser:** två priser per titel: **Vårt pris** (det vi betalar, leverantörens "Real Cost") och **Pris mot
  kund** (det högre priset i leverantörens prislista, valfritt), med skillnaden i kronor och procent, t.ex.
  30th Celebration 110 kr hos oss och 145 kr mot kund: +35,00 kr · +32 %. Procenten är skillnaden som andel av vårt
  pris. Utan pris mot kund står ett streck, aldrig 0 kr. **Vinsten räknas på vårt pris.** Pris mot kund visas bara på
  Inköpspriser (tabellen, titelns huvud, prishistoriken, ändringsloggen och CSV-exporten) och ingår inte i någon
  beräkning: vinst, marginal, rapporter, butikernas andel, bokföring och lagervärde är desamma med och utan.
  Ägare och admin ändrar det i samma formulär som inköpspriset: ihop med ett nytt eller rättat pris, eller för sig
  med **Spara pris mot kund** (då på priset som gäller i dag). Ett nytt inköpspris från en leverans eller
  mystery-kalkylen tar över periodens pris mot kund. Läsare ser båda priserna, påfyllare och butikernas portal ser
  inget av dem.
- **Dagens brief:** första gången appen öppnas varje dag (per person, organisation och enhet, svensk tid)
  kommer en ruta mitt på skärmen med 1–6 kort att svepa mellan, viktigast först: automater
  offline och larm, påfyllning, dagens rutt, betala butikerna, priser med förlust, inköpspris
  som saknas och **I går** (sålt i kronor och pack mot ett vanligt dygn). Varje kort har en bild,
  en rubrik med talet, en grå rad och en knapp dit (Fyll på, Öppna rutt, Betala, Lägg in pris,
  Se larm). **Stäng** stänger för i dag; knappen **Dagens brief** på Hem öppnar den igen. Inget
  att göra ger kortet "Allt är klart i dag". Rutan väntar tills sidan laddats och tills inget
  annat ark är öppet, och visas inte i Enkel vy, i butiksportalen eller i inloggningen. Ägare och
  admin ser allt; läsaren ser allt men knappen bara visar (Visa); påfyllaren ser bara påfyllning
  och rutt, utan kronor. Rollen avgörs på servern (`GET /dagens-brief`,
  `src/app/(app)/_hem/brief/data.ts`), korten byggs av `src/analytics/brief`.
- **Ägaren får veta när något går sönder:** överst på Hem och Drift står en rad för varje sak som gör att
  ägaren annars inte skulle märka ett fel: **"Ingen får larm just nu"** (ingen ägare eller admin har en kanal
  som fungerar: slå på notiser i telefonen), **"Kontrollen har inte körts sedan …"**, **"Försäljningen har
  inte hämtats sedan …"** (tre misslyckade hämtningar i rad eller 30 minuter utan lyckad hämtning) och
  **"Larmen har inte kontrollerats sedan …"**. Raderna räknas när sidan öppnas, så de syns även när inget
  schemalagt jobb går, och blir dessutom kritiska larm. **Samma datastatus på alla sidor**: sidhuvudet och ett
  chip under rubriken på telefonen säger "Gammal data · hämtat i går 23:10" eller "Awish svarar inte" efter
  30 minuter utan hämtning (samma regel som raden ovan), sidorna med kronor eller lager får samma banner som
  Hem, och Lager och Automater visar "Awish läst 14:50" (gult efter 30 min, rött efter 2 h). Ägare och admin får larm från start (push och e-post); utan e-postleverantör står det
  **"E-post är inte påslagen"** överallt där e-post erbjuds, och inget larm eller rapport står som skickat
  med e-post (rapporter delas med **Dela**, som förut). Under ett larm står hur många utskick som har gått
  fram. En order som **återbetalas i Awish efter importen**, eller en **betald order som inte går att läsa**,
  blir en punkt i Att göra som står kvar tills den är hanterad ("Hantera ordern" öppnar ett nytt ärende i
  Inkorg med ordern och beloppet ifyllt). **Fyll på** säger när Awish inte tog emot allt ("Awish tog inte
  emot allt: 4 Mystery pack fick inte plats i BL-002. Räkna om facket här, så skickar appen rätt antal."),
  också på raden på automaten och efter **Försök igen**. Stegaren går aldrig över det facket rymmer
  ("Facket rymmer 14. 1 ligger redan i."). Räknar man om ett fack i Fyll på skickar nästa försök det räknade
  antalet, också för ett mystery-fack som inte är tomt (en räkning är ingen påfyllning), och fel i de schemalagda stegen för avräkningar och kampanjer blir larm.
- **Pengar som inte kan driva:** en månad **stängs av sig själv** när dess sista avräkning är betald eller
  bokföringen är markerad som skickad. Därefter går priser, avtal, placeringar, lager, testköp, återbetalningar och
  kortavgift inte att ändra i månaden, och beskedet säger varför. Ägaren kan **öppna månaden igen** med en anledning
  (Butiker → Utbetalning). **Kortavgiften gäller från ett datum**, inte bakåt. På Utbetalning står för varje betald
  avräkning **betalt, rapporten butiken fick och dagens uträkning** när de skiljer sig, och skillnaden läggs med
  ett klick som en egen rad på nästa avräkning. Avräkningar skapas också för **äldre månader** som aldrig fick någon.
  Ändras villkoren i ett **signerat kontrakt** varnar appen först. Uträkningarna står i `docs/berakningar.md`
  avsnitt 2 och 31.
- **Att göra:** en lista som räknas om vid varje sidvisning: vilka titlar som tar slut inom 2,5 dagar, automater som
  inte sålt på 48 timmar, rapporter att godkänna och skicka, avtal att säga upp, titlar utan inköpspris. Varje punkt
  har sitt underlag och kronor i risk.
- **Prognos & inköp:** försäljningsprognos för fyra veckor med intervall och träffsäkerhet, förlorad försäljning när en
  titel var slutsåld, inköpsförslag i hela boxar och kapitalbindning.
- **Drift:** maskinhälsa härledd ur försäljningen, larm (e-post, push), besöksplan och påfyllning från mobilen, även
  utan nät.
- **Rapporter:** butiksrapport, bokföringsunderlag och delägarrapport varje månad som utkast, godkännande och utskick,
  med PDF, Excel och SIE 4.
  - **Butiksrapporten är kort som standard** (en A4-sida): rubriken med beloppet ("Er ersättning för oktober:
    7 493 kr."), nyckeltalen Försäljning, Sålda pack och Er ersättning, uträkningen (samma tabell som förut, bara
    summor), försäljning per vecka, butikens automater med dagar i butiken och raden "Underlag per titel finns på
    begäran." Butiken ska kunna räkna efter sin andel, men får inte försäljningen per titel, snittköp eller våra
    servicebesök utan att be om det. Rubriken säger inget utbetalningsdatum: rapportens underlag har inget.
    Upp till tre automater står bredvid veckodiagrammet, en rad per automat ("I butiken 31 av 31 dagar · 63 pack ·
    sålt för 4 047 kr"). Rapporten får plats på en sida också med den längsta uträkningen (vinstdelning med hyra
    och VMB-moms) och tre automater; med fler automater, eller tre automater och en hälsning på flera rader, blir
    den två sidor.
  - **Underlag för butikens bokföring.** Rapporten visar vilket bolag som betalar ersättningen och hur momsen
    hanteras, så att butikens revisor kan ta den som underlag: **Ersättningen betalas av** (vårt företagsnamn,
    org.nr, momsreg.nr och adress), **Mottagare** (butiken), **Er faktura** (ersättning exkl. moms, moms 25 %
    och beloppet att fakturera) och en rad om avtalet ("Enligt Placeringsavtal från 3 november 2026, undertecknat 9 november
    2026."). Texten om momsen: "Ersättningen är exklusive moms. Ni fakturerar [bolaget] och lägger på svensk moms,
    25 %. [Bolaget] är säljare av varorna i automaten." Rapporten säger inget om hur vi själva redovisar momsen
    på försäljningen. Samma uppgifter står på sidan, i PDF:en, i mejlet och i butiksportalen.
    - Uppgifterna kommer från **Inställningar → Företaget** (ägare och admin). Där finns också
      **Momsregistreringsnummer** (valfritt; knappen "Använd SE…" föreslår numret från organisationsnumret, men
      inget sparas förrän man har tryckt och sparat) och **Moms i butiksrapporten**: "Moms tillkommer (25 %)"
      (standard) eller "Visa ingen momsrad" (då visas varken momsbeloppen eller något påstående om moms, bara vem
      som säljer varorna).
    - Avtalsraden gäller butikens senaste kontrakt som gällde under perioden och är undertecknat. Ett kontrakt som
      är registrerat för hand räknas som undertecknat, utan datum för undertecknandet. Finns inget sådant kontrakt
      står ingen rad om avtal.
    - Är ersättningen 0 kr eller lägre visas inga belopp att fakturera.
    - **Rapporter säger till när något saknas:** "Rapporten saknar företagsnamn och organisationsnummer." med länk
      till Inställningar. Godkännandet låses inte, men när uppgifterna fylls i blir utkastet gammalt och godkänns
      som ny version. En rapport från före uppgifterna fanns visas som förut, utan blocket, och Rapporter säger
      "Rapporten visar inte vilket bolag som betalar." tills den är skickad eller ersatt av en ny version.
    - Med vinstdelning står uppgifterna bredvid uträkningen, annars i ett eget block under den. Rapporten är
      fortfarande en sida i samma fall som förut.
  - **Det revisorn frågade om** (utgåva 2 av underlaget, `report.basis.rev = 2`). Butikens revisor frågade vilket
    bolag som äger automaten, vilket avtal som gäller och om svensk moms gäller.
    - **Vem som betalar och äger automaten.** Betalaren är det juridiska företagsnamnet. Heter organisationen
      något annat i appen står "Kortautomater i Norden AB (verksamheten kallas Binderlab)", en gång. Under det
      står "Äger och driver automaten." (flera automater: "automaterna") bara när ägaren har slagit på **Vi äger
      och driver automaterna i butikerna** (Inställningar → Företaget; standard av): appen vet inte vem som äger
      automaten. Under "Mottagare" står butikens adress när den är ifylld (Butiker). Mejlet till butiken är från
      det juridiska namnet (sidhuvud, sidfot, "avtalet om automatplats med …").
    - **Avtalets form per butik** (Butiker → butiken → Kontakt och rapport → **Avtalsform i rapporten**; ägare och
      admin): "Skriftligt avtal", "Muntligt avtal" eller "Inte valt".
      - Skriftligt avtal: "Skriftligt avtal (Placeringsavtal) mellan [bolaget] och [butiken] från 1 oktober 2026:
        hyra 1 500 kr per månad." "Undertecknat [dag]" står bara när dagen är känd (inte för ett kontrakt
        registrerat för hand). Utan kontrakt i appen: "Skriftligt avtal mellan [bolaget] och [butiken]: …".
      - Muntligt avtal: "Muntligt avtal mellan [bolaget] och [butiken]: 50 % av vinsten efter kostnader." med
        avtalets villkor i klartext. Går före ett kontrakt som står som undertecknat: rapporten påstår då inget
        skriftligt avtal.
      - Inte valt: det undertecknade kontraktet om det finns ("Enligt …", som förut). Annars står **"Avtal saknas
        i underlaget."** i rapporten, och Rapporter varnar **"Rapporten säger inte vilket avtal som gäller."** med
        länken "Välj avtalsform". Godkännandet låses inte.
    - **Vi säljer med vinstmarginalbeskattning (VMB)** (Inställningar → Företaget; ägare och admin; standard av).
      På: "[Bolaget] är säljare av varorna i automaten och redovisar momsen på den försäljningen enligt reglerna
      om vinstmarginalbeskattning (VMB). Den momsen berör inte butiken. Butikens ersättning är betalning för en
      tjänst och omfattas inte av VMB." Av: "[Bolaget] är säljare av varorna i automaten." Appen kan inte veta
      hur bolaget redovisar sin moms; därför är det ett val. Valet ändrar ingen uträkning. VMB gäller bara
      begagnade varor, konst, samlarföremål och antikviteter: meningen är bolagets egen uppgift (knappens text
      säger att revisorn ska tillfrågas).
    - **Platsen, inte lokalhyra.** Med momsrad står också "Ersättningen gäller platsen för automaten i butiken.
      Det är en tjänst med 25 % moms, inte uthyrning av lokal."
    - **Momssats 0 %:** provisionen heter "10 % av 18 329,00 kr (kundernas betalning, 105 order)" och avtalet
      "provision 10 % på kundernas betalning", aldrig "exkl. moms" om ett belopp där ingen moms är borttagen. En
      rapport med bara hyra har ingen rad "Avtal utan provision".
    - **Försäljningen och momsen.** Rapporten påstår aldrig att ingen moms tas ut. Fotnoten säger vad
      försäljningssiffran är: med vinstdelning "Försäljningen är kundernas köp i automater som stod i [butiken]
      köpdagen, inklusive moms." (momssats 0 % i Inställningar: siffran är det kunderna betalade). Med provision
      eller hyra och momssats 0 % står ingenting om moms. Med en momssats över 0 % står "exklusive moms", och
      med vinstdelning också "I uträkningen räknas försäljningen inklusive moms."
    - **Totalrad.** Uträkningen slutar med "Er ersättning totalt, exklusive moms" (med "Visa ingen momsrad": "Er
      ersättning totalt").
    - **Redan betalt.** Är butikens avräkning för rapportens månader markerad som betald (Butiker → Utbetalning)
      visar fakturablocket "Redan betalt 5 nov. 2026 (avräkning oktober 2026)" och "Kvar att betala", oftast
      momsen. Rapporten läser bara avräkningen. En avräkning gäller en hel kalendermånad: ligger månaden helt i
      rapporten räknas hela beloppet av. Gäller rapporten bara en del av månaden (eget datum, t.ex. 14 okt.–14
      nov.) räknas bara rapportens belopp för de dagarna av, och en mening säger resten: "Avräkningen för oktober
      2026 betalades 5 nov. 2026 med 6 180,75 kr och gällde hela månaden. Av den räknas 5 987,75 kr av här, för
      14–31 okt. 2026. Resten, 193,00 kr, gäller dagar utanför rapporten." Går delen inte att avgöra (provision
      eller hyra) räknas inget av, och meningen säger det. En rättelse som lagts på en senare avräkning
      (Utbetalning → "Lägg på nästa avräkning") räknas som betald för sin egen månad, inte för avräkningens:
      "Redan betalt 3 dec. 2026 (rättelse för oktober 2026 på avräkningen för november 2026)". En negativ rättelse
      står som "Avdraget …" med minusbelopp.
    - **Ingen ersättning:** "Inget att fakturera för 1–18 nov. 2026 (ingen vinst, andelen blir 0 kr)." i stället
      för ett tomt fakturablock, och raden "Er andel 50 % (ingen vinst, 0 kr)".
    - **Exklusive moms överallt:** rubriken "Er ersättning för …: 10 278,25 kr exkl. moms.", nyckeltalet "Er
      ersättning exkl. moms" (med momsrad).
    - **Mejlet** har samma uträkning med totalraden, samma rader i underlaget, "Butiksrapport 14 okt.–14 nov.
      2026" och "Här är försäljningen 14 okt.–14 nov. 2026 …" för eget datum, och samma klockslag som PDF:en
      (organisationens tidszon).
    - **Butiksportalen** visar rapporter med vinstdelning (förut "kan inte visas i portalen"), och en rapport
      med eget datum heter "Butiksrapport 14 okt.–14 nov. 2026".
    - **Eget datum över två månader med vinstdelning:** oktober och november står bredvid varandra i en tabell
      (Post, 14–31 okt., 1–14 nov.). Förnyades avtalet mitt i en månad med samma villkor visas månaden som en
      period (inte en rad per avtal); beloppen är exakt summan av det som räknades per avtal.
    - Allt sparas i rapporten när den räknas. En rapport sparad före utgåva 2 visas som den visades då.
  - **Visa detaljer i rapporten** (Butiker → butiken → Kontakt och rapport; ägare och admin; standard av): på =
    den butikens rapport visar också titlarna och service (påfyllningsbesök, flest köp, snittköp), som förut. Sidan,
    PDF:en, mejlet, förhandsvisningen på Rapporter och butiksportalen följer samma val.
  - **Eget datum följer betalperioden** (ADR 33): butiksrapporten och den samlade rapporten förväljer nästa
    betalperiod för butiken, den 14:e–13:e ("14 dec.–13 jan."), från dagen efter den senaste registrerade
    betalningen. Perioden slutar senast i går ("Perioden kan sluta senast i går – i dag är inte slut än."). Har
    dagarna redan en registrerad betalning till butiken säger sidan vilka ("14 nov. finns redan med i betalningen
    14 okt.–14 nov."). "Registrera betalning" förväljer samma period.
  - **Valet sparas i rapporten när den skapas.** En godkänd eller skickad rapport ändras inte när valet ändras. Ett
    utkast blir gammalt ("Rapporten har ändrats sedan utkastet skapades.") och godkänns som ny version.
  - **Rapporter från före den korta rapporten** (inget sparat val) visas korta överallt: på skärmen, i PDF:en, i
    mejlet och i portalen, också när de är godkända. Den sparade PDF:en från förr (gamla mallen, med titlar och
    service) lämnas inte ut: PDF-knappen ger en ny kort PDF varje gång, och portalen visar rapportens sida i
    stället för filen. En sådan rapport kan inte godkännas eller skickas ("Rapporten har den gamla mallen."):
    **Skapa ny version**, eller **Dela** i dela-läget, gör en ny kort rapport som godkänns och skickas. Bara en
    äldre rapport som faktiskt har skickats (ett utskick eller "Ja, skickad") står kvar som den skickades, med
    detaljer och sin sparade PDF, på Rapporter. Portalen visar den också kort.
- **Butiksägare** (Butiker → Butiksägare): bolaget som äger en eller flera butiker, med juridiskt namn,
  organisationsnummer (kontrollsiffran prövas, sparas NNNNNN-NNNN), momsregistreringsnummer (valfritt; förslaget
  SE + numret + 01 visas bara som förslag), F-skatt, adress, kontaktperson, e-post, telefon, adress för
  leverantörsfakturor, bankgiro och en anteckning. En butik har högst en ägare, som väljs på butikens sida
  (Kontakt och rapport → Ägare, med **Ny ägare …**); butikens huvud visar ägarens namn och org.nr. Ägare
  arkiveras, raderas aldrig (inte så länge en aktiv butik har dem). Ägare och admin ändrar, läsare ser,
  påfyllare och butikernas portal ser inget.
  - **Statistik per ägare:** en ägare med fler än en aktiv butik står först i filtret Butik ("Godisbolaget
    Väst AB (3 butiker)"). Valet (`?agare=<id>`, går att dela) gäller alla ägarens butiker tillsammans, med
    samma regler som en vald butik: butikernas andel dras alltid, bara de butikernas avtal och hyra räknas, och
    en automat som flyttat mellan två av butikerna räknas en gång. Ägarens tal är exakt summan av butikernas
    (försäljning, pack, vinst och andel). Gäller Hem, Lönsamhet, Automater, Butiker, Lager, Order, Prognos,
    Inköpspriser och Expansion; Försäljning (Enkel vy) har inget filter. Arkiverade butiker med ägaren räknas
    med i historiken.
  - **Rapporter:** under butiksrapporten finns **En rapport per butik hos ägaren**: en vanlig butiksrapport
    (utkast) per butik som ägaren har och som hade automat i perioden, med samma månad eller datum och hälsning.
    Utkasten godkänns och skickas en och en. En samlad rapport för ägaren finns inte än.
- **Ekonomi och avtal:** avstämning av leverantörens utbetalningar mot försäljningen, verifikationer, kassaflöde, fasta
  kostnader, avtal med påminnelse före sista uppsägningsdag.
- **Enhetsekonomi och expansion:** vinst per automat och dag, återbetalningstid, och uppskattning för en ny plats från
  liknande befintliga.
- **Assistenten:** frågor på svenska som besvaras med panelens egna beräkningar, med kontroll av varje tal.

Hur varje siffra räknas står i `docs/berakningar.md`.

### Påfyllare i butiken

Butikens personal kan fylla på automaten själva. Ägaren skapar kontot på automatens sida
(namn och mobilnummer) och får en PIN-kod och en QR-kod att sätta på automaten. Personalen
skannar QR-koden, skriver sin PIN-kod och ser bara en skärm: hur många pack som ska i varje
fack, _Klart_ och _Ångra_. Inga priser, ingen försäljning, inga andra automater eller butiker.
Antalen skickas till automaten (Awish) direkt, och ägaren ser påfyllningen med personens namn.

## Siffror ur panelen

Källa: en nyskapad databas efter `npm run db:reset -- dev && npm run db:seed && npm run db:seed-demo`, alltså exakt
snabbstarten i README. `db:seed` importerar verksamhetens riktiga försäljning 13 okt.–1 nov. 2026 genom samma import
som Datakällor (`src/seed/catalog.ts`, tre exempelbutiker och tre automater); demon ligger i en egen organisation och
påverkar inte siffrorna nedan. Siffrorna är hämtade 2 nov. 2026 kl. 16.33 från panelen inloggad som
`agare@binderlab.local` och kontrollerade mot SQL utan beräkningslagret (460 order och 79 987,00 kr). Vinsten 21 858 kr
(2 185 845 öre) stämmer med en fristående SQL-uträkning dag för dag och låses av
`test/db/consistency-revision.test.ts` (7 av 7 gröna 2 nov. 2026).

Intäkt, vinst, butiksersättning, vinst per automat och återbetalningstid gäller perioden "Allt" (13 okt.–2 nov.).
**Att göra, förlorad försäljning och prognosen räknas från dagens datum** (försäljningstakten de senaste 14 dagarna,
prognos för de kommande fyra veckorna), så samma databas ger andra tal en annan dag. Hem och Lönsamhet visar som
standard 30 dagar (4 okt.–2 nov.); då är vinsten 21 205 kr och marginalen 27,8 %, eftersom hyran räknas för alla
dagar i perioden (2 182 kr i stället för 1 529 kr), även dagarna före första ordern.

| Mått                                 | Värde                                                          | Var i panelen             |
| ------------------------------------ | -------------------------------------------------------------- | ------------------------- |
| Intäkt 13 okt.–2 nov. (21 dagar)     | 79 987 kr, 460 order, snitt 174 kr per order                   | Hem                       |
| Vinst före fasta kostnader           | 21 858 kr, 28,7 % marginal på order med inköpspris             | Hem, Lönsamhet            |
| Butiksersättning                     | 7 090 kr (provision 5 561 kr, hyra 1 529 kr)                   | Lönsamhet                 |
| Intäkt utan inköpspris               | 3 825 kr (4,8 %, 25 order av två titlar), ingår inte i vinsten | Hem, Lönsamhet, Att göra  |
| Vinst per automat och dag            | 348 kr i snitt; 419, 381 och 245 kr för de tre automaterna     | Automater → Enhetsekonomi |
| Vinst per automat och månad, oktober | 10 701 kr (räknat från första ordern 13 okt.)                  | Effekt                    |
| Återbetalningstid                    | 3,3, 3,4 och 4,6 månader (investerat 117 200 kr)               | Automater → Enhetsekonomi |
| Att göra 2 nov.                      | 8 punkter: 6 påfyllningar och 2 titlar utan inköpspris         | Att göra, Hem             |
| Intäkt i risk de närmaste 7 dagarna  | 12 405 kr för de 6 påfyllningarna, 2 nov.                      | Att göra                  |
| Varav i dag                          | 6 368 kr: två titlar räcker 0,3 och 0,5 dagar, en är slut      | Att göra                  |
| Förlorad försäljning 4 okt.–1 nov.   | 0 kr: ingen titel var slutsåld enligt lagret och försäljningen | Prognos & inköp           |
| Prognos 2–29 nov.                    | ca 115 700 kr (80 %-intervall 105 400–125 900 kr), ca 664 pack | Prognos & inköp           |
| Prognosens träffsäkerhet             | 32 % fel per dag, prövat bakåt på veckor modellen inte sett    | Prognos & inköp           |
| Maskinhälsa                          | alla 3 automater i drift                                       | Drift                     |

Förbehåll:

- Perioden är tre veckor med tre automater. Det räcker för att visa att siffrorna stämmer, inte för att dra slutsatser
  om säsong eller trend.
- Investeringarna (39 900, 39 900 och 34 900 kr plus 2 500 kr installation) kommer från seeden och är inte bekräftade
  av beställaren. Återbetalningstiden beror helt på dem.
- Lagret i seeden (397 lagerhändelser) är planerat, inte inventerat: `src/seed/stock.ts` lägger en inventering 12 okt.,
  påfyllningar och en leverans 27 okt. kring de riktiga orderna, så att några par (automat, titel) med avsikt har 1–2
  pack kvar och ett är slut. Påfyllningarna i Att göra visar därför hur listan fungerar, inte vad som faktiskt står i
  automaterna.
- Utvecklingsdatabasen `binderlab_dev` på byggmaskinen ska inte användas för siffror eller skärmbilder. Under bygget
  lades testposter in där med ägarkontot: lagerhändelser (påfyllningar, inventeringar, inleveranser och justeringar
  utöver seedens), en återbetalning på 199 kr, en fast kostnad (försäkring 1 200 kr per kvartal), en investering på
  1 200 kr på BL-001, ett rapportutkast för september (`calc_version` "integrationstest") och utgångslägen och
  mätvärden på Effekt. De ändrar Att göra, intäkten i risk, Lönsamhet efter vinsten, Enhetsekonomi, Effekt och Hem
  (punkten "Granska rapportutkastet för september"). Intäkten och vinsten före fasta kostnader påverkas inte. Kör
  `npm run db:reset -- dev && npm run db:seed && npm run db:seed-demo` före en visning och ta siffrorna samma dag.

## Effekt: vad som mäts och hur

**Utgångsläget är ännu inte registrerat av beställaren. Effekten av Binderlab kan därför inte bevisas än.**

Sidan Effekt (`/effekt`) jämför varje månad med läget före Binderlab. Efter snabbstarten har organisationen Binderlab
inget utgångsläge och inga mätvärden, och sidan säger "Utgångsläget före Binderlab är inte registrerat". Vinst per
automat och månad räknas ändå ur orderna: 10 701 kr i oktober (från första ordern 13 okt.) och 6 557 kr i november
hittills; talen syns på sidan när ett utgångsläge finns.

Två ställen visar en effekt som inte ska användas:

- `binderlab_dev` på byggmaskinen har tre utgångslägen med källan "Egen uppskattning, sommaren 2026" (vinst per
  automat och månad 4 500 kr, 6 slutsålda dagar och 14 timmars påfyllning per månad) och mätvärden för oktober och
  november. De lades in med ägarkontot under bygget för att prova sidan, inte av beställaren. Sidan visar därför
  "+138 %" för vinst per automat i oktober.
- Demoorganisationen (Nordljus Automater AB) har påhittade utgångslägen och mätvärden från `npm run db:seed-demo`.

Det här mäts:

| Resultat                     | Mått (`baseline_metric`)   | Hur värdet tas fram                                                                                                                                              | Vad beställaren behöver lägga in                                                     |
| ---------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Vinst per automat            | `profit_per_machine_month` | Räknas ur orderna: vinst × dagar i månaden / automatdagar (samma vinst som Lönsamhet)                                                                            | Vinst per automat och månad före Binderlab, med källa (bokslut, Excel) och mätperiod |
| Minskad förlorad försäljning | `stockout_days_month`      | Mätvärde per månad. Kronorna värderas med vinst per automat och dag (eller ett inställt värde). Förlorad intäkt räknas också direkt ur lagret på Prognos & inköp | Slutsålda dagar per månad före Binderlab                                             |
| Tid sparad, påfyllning       | `refill_hours_month`       | Mätvärde per månad i minuter, värderat med timkostnaden (`effect_settings`)                                                                                      | Tid för påfyllning per månad före, och den faktiska tiden varje månad                |
| Tid sparad, administration   | `admin_hours_month`        | Mätvärde per månad i minuter (rapporter, avstämning, Excel)                                                                                                      | Tid för administration per månad före, och den faktiska tiden varje månad            |

Så blir effekten bevisbar:

1. Ta bort testvärdena (`npm run db:reset` före drift, eller Effekt → Ta bort i den databas som ska användas).
2. Beställaren registrerar utgångsläget under Effekt → Nytt utgångsläge, med källa och mätperiod (till exempel "Excel
   jan–sep 2026"). Utan källa går värdet inte att granska.
3. Varje månad läggs slutsålda dagar och tid in under Effekt → Nytt mätvärde. Vinst per automat räknas av sig själv.
4. Efter tre hela månader finns en jämförelse som går att lita på. En pågående månad jämförs med lika många dagar av
   utgångsläget, så den varken lyfter eller sänker snittet bara för att den är kort.

Reglerna för jämförelsen står i `docs/berakningar.md` (avsnitt 25) och koden i `src/analytics/effect`.
