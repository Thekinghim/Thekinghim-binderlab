/**
 * Priset i Vndy: klienten mot låtsas-Vndy (bara 127.0.0.1), fackets pris och planogrammets
 * utkast enligt kontraktet i docs/vndy-api.md ("Priser"). Inga anrop till riktiga Vndy.
 */

import { afterAll, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { VndyError } from "./client";

vi.mock("server-only", () => ({}));

const { createVndyClient, parsePlanogramDraft, parseSlots } = await import("./client");
type VndyErr = VndyError;
const { startFakeVndy } = await import("./testing/fake-vndy");

const TOKEN = `vndy_${"p".repeat(32)}`;
const VM = "vm_pris";

type Fake = Awaited<ReturnType<typeof startFakeVndy>>;
let fake: Fake;

const slot = (n: number) => fake.slots.get(VM)!.find((s) => s.slotNo === n)!;
const api = () => createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
const kind = (e: unknown) => (e as VndyErr).kind;

beforeAll(async () => {
  fake = await startFakeVndy(TOKEN);
  fake.machines.push({ id: VM, vmNumber: "3001" });
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.slots.set(VM, [
    { slotNo: 13, quantity: 4, productId: "p_30", name: "30th Celebration Booster", price: 7900 },
    { slotNo: 14, quantity: 2, productId: "p_30", name: "30th Celebration Booster", price: 7900 },
    { slotNo: 20, quantity: 1, productId: "p_box", name: "Booster Box", price: 149900 },
  ]);
  fake.planograms.clear();
});

const raw = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  fetch(`${fake.baseUrl}/machines/${VM}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("fackets pris", () => {
  it("läser fackets och varans pris för sig", async () => {
    slot(14).slotPrice = 8900;
    const slots = await api().slots(VM);
    expect(slots.find((s) => s.slotNo === 14)).toMatchObject({
      priceOre: 8900,
      slotPriceOre: 8900,
      productPriceOre: 7900,
    });
    expect(slots.find((s) => s.slotNo === 13)).toMatchObject({
      priceOre: 7900,
      slotPriceOre: null,
      productPriceOre: 7900,
    });
  });

  it("PUT …/price med {price} och en nyckel; facken visar det nya priset", async () => {
    const out = await api().setSlotPrice(VM, 13, { priceOre: 9900, idempotencyKey: "bp_test_13" });
    expect(out).toEqual({ priceOre: 9900, slotPriceOre: 9900 });
    expect(fake.calls.at(-1)).toMatchObject({
      method: "PUT",
      path: `/api/v1/machines/${VM}/slots/13/price`,
      body: { price: 9900 },
      idempotencyKey: "bp_test_13",
    });
    const slots = await api().slots(VM);
    expect(slots.find((s) => s.slotNo === 13)?.priceOre).toBe(9900);
    // null: facket använder varans pris igen.
    await api().setSlotPrice(VM, 13, { priceOre: null, idempotencyKey: "bp_test_13_null" });
    expect((await api().slots(VM)).find((s) => s.slotNo === 13)?.priceOre).toBe(7900);
  });

  it("samma nyckel igen: samma svar, ingen andra skrivning", async () => {
    const before = fake.appliedPriceWrites;
    const input = { priceOre: 9500, idempotencyKey: "bp_test_upprepa" };
    const first = await api().setSlotPrice(VM, 14, input);
    slot(14).slotPrice = 8000; // någon ändrar i Vndy efteråt
    const again = await api().setSlotPrice(VM, 14, input);
    expect(again).toEqual(first);
    expect(fake.appliedPriceWrites).toBe(before + 1);
    expect(slot(14).slotPrice).toBe(8000);
  });

  it("ett pris över 1000 kr, under 1 öre eller med decimaler skickas aldrig", async () => {
    const calls = fake.calls.length;
    for (const priceOre of [0, 100_001, 99.5, -100]) {
      const e = await api()
        .setSlotPrice(VM, 13, { priceOre, idempotencyKey: "bp_test_fel_1" })
        .catch((x: unknown) => x);
      expect(kind(e), String(priceOre)).toBe("rejected");
    }
    const short = await api()
      .setSlotPrice(VM, 13, { priceOre: 9900, idempotencyKey: "kort" })
      .catch((x: unknown) => x);
    expect(kind(short)).toBe("rejected");
    expect(fake.calls.length).toBe(calls);
  });

  it("låtsas-Vndy: 400 invalid_price över 100000 öre, 400 utan nyckel, 1000 kr går", async () => {
    const over = await raw(
      "PUT",
      "/slots/13/price",
      { "idempotency-key": "bp_raw_over" },
      {
        price: 100_001,
      },
    );
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({
      error: "invalid_price",
      message: "price must be an integer from 1 to 100000 öre, or null to use the product's price.",
    });
    const zero = await raw(
      "PUT",
      "/slots/13/price",
      { "idempotency-key": "bp_raw_zero" },
      {
        price: 0,
      },
    );
    expect(zero.status).toBe(400);
    const noKey = await raw("PUT", "/slots/13/price", {}, { price: 9900 });
    expect(noKey.status).toBe(400);
    expect(await noKey.json()).toMatchObject({ error: "idempotency_key_required" });
    const max = await raw(
      "PUT",
      "/slots/13/price",
      { "idempotency-key": "bp_raw_max" },
      {
        price: 100_000,
      },
    );
    expect(max.status).toBe(200);
    expect(slot(13).slotPrice).toBe(100_000);
  });

  it("klienten tolkar 400 invalid_price som nekat (skickas inte om)", async () => {
    // Klienten själv skickar aldrig ett sådant pris; här via en klient som pratar med en
    // låtsasserver som nekar allt med invalid_price.
    const fetchStub: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: "invalid_price", message: "price must be an integer" }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    const c = createVndyClient(TOKEN, { baseUrl: "http://127.0.0.1:9/api/v1", fetch: fetchStub });
    const e = await c
      .setSlotPrice(VM, 13, { priceOre: 9900, idempotencyKey: "bp_stub_1" })
      .catch((x: unknown) => x);
    expect(kind(e)).toBe("rejected");
    expect((e as VndyErr).code).toBe("invalid_price");
  });

  it("räknas mot skrivgränsen (30 per 60 s, här sänkt)", async () => {
    let t = 1_000_000;
    const c = createVndyClient(TOKEN, {
      baseUrl: fake.baseUrl,
      writeLimit: { max: 2, windowMs: 60_000 },
      now: () => t,
    });
    await c.setSlotPrice(VM, 13, { priceOre: 9000, idempotencyKey: "bp_grans_1" });
    await c.setSlotPrice(VM, 14, { priceOre: 9000, idempotencyKey: "bp_grans_2" });
    const calls = fake.calls.length;
    const e = await c
      .setSlotPrice(VM, 13, { priceOre: 9100, idempotencyKey: "bp_grans_3" })
      .catch((x: unknown) => x);
    expect(kind(e)).toBe("rate_limit");
    expect(fake.calls.length).toBe(calls);
    t += 61_000;
    await c.setSlotPrice(VM, 13, { priceOre: 9100, idempotencyKey: "bp_grans_4" });
  });
});

describe("planogrammets utkast (över 1000 kr)", () => {
  it("tomt utkast: PATCH med revision och fack, sedan apply; priset gäller i facket", async () => {
    const c = api();
    const draft = await c.planogramDraft(VM);
    expect(draft).toEqual({ revision: 1, staged: [], dirty: false });
    await c.stagePlanogramPrices(VM, {
      revision: draft.revision,
      slots: [{ slotNo: 20, productId: "p_box", priceOre: 219_900 }],
      idempotencyKey: "bpd_test_stage",
    });
    const patch = fake.calls.at(-1)!;
    expect(patch).toMatchObject({
      method: "PATCH",
      path: `/api/v1/machines/${VM}/planogram/draft`,
      body: { revision: 1, slots: [{ slotNo: 20, productId: "p_box", price: 219_900 }] },
      idempotencyKey: "bpd_test_stage",
    });
    // Aldrig "available" i utkastet.
    expect(JSON.stringify(patch.body)).not.toContain("available");
    const staged = await c.planogramDraft(VM);
    expect(staged.dirty).toBe(true);
    expect(staged.staged).toEqual([{ slotNo: 20, productId: "p_box", priceOre: 219_900 }]);
    await c.applyPlanogramDraft(VM, { idempotencyKey: "bpd_test_apply" });
    expect(fake.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/api/v1/machines/${VM}/planogram/draft/apply`,
      idempotencyKey: "bpd_test_apply",
    });
    expect((await c.slots(VM)).find((s) => s.slotNo === 20)?.priceOre).toBe(219_900);
    expect((await c.planogramDraft(VM)).dirty).toBe(false);
  });

  it("fel revision: 409 (conflict); available: 400; nyckel krävs", async () => {
    const c = api();
    await c.planogramDraft(VM);
    const stale = await c
      .stagePlanogramPrices(VM, {
        revision: 99,
        slots: [{ slotNo: 20, productId: "p_box", priceOre: 219_900 }],
        idempotencyKey: "bpd_test_stale",
      })
      .catch((x: unknown) => x);
    expect(kind(stale)).toBe("conflict");
    expect((stale as VndyErr).code).toBe("revision_conflict");
    const avail = await raw(
      "PATCH",
      "/planogram/draft",
      { "idempotency-key": "bpd_raw_avail" },
      {
        revision: 1,
        slots: [{ slotNo: 20, productId: "p_box", price: 219_900, available: true }],
      },
    );
    expect(avail.status).toBe(400);
    expect(await avail.json()).toMatchObject({ message: "available cannot be staged here" });
    const noKey = await raw("POST", "/planogram/draft/apply", {}, {});
    expect(noKey.status).toBe(400);
    expect(fake.appliedDrafts).toBe(1);
  });

  it("samma nyckel för apply igen: samma svar, inget tillämpas en gång till", async () => {
    const c = api();
    const d = await c.planogramDraft(VM);
    await c.stagePlanogramPrices(VM, {
      revision: d.revision,
      slots: [{ slotNo: 20, productId: "p_box", priceOre: 199_900 }],
      idempotencyKey: "bpd_upprepa_stage",
    });
    const before = fake.appliedDrafts;
    await c.applyPlanogramDraft(VM, { idempotencyKey: "bpd_upprepa_apply" });
    await c.applyPlanogramDraft(VM, { idempotencyKey: "bpd_upprepa_apply" });
    expect(fake.appliedDrafts).toBe(before + 1);
  });

  it("ett pris över Binderlabs spärr eller utan vara skickas aldrig", async () => {
    const c = api();
    const calls = fake.calls.length;
    for (const s of [
      { slotNo: 20, productId: "p_box", priceOre: 1_000_001 },
      { slotNo: 20, productId: " ", priceOre: 199_900 },
      { slotNo: 20, productId: "p_box", priceOre: 0 },
    ]) {
      const e = await c
        .stagePlanogramPrices(VM, { revision: 1, slots: [s], idempotencyKey: "bpd_fel_stage" })
        .catch((x: unknown) => x);
      expect(kind(e)).toBe("rejected");
    }
    expect(fake.calls.length).toBe(calls);
  });

  it("utkastet tolkas försiktigt: oläsbart eller flaggat räknas som ändrat", () => {
    expect(parsePlanogramDraft({ revision: 3, slots: [] })).toEqual({
      revision: 3,
      staged: [],
      dirty: false,
    });
    expect(
      parsePlanogramDraft({ revision: "r7", changes: [{ slotNo: 1, price: 100 }] }).dirty,
    ).toBe(true);
    expect(parsePlanogramDraft({ revision: 3, slots: "?" }).dirty).toBe(true);
    expect(parsePlanogramDraft({ revision: 3, hasChanges: true }).dirty).toBe(true);
    expect(() => parsePlanogramDraft(null)).toThrow();
  });

  it("parseSlots: slotPrice och productPrice för sig", () => {
    const [s] = parseSlots({
      slots: [{ slotNo: 1, quantity: 1, price: 8900, slotPrice: 8900, productPrice: 7900 }],
    });
    expect(s).toMatchObject({ priceOre: 8900, slotPriceOre: 8900, productPriceOre: 7900 });
  });
});
