# Assistent och förslag

## Assistenten (/assistent)

Frågor på svenska som besvaras med verktyg mot er data (RLS). Varje tal i svaret kontrolleras mot
underlaget (mjukt: okontrollerade tal märks, inget stoppas). Kod: `src/server/assistant/`. Planen för v2:
`docs/assistent-v2-plan.md`.

### Assistenten v2 (steg 1, server)

- **Fri analys** (`tools/sql.ts`, `tools/sql-guard.ts`): `sql_fraga` för ägare och admin, aldrig i en demo,
  av med `ASSISTANT_SQL=off`. Bara SELECT/WITH mot vyerna i schemat `assistant`
  (`20270102000000_assistent_vyer.sql`), som den inloggade under RLS, i en READ ONLY-transaktion med 5 s
  tidsgräns, `search_path = assistant` och högst 200 rader. Vyerna filtrerar själva på ägare och admin. Ingen
  vinstkolumn: vinst, butikens andel och marginal räknas av hjälpverktygen.
- **Hjälpverktyg** (`tools/helpers.ts`): `dagslage` (i dag mot samma veckodag vid samma klockslag, prognos med
  intervall, `src/domain/intraday.ts`), `prognos_datum`, `butik_resultat` (avtalet, regeln om pris mot kund
  från 1 nov. 2026), `prissimulering` (`src/domain/price-simulation.ts`), `takt_i_automat` (per vecka i
  automaten, `src/domain/machine-pace.ts`) och `rakna` (räknare utan eval). `automat_status` visar också
  Awish-enhetsnumret.
- **Åtgärder** (`actions-service.ts`, `tools/actions.ts`): `foresla_atgard` sparar ett förslag med det exakta
  urvalet (`assistant_actions`, 30 min). Användaren bekräftar (`confirmAssistantAction` i
  `app/(app)/assistent/actions.ts`); servern kontrollerar rollen igen och kör en gång via befintliga tjänster
  (testköp, inköpspris, pris mot kund, påminnelse). Awish ändras aldrig härifrån (`awish_pris` ger en knapp
  till Inköpspriser).
- **Påminnelser** (`reminders`, `reminders.ts`): visas i Att göra när tiden passerat och pushas en gång i
  5-minuterstickets jobb (`/api/cron/awish`).
- **Minne** (`assistant_memories`, `tools/memory.ts`): `spara_minne` / `glom_minne`, ägare och admin. Läggs i
  systemprompten när ett samtal börjar.
- **Webbsökning**: `web_search_20260209` (`max_uses: 5`, Sverige) för ägare och admin, aldrig i demo, av med
  `ASSISTANT_WEB=off`.
- **Samtal** (`assistant_conversations`, `assistant_logs.transcript`): systemprompten och verktygslistan fryses
  när samtalet börjar; det som ändras per fråga (datum och klockslag, sidan, perioden, utförda åtgärder) ligger
  i `<sammanhang>` först i användarmeddelandet. Tidigare frågor skickas tillbaka ordagrant (thinking med
  signatur, verktygsanrop och resultat). Byter användaren roll, modell eller verktyg, eller har samtalet äldre
  frågor utan transkript, skickas historiken som text (`historyMode: "text"` i loggen). Ett 400-svar om
  tänkande som inte hör till samma prefix ger ett nytt försök som text. Långa samtal komprimeras av API:t
  (`compact-2026-01-12`). Högst 20 varv och 120 000 utdatatokens per fråga.
- **Strömmen** har nya händelser: `action_proposed`, `memory_saved`, `followups`.

### Assistenten v2 (steg 2, gränssnitt)

- **Helskärmschatt på telefonen** (`app/(app)/assistent/_components/chat-screen.tsx`, `chat.css`): samtalet
  fyller skärmen, fältet sitter fast nederst ovanför bottenraden (samma mått som Rutt, följer
  `--v2-vp-shift`; bottenraden och ViewportPin ändras inte), Stopp under strömningen, "Nytt samtal" och arket
  Samtal (tidigare samtal, förslag, läget) i sidhuvudet. På datorn står samma lista i en sidokolumn.
- **Samma samtal överallt**: samtalet ligger i skalet (`components/assistant/chat-context.tsx`,
  `AssistantPanelProvider`). Gnistan i sidhuvudet, "Förklara …", tipsraden och Hem öppnar helskärmschatten på
  telefonen (≤ 900 px) och panelen på datorn; frågan skickas med sidan man kom från ("Från Hem").
