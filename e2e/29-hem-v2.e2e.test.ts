/**
 * Hem i V2 (G1) på datorn och på en iPhone 15: ägaren ser dagens rad, KPI-bandet, Kräver
 * åtgärd, Dagens rutt, Att göra och Analys utan sidledsrullning, och periodvalet byter
 * analysens period. Påfyllaren har Hem som startsida och ser inga kronor alls.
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

async function pageFor(email: string, options: Parameters<typeof openPage>[2]): Promise<Page> {
  const opened = await openPage(browser, e2e().baseUrl, options);
  errors.push(opened.errors);
  await login(opened.page, email);
  return opened.page;
}

async function noSideScroll(page: Page): Promise<void> {
  const [scroll, inner] = await page.evaluate((): [number, number] => [
    document.documentElement.scrollWidth,
    Math.min(window.innerWidth, window.screen.width),
  ]);
  expect(scroll).toBeLessThanOrEqual(inner);
}

describe.each([
  ["dator", { viewport: "desktop" as const }],
  ["iPhone 15", { device: "iPhone 15" }],
])("Hem V2 på %s", (name, options) => {
  it("ägaren: band, kort och analys", async () => {
    const page = await pageFor(e2e().users.owner, options);
    await page.goto("/");
    await page.getByRole("heading", { level: 1, name: /Hem/ }).waitFor();
    await page.locator('section[aria-labelledby="hem-analys"]').waitFor();
    await page.locator("#hem-ops").waitFor();
    await page.waitForLoadState("networkidle");
    // Kräver åtgärd, Dagens rutt och Att göra visas bara för påfyllaren (ägarens begäran, dec. 2026).
    expect(await page.locator(".hem2 .act, .hem2 .rutt, .hem2 .todo").count()).toBe(0);
    await noSideScroll(page);
    await screenshot(page, `hem-v2-agare-${name}`);
    await page.goto("/?period=7d");
    await page.locator("#hem-analys").getByText("7 dagar").first().waitFor();
  });

  it("påfyllaren: Hem utan belopp", async () => {
    const page = await pageFor(e2e().users.refiller, options);
    await page.goto("/");
    await page.getByRole("heading", { level: 1, name: /Hem/ }).waitFor();
    await page.locator("#hem-ops").waitFor();
    // Påfyllaren har Kräver åtgärd, Dagens rutt och Att göra på Hem.
    await page.locator(".act >> visible=true").first().waitFor();
    await page.locator(".rutt >> visible=true").first().waitFor();
    await page.locator(".todo >> visible=true").first().waitFor();
    await page.waitForLoadState("networkidle");
    const body = await page.locator("[data-v2-page]").innerText();
    expect(body).not.toMatch(/\d\s?kr\b/);
    expect(await page.locator(".v2-band").count()).toBe(0);
    await noSideScroll(page);
    await screenshot(page, `hem-v2-pafyllare-${name}`);
  });
});

describe("Hem V2 på iPhone 15, tillbaka till Hem", () => {
  // Hjälten får HeroIntros lugna klass när Hem visas igen i samma flik. Den hette förut
  // "calm", samma namn som Kräver åtgärds rad (.hem2 .calm, align-items: center): korten
  // krympte då till innehållets bredd mitt på skärmen efter ett periodbyte.
  it("hjältens kort fyller bredden efter ett besök på en annan sida", async () => {
    const page = await pageFor(e2e().users.owner, { device: "iPhone 15" });
    await page.goto("/");
    await page.locator(".hem2 .hh").waitFor();
    await page.locator(".v2-tabs").getByRole("link", { name: "Lager" }).click();
    await page.waitForURL((url) => url.pathname !== "/");
    await page.locator(".v2-tabs").getByRole("link", { name: "Hem" }).click();
    await page.locator(".hem2 .hh.hh-calm").waitFor();
    await page.locator(".v2-mperiod").getByRole("button", { name: "I går" }).click();
    await page.waitForURL((url) => url.searchParams.get("period") === "igar");
    await page.locator("main:not([aria-busy])").waitFor();
    // Hjältekortet har periodnyckeln: efter bytet visar det först sin laddningsruta (.hh-skel).
    await page.locator(".hem2 .hh:not(.hh-skel)").waitFor();
    const widths = await page.evaluate(() => {
      const hh = document.querySelector(".hem2 .hh:not(.hh-skel)");
      if (!hh) return null;
      // På telefonen är .hh display: contents (hem.css, ekonomirollernas ordning): korten
      // ligger då direkt i sidans spalt, och spaltens innerbredd är hela bredden.
      let box: Element | null = hh;
      while (box && box.getBoundingClientRect().width === 0) box = box.parentElement;
      if (!box) return null;
      const css = getComputedStyle(box);
      const full =
        box === hh
          ? hh.getBoundingClientRect().width
          : box.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      return [...hh.children]
        .filter((c) => c.getBoundingClientRect().width > 0)
        .map((c) => Math.round(full - c.getBoundingClientRect().width));
    });
    expect(widths?.length).toBeGreaterThan(0);
    for (const gap of widths ?? []) expect(gap).toBe(0);
  });
});

describe("Hem V2 på datorn, periodbyte", () => {
  // Ägarens fel: I går → I dag "hängde sig" (sidan stod kvar tonad på I går tills man gick till
  // en annan sida och tillbaka). Ett periodbyte ändrar bara sökparametrarna, och varje
  // Suspense-gräns utan periodnyckel höll då kvar hela den gamla sidan tills dess kort var
  // klart. Nu har alla kort på Hem periodnyckeln (PeriodCard): sidan byts direkt.
  it("I går → I dag → 7 dagar byter adress och hjältekort direkt, utan att gå via en annan sida", async () => {
    // Dagens brief är avstängd i testerna (openPage), så att rutan inte tar klicken.
    const page = await pageFor(e2e().users.owner, { viewport: "desktop" });
    await page.goto("/?period=igar");
    const profit = page.locator(".hem2 section.hh-profit");
    await expect.poll(() => profit.getAttribute("aria-label")).toMatch(/i går/);
    await page.waitForLoadState("networkidle");
    const seg = page.locator(".v2-seg-period:visible").first();
    // Uppvärmning utan tidtagning: dev-servern kompilerar vid det första bytet (på en
    // långsam CI-maskin tar det längre än gränserna nedan, som gäller själva periodbytet).
    for (const [button, key, label] of [
      ["7 d", "7d", /7 dagar/],
      ["I går", "igar", /i går/],
    ] as const) {
      await seg.getByRole("button", { name: new RegExp(`^${button}`) }).click();
      await page.waitForURL((url) => url.searchParams.get("period") === key, { timeout: 30_000 });
      await expect
        .poll(() => profit.getAttribute("aria-label"), { timeout: 30_000 })
        .toMatch(label);
      await page.locator("main:not([aria-busy])").waitFor({ timeout: 30_000 });
    }
    for (const [button, key, label] of [
      ["I dag", "idag", /i dag/],
      ["I går", "igar", /i går/],
      ["7 d", "7d", /7 dagar/],
    ] as const) {
      const started = Date.now();
      // Knappen kan ha både långa och korta namnet ("7 dagar" / "7 d"): början räcker.
      await seg.getByRole("button", { name: new RegExp(`^${button}`) }).click();
      await page.waitForURL((url) => url.searchParams.get("period") === key, { timeout: 5_000 });
      await expect.poll(() => profit.getAttribute("aria-label"), { timeout: 8_000 }).toMatch(label);
      await page.locator("main:not([aria-busy])").waitFor({ timeout: 5_000 });
      // Dev-servern kan kompilera vid första bytet: generöst, men långt under "hänger sig".
      expect(Date.now() - started).toBeLessThan(8_000);
    }
  });
});
