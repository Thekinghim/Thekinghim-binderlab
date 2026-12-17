/**
 * Testmaskin på eller av för EN automat, vald med koden (machines.is_test). Används av
 * scripts/db/set-test-machine.ts och GitHub-flödet .github/workflows/testmaskin.yml.
 *
 * Regler:
 *   - koden måste träffa exakt en automat (0 eller fler än 1 träff: inget ändras),
 *   - en arkiverad automat ändras inte,
 *   - samma värde igen skriver ingenting (raden skrivs ut ändå).
 *
 * Inga hemligheter skrivs ut: bara automatens id, kod, namn och värdet.
 */

import type { Sql } from "postgres";

export type TestMachineSwitch = "on" | "off";

export interface TestMachineArgs {
  readonly code: string;
  readonly value: TestMachineSwitch;
}

export interface TestMachineRow {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly isTest: boolean;
}

export type TestMachineResult =
  | { readonly ok: true; readonly changed: boolean; readonly row: TestMachineRow }
  | { readonly ok: false; readonly error: string };

/** Koder som "BL-001": bokstäver, siffror, bindestreck och understreck, högst 40 tecken. */
const CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function valueAfter(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

/** `--code <kod> --value on|off`. Kastar med ett begripligt fel. */
export function parseTestMachineArgs(argv: readonly string[]): TestMachineArgs {
  const code = (valueAfter(argv, "--code") ?? "").trim();
  const value = (valueAfter(argv, "--value") ?? "").trim().toLowerCase();
  if (!code) throw new Error("Ange automatens kod med --code (t.ex. --code BL-001).");
  if (!CODE.test(code)) throw new Error("Koden får bara innehålla bokstäver, siffror, - och _.");
  if (value !== "on" && value !== "off") throw new Error("Ange --value on eller --value off.");
  return { code, value };
}

/** Sätter machines.is_test för automaten med koden, i en transaktion. */
export async function setTestMachineByCode(
  sql: Sql,
  args: TestMachineArgs,
): Promise<TestMachineResult> {
  const isTest = args.value === "on";
  return sql.begin(async (tx) => {
    const rows = await tx<
      { id: string; code: string; name: string; is_test: boolean; archived: boolean }[]
    >`select id::text as id, code, name, is_test, archived_at is not null as archived
      from public.machines
      where code = ${args.code}
      for update`;
    if (rows.length === 0) {
      return { ok: false as const, error: `Ingen automat har koden ${args.code}.` };
    }
    if (rows.length > 1) {
      return {
        ok: false as const,
        error: `${rows.length} automater har koden ${args.code}. Inget ändrades.`,
      };
    }
    const m = rows[0]!;
    if (m.archived) {
      return { ok: false as const, error: `${m.code} är arkiverad. Inget ändrades.` };
    }
    const changed = m.is_test !== isTest;
    if (changed) {
      const updated = await tx`update public.machines set is_test = ${isTest}
                               where id = ${m.id}::uuid`;
      if (updated.count !== 1) {
        throw new Error(`Uppdateringen träffade ${updated.count} rader. Inget ändrades.`);
      }
    }
    return {
      ok: true as const,
      changed,
      row: { id: m.id, code: m.code, name: m.name, isTest },
    };
  });
}
