/**
 * Kör migreringarna i supabase/migrations som inte redan körts.
 *
 *   npm run db:migrate                  # mot DATABASE_URL (.env.local)
 *   npm run db:migrate -- --url <url>   # mot en annan databas
 *
 * En transaktion per fil. Bokförs i supabase_migrations.schema_migrations
 * (samma tabell som Supabase CLI använder).
 */

import { config } from "dotenv";

import { applyMigrations } from "../../src/db/migrator";

config({ path: [".env.local", ".env"], quiet: true });

function parseUrl(argv: string[]): string {
  const i = argv.indexOf("--url");
  if (i !== -1) {
    const value = argv[i + 1];
    if (!value) {
      throw new Error("--url saknar värde.");
    }
    return value;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL saknas (sätt den i .env.local eller använd --url).");
  }
  return cleanUrl(url);
}

/**
 * Tvättar ett inklistrat värde: mellanslag, radbrytningar, citattecken och
 * ett "DATABASE_URL=" framför är vanliga misstag när värdet kopieras in.
 * Nyckeln skrivs aldrig ut, bara vad som var fel med den.
 */
export function cleanUrl(raw: string): string {
  let url = raw.trim();
  if (/^DATABASE_URL\s*=/i.test(url)) {
    url = url.replace(/^DATABASE_URL\s*=\s*/i, "");
  }
  url = url.replace(/^["'`]+|["'`]+$/g, "").trim();
  return url;
}

function describe(url: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1] ?? "ingen";
  const notes = [
    `längd ${url.length}`,
    scheme === "ingen" ? "saknar postgresql:// i början" : `början "${scheme}://"`,
    /\s/.test(url) ? "innehåller mellanslag/radbrytning" : null,
    url.includes("•") || url.includes("*")
      ? "ser maskerat ut (kopierad med punkter/stjärnor?)"
      : null,
    (url.match(/@/g) ?? []).length > 1
      ? "flera @ (lösenordet har specialtecken som måste kodas)"
      : null,
  ].filter(Boolean);
  return notes.join(", ");
}

async function main(): Promise<void> {
  const url = parseUrl(process.argv.slice(2));
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    throw new Error(
      `DATABASE_URL är inte en giltig adress (${describe(url)}). Den ska börja med postgresql:// eller postgres://.`,
    );
  }
  const applied = await applyMigrations(url, { log: (m) => console.log(m) });
  console.log(
    applied.length === 0
      ? `Inga nya migreringar (${host}).`
      : `${applied.length} migrering(ar) körda mot ${host}.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
