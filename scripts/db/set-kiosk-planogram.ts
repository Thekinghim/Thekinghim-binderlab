/**
 * Lägger in varor och priser i facken på en automat med Egen app och skickar en ny version
 * till automaten. Samma sak som Styrning → Fack → "Skicka till automaten", för när ägaren ber
 * om det och ingen är inloggad.
 *
 *   npx tsx scripts/db/set-kiosk-planogram.ts --org <uuid> --code BL-001 --slots '<json>' [--apply]
 *   json: [{"slot":"A1","title":"Surging Sparks","priceOre":12500,"capacity":14}, …]
 *
 * Utan --apply rullas allt tillbaka efter utskriften (torrkörning). Allt görs i en transaktion:
 * saknas ett fack eller en titel ändras ingenting. Med "count" skickas ett räknat antal som ett
 * kommando (lagret ändras när automaten bekräftat, inget dras ur vårt lager); annars rörs antalet
 * aldrig. Priset stämplas som ändrat i webben nu, annars vinner automatens pris.
 */

import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";

import { sql } from "drizzle-orm";
import { z } from "zod";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return nextResolve(specifier, {
        ...context,
        conditions: [...context.conditions, "react-server"],
      });
    }
    return nextResolve(specifier, context);
  },
});

const slotsSchema = z
  .array(
    z.object({
      slot: z.string().regex(/^[A-Z][0-9]{1,2}$/),
      title: z.string().min(1),
      priceOre: z.number().int().min(100).max(9_999_900),
      capacity: z.number().int().min(1).max(999),
      /** Räknat antal (inventering). Utelämnat = antalet rörs inte. */
      count: z.number().int().min(0).max(999).optional(),
    }),
  )
  .min(1)
  .refine(
    (rows) => new Set(rows.map((r) => r.slot)).size === rows.length,
    "Samma fack två gånger.",
  );

class DryRun extends Error {}

function valueAfter(flag: string): string {
  const i = process.argv.indexOf(flag);
  const value = i === -1 ? undefined : process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} saknar värde.`);
  return value;
}

async function main(): Promise<void> {
  const org = z.string().uuid().parse(valueAfter("--org"));
  const code = valueAfter("--code");
  const rows = slotsSchema.parse(JSON.parse(valueAfter("--slots")));
  const apply = process.argv.includes("--apply");

  const { getServiceDb, closeServiceDb } = await import("../../src/db/client");
  const { COMMAND_TTL_MS } = await import("../../src/server/kiosk/commands-model");
  const { publishKioskConfig } = await import("../../src/server/kiosk/publish");
  const db = getServiceDb();
  try {
    await db.transaction(async (tx) => {
      const machines = Array.from(
        await tx.execute(sql`select m.id::text as id from public.machines m
          join public.kiosk_devices d on d.organization_id = m.organization_id and d.machine_id = m.id
           and d.revoked_at is null and d.confirmed_at is not null
          where m.organization_id = ${org}::uuid and m.code = ${code}`),
      ) as { id: string }[];
      const machine = machines[0];
      if (machines.length !== 1 || !machine) {
        throw new Error(`${code} har ingen bekräftad Egen app. Inget ändrat.`);
      }
      for (const r of rows) {
        const titles = Array.from(
          await tx.execute(sql`select id::text as id from public.titles
            where organization_id = ${org}::uuid and name = ${r.title}
              and archived_at is null and merged_into_id is null`),
        ) as { id: string }[];
        const title = titles[0];
        if (titles.length !== 1 || !title) {
          throw new Error(`Hittade ${titles.length} titlar "${r.title}". Inget ändrat.`);
        }
        const slots = Array.from(
          await tx.execute(sql`update public.kiosk_slots
            set title_id = ${title.id}::uuid, display_name = null, capacity = ${r.capacity}::int,
                hidden = false, product_changed_at = now(), product_source = 'panel'
            where organization_id = ${org}::uuid and machine_id = ${machine.id}::uuid
              and slot_code = ${r.slot} and archived_at is null
            returning id::text as id`),
        ) as { id: string }[];
        const slot = slots[0];
        if (slots.length !== 1 || !slot)
          throw new Error(`Fack ${r.slot} finns inte. Inget ändrat.`);
        await tx.execute(sql`insert into public.kiosk_slot_prices
            (organization_id, machine_id, slot_id, price_ore, price_changed_at, price_source)
          values (${org}::uuid, ${machine.id}::uuid, ${slot.id}::uuid, ${r.priceOre}::bigint, now(), 'panel')
          on conflict (organization_id, slot_id) do update
            set price_ore = excluded.price_ore, price_changed_at = now(), price_source = 'panel'`);
        if (r.count !== undefined) {
          await tx.execute(sql`insert into public.kiosk_stock_commands
              (organization_id, machine_id, slot_id, kind, quantity, origin, expires_at, note, idempotency_key)
            values (${org}::uuid, ${machine.id}::uuid, ${slot.id}::uuid, 'count', ${r.count}, 'panel',
              ${new Date(Date.now() + COMMAND_TTL_MS).toISOString()}::timestamptz,
              'Inventering på ägarens begäran', ${randomUUID()})`);
        }
      }
      const { revision } = await publishKioskConfig(tx, {
        orgId: org,
        machineId: machine.id,
        reason: "planogram",
        actorId: null,
      });
      const [saved] = Array.from(
        await tx.execute(sql`select body from public.kiosk_configs
          where organization_id = ${org}::uuid and machine_id = ${machine.id}::uuid
            and revision = ${revision}`),
      ) as { body: { slots: Record<string, unknown>[]; commands?: unknown[] } }[];
      console.log(`Version ${revision}:`);
      console.log(`Kommandon: ${JSON.stringify(saved?.body.commands ?? [])}`);
      for (const s of saved?.body.slots ?? []) {
        console.log(`  ${JSON.stringify(s)}`);
      }
      // Bildadressen byggs ur miljön: en adress som automaten inte når får aldrig skickas.
      for (const s of saved?.body.slots ?? []) {
        const url = (s as { imageUrl?: string | null }).imageUrl;
        if (url && !url.startsWith("https://")) {
          throw new Error(
            `Fel bildadress i ${String((s as { code?: unknown }).code)}. Inget ändrat.`,
          );
        }
      }
      const quantities = Array.from(
        await tx.execute(sql`select slot_code, quantity from public.kiosk_slots
          where organization_id = ${org}::uuid and machine_id = ${machine.id}::uuid
            and archived_at is null order by slot_code`),
      );
      console.log("Antal i facken före automatens svar:", JSON.stringify(quantities));
      if (!apply) throw new DryRun();
    });
    console.log("SPARAT och skickat till automaten.");
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
    console.log("TORRKÖRNING: allt rullades tillbaka, inget ändrat.");
  } finally {
    await closeServiceDb();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
