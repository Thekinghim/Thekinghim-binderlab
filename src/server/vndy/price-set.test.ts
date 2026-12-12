/**
 * Priset i Vndy från automatens sida (./price-set.ts) mot låtsas-Vndy, med databasen ersatt
 * av en inspelare: rollen, förhandsvisningen med fingeravtryck, skrivningen per fack,
 * planogrammets utkast (bara tomt, andras ändringar tillämpas aldrig), loggen och att facken
 * läses och sparas efteråt (prisvakten). Inga anrop till riktiga Vndy.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  sql: [] as string[],
  lockFree: true,
  locks: [] as string[],
  unlocks: [] as string[],
  saved: [] as { slotNo: number; priceOre: number | null }[][],
  checked: 0,
  unitCost: 6000 as number | null,
}));

vi.mock("@/db/client", () => ({
  getServiceDb: () => {
    throw new Error("ingen databas i testet");
  },
}));

vi.mock("@/server/data/core/loaders", () => ({
  requireViewerRole: async (viewer: { organization: { role: string } }, roles: string[]) => {
    if (!roles.includes(viewer.organization.role)) throw new Error("forbidden");
    return viewer.organization.role;
  },
}));

vi.mock("@/server/access", () => ({
  withUserDbFor: async (_u: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));

vi.mock("./push", () => ({
  vndyMachinesOf: async (_db: unknown, _org: string, ids: string[]) =>
    ids.map((id) => ({
      machine_id: id,
      code: "BL-001",
      source_id: "00000000-0000-4000-8000-0000000000d5",
      source_machine_id: "00000000-0000-4000-8000-0000000000e5",
      external_id: "vm_pris",
    })),
  lockMachine: async (_db: unknown, _org: string, _m: string, holder: string) => {
    state.locks.push(holder);
    return state.lockFree;
  },
  unlockMachine: async (_db: unknown, _org: string, _m: string, holder: string) => {
    state.unlocks.push(holder);
  },
}));

vi.mock("./source", () => ({
  loadVndySource: async (_db: unknown, id: string) => ({ id }),
  readVndyToken: async () => `vndy_${"p".repeat(32)}`,
  query: async () => [{ title_id: "t_30" }],
  defaultVndyConnect: () => {
    throw new Error("ingen riktig Vndy i testet");
  },
}));

vi.mock("./price-guard", () => ({
  loadPriceGuard: async () => ({
    unitCostByTitle: new Map(state.unitCost === null ? [] : [["t_30", state.unitCost]]),
    otherPrices: new Map([["t_30", [9900]]]),
  }),
  checkVndyPrices: async () => {
    state.checked += 1;
    return { flagged: 0, resolved: 0 };
  },
}));

vi.mock("./stock", () => ({
  saveVndyLanes: async (
    _tx: unknown,
    input: { slots: { slotNo: number; priceOre: number | null }[] },
  ) => {
    state.saved.push(input.slots.map((s) => ({ slotNo: s.slotNo, priceOre: s.priceOre })));
  },
}));

vi.mock("./import", () => ({ lockVndySource: async () => undefined }));

const { createVndyClient } = await import("./client");
const { startFakeVndy } = await import("./testing/fake-vndy");
const { previewVndyPriceFor, setVndyPriceFor, slotListText, STALE_PRICE_MESSAGE } =
  await import("./price-set");

const TOKEN = `vndy_${"p".repeat(32)}`;
const VM = "vm_pris";
const MACHINE = "00000000-0000-4000-8000-0000000000a1";
type Fake = Awaited<ReturnType<typeof startFakeVndy>>;
let fake: Fake;
/** Anropen till låtsas-Vndy i det här testet. */
let mark = 0;
const callsNow = () => fake.calls.slice(mark);

const recorder = {
  execute: async (q: { queryChunks?: unknown[] }) => {
    // drizzle sql: texten ur bitarna (värdena utelämnas).
    const text = (q.queryChunks ?? [])
      .map((c) => {
        const v = c !== null && typeof c === "object" ? (c as { value?: unknown }).value : null;
        return Array.isArray(v) ? v.join("") : "";
      })
      .join("?");
    state.sql.push(text.replace(/\s+/g, " "));
    return [];
  },
  transaction: async (fn: (tx: unknown) => unknown) => fn(recorder),
};

