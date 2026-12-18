/**
 * Styrning för en automat med Egen app (steg 2) i webbläsaren. Enheten läggs in direkt i
 * databasen (en nyskapad P-256-nyckel, bekräftad, inga riktiga automater), med två fack.
 *
 * 1. Ägaren (1440 px) öppnar Styrning: statuskortet, fackstabellen och "Skicka till
 *    automaten". Skickar version 1, ändrar priset i A1, sparar utkastet, förhandsvisningen
 *    visar prisraden och "Skicka version 2" skapar versionen; statusen säger "väntar på
 *    automaten". Laddar sedan upp en bild (en liten testbild) direkt i facket A1: den lilla
 *    bilden syns, förhandsvisningen säger "A1: ny bild." och version 3 har bildens adress.
 * 2. Ändra antal i A1 (inventering 6): kommandot hamnar i "Antal till automaten" och i
 *    databasen, och lagret ändras inte förrän automaten kvitterat.
 * 3. Påfyllaren öppnar Fyll på → Fack för automaten: antalen syns, inga kronor.
 * 4. Telefon (390 px): ingen sidledes scroll på Styrning.
 * Skärmbilder till E2E_SCREENSHOT_DIR (styrning-*.png).
 */

import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  expectNoPageErrors,
  launchBrowser,
  openPage,
  until,
  type Browser,
  type BrowserContext,
  type Page,
} from "./support/browser";
import { e2e, login } from "./support/session";

const enabled = Boolean(process.env.E2E_DATABASE_URL);

let browser: Browser;
let sql: postgres.Sql;
const contexts: BrowserContext[] = [];
const errors: Error[][] = [];
let machine: { id: string; code: string };
let slotA1: string;

async function page(viewport: { width: number; height: number }, mobile = false): Promise<Page> {
  const opened = await openPage(browser, e2e().baseUrl, {
    theme: "light",
    viewport: mobile ? "mobile" : "desktop",
  });
  await (
    opened.page as unknown as {
      setViewportSize(v: { width: number; height: number }): Promise<void>;
    }
  ).setViewportSize(viewport);
  contexts.push(opened.context);
  errors.push(opened.errors);
  return opened.page;
}

