/**
 * Kodspärren för assistentens läs-SQL (verktyget sql_fraga, lager 1 av 5; se
 * docs/assistent-v2-plan.md avsnitt 2.3). Ren modul utan databas.
 *
 * Godtar en enda SELECT (eller WITH … SELECT) mot vyerna i schemat assistant och CTE:er.
 * Nekar allt som skriver eller styr databasen, funktioner utanför en vitlista, systemkataloger
 * och andra scheman. Felet skrivs så att modellen kan rätta sin fråga.
 *
 * Spärren är inte det enda skyddet: frågan körs dessutom som den inloggade under RLS, i en
 * READ ONLY-transaktion med tidsgräns och search_path = assistant, med radtak, och vyerna
 * filtrerar själva på ägare och admin. Spärren ska ändå neka allt den inte känner igen.
 */

/** Vyerna i schemat assistant (20270102000000_assistent_vyer.sql). */
export const ASSISTANT_VIEWS = [
  "orders",
  "dag_forsaljning",
  "saljpris_dag",
  "automater",
  "automat_innehall",
  "lager_nu",
  "lagerhandelser",
  "awish_pushar",
  "priser",
  "butiksavtal",
  "partneravtal",
  "pristester",
  "titlar",
  "medlemmar",
  "dagar",
] as const;

export const SQL_MAX_LENGTH = 4000;

/** Funktioner som får anropas (aggregat, datum, text, fönster, matematik). */
const ALLOWED_FUNCTIONS = new Set([
  // Aggregat
  "count",
  "sum",
  "avg",
  "min",
  "max",
  "string_agg",
  "array_agg",
  "json_agg",
  "jsonb_agg",
  "bool_and",
  "bool_or",
  "every",
  "percentile_cont",
  "percentile_disc",
  "mode",
  "stddev",
  "stddev_pop",
  "stddev_samp",
  "variance",
  "var_pop",
  "var_samp",
  "corr",
  "covar_pop",
  "covar_samp",
  "regr_slope",
  "regr_intercept",
  "grouping",
  // Fönster
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
  "cume_dist",
  "ntile",
  "lag",
  "lead",
  "first_value",
  "last_value",
  "nth_value",
  // Villkor
  "coalesce",
  "nullif",
  "greatest",
  "least",
  // Matematik
  "round",
  "trunc",
  "floor",
  "ceil",
  "ceiling",
  "abs",
  "sign",
  "power",
  "sqrt",
  "mod",
  "div",
  "exp",
  "ln",
  "log",
  // Datum och tid
  "date_trunc",
  "date_part",
  "extract",
  "to_char",
  "to_date",
  "make_date",
  "make_time",
  "make_interval",
  "age",
  "now",
  "isfinite",
  "date_bin",
  // Text
  "lower",
  "upper",
  "initcap",
  "length",
  "char_length",
  "substring",
  "substr",
  "left",
  "right",
  "trim",
  "btrim",
  "ltrim",
  "rtrim",
  "lpad",
  "rpad",
  "concat",
  "concat_ws",
  "replace",
  "split_part",
  "position",
  "strpos",
  "starts_with",
  // Listor och tabellfunktioner
  "unnest",
  "generate_series",
  "array_length",
  "cardinality",
  "array_position",
  "json_build_object",
  "jsonb_build_object",
  // Typbyte
  "cast",
  "date",
  "timezone",
]);

/** Nyckelord som får följas av en parentes (inga funktioner). */
const PAREN_KEYWORDS = new Set([
  "select",
  "from",
  "join",
  "on",
  "using",
  "in",
  "exists",
  "any",
  "all",
  "some",
  "as",
  "and",
  "or",
  "not",
  "where",
  "having",
  "when",
  "then",
  "else",
  "case",
  "over",
  "filter",
  "within",
  "values",
  "array",
  "row",
  "by",
  "lateral",
  "union",
  "intersect",
  "except",
  "distinct",
  "limit",
  "offset",
  "between",
  "like",
  "ilike",
  "is",
  "materialized",
  "rollup",
  "cube",
  "sets",
  "with",
  "recursive",
  "interval",
  "window",
  "partition",
  "group",
  "end",
]);

