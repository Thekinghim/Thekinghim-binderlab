/**
 * Pris mot kund (purchase_prices.customer_price_ore) visas på Inköpspriser och läses av EN
 * beräkning: butikens andel vid vinstdelning från CUSTOMER_PRICE_SHARE_FROM
 * (src/domain/profit-split.ts `shareCostOre`, ägarens beslut). Allt annat (vår vinst,
 * marginal, bokföring, lagervärde, och allt butiken ser utom andelens underlag) räknas på
 * unit_cost_ore, som förut.
 *
 * Här hålls det på plats i koden: kolumnen får bara nämnas i filerna nedan. Den som vill
 * räkna på priset måste lägga till sin fil här, och då syns beslutet i granskningen.
 * Mot databasen: test/db/kundpris-orord.test.ts (före datumet och utan vinstdelning ger
 * laddarna, rapporterna, bokföringen och lagervärdet identiska svar med och utan pris mot
 * kund) och test/db/kundpris-andel.test.ts (andelen från datumet, och att butiken aldrig
 * ser vårt inköpspris).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../../../..");

/** Kolumnen i SQL och i TypeScript (Drizzle, typer, formulär). */
const MENTION = /customer_price_ore|customerPriceOre|customerPrice\b|CustomerPrice/;

/** Filerna som får nämna pris mot kund, och varför. */
const ALLOWED = new Set([
  // Schemat och katalogerna (ingen logik).
  "src/db/schema.ts",
  "src/app/datamodell/schema.ts",
  // Sidan Inköpspriser: läser, visar och sparar.
  "src/app/(app)/inkopspriser/actions.ts",
  "src/app/(app)/inkopspriser/page.tsx",
  "src/app/(app)/inkopspriser/_lib/data.ts",
  "src/app/(app)/inkopspriser/_lib/model.ts",
  "src/app/(app)/inkopspriser/_components/price-form.tsx",
  "src/app/(app)/inkopspriser/_components/price-history.tsx",
  "src/app/(app)/inkopspriser/_components/title-table.tsx",
  // Hyllvyn på samma sida (visuellt): visar samma pris mot kund som tabellen.
  "src/app/(app)/inkopspriser/_components/price-shelf.tsx",
  // Utvecklingsseeden (ett exempel att titta på).
  "src/seed/catalog.ts",
  "src/seed/run-seed.ts",
  // Butikens andel vid vinstdelning (den enda beräkningen): typen, kontrollen av priset,
  // regeln (shareCostOre) och laddaren som läser kolumnen.
  ...LAYER_ALLOWED_SOURCES(),
]);

/**
 * Filerna i beräkningslagren som får nämna priset: andelens regel och laddaren. Inga
 * rapporter, ingen portal, inga avräkningar, ingen bokföring (de får andelens underlag
 * färdigräknat ur liggaren).
 */
function LAYER_ALLOWED_SOURCES(): string[] {
  return [
    "src/domain/types.ts",
    "src/domain/prices.ts",
    "src/domain/profit-split.ts",
    "src/server/data/core/queries.ts",
    // Prissimuleringen (flyttad från inkopspriser/_lib/price-economics.ts): samma räkning som
    // sidans förhandsvisning, med periodens pris mot kund för butikens andel.
    "src/domain/price-simulation.ts",
    // Assistenten v2 (ägaren och admin): prissimuleringen behåller pris mot kund när ett
    // tänkt inköpspris prövas, och åtgärden "pris mot kund" sparar det via Inköpspriser
    // (setCustomerPriceFor). Ingen av dem räknar något eget med priset.
    "src/server/assistant/tools/helpers.ts",
    "src/server/assistant/actions-service.ts",
    // Målandelen (ägarens beslut): räknar pris mot kund ur priset i automaten, vårt
    // inköpspris, kortavgiften och avtalets andel, och skriver det på inköpspriset. Läser och
    // skriver bara kolumnen; ingen annan beräkning läser den härifrån.
    "src/domain/customer-price-target.ts",
    "src/server/purchasing/customer-target.ts",
    "src/server/purchasing/customer-target-plan.ts",
  ];
}

/** Testerna i beräkningslagren som får nämna priset (regelns egna tester). */
const LAYER_ALLOWED_TESTS = [
  "src/domain/customer-price-share.test.ts",
  "src/domain/customer-price-target.test.ts",
  "src/server/purchasing/customer-target-plan.test.ts",
  // Varningen om reservregeln (titlar sålda utan pris mot kund): testerna lägger in priser
  // med och utan pris mot kund. Själva läsningen sker i profit-split.ts (shareCostFallsBack).
  "src/domain/share-fallback.test.ts",
  "src/analytics/todos/share-fallback.test.ts",
];

/** Migreringen som lägger till kolumnen. */
const MIGRATION = "supabase/migrations/20261216000000_kundpris.sql";
/** Migreringen där spärren för stängda månader bevakar priset (jämför bara värdena). */
const GUARD_MIGRATION = "supabase/migrations/20261226000000_kundpris_andel.sql";
/**
 * Assistentens läsvyer (bara ägare och admin): priset visas som kronor i vyerna orders och
 * priser, utan någon beräkning, funktion eller policy.
 */