- **Svaren** renderas som säker markdown (`components/assistant/markdown.ts`, `markdown-view.tsx`): stycken,
  listor, tabeller (rullar i sidled i egen ruta, första kolumnen står kvar, talkolumner högerställs), fetstil,
  kod och interna länkar. Ingen HTML; externa länkar blir text. Tal som saknas i underlaget streckas under.
- **Kort** (`components/assistant/chat-turn.tsx`): åtgärdsförslag med Bekräfta / Avbryt (varning kräver ett
  andra tryck, kortet visar resultatet och går ut efter 30 min), "Sparat i minnet · Ångra", knappar till rätt
  sida, följdfrågor som chips under det senaste svaret, och underlaget hopfällt med kontrollen av talen (SQL
  bakom "Visa fråga").
- **Ingångar**: Hem har raden "Fråga assistenten …" med tre förslag (`_hem/v2/ask-row.tsx`), Mer har
  Assistent överst på telefonen. Inställningar → **Assistentens minne** (ägare och admin): ändra och ta bort.
  Påminnelser syns i Att göra.
- **Tidigare samtal**: `listConversationsFor` och `loadConversationTurnsFor` (`log.ts`, under RLS, bara rader
  rollen får se nu) med förslagens läge ur `assistant_actions`. `/assistent?samtal=<id>` öppnar ett samtal.
- **Den lokala testmodellen** (`ASSISTANT_PROVIDER=local`, bara utveckling) föreslår nu följdfrågor, ritar en
  tabell ur verktygets rader, lägger fram en påminnelse ("Påminn mig …"), testköp ("… testköp") och sparar
  minnen ("Kom ihåg …"), så att gränssnittet kan provas utan nyckel.

## Förslag (AI-rådgivaren)

Varje morgon tar Claude fram högst 5 förslag per organisation. De visas överst i **Att göra** och under
**Förslag** på Assistent-sidan (ägare och admin).

- Varje förslag har rubrik, varför (med tal), åtgärd, uppskattad effekt i kr/mån och säkerhet.
- **Klar** och **Avfärda** tar bort förslaget (Ångra finns i notisen). **Fråga assistenten** öppnar
  assistenten med förslaget ifyllt.
- **Generera nya förslag**: högst 3 gånger per dag och organisation.
- Rådgivaren får inte tidigare förslag igen (de senaste 30 dagarnas rubriker skickas med).

### Så fungerar det

1. Underlag (`advisor/snapshot.ts`): senaste 30 och 7 hela dagarna mot perioderna före. Nyckeltal, titlar,
   automater, butiker med butiksandel, veckodagar, timmar, lagerrisk (under 7 dagar kvar), pris- och
   inköpsprisändringar och avvikelser. Allt räknas med `@/domain` och `@/analytics`.
2. Claude (`advisor/model.ts`, standard `claude-sonnet-5-5`) svarar med verktyget `spara_forslag` (strikt
   schema). Instruktioner och underlag cachas. `max_tokens` 4000, tidsgräns 90 s, ett nytt försök.
3. Kontroll (`advisor/grounding.ts`): ett förslag sparas bara om varje tal i rubrik, varför och åtgärd finns i
   underlaget, rubriken har högst 8 ord och effekten är ett heltal mellan 0 och vinsten för 30 dagar.
   Kontrollen ser bara att talet finns någonstans i underlaget, inte att det hör till rätt sak (0, 1, 3, 7
   och 30 finns på många ställen). Effekten (kr/mån) är modellens uppskattning och visas som det.
   Underlaget skickas inom `<underlag>` och räknas som data (titelnamn kommer från Awish).
4. Tabeller: `ai_runs` (körning, tokens, kostnad, kastade förslag) och `ai_suggestions` (status new, done,
   dismissed). Ägare och admin läser och ändrar status. Bara servern skriver.

### Schema

pg_cron kör `private.ai_cron_tick()` kl. 04:43 UTC. Funktionen gör `GET /api/cron/ai` med
`Authorization: Bearer <CRON_SECRET>` och läser adress och hemlighet ur Vault (`binderlab_app_url`,
`binderlab_cron_secret`), som Awish-synken. Migreringen schemalägger jobbet `binderlab-ai-advisor` där pg_cron
och pg_net finns (Supabase). En andra körning samma dag gör ingenting. Demoorganisationen hoppas över. I produktion
(`NODE_ENV=production`) anropar demoorganisationerna (`nordljus-demo*`) aldrig Claude, varken förslag eller frågor,
så att de inte delar taket med verksamheten. Lokalt fungerar knappen även i demon.

