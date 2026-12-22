import { describe, expect, it } from "vitest";

import { isPublicPath, loginRedirectPath, safeRedirectPath } from "./paths";

describe("öppna sökvägar", () => {
  it.each([
    "/logga-in",
    "/inbjudan/abc123",
    "/signera/abc123",
    "/signera/abc123/avtal",
    "/rapport/2026-10/butik",
    "/_next/static/chunk.js",
    "/favicon.ico",
    "/icons/icon-192.png",
    "/automat-bilder/surging-sparks.0258e7bb.webp",
    "/sw.js",
    "/manifest.webmanifest",
    "/api/cron/larm",
    "/api/cron/awish",
    "/api/version",
    "/api/automat/v1/pair",
    "/api/automat/v1/config/ack",
    "/api/widget/v1/idag",
    "/api/plats/v1/genvag",
    "/m",
    "/m/abc",
  ])("%s är öppen", (path) => {
    expect(isPublicPath(path)).toBe(true);
  });

  it.each([
    "/",
    "/lonsamhet",
    "/installningar",
    "/inbjudan",
    "/signera",
    "/signerad/x",
    "/avtal/x/signerad",
    "/rapport",
    "/rapporter",
    "/design",
    "/design/epost",
    "/datamodell",
    "/datamodeller",
    "/bilder/logo.svg",
    "/inkorg/x.json",
    "/design-system",
    "/designer-admin",
    "/api/version/x",
    "/api/versioner",
    "/logga-in-x",
    "/api/export.csv.php",
    "/api/cron",
    "/api/cronjobb",
    // Bara v1 av automatens API är öppet (signerat), inte resten av /api/automat.
    "/api/automat",
    "/api/automat/v2/pair",
    "/api/automatv1/pair",
    // Bara v1 av widgetens API är öppet (kräver en widgetnyckel).
    "/api/widget",
    "/api/widget/v2/idag",
    "/api/widgetv1/idag",
    "/api/plats/v1/owntracks",
    "/api/plats/v1/genvag/x",
    "/api/ingest",
    // Chrome-tilläggets ingest-API är borttaget (ersatt av Awish gRPC-API).
    "/api/ingest/awish",
    "/api/ingest/awish/status",
    "/api/ingestx/awish",
    "/downloads/binderlab-awish-sync.zip",
  ])("%s kräver inloggning", (path) => {
    expect(isPublicPath(path)).toBe(false);
  });
});

describe("säkra omdirigeringar", () => {
  it("släpper igenom lokala sökvägar", () => {
    expect(safeRedirectPath("/lonsamhet?vy=butik#tabell")).toBe("/lonsamhet?vy=butik#tabell");
    expect(safeRedirectPath("/")).toBe("/");
  });

  it.each([
    "//evil.example",
    "/\\evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "lonsamhet",
    "/\t/evil.example",
    "/logga-in",
    "",
    undefined,
    42,
  ])("stoppar %s", (next) => {
    expect(safeRedirectPath(next)).toBe("/");
  });

  it.each(["/.//evil.example", "/%2e//evil.example", "/a/..//evil.example", "/x/../\\evil"])(
    "punktsegment normaliseras aldrig till en extern adress (%s)",
    (next) => {
      expect(safeRedirectPath(next)).not.toMatch(/^\/[/\\]/);
    },
  );

  it("bygger inloggningslänken med next", () => {
    expect(loginRedirectPath("/lonsamhet", "?vy=butik")).toBe(
      "/logga-in?next=%2Flonsamhet%3Fvy%3Dbutik",
    );
    expect(loginRedirectPath("/")).toBe("/logga-in");
    expect(loginRedirectPath("//evil.example")).toBe("/logga-in");
  });
});