const VIEWS_MIGRATION = "supabase/migrations/20270102000000_assistent_vyer.sql";
/**
 * Saknade köp: vyn assistant.orders skapas om (två nya kolumner) med samma rad för priset.
 * Kolumnen får bara stå i den vyn, inte i migreringens funktioner.
 */
const VIEWS_REPLACED_MIGRATION = "supabase/migrations/20270104000100_saknade_kop.sql";
/** Nayax: vyn assistant.orders skapas om igen (kolumnen fran_nayax sist) med samma rad för priset. */
const VIEWS_NAYAX_MIGRATION = "supabase/migrations/20270105000100_nayax.sql";

function files(dir: string, keep: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name.startsWith(".git")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full, keep));
    else if (keep(full)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

describe("pris mot kund läses bara av Inköpspriser", () => {
  it("ingen annan källfil nämner kolumnen (beräkningar, rapporter, bokföring, lager, portal)", () => {
    const hits = files(path.join(ROOT, "src"), (f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter((f) => MENTION.test(readFileSync(f, "utf8")))
      .map(rel)
      .filter((f) => !ALLOWED.has(f));
    expect(hits).toEqual([]);
  });

  it("beräkningslagren nämner den bara i andelens regel och laddaren (och regelns tester)", () => {
    const layers = ["src/domain", "src/analytics", "src/reports", "src/server"];
    const allowed = new Set([...LAYER_ALLOWED_SOURCES(), ...LAYER_ALLOWED_TESTS]);
    const hits = layers
      .flatMap((d) => files(path.join(ROOT, d), (f) => /\.(ts|tsx)$/.test(f)))
      .filter((f) => MENTION.test(readFileSync(f, "utf8")))
      .map(rel)
      .filter((f) => !allowed.has(f));
    expect(hits).toEqual([]);
  });

  it("allt butiken ser (rapporter, portal, avräkningar, e-post) nämner den inte alls", () => {
    const storeFacing = [
      "src/reports",
      "src/server/portal",
      "src/server/settlements",
      "src/server/reports",
      "src/emails",
      "src/app/portal",
      "src/app/rapport",
    ];
    const hits = storeFacing
      .map((d) => path.join(ROOT, d))
      .flatMap((d) => files(d, (f) => /\.(ts|tsx)$/.test(f)))
      .filter((f) => MENTION.test(readFileSync(f, "utf8")))
      .map(rel);
    expect(hits).toEqual([]);
  });

  it("ingen databasfunktion, vy eller policy räknar med kolumnen: bara migreringarna ovan", () => {
    const hits = files(path.join(ROOT, "supabase"), (f) => f.endsWith(".sql"))
      .filter((f) => MENTION.test(readFileSync(f, "utf8")))
      .map(rel)
      .sort();
    expect(hits).toEqual(
      [
        MIGRATION,
        GUARD_MIGRATION,
        VIEWS_MIGRATION,
        VIEWS_REPLACED_MIGRATION,
        VIEWS_NAYAX_MIGRATION,
      ].sort(),
    );
    // De omskapade vyerna: priset bara som kronor, och bara i create view assistant.orders.
    for (const migration of [VIEWS_REPLACED_MIGRATION, VIEWS_NAYAX_MIGRATION]) {
      const replaced = readFileSync(path.join(ROOT, migration), "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");
      const statements = replaced.split(/;\s*\n/).filter((st) => /customer_price_ore/.test(st));
      expect(statements).toHaveLength(1);
      expect(statements[0]).toMatch(/^\s*create or replace view assistant\.orders\b/i);
      for (const use of statements[0]!.match(/[^\n]*customer_price_ore[^\n]*/g) ?? []) {
        expect(use).toMatch(
          /(round\(\w+\.customer_price_ore \/ 100\.0, 2\) as kundpris_kr|select x\.unit_cost_ore, x\.customer_price_ore)/,
        );
      }
    }
    // Vyerna visar bara kolumnen i kronor (ingen beräkning med den) och har inga funktioner
    // eller policyer.
    const views = readFileSync(path.join(ROOT, VIEWS_MIGRATION), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    for (const use of views.match(/[^\n]*customer_price_ore[^\n]*/g) ?? []) {
      expect(use).toMatch(
        /(round\(\w+\.customer_price_ore \/ 100\.0, 2\) as kundpris_kr|select x\.unit_cost_ore, x\.customer_price_ore)/,
      );
    }
    expect(views).not.toMatch(/create\s+(or\s+replace\s+)?(function|policy|trigger)/i);
    // Spärren jämför bara gammalt och nytt värde: ingen beräkning, inget val av kolumnen.
    const guard = readFileSync(path.join(ROOT, GUARD_MIGRATION), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(guard.match(/customer_price_ore/g)?.length).toBe(3);
    expect(guard).toMatch(/new\.customer_price_ore is not distinct from old\.customer_price_ore/);
    expect(guard).not.toMatch(/create\s+(or\s+replace\s+)?(view|policy)/i);
    // Migreringen lägger bara till kolumnen och rätten att uppdatera den.
    const sql = readFileSync(path.join(ROOT, MIGRATION), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/create\s+(or\s+replace\s+)?(function|view|policy|trigger)/i);
  });

  it("listan är aktuell: varje tillåten fil finns och nämner priset", () => {
    for (const file of ALLOWED) {
      expect(MENTION.test(readFileSync(path.join(ROOT, file), "utf8")), file).toBe(true);
    }
  });
});