/** Ord som aldrig får finnas (skriver, styr, låser eller läser utanför vyerna). */
const DENIED_WORDS = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "upsert",
  "into",
  "create",
  "alter",
  "drop",
  "truncate",
  "grant",
  "revoke",
  "copy",
  "call",
  "do",
  "execute",
  "exec",
  "prepare",
  "deallocate",
  "declare",
  "fetch",
  "move",
  "close",
  "discard",
  "set",
  "reset",
  "show",
  "lock",
  "share",
  "nowait",
  "listen",
  "unlisten",
  "notify",
  "vacuum",
  "analyze",
  "analyse",
  "explain",
  "refresh",
  "reindex",
  "cluster",
  "checkpoint",
  "load",
  "security",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "returning",
  "table",
  "import",
  "comment",
  "reassign",
  "owned",
  "user",
  "session_user",
  "current_user",
  "current_role",
  "tablesample",
]);

/** Scheman som aldrig får nämnas (allt utom assistant). */
const DENIED_SCHEMAS = new Set([
  "public",
  "private",
  "auth",
  "storage",
  "vault",
  "extensions",
  "cron",
  "net",
  "realtime",
  "supabase_functions",
  "supabase_migrations",
  "graphql",
  "graphql_public",
  "information_schema",
  "pgsodium",
  "pgbouncer",
]);

/** Ord som avslutar en FROM-lista. */
const FROM_END = new Set([
  "where",
  "group",
  "having",
  "order",
  "limit",
  "offset",
  "window",
  "union",
  "intersect",
  "except",
  "fetch",
  "for",
]);

/** Funktioner där FROM är en del av anropet (extract(hour from tid)), inte en tabell. */
const FROM_IN_CALL = new Set([
  "extract",
  "substring",
  "trim",
  "btrim",
  "ltrim",
  "rtrim",
  "position",
  "overlay",
]);

type Token =
  | { readonly kind: "word"; readonly value: string; readonly quoted: boolean }
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "punct"; readonly value: string };

export type SqlGuardResult =
  { readonly ok: true; readonly sql: string } | { readonly ok: false; readonly error: string };

export class SqlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlGuardError";
  }
}

const ALLOWED_TEXT =
  "Tillåtet: en enda SELECT eller WITH … SELECT mot vyerna i assistant (" +
  ASSISTANT_VIEWS.join(", ") +
  ") och egna CTE:er, med vanliga aggregat-, fönster-, datum- och textfunktioner.";

function fail(message: string): never {
  throw new SqlGuardError(`${message} ${ALLOWED_TEXT}`);
}

/**
 * Delar upp SQL i ord, strängar, tal och tecken. `clean` är satsen med varje kommentar ersatt
 * av ett mellanslag: det är den som körs, så att databasen tolkar exakt det som kontrollerats.
 */
