/**
 * Hem: Före andel / Efter andel följer ägaren mellan enheter. Ägaren såg 27,9 % marginal på
 * datorn och 41,8 % på telefonen när valet bara sparades i en kaka per webbläsare. Nu sparas
 * det på personen: ett val på "datorn" (ett eget webbläsarsammanhang, 1280 px) syns på
 * "telefonen" (ett annat sammanhang, 390 px) och tvärtom, med samma marginal och period.
 * Ägaren ser också butikernas andel i kronor; påfyllaren ser ingen knapp och inga kronor.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  expectNoPageErrors,
  launchBrowser,
  openPage,
  screenshot,
  type Browser,
  type Page,
} from "./support/browser";
import { e2e, login } from "./support/session";

/** Seedens period (har order och butiker med avtal, alltså en andel att visa). */
const SEED_PERIOD = "from=2026-10-13&to=2026-11-01";

let browser: Browser;
const errors: Error[][] = [];

beforeAll(async () => {
  browser = await launchBrowser();
});

afterEach(() => {
  for (const list of errors) expectNoPageErrors(list);
  errors.length = 0;
});

afterAll(async () => {
  await browser?.close();
});

/** Datorn: 1280 px. Telefonen: 390 px (iPhone 14). Var sitt sammanhang, egna kakor. */
async function deviceFor(email: string, kind: "dator" | "telefon"): Promise<Page> {
  const opened = await openPage(
    browser,
    e2e().baseUrl,
    kind === "dator" ? { viewport: "desktop" } : { device: "iPhone 14" },
  );
  errors.push(opened.errors);
  await login(opened.page, email);
  return opened.page;
}

/** Marginalen i hjältekortets nyckeltal, perioden under den och knappens läge. */
async function readHem(page: Page): Promise<{ margin: string; period: string; after: boolean }> {
  // Den synliga: medan sidan strömmas in finns kortet en kort stund två gånger (ett dolt).
  const tile = page.locator('.hh-kpis a[data-kpi="margin"] >> visible=true');
  await tile.first().waitFor();
  await expect
    .poll(() => page.locator('.hh-kpis a[data-kpi="margin"]').count(), { timeout: 15_000 })
    .toBe(1);
  const segment = page.locator('.hh-kpis [data-testid="store-share-segment"]');
  await segment.waitFor();
  const after =
    (await segment.getByRole("button", { name: "Efter andel" }).getAttribute("aria-pressed")) ===
    "true";
  return {
    margin: (await tile.locator(".v").innerText()).trim(),
    period: (await tile.locator(".p").innerText()).trim(),
    after,
  };
}

async function choose(page: Page, label: "Före andel" | "Efter andel"): Promise<void> {
  const button = page
    .locator('.hh-kpis [data-testid="store-share-segment"]')
    .getByRole("button", { name: label });
  const value = page.locator('.hh-kpis a[data-kpi="margin"] .v');
  const before = (await value.innerText()).trim();
  await button.click();
  // Sparat och omräknat (router.refresh efter att valet sparats): marginalen har bytt tal
  // och knappen står i det valda läget.
  await value.filter({ hasNotText: before }).waitFor();
  await page
    .locator('.hh-kpis [data-testid="store-share-segment"] button[aria-pressed="true"]')
    .filter({ hasText: label })
    .waitFor();
}

describe("Hem: Före andel / Efter andel följer ägaren mellan datorn och telefonen", () => {
  it("valet på en enhet ger samma marginal och period på den andra", async () => {
    const owner = e2e().users.owner;
    const computer = await deviceFor(owner, "dator");
    const phone = await deviceFor(owner, "telefon");
    const url = `/?${SEED_PERIOD}`;
    try {
      // Datorn väljer "Efter andel".
      await computer.goto(url);
      await choose(computer, "Efter andel");
      const onComputer = await readHem(computer);
      expect(onComputer.after).toBe(true);
      await expect(
        computer.locator('[data-testid="hem-store-share"]').innerText(),
      ).resolves.toMatch(/^Butikernas andel [\d\s  ]+kr · /);
      await screenshot(computer, "hem-andel-dator-efter");

      // Telefonen (eget sammanhang, ingen kaka): samma läge, marginal och period.
      await phone.goto(url);
      const onPhone = await readHem(phone);
      expect(onPhone).toEqual(onComputer);
      // Telefonen har knappen också direkt under vinsten (datorn bara vid nyckeltalen).
      expect(
        await phone.locator('.hh-andel-top [data-testid="store-share-segment"]').isVisible(),
      ).toBe(true);
      expect(
        await computer.locator('.hh-andel-top [data-testid="store-share-segment"]').isVisible(),
      ).toBe(false);
      await screenshot(phone, "hem-andel-telefon-efter");

      // Telefonen väljer "Före andel": datorn visar samma efter omladdning.
      await choose(phone, "Före andel");
      const phoneBefore = await readHem(phone);
      expect(phoneBefore.after).toBe(false);
      expect(phoneBefore.margin).not.toBe(onPhone.margin);
      await computer.goto(url);
      expect(await readHem(computer)).toEqual(phoneBefore);
    } finally {
      // Tillbaka till standardläget (före andelen) för andra tester.
      await phone.goto(url);
      if ((await readHem(phone)).after) await choose(phone, "Före andel");
    }
  });

  it("påfyllaren ser ingen knapp och inga kronor för andelen", async () => {
    const page = await deviceFor(e2e().users.refiller, "telefon");
    await page.goto(`/?${SEED_PERIOD}`);
    await page.getByRole("heading", { level: 1, name: /Hem/ }).waitFor();
    await page.waitForLoadState("networkidle");
    expect(await page.locator('[data-testid="store-share-segment"]').count()).toBe(0);
    expect(await page.locator('[data-testid="hem-store-share"]').count()).toBe(0);
    expect(await page.locator("[data-v2-page]").innerText()).not.toMatch(/Butikernas andel/);
  });
});
