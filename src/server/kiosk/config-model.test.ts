import { describe, expect, it } from "vitest";

import {
  ackSchema,
  buildConfigBody,
  canonicalJson,
  carryOverBody,
  compareSlotCodes,
  configFingerprint,
  emptyConfigBody,
  pendingSlotChanges,
  slotsOfBody,
  type ConfigDraft,
} from "./config-model";

const slot = (code: string, over: Partial<ConfigDraft["slots"][number]> = {}) => ({
  code,
  motorAddr: 1,
  motorSlot: 1,
  titleId: "00000000-0000-4000-8000-000000000001",
  titleName: "Testpack",
  displayName: null,
  priceOre: 6900,
  capacity: 10,
  hidden: false,
  stoppedAt: null,
  category: "booster" as const,
  isPopular: false,
  isNew: false,
  ...over,
});

const draft = (slots: ConfigDraft["slots"]): ConfigDraft => ({
  machine: { code: "T-01", name: "Testautomat" },
  controls: null,
  slots,
  commands: [],
  decisions: [],
  theme: null,
});

describe("buildConfigBody", () => {
  it("sorterar facken som på automaten (A2 före A10)", () => {
    expect(["A10", "B1", "A2", "A1"].sort(compareSlotCodes)).toEqual(["A1", "A2", "A10", "B1"]);
    const body = buildConfigBody(draft([slot("A10"), slot("A2")]), {
      revision: 1,
      publishedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(body.slots.map((s) => s.code)).toEqual(["A2", "A10"]);
  });

  it("ger pris 0 utan titel och namn, och utan pris", () => {
    const body = buildConfigBody(
      draft([
        slot("A1", { titleId: null, titleName: null, displayName: null, priceOre: 5000 }),
        slot("A2", { priceOre: null }),
        slot("A3", { titleId: null, titleName: null, displayName: "Eget namn", priceOre: 1200 }),
      ]),
      { revision: 1, publishedAt: "2026-12-01T00:00:00.000Z" },
    );
    expect(body.slots.map((s) => [s.code, s.name, s.priceOre])).toEqual([
      ["A1", "Fack A1", 0],
      ["A2", "Testpack", 0],
      ["A3", "Eget namn", 1200],
    ]);
  });

  it("visar stopp på automaten och facket", () => {
    const body = buildConfigBody(
      {
        ...draft([slot("A1", { stoppedAt: new Date() })]),
        controls: { stoppedAt: new Date(), stoppedReason: "Service" },
      },
      { revision: 2, publishedAt: "2026-12-01T00:00:00.000Z" },
    );
    expect(body.machine).toMatchObject({ stopped: true, stoppedReason: "Service" });
    expect(body.slots[0]?.stopped).toBe(true);
  });
});

describe("configFingerprint", () => {
  it("är samma för samma innehåll, oavsett version, tid och nyckelordning", () => {
    const a = buildConfigBody(draft([slot("A1"), slot("A2")]), {
      revision: 1,
      publishedAt: "2026-12-01T00:00:00.000Z",
    });
    const b = buildConfigBody(draft([slot("A2"), slot("A1")]), {
      revision: 7,
      publishedAt: "2026-12-02T00:00:00.000Z",
    });
    expect(configFingerprint(a)).toBe(configFingerprint(b));
    expect(configFingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ändras när ett pris ändras", () => {
    const meta = { revision: 1, publishedAt: "2026-12-01T00:00:00.000Z" };
    expect(configFingerprint(buildConfigBody(draft([slot("A1")]), meta))).not.toBe(
      configFingerprint(buildConfigBody(draft([slot("A1", { priceOre: 7000 })]), meta)),
    );
  });

  it("canonicalJson sorterar nycklar och hoppar över undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: undefined }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"z":1}]},"b":1}',
    );
  });
});

describe("emptyConfigBody", () => {
  it("har version 0 och inga fack", () => {
    const body = emptyConfigBody({ code: "T-01", name: "Testautomat" }, new Date(0));
    expect(body.revision).toBe(0);
    expect(body.slots).toEqual([]);
  });
});

describe("ackSchema", () => {
  it("kräver version och fingeravtryck", () => {
    expect(ackSchema.safeParse({ revision: 1, fingerprint: "x", status: "applied" }).success).toBe(
      false,
    );
    const ok = ackSchema.parse({ revision: 1, fingerprint: "a".repeat(64), status: "applied" });
    expect(ok.commands).toEqual([]);
  });
});

describe("carryOverBody", () => {
  const meta = (revision: number) => ({
    revision,
    publishedAt: `2026-12-1${revision}T10:00:00.000Z`,
  });
  it("behåller den publicerade versionens fack, priser och tema; byter stopp, kommandon och beslut", () => {
    const prev = {
      ...buildConfigBody(draft([slot("A1"), slot("A2")]), meta(1)),
      theme: { themeId: "t1" } as unknown as ConfigDraft["theme"],
    };
    const next = buildConfigBody(
      {
        ...draft([slot("A1", { priceOre: 7900, stoppedAt: new Date() }), slot("A3")]),
        controls: { stoppedAt: new Date(), stoppedReason: "Service" },
        commands: [{ id: "c1", slot: "A1", kind: "count", quantity: 3, expectedQuantity: null }],
        decisions: [
          { orderRef: "o1", decision: "NO_REFUND", decidedAt: "2026-12-12T10:00:00.000Z" },
        ],
      },
      meta(2),
    );
    const body = carryOverBody(prev, next);
    expect(body.revision).toBe(2);
    expect(body.slots.map((x) => [x.code, x.priceOre, x.stopped])).toEqual([
      ["A1", 6900, true],
      ["A2", 6900, false],
    ]);
    expect(body.machine).toMatchObject({ stopped: true, stoppedReason: "Service" });
    expect(body.commands).toHaveLength(1);
    expect(body.decisions).toHaveLength(1);
    expect(body.theme).toEqual({ themeId: "t1" });
  });

  it("utan publicerad version: inga fack (enheten behåller sin fackplan) och inget tema", () => {
    const body = carryOverBody(null, buildConfigBody(draft([slot("A1")]), meta(1)));
    expect(body.slots).toEqual([]);
    expect(body.theme).toBeNull();
  });
});

describe("titeln före automatens namn", () => {
  it("använder Binderlabs titel även när automaten skickat ett eget namn", () => {
    const body = buildConfigBody(
      draft([slot("A1", { titleName: "Surging Sparks", displayName: "Testpack Blå" })]),
      {
        revision: 1,
        publishedAt: "2026-12-01T00:00:00.000Z",
      },
    );
    expect(body.slots[0]?.name).toBe("Surging Sparks");
  });
});

describe("pendingSlotChanges", () => {
  const meta = { revision: 1, publishedAt: "2026-12-01T00:00:00.000Z" };
  const applied = buildConfigBody(draft([slot("A1"), slot("A2"), slot("A3")]), meta).slots;

  it("ger pris och stopp per fack tills automaten kvitterat", () => {
    const latest = buildConfigBody(
      draft([
        slot("A1"),
        slot("A2", { priceOre: 10900 }),
        slot("A3", { stoppedAt: new Date() }),
        slot("B1"),
      ]),
      { ...meta, revision: 2 },
    ).slots;
    const p = pendingSlotChanges(latest, applied);
    expect(p.get("A1")).toBeUndefined();
    expect(p.get("A2")).toEqual(["pris"]);
    expect(p.get("A3")).toEqual(["stopp"]);
    expect(p.get("B1")).toEqual(["nytt"]);
  });

  it("en ny bild på titeln väntar tills automaten kvitterat", () => {
    const latest = buildConfigBody(
      draft([
        slot("A1", { image: { url: "https://bilder.example.test/a.png", sha256: "a".repeat(64) } }),
        slot("A2"),
        slot("A3"),
      ]),
      { ...meta, revision: 2 },
    ).slots;
    const p = pendingSlotChanges(latest, applied);
    expect(p.get("A1")).toEqual(["bild"]);
    expect(p.get("A2")).toBeUndefined();
  });

  it("allt är nytt när ingen version tillämpats, inget när versionen är densamma", () => {
    expect([...pendingSlotChanges(applied, null).keys()]).toEqual(["A1", "A2", "A3"]);
    expect(pendingSlotChanges(applied, applied).size).toBe(0);
  });

  it("slotsOfBody tål en trasig kropp", () => {
    expect(slotsOfBody(null)).toEqual([]);
    expect(slotsOfBody({ slots: "x" })).toEqual([]);
    expect(slotsOfBody({ slots: [{ code: "A1" }, null, 3] })).toHaveLength(1);
  });
});