/** En liten PNG (2 × 2, en färg): testbild, ingen riktig produktbild. */
function testPng(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bitdjup
  ihdr[9] = 2; // RGB
  const row = Buffer.from([0, 40, 120, 200, 40, 120, 200]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat([row, row]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function shot(p: Page, name: string): Promise<void> {
  const dir = process.env.E2E_SCREENSHOT_DIR ?? ".data/e2e";
  await (
    p as unknown as {
      screenshot(o: { path: string; fullPage: boolean; caret: string }): Promise<unknown>;
    }
  ).screenshot({ path: `${dir}/${name}.png`, fullPage: true, caret: "initial" });
}

beforeAll(async () => {
  if (!enabled) return;
  browser = await launchBrowser();
  sql = postgres(process.env.E2E_DATABASE_URL!, { max: 1, onnotice: () => {} });
  const org = e2e().organizationId;
  const suffix = String(Date.now()).slice(-5);
  const [m] = await sql<{ id: string; code: string }[]>`
    insert into public.machines (organization_id, code, name, active_from)
    values (${org}::uuid, ${`EA-${suffix}`}, 'Egen app e2e', '2026-10-01')
    returning id, code`;
  machine = m!;
  const [title] = await sql<{ id: string }[]>`
    insert into public.titles (organization_id, name)
    values (${org}::uuid, ${`Testpack e2e ${suffix}`}) returning id`;
  const [source] = await sql<{ id: string }[]>`
    select private.kiosk_ensure_source(${org}::uuid)::text as id`;
  const [sm] = await sql<{ id: string }[]>`
    insert into public.source_machines (organization_id, data_source_id, external_id, external_name, machine_id)
    values (${org}::uuid, ${source!.id}::uuid, ${machine.id}, 'Egen app e2e', ${machine.id}::uuid)
    returning id`;
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  await sql`
    insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id, machine_id,
      public_key, key_fingerprint, label, confirmed_at, app_version, mode, last_seen_at)
    values (${org}::uuid, ${source!.id}::uuid, ${sm!.id}::uuid, ${machine.id}::uuid, ${spki},
      ${createHash("sha256").update(spki).digest("hex")}, 'E2E-enhet', now(), '1.0.0', 'SIMULATOR', now())`;
  const slots = await sql<{ id: string; slot_code: string }[]>`
    insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr, motor_slot,
      title_id, capacity, quantity, quantity_at, count_status, count_reason)
    values (${org}::uuid, ${machine.id}::uuid, 'A1', 1, 1, ${title!.id}::uuid, 10, 4, now(), 'raknat', 'manuell'),
           (${org}::uuid, ${machine.id}::uuid, 'A2', 1, 2, null, 10, null, null, null, null)
    returning id, slot_code`;
  slotA1 = slots.find((s) => s.slot_code === "A1")!.id;
  await sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore)
    values (${org}::uuid, ${machine.id}::uuid, ${slotA1}::uuid, 6900)`;
});

afterAll(async () => {
  if (!enabled) return;
  for (const c of contexts) await c.close();
  await browser?.close();
  await sql`update public.kiosk_devices set revoked_at = now() where machine_id = ${machine.id}::uuid and revoked_at is null`;
  await sql`update public.machines set archived_at = now() where id = ${machine.id}::uuid`;
  await sql?.end();
});

describe.skipIf(!enabled)("Styrning för Egen app", () => {
  it("ägaren ändrar priset och skickar en version till automaten", async () => {
    const p = await page({ width: 1440, height: 900 });
    await login(p, e2e().users.owner);
    await p.goto(`/automater/${machine.code.toLowerCase()}/styrning`);
    await p.getByRole("button", { name: "Skicka till automaten" }).waitFor();
    await shot(p, "styrning-1-sidan-1440");

    // Första versionen (69 kr) först: förhandsvisningen jämför mot den senast skickade, och
    // utan någon version visar den bara "Facken skickas till automaten (2 st)."
    await p.getByRole("button", { name: "Skicka till automaten" }).click();
    await p.getByText("Facken skickas till automaten (2 st).").waitFor();
    await p.getByRole("button", { name: "Skicka version 1" }).click();
    await p.getByText(/Version 1 skickad .* väntar på automaten/).waitFor();

    await p.getByLabel("Pris i A1 (kr)").fill("79");
    await p.getByRole("button", { name: "Spara utkast" }).click();
    await until(async () => {
      // price_ore är bigint, som postgres.js svarar som text: läses som int.
      const [row] = await sql<{ price_ore: number }[]>`
        select price_ore::int as price_ore from public.kiosk_slot_prices where slot_id = ${slotA1}::uuid`;
      return row?.price_ore === 7900;
    }, "Priset sparades inte");
    await p.getByRole("button", { name: "Skicka till automaten" }).click();
    await p.getByText(/A1: pris 69\s?kr → 79\s?kr/).waitFor();
    await shot(p, "styrning-2-forhandsvisning-1440");
    await p.getByRole("button", { name: "Skicka version 2" }).click();
    await p.getByText(/Version 2 skickad .* väntar på automaten/).waitFor();
    const [cfg] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.kiosk_configs where machine_id = ${machine.id}::uuid`;
    expect(cfg!.n).toBe(2);

    // Bilden direkt i facket: den hör till titeln och automaten får den med nästa version.
    const cell = p.locator('[data-testid="bild-A1"]');
    await cell.getByText("Ingen bild").waitFor();
    const file = path.join(mkdtempSync(path.join(tmpdir(), "fack-bild-")), "testbild.png");
    writeFileSync(file, testPng());
    await cell.locator('input[type="file"]').setInputFiles(file);
    await cell.getByRole("img", { name: "Bild i A1" }).waitFor();
    // Bilden visas via webbens egen bildväg (inte bara en tom ruta).
    await until(
      () => cell.locator("img").evaluate((el) => (el as HTMLImageElement).naturalWidth > 0),
      "Bilden visades inte",
    );
    await p.getByText(/Bilden är uppladdad/).waitFor();
    await cell.getByRole("button", { name: "Byt bild i A1" }).waitFor();
    await shot(p, "styrning-2b-bild-1440");
    await p.getByRole("button", { name: "Skicka till automaten" }).click();
    await p.getByText("A1: ny bild.").waitFor();
    await p.getByRole("button", { name: "Skicka version 3" }).click();
    await p.getByText(/Version 3 skickad .* väntar på automaten/).waitFor();
    const [v3] = await sql<{ url: string | null }[]>`
      select body->'slots'->0->>'imageUrl' as url from public.kiosk_configs
      where machine_id = ${machine.id}::uuid order by revision desc limit 1`;
    expect(v3!.url).toMatch(/\/automater\/tema\/bild\/[0-9a-f-]{36}$/);
    expectNoPageErrors(errors.at(-1)!);
  });

  it("Ändra antal skickar ett typat kommando; lagret väntar på automaten", async () => {
    const p = await page({ width: 1440, height: 900 });
    await login(p, e2e().users.owner);
    await p.goto(`/automater/${machine.code.toLowerCase()}/styrning`);
    await p.getByRole("button", { name: "Ändra antal…" }).first().click();
    await p.getByRole("button", { name: "Inventering" }).click();
    await p.getByLabel("Antal i A1", { exact: true }).fill("6");
    await p.getByRole("button", { name: "Skicka till automaten" }).last().click();
    // Arket visar "Inventering 6 i A1." redan före sändningen: vänta på svaret (kvittot).
    await p.getByText("Inventering 6 i A1 skickat").first().waitFor();
    const [cmd] = await sql<{ kind: string; quantity: number; status: string }[]>`
      select kind, quantity, status from public.kiosk_stock_commands
      where machine_id = ${machine.id}::uuid order by created_at desc limit 1`;
    expect(cmd).toEqual({ kind: "count", quantity: 6, status: "pending" });
    const [ev] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.stock_events e
      join public.stock_locations l on l.id = e.location_id
      where l.machine_id = ${machine.id}::uuid`;
    expect(ev!.n).toBe(0);
    expectNoPageErrors(errors.at(-1)!);
  });

  it("påfyllaren ser antalen i Fyll på → Fack men inga kronor", async () => {
    const p = await page({ width: 390, height: 844 }, true);
    await login(p, e2e().users.refiller);
    await p.goto(`/fyll-pa/${machine.id}/fack`);
    await p.getByText("A1").first().waitFor();
    const text = await p.evaluate(() => document.body.innerText);
    expect(text).not.toMatch(/\d\s?kr\b/);
    await shot(p, "styrning-3-fyll-pa-fack-390");
    expectNoPageErrors(errors.at(-1)!);
  });

  it("telefon: ingen sidledes scroll på Styrning", async () => {
    const p = await page({ width: 390, height: 844 }, true);
    await login(p, e2e().users.owner);
    await p.goto(`/automater/${machine.code.toLowerCase()}/styrning`);
    await p.getByRole("button", { name: "Skicka till automaten" }).waitFor();
    const over = await p.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(over).toBeLessThanOrEqual(1);
    await shot(p, "styrning-4-sidan-390");
    expectNoPageErrors(errors.at(-1)!);
  });
});