const viewerAs = (role: string) =>
  ({
    user: { userId: "00000000-0000-4000-8000-0000000000b1", email: "x@test" },
    organization: { id: "00000000-0000-4000-8000-0000000000c1", role },
  }) as never;

const deps = () => ({
  serviceDb: recorder as never,
  connect: (t: string) => createVndyClient(t, { baseUrl: fake.baseUrl, timeoutMs: 3_000 }),
  lockWaitMs: 0,
});

const slot = (n: number) => fake.slots.get(VM)!.find((s) => s.slotNo === n)!;
const logInserts = () =>
  state.sql.filter((s) => s.includes("insert into public.vndy_price_changes"));
const logUpdates = () => state.sql.filter((s) => s.includes("update public.vndy_price_changes"));

beforeAll(async () => {
  fake = await startFakeVndy(TOKEN);
  fake.machines.push({ id: VM, vmNumber: "3001" });
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.slots.set(VM, [
    { slotNo: 12, quantity: 1, productId: "p_etb", name: "Elite Trainer Box", price: 79900 },
    { slotNo: 13, quantity: 4, productId: "p_30", name: "30th Celebration Booster", price: 7900 },
    { slotNo: 14, quantity: 2, productId: "p_30", name: "30th Celebration Booster", price: 7900 },
    {
      slotNo: 15,
      quantity: 0,
      productId: "p_30",
      name: "30th Celebration Booster",
      price: 7900,
      hidden: true,
    },
    { slotNo: 20, quantity: 1, productId: "p_box", name: "Booster Box", price: 149900 },
  ]);
  fake.planograms.clear();
  fake.beforeNextWrite = null;
  fake.dropNextWriteResponse = false;
  fake.dropWriteResponses = 0;
  fake.writes = "ok";
  mark = fake.calls.length;
  Object.assign(state, {
    sql: [],
    lockFree: true,
    locks: [],
    unlocks: [],
    saved: [],
    checked: 0,
    unitCost: 6000,
  });
});

const input = (price: string, productId = "p_30") => ({ machineId: MACHINE, productId, price });

describe("behörighet", () => {
  it("bara ägare och admin: påfyllare, läsare och butik nekas innan Vndy anropas", async () => {
    const calls = fake.calls.length;
    for (const role of ["refiller", "viewer", "store", "store_refiller"]) {
      await expect(previewVndyPriceFor(viewerAs(role), input("99"), deps())).rejects.toThrow(
        /forbidden/,
      );
      await expect(
        setVndyPriceFor(viewerAs(role), { ...input("99"), fingerprint: "0".repeat(32) }, deps()),
      ).rejects.toThrow(/forbidden/);
    }
    expect(fake.calls.length).toBe(calls);
    expect(state.sql).toEqual([]);
  });

  it("felaktigt pris eller automat nekas", async () => {
    await expect(previewVndyPriceFor(viewerAs("owner"), input("0"), deps())).rejects.toThrow(
      /kronor/,
    );
    await expect(
      previewVndyPriceFor(viewerAs("owner"), { ...input("99"), machineId: "x" }, deps()),
    ).rejects.toThrow(/Automaten/);
  });
});

