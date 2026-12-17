/**
 * Låtsas-automat (Binderlab Automat, "Egen app") mot en LOKAL server, för manuell kontroll:
 *
 *   npm run dev                                                    # i ett annat fönster
 *   npx tsx scripts/dev/fake-automat.ts --kod ABCD-EFGH            # koden från Datakällor
 *   npx tsx scripts/dev/fake-automat.ts --kod ABCD-EFGH --url http://localhost:3000 --en-gang
 *
 * Gör som appen: kopplar sig med koden (ny P-256-nyckel), visar nyckelkoden som ska bekräftas
 * i Binderlab, skickar livstecken tills kopplingen är bekräftad, skickar sitt planogram
 * (boot) och en räkning, hämtar inställningarna och kvitterar dem. Sedan ett livstecken i
 * minuten (avbryt med Ctrl-C), eller slut direkt med --en-gang.
 *
 * Bara påhittade fack och varor. Vägrar andra adresser än localhost/127.0.0.1.
 */

import { createFakeDevice } from "../../src/server/kiosk/testing/fake-device";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Påhittat planogram: sex fack med testvaror. */
const PLANOGRAM = [
  {
    code: "A1",
    motorAddr: 1,
    motorSlot: 1,
    name: "Testpack Röd",
    priceOre: 6900,
    capacity: 8,
    category: "booster",
  },
  {
    code: "A2",
    motorAddr: 1,
    motorSlot: 2,
    name: "Testpack Blå",
    priceOre: 6900,
    capacity: 8,
    category: "booster",
  },
  {
    code: "A3",
    motorAddr: 1,
    motorSlot: 3,
    name: "Testpack Grön",
    priceOre: 7900,
    capacity: 8,
    category: "booster",
  },
  {
    code: "B1",
    motorAddr: 2,
    motorSlot: 1,
    name: "Testlåda",
    priceOre: 49900,
    capacity: 4,
    category: "box",
  },
  {
    code: "B2",
    motorAddr: 2,
    motorSlot: 2,
    name: "Testkort graderat",
    priceOre: 99900,
    capacity: 2,
    category: "graded",
  },
  {
    code: "B3",
    motorAddr: 2,
    motorSlot: 3,
    name: "Tomt fack",
    priceOre: 0,
    capacity: 4,
    category: "booster",
  },
] as const;

async function main(): Promise<void> {
  const url = arg("--url") ?? "http://localhost:3000";
  const code = arg("--kod");
  const once = process.argv.includes("--en-gang");
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1"].includes(host)) {
    throw new Error("Låtsas-automaten körs bara mot en lokal server (localhost eller 127.0.0.1).");
  }
  if (!code) throw new Error("Ange koden från Datakällor → Egen app: --kod ABCD-EFGH");

  const device = createFakeDevice({ baseUrl: url, mode: "SIMULATOR", appVersion: "0.0.0-dev" });
  const paired = await device.pair(code, { label: "Låtsas-automat" });
  if (paired.status !== 201) {
    throw new Error(`Kopplingen misslyckades (${paired.status}): ${String(paired.body.error)}`);
  }
  console.log(`Kopplad: enhet ${device.deviceId} på ${JSON.stringify(paired.body.machine)}.`);
  console.log(`Automaten visar nyckelkoden ${device.keyCode}. Bekräfta den i Binderlab.`);

  for (;;) {
    const hb = await device.heartbeat();
    if (hb.status !== 200) throw new Error(`Livstecknet misslyckades (${hb.status}).`);
    if (hb.body.confirmed === true) break;
    process.stdout.write(".");
    await sleep(3000);
  }
  console.log("\nBekräftad.");

  const boot = device.event("boot", { planogram: PLANOGRAM, appVersion: "0.0.0-dev" });
  const count = device.event("count", { slot: "A1", quantity: 6 });
  const sent = await device.send([boot, count]);
  console.log(`Händelser skickade (${sent.status}), ackedSeq ${String(sent.body.ackedSeq)}.`);

  let applied = 0;
  const sync = async () => {
    const cfg = await device.pullConfig(applied);
    if (cfg.status !== 200 || cfg.body.unchanged === true) return;
    const revision = Number(cfg.body.revision);
    if (revision < 1) return;
    const r = await device.ack(revision, String(cfg.body.fingerprint));
    console.log(`Inställningar version ${revision} kvitterade (${r.status}).`);
    applied = revision;
  };
  await sync();
  if (once) return;
  for (;;) {
    await sleep(60_000);
    const hb = await device.heartbeat({ appliedRevision: applied });
    console.log(`Livstecken ${hb.status}, version ${String(hb.body.configRevision)}.`);
    if (Number(hb.body.configRevision) > applied) await sync();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
