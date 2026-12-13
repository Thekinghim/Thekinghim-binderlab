/**
 * En flyttad klocka för databastester som bygger på seedens fasta datum (13 okt.–1 nov.
 * 2026, src/seed/catalog.ts). Utan den beror testet på dagen det körs: "senaste 30
 * dagarna" och "förra månaden" glider bort från seedens försäljning.
 *
 * `Date` flyttas så att "nu" börjar på den valda tidpunkten och sedan går som vanligt
 * (till skillnad från vi.useFakeTimers står tiden inte still, så varaktigheter och
 * "för N minuter sedan" fungerar). Databasens egen now() flyttas inte: testet skriver
 * sina tidsstämplar med `dbNow()` i stället för now(), och det som databasen själv
 * stämplat (standardvärden som created_at) flyttas till testets tid med `rewindDbStamps`.
 */

import { sql, type SQL } from "drizzle-orm";

import { asPostgres, rows } from "./helpers";

const RealDate = Date;
/** Testets tid minus den riktiga, i ms (0 = klockan är inte flyttad). */
let offsetMs = 0;

/** Flyttar klockan så att nu = `iso`. Returnerar en funktion som ställer tillbaka den. */
export function shiftClockTo(iso: string): () => void {
  const offset = new RealDate(iso).getTime() - RealDate.now();
  offsetMs = offset;
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as ConstructorParameters<typeof RealDate>));
    }
    static override now(): number {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate as DateConstructor;
  return () => {
    globalThis.Date = RealDate;
    offsetMs = 0;
  };
}

/** Testets "nu" som SQL (timestamptz), i stället för databasens now(). */
export function dbNow(): SQL {
  return sql`${new Date().toISOString()}::timestamptz`;
}

let stampColumns: Promise<{ table_name: string; column_name: string }[]> | null = null;

/**
 * Flyttar organisationens tidsstämplar som databasen satt med sin egen klocka (now() i
 * standardvärden och triggrar) till testets tid, så att t.ex. created_at på en ny
 * påfyllning hamnar i samma tid som testets "nu". Bara stämplar på den riktiga klockans
 * sida flyttas, så det går att anropa flera gånger. Kräver att klockan är flyttad bakåt.
 */
export async function rewindDbStamps(orgId: string): Promise<void> {
  if (offsetMs >= 0) throw new Error("rewindDbStamps: klockan är inte flyttad bakåt.");
  stampColumns ??= asPostgres((tx) =>
    rows<{ table_name: string; column_name: string }>(
      tx,
      sql`select c.table_name, c.column_name
            from information_schema.columns c
            join information_schema.tables t
              on t.table_schema = c.table_schema and t.table_name = c.table_name
           where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
             and c.data_type = 'timestamp with time zone' and c.is_generated = 'NEVER'
             and exists (select 1 from information_schema.columns o
                          where o.table_schema = 'public' and o.table_name = c.table_name
                            and o.column_name = 'organization_id')
           order by c.table_name, c.column_name`,
    ),
  );
  const columns = await stampColumns;
  // Mitt emellan testets tid och den riktiga: allt senare är stämplat av databasen.
  const threshold = new RealDate(RealDate.now() + offsetMs / 2).toISOString();
  const back = `${-offsetMs} milliseconds`;
  await asPostgres(async (tx) => {
    // Utan triggrar: bara stämplarna flyttas, inga följdändringar (updated_at, spärrar).
    await tx.execute(sql`set local session_replication_role = replica`);
    // En sats per tabell: alla kolumner flyttas samtidigt (t.ex. finished_at >= started_at).
    const byTable = new Map<string, string[]>();
    for (const { table_name, column_name } of columns) {
      byTable.set(table_name, [...(byTable.get(table_name) ?? []), column_name]);
    }
    for (const [table, names] of byTable) {
      const late = (name: string) => sql`${sql.identifier(name)} > ${threshold}::timestamptz`;
      const sets = names.map(
        (name) =>
          sql`${sql.identifier(name)} = case when ${late(name)}
                then ${sql.identifier(name)} - ${back}::interval else ${sql.identifier(name)} end`,
      );
      await tx.execute(
        sql`update ${sql.identifier("public")}.${sql.identifier(table)}
               set ${sql.join(sets, sql`, `)}
             where organization_id = ${orgId}::uuid
               and (${sql.join(names.map(late), sql` or `)})`,
      );
    }
  });
}
