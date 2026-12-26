/**
 * Kameralänken på automatens sida: ägaren klistrar in adressen under Redigera och får knappen
 * "Se kameran", som öppnar kamerans egen sida i en ny flik.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  expectNoPageErrors,
  launchBrowser,
  openPage,
  screenshot,
  type Browser,
} from "./support/browser";
import { e2e, login } from "./support/session";

let browser: Browser;

beforeAll(async () => {
  browser = await launchBrowser();
});
afterAll(async () => {
  await browser?.close();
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
    // Tom länk tar bort knappen igen.
    await edit("");
    await link.waitFor({ state: "detached" });
    await context.close();
    expectNoPageErrors(errors);
  });
});
