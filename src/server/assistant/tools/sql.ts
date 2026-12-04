/**
 * sql_fraga: assistentens läs-SQL mot de kurerade vyerna i schemat assistant
 * (20270102000000_assistent_vyer.sql). Fem lager (docs/assistent-v2-plan.md, avsnitt 2.3):
 *
 *   1. kodspärren (sql-guard.ts): en SELECT mot vyerna, vitlistade funktioner;
 *   2. som den inloggade under RLS (withUserDbFor);
 *   3. READ ONLY-transaktion, statement_timeout 5 s, lock_timeout 1 s, search_path = assistant,
 *      organisationens tidszon;
 *   4. radtak: högst 200 rader och 40 000 tecken JSON till modellen;
 *   5. vyerna filtrerar själva på ägare och admin.
 *
 * Bara ägare och admin, aldrig i en demo, och av med ASSISTANT_SQL=off.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { withUserDbFor, type SessionUser } from "@/server/access";

import { defineTool, ToolInputError, type ToolContext } from "./common";
import { ASSISTANT_VIEWS, guardSql, SQL_MAX_LENGTH, SqlGuardError } from "./sql-guard";

export const SQL_MAX_ROWS = 200;
export const SQL_MAX_JSON_CHARS = 40_000;
export const SQL_TIMEOUT_MS = 5_000;
/** Största svaret (JSON-tecken) som lämnar databasen. Större svar stoppas där. */
export const SQL_MAX_RESPONSE_CHARS = 1_000_000;

/** Fel som kastas när svaret är för stort (modellen kan rätta frågan). */
const TOO_LARGE = "Svaret är för stort. Välj färre kolumner, korta texterna eller summera i SQL.";

/** Är SQL-verktyget påslaget (ASSISTANT_SQL=off stänger av det)? */
export function sqlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (env.ASSISTANT_SQL ?? "").trim().toLowerCase() !== "off";
}

export interface SqlResult {
  readonly kolumner: string[];
  readonly rader: Record<string, unknown>[];
  readonly antal: number;
  readonly kortat: boolean;
  readonly ms: number;
}