### Kostnad och tak

| Variabel                | Standard            | Betydelse                                               |
| ----------------------- | ------------------- | ------------------------------------------------------- |
| `ANTHROPIC_API_KEY`     | –                   | Krävs.                                                  |
| `ANTHROPIC_MODEL_CHAT`  | `claude-opus-5-5`   | Assistentens frågor (`ANTHROPIC_MODEL` som äldre namn). |
| `ANTHROPIC_EFFORT_CHAT` | `high`              | Tänkandets djup: `high`, `medium` eller `low`.          |
| `AI_ADVISOR_MODEL`      | `claude-sonnet-5-5` | Förslagen.                                              |
| `AI_MONTHLY_BUDGET_SEK` | `300`               | Tak per kalendermånad för förslag och frågor.           |
| `AI_USD_SEK`            | `11`                | Växelkurs för listpriset.                               |

Månadens kostnad = `ai_runs.cost_ore` + tokens i `assistant_logs.usage`, räknat med listpriset. När taket är nått
görs inga fler anrop: förslagen får status `budget` och assistenten svarar att budgeten är slut. En körning
kostar ungefär 0,30 kr. En fråga med Opus 5.5 på hög insats kostar ungefär 1,5–2 kr (listpris $4/$20 per miljon
tokens in/ut, cacheläsning $0,20, cacheskrivning $5): verktygen och första systemblocket (ca 7 000 tokens) läses ur
cachen, tänkandet och svaret (några tusen tokens ut) är det mesta av kostnaden. 300 kr räcker då till ungefär
150 frågor i månaden plus förslagen (ca 9 kr). `ANTHROPIC_EFFORT_CHAT=medium` ungefär halverar kostnaden per fråga.
AI-panelen visar en rad när mindre än 20 % av budgeten är kvar. Kan taket inte läsas skickas inget till Claude.

### AI-panelen (Fråga AI)

Knappen "Fråga AI" i toppraden (⌘J / Ctrl J, på telefon en flytande knapp ovanför bottenraden) öppnar en
sidopanel med samma samtal på alla sidor (`src/components/assistant`, monterad i `app-frame.tsx`). Frågan går till
samma route som sidan Assistent och skickar med sidan (rutt, period, filter, Med VMB, detaljsida;
`src/server/assistant/page-context.ts`). Servern kör sidans verktyg i förväg (t.ex. `nyckeltal` på Lönsamhet,
`inkopspriser` på Inköpspriser, `butiksandel` på en butik) och ger modellen sammanfattningen; den räknas som
underlag i kontrollen av talen. Varje sida har 2–3 förslag (chips). Gnistan "Förklara …" under rubriken på Hem,
Lönsamhet, Automater, Butik, Inköpspriser och Ekonomi fyller i frågan; rådgivarens förslag visas som en tipsrad
på sidan de hör till (`page-tips.ts`, annars på Hem) och kan döljas. Assistenten kan föreslå knappar
(`foresla_knapp`): bara navigering till sidor rollen ser, aldrig skrivningar.

### Utvärdering

`src/server/assistant/eval/cases.ts` har 24 frågor om seedens data. `test/db/assistent-eval.test.ts` kör dem med
den lokala testmodellen (verktyg, parametrar, kontrollen av talen, knappar och några exakta tal). Mot Claude API:
`npx tsx scripts/assistant-eval.ts --live --antal 3` (högst 8 frågor, kostar pengar, loggas och räknas mot taket).

Kända gränser: en körning som misslyckas (tidsgräns, avbruten vid `maxDuration`) räknas som 0 kr fast den kan
debiteras, och månadssumman läses utanför låset per organisation. Överskridandet blir högst några kronor.

### Testa

```sh
npm test -- src/server/assistant/advisor     # underlag, kontroll, pris (utan API)
npm run test:db -- test/db/ai-radgivare.test.ts   # RLS, gräns, tak (mockad modell)

# LIVE (inte i CI): riktig nyckel mot lokal demodata, skriver svar och förslag.
set -a; . /path/till/nyckel.env; set +a
AI_LIVE=1 AI_LIVE_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/binderlab_dev \
  NODE_USE_ENV_PROXY=1 npx vitest run -c vitest.db.config.ts test/db/ai-live.test.ts
```
