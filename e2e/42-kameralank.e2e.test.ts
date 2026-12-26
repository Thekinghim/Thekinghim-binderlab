/**
 * Kameralänken på automatens sida: ägaren klistrar in adressen under Redigera och får knappen
 * "Se kameran", som öppnar kamerans egen sida i en ny flik.
 */

import { readFileSync } from "node:fs";

import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  expectNoPageErrors,
  launchBrowser,
  openPage,
  screenshot,
  until,
  type Browser,
} from "./support/browser";
import {
  codecString,
  DELTA_FRAME,
  encodeMessage,
  encodePart,
  KEY_FRAME,
} from "../src/server/kamera/protocol";
import { e2e, login } from "./support/session";

let browser: Browser;
const sql = postgres(process.env.E2E_DATABASE_URL!, { max: 1 });

/** Testvideon delad i bilder (varje bild börjar med SPS eller en bild-NAL). */
function videoParts(): Uint8Array[] {
  const video = readFileSync("test/fixtures/kamera.h264");
  const frames: { key: boolean; data: Uint8Array }[] = [];
  let start = 0;
  let seenPicture = false;
  let key = false;
  const nals: number[] = [];
  for (let i = 0; i + 3 < video.length; i++) {
    if (video[i] === 0 && video[i + 1] === 0 && video[i + 2] === 1) nals.push(i);
  }
  for (const at of nals) {
    const type = video[at + 3]! & 0x1f;
    // En ny bild: något nytt efter en färdig bild (första skivan har first_mb = 0, höga biten satt).
    const firstSlice = (type === 1 || type === 5) && (video[at + 4]! & 0x80) !== 0;
    if (seenPicture && (type > 5 || firstSlice)) {
      frames.push({ key, data: video.subarray(start, at) });
      start = at;
      seenPicture = false;
      key = false;
    }
    if (type === 1 || type === 5) seenPicture = true;
    if (type === 5) key = true;
  }
  frames.push({ key, data: video.subarray(start) });
  const codec = codecString("h264", frames[0]!.data)!;
  return [
    encodeMessage({ t: "video", codec }),
    ...frames.map((f) => encodePart(f.key ? KEY_FRAME : DELTA_FRAME, f.data)),
  ];
}

beforeAll(async () => {
  browser = await launchBrowser();
});
afterAll(async () => {
  await browser?.close();
  await sql.end();
});

describe("Kameralänk", () => {
  it("Redigera → Kameralänk → Se kameran (telefon)", async () => {
    const { page, context, errors } = await openPage(browser, e2e().baseUrl, {
      viewport: "mobile",
      theme: "light",
    });
    await login(page, e2e().users.owner);
    await page.goto("/automater/bl-001");
    const link = page.locator('[data-testid="camera-link"]');
    const edit = async (url: string) => {
      await page.getByRole("button", { name: "Ändra automaten" }).first().click();
      await page.getByRole("button", { name: "Redigera", exact: true }).first().click();
      const field = page.locator('input[name="cameraUrl"]');
      await field.fill(url);
      await screenshot(page, "kameralank-redigera");
      await page.getByRole("button", { name: "Spara", exact: true }).first().click();
      await field.waitFor({ state: "detached" });
    };
    await edit("https://kamera.example.com/#/login");
    await link.waitFor();
    expect(await link.getAttribute("href")).toBe("https://kamera.example.com/#/login");
    expect(await link.getAttribute("target")).toBe("_blank");
    await screenshot(page, "kameralank-knapp");
    // Kortet Kamera: logga in på kamerakontot (svaren från servern är låtsas här).
    const card = page.locator(".v2-card", { hasText: "Eufy-kontot" });
    await card.waitFor();
    const machineId = (await sql`select id from public.machines where code = 'BL-001' limit 1`)[0]!
      .id as string;
    expect(
      await page.evaluate((id) => fetch(`/api/kamera/${id}/live`).then((r) => r.status), machineId),
    ).toBe(404);
    await screenshot(page, "kamera-logga-in");
    const lines = (...events: object[]) => events.map((e) => `${JSON.stringify(e)}\n`).join("");
    const org = (
      await sql`select organization_id as id from public.machines where id = ${machineId}`
    )[0]!.id as string;
    await context.route("**/api/kamera/*/koppla", async (route) => {
      await sql`update public.machines set camera_serial = 'T8W11E2E01' where id = ${machineId}`;
      const login = { email: "k@example.com", password: "x", country: "SE", deviceId: "e2e" };
      await sql`select private.kamera_secret_save(${org}, 'login', ${sql.json(login)})`;
      await route.fulfill({ contentType: "application/x-ndjson", body: lines({ t: "klar" }) });
    });
    await page.getByLabel("E-post till Eufy-kontot").fill("k@example.com");
    await page.getByLabel("Lösenord till Eufy-kontot").fill("hemligt");
    await page.getByRole("button", { name: "Koppla kameran" }).click();

    // Livebilden: riktig H.264-video genom samma format som servern skickar.
    let calls = 0;
    await context.route("**/api/kamera/*/live", async (route) => {
      calls++;
      const parts =
        calls === 1
          ? videoParts()
          : [encodeMessage({ t: "slut", error: "Kameran slutade skicka.", retry: false })];
      await route.fulfill({
        contentType: "application/octet-stream",
        body: Buffer.concat(parts),
      });
    });
    await page.getByRole("button", { name: "Visa live" }).click();
    const view = page.locator('[data-testid="camera-live"]');
    await until(
      async () =>
        page.evaluate(
          () => document.querySelector<HTMLCanvasElement>(".cam canvas")?.width === 640,
        ),
      "livebilden ritas",
    );
    await screenshot(page, "kamera-live");
    // Bilden är färgglad (testbilden), inte svart.
    expect(
      await page.evaluate(() => {
        const c = document.querySelector<HTMLCanvasElement>(".cam canvas")!;
        const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
        const seen = new Set<number>();
        for (let i = 0; i < d.length; i += 400) {
          seen.add((d[i]! >> 5) * 64 + (d[i + 1]! >> 5) * 8 + (d[i + 2]! >> 5));
        }
        return seen.size > 20;
      }),
    ).toBe(true);
    // När servern säger att det är slut står orsaken i rutan, och det går att börja om.
    await view.getByText("Kameran slutade skicka.").waitFor();
    await page.getByRole("button", { name: "Visa live" }).waitFor();
    await sql`update public.machines set camera_serial = null where id = ${machineId}`;
    // Tom länk tar bort knappen igen.
    await edit("");
    await link.waitFor({ state: "detached" });
    await context.close();
    expectNoPageErrors(errors);
  });
});