export function tokenize(input: string): { tokens: Token[]; clean: string } {
  const out: Token[] = [];
  let clean = "";
  let i = 0;
  let from = 0;
  const n = input.length;
  const cut = (end: number) => {
    clean += input.slice(from, i) + " ";
    from = end;
  };
  while (i < n) {
    const c = input[i]!;
    const next = input[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && next === "-") {
      const start = i;
      while (i < n && input[i] !== "\n") i++;
      const end = i;
      i = start;
      cut(end);
      i = end;
      continue;
    }
    if (c === "/" && next === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (input[i] === "/" && input[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (input[i] === "*" && input[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth > 0) fail("Kommentaren är inte avslutad.");
      const end = i;
      i = start;
      cut(end);
      i = end;
      continue;
    }
    if (c === "$") fail("Dollar-citat och parametrar ($) är inte tillåtna.");
    if (c === "\\") fail("Snedstreck (\\) är inte tillåtet.");
    if (c === "'") {
      i++;
      for (;;) {
        if (i >= n) fail("Strängen är inte avslutad.");
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push({ kind: "string" });
      continue;
    }
    if (c === '"') {
      let value = "";
      i++;
      for (;;) {
        if (i >= n) fail("Citerat namn är inte avslutat.");
        if (input[i] === '"') {
          if (input[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += input[i];
        i++;
      }
      out.push({ kind: "word", value: value.toLowerCase(), quoted: true });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && next !== undefined && /[0-9]/.test(next))) {
      while (i < n && /[0-9.eE]/.test(input[i]!)) i++;
      out.push({ kind: "number" });
      continue;
    }
    if (/[A-Za-z_À-ɏ]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_À-ɏ]/.test(input[j]!)) j++;
      const value = input.slice(i, j).toLowerCase();
      // Strängar med prefix: E'…' (escape), U&'…'/U&"…", B'…', X'…', N'…'.
      if (input[j] === "'" || (input[j] === "&" && /['"]/.test(input[j + 1] ?? ""))) {
        fail(`Strängar med prefix (${input.slice(i, j)}'…') är inte tillåtna.`);
      }
      out.push({ kind: "word", value, quoted: false });
      i = j;
      continue;
    }
    if (c === ":" && next === ":") {
      out.push({ kind: "punct", value: "::" });
      i += 2;
      continue;
    }
    if (c === ";") {
      out.push({ kind: "punct", value: ";" });
      i++;
      continue;
    }
    if ("(),.*+-/%<>=!|^~&[]".includes(c)) {
      out.push({ kind: "punct", value: c });
      i++;
      continue;
    }
    fail(`Tecknet "${c}" är inte tillåtet.`);
  }
  clean += input.slice(from);
  return { tokens: out, clean };
}

function isWord(t: Token | undefined, value?: string): t is Token & { kind: "word" } {
  return t?.kind === "word" && (value === undefined || t.value === value);
}

function isPunct(t: Token | undefined, value: string): boolean {
  return t?.kind === "punct" && t.value === value;
}

/**
 * CTE-namnen: ord som följs av [ (kolumner) ] as [ not ] [ materialized ] ( efter with/,.
 * `defs` är tokenindex för själva definitionerna: bara där får namnet följas av en parentes
 * (kolumnlistan). Ett CTE-namn gör aldrig ett funktionsanrop tillåtet: annars öppnar
 * "with set_config as (select 1) select set_config(…)" valfri funktion i pg_catalog.
 */
function cteNames(tokens: readonly Token[]): Set<string> & { defs?: Set<number> } {
  const names: Set<string> & { defs?: Set<number> } = new Set<string>();
  const defs = new Set<number>();
  names.defs = defs;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== "word") continue;
    const prev = tokens[i - 1];
    if (!(isWord(prev, "with") || isWord(prev, "recursive") || isPunct(prev, ","))) continue;
    let j = i + 1;
    if (isPunct(tokens[j], "(")) {
      let depth = 0;
      for (; j < tokens.length; j++) {
        if (isPunct(tokens[j], "(")) depth++;
        else if (isPunct(tokens[j], ")")) {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
      }
    }
    if (!isWord(tokens[j], "as")) continue;
    j++;
    if (isWord(tokens[j], "not")) j++;
    if (isWord(tokens[j], "materialized")) j++;
    if (isPunct(tokens[j], "(")) {
      names.add(t.value);
      defs.add(i);
    }
  }
  return names;
}

/**
 * Kontrollerar SQL:en. Returnerar den rensade satsen (utan avslutande semikolon) eller kastar
 * SqlGuardError med vad som är fel och vad som är tillåtet.
 */
export function guardSql(raw: string): string {
  if (typeof raw !== "string" || raw.trim() === "") fail("Frågan är tom.");
  if (raw.length > SQL_MAX_LENGTH) fail(`Frågan är för lång (högst ${SQL_MAX_LENGTH} tecken).`);
  if (raw.includes("\u0000")) fail("Ogiltigt tecken i frågan.");
  const { tokens, clean } = tokenize(raw);
  // Avslutande semikolon tas bort; fler satser nekas.
  while (tokens.length > 0 && isPunct(tokens[tokens.length - 1], ";")) tokens.pop();
  if (tokens.some((t) => isPunct(t, ";"))) fail("Bara en sats i taget.");
  if (tokens.length === 0) fail("Frågan är tom.");
  const first = tokens[0]!;
  if (!isWord(first, "select") && !isWord(first, "with")) {
    fail("Frågan måste börja med SELECT eller WITH.");
  }

  const ctes = cteNames(tokens);
  const views = new Set<string>(ASSISTANT_VIEWS);

  // FROM-listor per parentesdjup: true när nästa ord är en relation.
  let depth = 0;
  /** Vad varje öppen parentes hör till (funktionens namn, eller ""). */
  const parens: string[] = [];
  const fromDepths: number[] = [];
  let expectRelation = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (t.kind === "punct") {
      if (t.value === "(") {
        depth++;
        parens.push(isWord(prev) ? prev.value : "");
        // En parentes där en relation väntas (FROM (a cross join b), JOIN ((…))): första
        // ordet i den är också en relation, om det inte är en underfråga.
        const relationParen = expectRelation;
        expectRelation = false;
        if (relationParen) {
          if (isPunct(next, "(")) expectRelation = true;
          else if (
            next?.kind === "word" &&
            !(
              !next.quoted &&
              (next.value === "select" || next.value === "with" || next.value === "values")
            )
          ) {
            expectRelation = true;
          }
        }
      } else if (t.value === ")") {
        parens.pop();
        while (fromDepths.length > 0 && fromDepths[fromDepths.length - 1]! >= depth) {
          fromDepths.pop();
        }
        depth--;
        if (depth < 0) fail("Parenteserna stämmer inte.");
      } else if (t.value === "," && fromDepths[fromDepths.length - 1] === depth) {
        expectRelation = true;
      }
      continue;
    }
    if (t.kind !== "word") {
      expectRelation = false;
      continue;
    }

    const w = t.value;
    if (!t.quoted && DENIED_WORDS.has(w)) fail(`Ordet ${w.toUpperCase()} är inte tillåtet.`);
    if (w.startsWith("pg_")) fail(`Systemkatalogen ${w} är inte tillåten.`);
    if (DENIED_SCHEMAS.has(w) && isPunct(next, ".")) fail(`Schemat ${w} är inte tillåtet.`);
    if (w === "for" && !t.quoted) fail("FOR (låsning) är inte tillåtet.");

    // Kvalificerade namn: bara assistant.<vy> och alias.kolumn.
    if (isPunct(next, ".") && tokens[i + 2]?.kind === "word" && w !== "assistant") {
      // alias.kolumn: tillåtet, men aldrig ett funktionsanrop schema.funktion(.
      if (isPunct(tokens[i + 3], "(")) fail(`Funktionen ${w}.… är inte tillåten.`);
    }

    // Kvalificerat funktionsanrop (assistant.f(, "x".f(): aldrig tillåtet.
    if (isPunct(next, "(") && isPunct(prev, ".")) fail(`Funktionen ….${w}() är inte tillåten.`);

    // Funktionsanrop: ord följt av (.
    if (isPunct(next, "(") && !isPunct(prev, ".")) {
      const castType = isPunct(prev, "::");
      const cteDefinition = ctes.defs?.has(i) === true;
      if (
        !castType &&
        !ALLOWED_FUNCTIONS.has(w) &&
        !(!t.quoted && PAREN_KEYWORDS.has(w)) &&
        !cteDefinition &&
        !expectRelation
      ) {
        fail(`Funktionen ${w}() är inte tillåten.`);
      }
    }
    if (isPunct(prev, "::") && /^reg/.test(w)) fail(`Typen ${w} är inte tillåten.`);
    // Systemtyper för objekt-id (regclass, regproc …), även i cast(x as regclass).
    if (
      /^reg(class|proc|procedure|oper|operator|type|role|namespace|config|dictionary|collation)$/.test(
        w,
      )
    ) {
      fail(`Typen ${w} är inte tillåten.`);
    }

    if (expectRelation) {
      expectRelation = false;
      if (w === "lateral" || w === "only") {
        if (w === "only") fail("ONLY är inte tillåtet.");
        expectRelation = !isPunct(next, "(");
        continue;
      }
      let name = w;
      if (w === "assistant" && isPunct(next, ".") && tokens[i + 2]?.kind === "word") {
        name = (tokens[i + 2] as Token & { kind: "word" }).value;
        i += 2;
      } else if (isPunct(next, ".")) {
        fail(`Relationen ${w}.… är inte tillåten: använd vyerna i assistant.`);
      }
      const isFunction = isPunct(tokens[i + 1], "(");
      if (isFunction) {
        if (name !== "generate_series" && name !== "unnest") {
          fail(`Funktionen ${name}() går inte att använda som tabell.`);
        }
      } else if (!views.has(name) && !ctes.has(name)) {
        fail(`Relationen ${name} finns inte bland vyerna.`);
      }
      continue;
    }

    if (!t.quoted && w === "from" && FROM_IN_CALL.has(parens[parens.length - 1] ?? "")) {
      continue;
    }
    if (!t.quoted && (w === "from" || w === "join")) {
      expectRelation = true;
      if (w === "from" && fromDepths[fromDepths.length - 1] !== depth) fromDepths.push(depth);
      if (w === "from" && isWord(prev, "distinct")) expectRelation = false;
      continue;
    }
    if (!t.quoted && FROM_END.has(w) && fromDepths[fromDepths.length - 1] === depth) {
      fromDepths.pop();
    }
  }
  if (depth !== 0) fail("Parenteserna stämmer inte.");

  // Satsen utan kommentarer och utan avslutande semikolon.
  return clean
    .trim()
    .replace(/;+\s*$/, "")
    .trim();
}

/** Som guardSql men returnerar ett resultat i stället för att kasta. */
export function checkSql(raw: string): SqlGuardResult {
  try {
    return { ok: true, sql: guardSql(raw) };
  } catch (error) {
    if (error instanceof SqlGuardError) return { ok: false, error: error.message };
    throw error;
  }
}
