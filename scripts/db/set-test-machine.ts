/**
 * Testmaskin på eller av för en automat (machines.is_test), vald med organisationen och koden.
 *
 *   npx tsx scripts/db/set-test-machine.ts --org <id eller slug> --code <kod> --value on
 *   npx tsx scripts/db/set-test-machine.ts --org <id eller slug> --code <kod> --value off
 *
 * Använder DATABASE_URL. En testmaskin larmar inte och räknas inte i drift eller påfyllning;
 * köpen på den blir testköp (räknas inte i försäljningen). Organisationen och koden måste
 * träffa exakt en automat. Körs från GitHub
 * med .github/workflows/testmaskin.yml. Skriver aldrig ut adressen eller lösenordet.
 */

import { config } from "dotenv";
import postgres from "postgres";

import { parseTestMachineArgs, setTestMachineByCode } from "./set-test-machine-lib";

config({ path: [".env.local", ".env"], quiet: true });

async function main(): Promise<void> {
  const args = parseTestMachineArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL saknas.");
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const r = await setTestMachineByCode(sql, args);
    if (!r.ok) {
      console.error(r.error);
      process.exitCode = 1;
      return;
    }
    const state = r.row.isTest ? "Testmaskin: på" : "Testmaskin: av";
    console.log(
      `${r.changed ? "Ändrad" : "Oförändrad"}: ${r.row.code} (${r.row.name}) i ${r.row.organizationName} · ${state}`,
    );
    console.log(`id ${r.row.id}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Okänt fel.");
  process.exit(1);
});