describe("förhandsvisning och sändning (upp till 1000 kr)", () => {
  it("förhandsvisningen visar facken, gammalt → nytt, inköpspris och marginal; inget skrivs", async () => {
    const p = await previewVndyPriceFor(viewerAs("admin"), input("99"), deps());
    expect(p).toMatchObject({
      productId: "p_30",
      priceOre: 9900,
      route: "slot",
      lanes: [
        { slotNo: 13, fromOre: 7900, toOre: 9900 },
        { slotNo: 14, fromOre: 7900, toOre: 9900 },
      ],
      changed: 2,
      hiddenSlots: [15],
      unitCostOre: 6000,
      marginOre: 3900,
      warnings: [],
      blocking: null,
      nothingToDo: false,
    });
    expect(p.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(callsNow().filter((c) => c.method !== "GET")).toEqual([]);
    expect(state.sql).toEqual([]);
  });

  it("under inköpspriset: varning, men det går att skicka", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("50"), deps());
    expect(p.warnings).toMatchObject([{ severity: "warning" }]);
    expect(p.warnings[0]!.text).toMatch(/inköpspriset/);
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("50"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(r.status).toBe("saved");
  });

  it("skickar till alla synliga fack med varan, loggar, läser facken igen och kör prisvakten", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("99"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(r).toEqual({
      status: "saved",
      message: "Priset 99 kr är sparat i Vndy för fack 13 och 14.",
      sent: 2,
    });
    const puts = callsNow().filter((c) => c.method === "PUT");
    expect(puts.map((c) => [c.path, c.body])).toEqual([
      [`/api/v1/machines/${VM}/slots/13/price`, { price: 9900 }],
      [`/api/v1/machines/${VM}/slots/14/price`, { price: 9900 }],
    ]);
    expect(puts.every((c) => c.idempotencyKey && /^bp_/.test(c.idempotencyKey))).toBe(true);
    expect(new Set(puts.map((c) => c.idempotencyKey)).size).toBe(2);
    // Det dolda facket och andra varor rörs inte.
    expect(slot(15).slotPrice ?? null).toBeNull();
    expect(slot(12).slotPrice ?? null).toBeNull();
    // Loggen: en rad, först pending, sedan ok.
    expect(logInserts()).toHaveLength(1);
    expect(logUpdates()).toHaveLength(1);
    // Facken lästes igen och sparades (vndy_lanes), historiken märks Binderlab, prisvakten körd.
    expect(state.saved.at(-1)?.filter((s) => s.slotNo === 13 || s.slotNo === 14)).toEqual([
      { slotNo: 13, priceOre: 9900 },
      { slotNo: 14, priceOre: 9900 },
    ]);
    expect(state.sql.some((s) => s.includes("set source = 'binderlab'"))).toBe(true);
    expect(state.checked).toBe(1);
    expect(state.unlocks).toEqual(state.locks);
  });

  it("ändrat i Vndy efter förhandsvisningen: inget skickas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    slot(14).slotPrice = 8500;
    await expect(
      setVndyPriceFor(viewerAs("owner"), { ...input("99"), fingerprint: p.fingerprint }, deps()),
    ).rejects.toThrow(STALE_PRICE_MESSAGE);
    expect(callsNow().filter((c) => c.method === "PUT")).toEqual([]);
    expect(logInserts()).toEqual([]);
    expect(state.unlocks).toHaveLength(1);
  });

  it("utan förhandsvisning (inget fingeravtryck): inget skickas", async () => {
    await expect(setVndyPriceFor(viewerAs("owner"), input("99"), deps())).rejects.toThrow(
      /Förhandsgranska/,
    );
    expect(callsNow().filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("en annan skrivning pågår (lånet): inget skickas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    state.lockFree = false;
    await expect(
      setVndyPriceFor(viewerAs("owner"), { ...input("99"), fingerprint: p.fingerprint }, deps()),
    ).rejects.toThrow(/annan skrivning/);
    expect(callsNow().filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("samma pris redan: inget skickas och inget loggas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("79"), deps());
    expect(p.nothingToDo).toBe(true);
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("79"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(r.status).toBe("nothing");
    expect(callsNow().filter((c) => c.method === "PUT")).toEqual([]);
    expect(logInserts()).toEqual([]);
  });

  it("Vndy nekar mitt i: ägaren ser vilka fack som fick priset (partial), resten skickas inte", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    // Låtsas-Vndy räknar skrivningarna under den senaste minuten: släpp in exakt en till.
    const limit = fake.writeLimit;
    const applied = fake.appliedPriceWrites;
    fake.writeLimit = fake.calls.filter((c) => c.method !== "GET").length + 1;
    try {
      const r = await setVndyPriceFor(
        viewerAs("owner"),
        { ...input("99"), fingerprint: p.fingerprint },
        deps(),
      );
      expect(r.status).toBe("partial");
      expect(r.sent).toBe(1);
      expect(r.message).toMatch(/fack 13, men inte i fack 14/);
    } finally {
      fake.writeLimit = limit;
    }
    expect(fake.appliedPriceWrites).toBe(applied + 1);
    expect(slot(13).slotPrice).toBe(9900);
    expect(slot(14).slotPrice ?? null).toBeNull();
    expect(logUpdates()).toHaveLength(1);
  });
});

describe("över 1000 kr: planogrammets utkast", () => {
  it("tomt utkast: PATCH och apply, priset gäller och loggas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    expect(p).toMatchObject({ route: "planogram", blocking: null, changed: 1 });
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("2199", "p_box"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(r.status).toBe("saved");
    expect(slot(20).slotPrice).toBe(219_900);
    const writes = callsNow().filter((c) => c.method !== "GET");
    expect(writes.map((c) => c.method)).toEqual(["PATCH", "POST"]);
    expect(writes[0]!.body).toEqual({
      revision: 1,
      slots: [{ slotNo: 20, productId: "p_box", price: 219_900 }],
    });
    expect(writes.every((c) => c.idempotencyKey && /^bpd_/.test(c.idempotencyKey))).toBe(true);
    expect(callsNow().some((c) => c.method === "PUT")).toBe(false);
    expect(logInserts()).toHaveLength(1);
  });

  it("någon annans ändringar i utkastet: förhandsvisningen stoppar och inget tillämpas", async () => {
    fake.planograms.set(VM, {
      revision: 5,
      staged: [{ slotNo: 12, productId: "p_etb", price: 89_900 }],
    });
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    expect(p.blocking).toMatch(/utkast/);
    // Även om någon skickar ändå: inget PATCH, inget apply, andras ändring ligger kvar.
    await expect(
      setVndyPriceFor(
        viewerAs("owner"),
        { ...input("2199", "p_box"), fingerprint: p.fingerprint },
        deps(),
      ),
    ).rejects.toThrow(/utkast/);
    expect(callsNow().filter((c) => c.method !== "GET")).toEqual([]);
    expect(fake.planograms.get(VM)?.staged).toHaveLength(1);
    expect(slot(12).slotPrice ?? null).toBeNull();
    // Försöket loggas som misslyckat.
    expect(logInserts()).toHaveLength(1);
    expect(logUpdates()).toHaveLength(1);
  });
});

describe("svar som inte når fram och fel mitt i", () => {
  /** Klienten mot låtsas-Vndy, med en krok direkt efter att utkastet tagits emot. */
  const depsAfterStage = (afterStage: () => void) => ({
    ...deps(),
    connect: (t: string) => {
      const api = createVndyClient(t, { baseUrl: fake.baseUrl, timeoutMs: 3_000 });
      return {
        ...api,
        stagePlanogramPrices: async (...args: Parameters<typeof api.stagePlanogramPrices>) => {
          await api.stagePlanogramPrices(...args);
          afterStage();
        },
      };
    },
  });

  it("svaret försvinner en gång: samma anrop med samma nyckel, priset skrivs en gång", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    const applied = fake.appliedPriceWrites;
    fake.dropNextWriteResponse = true;
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("99"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(r.status).toBe("saved");
    expect(fake.appliedPriceWrites).toBe(applied + 2);
    const puts13 = callsNow().filter((c) => c.method === "PUT" && c.path.endsWith("/13/price"));
    expect(puts13).toHaveLength(2);
    expect(puts13[0]!.idempotencyKey).toBe(puts13[1]!.idempotencyKey);
  });

  it("Vndy svarar aldrig men sparar: läsningen efteråt bekräftar facket", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    const applied = fake.appliedPriceWrites;
    fake.dropWriteResponses = 2;
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("99"), fingerprint: p.fingerprint },
      deps(),
    );
    expect(fake.dropWriteResponses).toBe(0);
    expect(fake.appliedPriceWrites).toBe(applied + 1);
    // Fack 13 visar det nya priset: sparat. Fack 14 skickades inte (sändningen stannade).
    expect(r.status).toBe("partial");
    expect(r.sent).toBe(1);
    expect(r.message).toMatch(/sparades i fack 13, men inte i fack 14/);
    expect(state.sql.some((s) => s.includes("set source = 'binderlab'"))).toBe(true);
    expect(logUpdates()).toHaveLength(1);
  });

  it("utkastet tillämpas men svaret försvinner två gånger: bekräftat av läsningen", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    const drafts = fake.appliedDrafts;
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("2199", "p_box"), fingerprint: p.fingerprint },
      depsAfterStage(() => {
        fake.dropWriteResponses = 2;
      }),
    );
    expect(r.status).toBe("saved");
    expect(r.message).toMatch(/sparat i Vndy för fack 20/);
    expect(slot(20).slotPrice).toBe(219_900);
    expect(fake.appliedDrafts).toBe(drafts + 1);
    const posts = callsNow().filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.idempotencyKey).toBe(posts[1]!.idempotencyKey);
  });

  it("apply misslyckas efter PATCH: inget gäller och texten säger att priset ligger i utkastet", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    try {
      await expect(
        setVndyPriceFor(
          viewerAs("owner"),
          { ...input("2199", "p_box"), fingerprint: p.fingerprint },
          depsAfterStage(() => {
            fake.writes = "missing";
          }),
        ),
      ).rejects.toThrow(/ligger i utkastet i Vndy men är inte tillämpat/);
    } finally {
      fake.writes = "ok";
    }
    expect(slot(20).slotPrice ?? null).toBeNull();
    expect(fake.planograms.get(VM)?.staged).toEqual([
      { slotNo: 20, productId: "p_box", price: 219_900 },
    ]);
    expect(logUpdates()).toHaveLength(1);
  });

  it("någon annan lägger något i utkastet efter vår PATCH: inget tillämpas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    await expect(
      setVndyPriceFor(
        viewerAs("owner"),
        { ...input("2199", "p_box"), fingerprint: p.fingerprint },
        depsAfterStage(() => {
          fake.planograms.get(VM)!.staged.push({ slotNo: 12, productId: "p_etb", price: 89_900 });
        }),
      ),
    ).rejects.toThrow(/innehåller något annat.*kan ligga kvar i utkastet/);
    expect(callsNow().some((c) => c.method === "POST")).toBe(false);
    expect(slot(12).slotPrice ?? null).toBeNull();
    expect(slot(20).slotPrice ?? null).toBeNull();
  });

  it("vårt fack i utkastet med en annan vara: inget tillämpas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    await expect(
      setVndyPriceFor(
        viewerAs("owner"),
        { ...input("2199", "p_box"), fingerprint: p.fingerprint },
        depsAfterStage(() => {
          fake.planograms.get(VM)!.staged[0]!.productId = "p_annan";
        }),
      ),
    ).rejects.toThrow(/innehåller något annat/);
    expect(callsNow().some((c) => c.method === "POST")).toBe(false);
  });

  it("utkastet ändras mellan läsningen och PATCH (409 revision_conflict): inget tillämpas", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("2199", "p_box"), deps());
    fake.beforeNextWrite = (machineId) => {
      const d = fake.planograms.get(machineId)!;
      d.staged.push({ slotNo: 12, productId: "p_etb", price: 89_900 });
      d.revision += 1;
    };
    await expect(
      setVndyPriceFor(
        viewerAs("owner"),
        { ...input("2199", "p_box"), fingerprint: p.fingerprint },
        deps(),
      ),
    ).rejects.toThrow(/Priset sparades inte i Vndy/);
    expect(callsNow().filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(callsNow().some((c) => c.method === "POST")).toBe(false);
    // Den andras ändring ligger kvar orörd.
    expect(fake.planograms.get(VM)?.staged).toEqual([
      { slotNo: 12, productId: "p_etb", price: 89_900 },
    ]);
    expect(slot(20).slotPrice ?? null).toBeNull();
    expect(logUpdates()).toHaveLength(1);
  });

  it("tiden tar slut mitt i: resten skickas inte, loggen avslutas och facken läses", async () => {
    const p = await previewVndyPriceFor(viewerAs("owner"), input("99"), deps());
    let t = 0;
    fake.beforeNextWrite = () => {
      t += 60_000;
    };
    const r = await setVndyPriceFor(
      viewerAs("owner"),
      { ...input("99"), fingerprint: p.fingerprint },
      { ...deps(), clock: () => t },
    );
    expect(r.status).toBe("partial");
    expect(r.message).toMatch(/fack 13, men inte i fack 14.*Tiden tog slut/);
    expect(callsNow().filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(logUpdates()).toHaveLength(1);
    expect(state.saved).toHaveLength(1);
    expect(state.checked).toBe(1);
    expect(state.unlocks).toEqual(state.locks);
  });
});

describe("texter", () => {
  it("facklistan", () => {
    expect(slotListText([13])).toBe("fack 13");
    expect(slotListText([13, 14])).toBe("fack 13 och 14");
    expect(slotListText([13, 14, 15])).toBe("fack 13, 14 och 15");
  });
});