/** Postgres-felet som en mening till modellen (utan detaljer om servern). */
function pgMessage(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (
      typeof current === "object" &&
      current !== null &&
      "code" in current &&
      "severity" in current
    ) {
      const e = current as { code: string; message?: string; hint?: string };
      if (e.code === "57014") return "Frågan tog för lång tid (mer än 5 sekunder). Förenkla den.";
      if (e.code === "25006") return "Frågan försökte skriva. Bara läsning är tillåten.";
      if (e.code === "42501") return "Behörighet saknas för det frågan läser.";
      return `Databasen: ${e.message ?? "fel"}${e.hint ? ` (${e.hint})` : ""}`.slice(0, 400);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Kör en redan kontrollerad SELECT som användaren, read only, med tidsgräns och radtak.
 * Exporteras för testerna (de anropar den direkt, förbi kodspärren, för att visa att READ
 * ONLY och tidsgränsen håller även då).
 */
export async function executeReadOnly(
  user: SessionUser,
  statement: string,
  options: { timeZone: string; timeoutMs?: number; maxRows?: number },
): Promise<SqlResult> {
  const started = Date.now();
  const maxRows = options.maxRows ?? SQL_MAX_ROWS;
  const timeout = Math.max(100, Math.min(options.timeoutMs ?? SQL_TIMEOUT_MS, 30_000));
  try {
    const rows = await withUserDbFor(user, async (tx) => {
      await tx.execute(sql`set local transaction_read_only = on`);
      await tx.execute(sql`select set_config('statement_timeout', ${`${timeout}ms`}, true),
                                  set_config('lock_timeout', '1s', true),
                                  set_config('search_path', 'assistant', true),
                                  set_config('timezone', ${options.timeZone}, true)`);
      // Svaret räknas som text i databasen: ett för stort svar (lpad, string_agg över
      // generate_series …) skickas aldrig till servern.
      const result = await tx.execute(
        sql.raw(
          `select case when length(s.j) <= ${SQL_MAX_RESPONSE_CHARS} then s.j end as rows, length(s.j) as chars from (select coalesce(json_agg(q), '[]'::json)::text as j from (select * from (${statement}\n) q limit ${maxRows + 1}) q) s`,
        ),
      );
      const first = Array.from(result)[0] as { rows?: unknown; chars?: unknown } | undefined;
      if (first?.rows === null || first?.rows === undefined) throw new ToolInputError(TOO_LARGE);
      // Ingen sats får byta roll, identitet eller läsläge (set_config förbi spärren): då
      // kastas svaret och transaktionen rullas tillbaka, även en set_config(…, false).
      const guard = await tx.execute(
        sql`select current_user::text as u,
                   current_setting('request.jwt.claims', true) as c,
                   current_setting('transaction_read_only') as ro,
                   current_setting('search_path') as sp`,
      );
      const g = Array.from(guard)[0] as { u?: unknown; c?: unknown; ro?: unknown; sp?: unknown };
      let sub: unknown = null;
      try {
        sub = (JSON.parse(String(g?.c ?? "null")) as { sub?: unknown } | null)?.sub;
      } catch {
        sub = null;
      }
      if (
        g?.u !== "authenticated" ||
        sub !== user.userId ||
        g?.ro !== "on" ||
        g?.sp !== "assistant"
      ) {
        throw new ToolInputError("Frågan försökte ändra inställningar. Bara läsning är tillåten.");
      }
      const value = typeof first.rows === "string" ? JSON.parse(first.rows) : first.rows;
      return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
    });
    let rader = rows.slice(0, maxRows);
    let kortat = rows.length > maxRows;
    while (rader.length > 0 && JSON.stringify(rader).length > SQL_MAX_JSON_CHARS) {
      rader = rader.slice(0, Math.floor(rader.length * 0.8));
      kortat = true;
    }
    return {
      kolumner: rows[0] ? Object.keys(rows[0]) : [],
      rader,
      antal: rader.length,
      kortat,
      ms: Date.now() - started,
    };
  } catch (error) {
    if (error instanceof ToolInputError) throw error;
    const message = pgMessage(error);
    if (message) throw new ToolInputError(message);
    throw error;
  }
}

const VIEW_DOC = `Vyer (schema assistant, en rad per …; belopp i kronor inkl. moms, datum är affärsdatum i organisationens tidszon):
- orders (order): order_id, datum, tid (lokal tidsstämpel), klockslag (time), timme, veckodag (1=mån … 7=sön), veckodag_namn, iso_vecka, automat_kod, automat, butik (placeringen den dagen), ort, titel, serie, eget_pack, awish_namn (namnet i Awish), belopp_kr, inkop_kr (inköpspriset som gällde orderdagen, null = saknas), kundpris_kr (pris mot kund som gällde då), ar_testkop (räknas inte: testköp, eller köp från saldot som Awish senare registrerade), ar_1kr (1 kr-rader), betalsatt, fran_saldot (köp som Awish saknar, räknat från saldot), ersatt_av_awish (köpet från saldot eller från Nayax ersatt av Awishs order), fran_nayax (köp som Awish saknade, inläst från Nayax kortläsare).
- dag_forsaljning (dag × automat × titel, utan testköp): datum, veckodag, automat_kod, automat, titel, antal, intakt_kr.
- saljpris_dag (dag × automat × titel, utan testköp och 1 kr): datum, automat_kod, titel, pris_kr (vanligaste), lagsta_kr, hogsta_kr, antal. För "vad hade det varit utan rabatten".
- automater: kod, namn, butik, ort, awish_enhetsnummer, awish_online, awish_status, senast_sedd, fylls_pa_fran (lagret), aktiv_fran, aktiv_till, arkiverad, ansvarig.
- automat_innehall (det som ligger i automaterna nu): automat_kod, automat, titel, fack, kapacitet, antal_nu, i_automaten_sedan, dagar_i_automaten, senast_pafylld.
- lager_nu: plats, typ (machine/warehouse), automat_kod, titel, antal, senast_raknad.
- lagerhandelser (allt utom försäljning): tid, datum, plats, automat_kod, titel, typ (refill, count, adjustment, transfer_in, transfer_out, receipt, waste), antal, vem (namn), vem_roll, kalla (app/awish), notering, awish_status (skickad, misslyckad, nytt_forsok, ingen; bara automater).
- awish_pushar: tid, automat_kod, typ, antal_pack.
- priser: titel, giltig_fran, giltig_till, inkop_kr, kundpris_kr, notering.
- butiksavtal: butik, giltig_fran, giltig_till, modell, butikens_andel_pct, hyra_kr_man, vid_forlust, vmb_fore_delning. partneravtal: partner, andel_pct, ersatter_inkop, giltig_fran, arkiverad.
- pristester: titel, riktning, fran_kr, till_kr, startade, dagar, stoppade, automater.
- titlar: titel, serie, eget_pack, alias, arkiverad, i_vart_lager, i_automater.
- medlemmar: namn, roll.
- dagar: datum, veckodag, iso_vecka (en rad per dag från första order till i dag, även dagar utan försäljning).`;

const sqlInput = z
  .object({
    sql: z
      .string()
      .min(1)
      .max(SQL_MAX_LENGTH)
      .describe("En SELECT (eller WITH … SELECT) mot vyerna. Högst 200 rader kommer tillbaka."),
    syfte: z
      .string()
      .min(2)
      .max(200)
      .describe("En kort mening om vad frågan tar fram (visas i underlaget)."),
  })
  .strict();

export const sqlTool = defineTool({
  name: "sql_fraga",
  title: "Fri analys (SQL)",
  label: (input) => input.syfte ?? "SQL-fråga",
  description: `Läs-SQL (PostgreSQL) mot kurerade vyer för allt som de fasta verktygen inte svarar på: jämförelser vid samma klockslag, egna grupperingar, vem som fyllde på, Awish-status, maskinnummer, vad som hade hänt utan rabatt, order att markera som testköp. Bara SELECT/WITH, bara vyerna nedan (och egna CTE:er), högst 200 rader, 5 sekunder.

Regler:
- Exkludera alltid testköp (where not ar_testkop) om frågan inte gäller testköp.
- datum är affärsdatum; "samma tid" jämförs på klockslag (t.ex. klockslag < '14:30').
- Vinst, butikens andel, marginal och prognos räknas INTE här: använd butik_resultat, prissimulering, takt_i_automat, dagslage eller lonsamhet. Vyerna har ingen vinstkolumn med flit.
- Räkna summor, skillnader och procent i SQL (då står talen i resultatet). Namnge kolumner tydligt, med _kr för kronor och _pct för procent.
- Ett fel kommer tillbaka som verktygsfel: läs det och rätta frågan.

${VIEW_DOC}`,
  roles: ["owner", "admin"],
  available: (ctx) => ctx.demo !== true && sqlEnabled(),
  input: sqlInput,
  async run(ctx: ToolContext, input) {
    let statement: string;
    try {
      statement = guardSql(input.sql);
    } catch (error) {
      if (error instanceof SqlGuardError) throw new ToolInputError(error.message);
      throw error;
    }
    const result = await executeReadOnly(ctx.viewer.user, statement, { timeZone: ctx.timeZone });
    return {
      summary: `${input.syfte}: ${result.antal} rader${result.kortat ? " (kortat)" : ""}.`,
      data: { ...result, sql: statement },
      figures: [{ label: "Rader", value: String(result.antal) }],
      links: [],
    };
  },
});

export { ASSISTANT_VIEWS };
