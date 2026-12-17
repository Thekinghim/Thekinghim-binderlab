/**
 * Egen app, steg 4 (20270110000400_automat_tema.sql, src/server/kiosk/theme.ts och
 * theme-config.ts) mot testdatabasen med låtsasenheten. Bara låtsasdata.
 *
 * - Ägaren sparar automatens tema; läsaren ser sidan men sparar inte; påfyllaren ser inget.
 * - Kontrollen: otillåtet ord och fel värden nekas i TS; databasen nekar annat än ett objekt
 *   och för stora teman (BL148).
 * - Främmande nycklar: ett tema hör till sin automat och sin organisation; styrningen kan inte
 *   peka på en annan automats eller organisations tema.
 * - Packbilder: bara PNG/JPG/WebP, samma bild återanvänds, en ny ersätter den gamla; webbens
 *   bildväg bara i den egna organisationen.
 * - Skicka: förhandsvisningen säger att temat skickas, automaten hämtar `theme` med packen som
 *   bildadresser (våra egna uppladdningar) och bilderna med sha256.
 * - Kopiera från en annan automat.
 * - Ett sparat men inte skickat tema, och osparade priser, följer aldrig med ett stopp eller ett
 *   beslut (bara Tema → Skicka byter temat; bara Styrning → Skicka byter priserna).
 */

import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import type { FileStore } from "../../src/import/file-store";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { dbKioskAuthStore } from "../../src/server/kiosk/auth";
import {
  handleAck,
  handleConfig,
  handleEvents,
  handleHeartbeat,
  handlePair,
  type DeviceApiDeps,
} from "../../src/server/kiosk/device-api";
import { handle } from "../../src/server/kiosk/http";
import { confirmKioskDeviceFor, createPairingCodeFor } from "../../src/server/kiosk/manage";
import { setSlotStoppedFor } from "../../src/server/kiosk/controls";
import { publishKioskConfig } from "../../src/server/kiosk/publish";
import { saveKioskSlotsFor } from "../../src/server/kiosk/slots";
import {
  createFakeDevice,
  routeDispatcher,
  type FakeDevice,
} from "../../src/server/kiosk/testing/fake-device";
import {
  loadThemePage,
  previewThemePublishFor,
  publishThemeFor,
  readKioskMediaFor,
  saveKioskThemeFor,
  uploadKioskPackImageFor,
} from "../../src/server/kiosk/theme";
import { defaultTheme, type ConfigTheme } from "../../src/server/kiosk/theme-model";
import { createRateLimiter } from "../../src/server/rate-limit";

import {
  asPostgres,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidateTag: () => undefined,
  revalidatePath: () => undefined,
  unstable_cache: <T>(fn: T) => fn,
  unstable_expireTag: () => undefined,
}));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const deps = (): DeviceApiDeps => {
  const d = db();
  return {
    db: d,
    auth: {
      store: dbKioskAuthStore(d),
      limiter: createRateLimiter({ limit: 100_000, windowMs: 60_000 }),
      now: () => Date.now(),
    },
  };
};

const dispatcher = routeDispatcher({
  "POST /api/automat/v1/pair": (req) => handle(() => handlePair(req, deps())),
  "POST /api/automat/v1/heartbeat": (req) => handle(() => handleHeartbeat(req, deps())),
  "POST /api/automat/v1/events": (req) => handle(() => handleEvents(req, deps())),
  "GET /api/automat/v1/config": (req) => handle(() => handleConfig(req, deps())),
  "POST /api/automat/v1/config/ack": (req) => handle(() => handleAck(req, deps())),
});

/** Bilderna i minnet (ingen disk, ingen bucket). */
function memoryStore(): FileStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    kind: "local",
    files,
    async put(p, content) {
      const created = !files.has(p);
      files.set(p, content);
      return { path: p, created };
    },
    async get(p) {
      const f = files.get(p);
      if (!f) throw new Error("Filen finns inte.");
      return f;
    },
  };
}

const png = (n: number) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, 2, 3, 4]);

let keyN = 0;
const key = () => `tema-${Date.now()}-${(keyN += 1)}`;
let ipN = 40;

interface Setup {
  owner: TestUser;
  orgId: string;
  viewer: Viewer;
  titleId: string;
  machineId: string;
  code: string;
}

async function setup(
  code: string,
  opts: { pair?: boolean } = {},
): Promise<Setup & { fake: FakeDevice | null }> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const viewer = await viewerFor(owner, orgId);
  const [title] = await asUser(owner, (tx) =>
    tx.insert(s.titles).values({ organizationId: orgId, name: "Testpack" }).returning(),
  );
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Säljautomat", activeFrom: "2026-01-01" })
      .returning(),
  );
  let fake: FakeDevice | null = null;
  if (opts.pair !== false) fake = await pairMachine(viewer, orgId, machine!.id, title!.id);
  return { owner, orgId, viewer, titleId: title!.id, machineId: machine!.id, code, fake };
}

async function pairMachine(
  viewer: Viewer,
  orgId: string,
  machineId: string,
  titleId: string,
): Promise<FakeDevice> {
  const fake = createFakeDevice({ handler: dispatcher, ip: `198.51.100.${(ipN += 1)}` });
  const view = await createPairingCodeFor(viewer, { machineId }, "http://localhost:3000");
  expect((await fake.pair(view.code)).status).toBe(201);
  await confirmKioskDeviceFor(viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
  const boot = await fake.send([
    fake.event("boot", {
      planogram: [
        { code: "A1", motorAddr: 1, motorSlot: 1, name: "Testpack", priceOre: 6900, capacity: 10 },
      ],
    }),
  ]);
  expect(boot.status).toBe(200);
  const [slot] = await asPostgres((tx) =>
    rows<{ id: string }>(
      tx,
      sql`select id::text as id from public.kiosk_slots
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid and slot_code = 'A1'`,
    ),
  );
  await saveKioskSlotsFor(viewer, {
    machineId,
    rows: [{ slotId: slot!.id, titleId, priceOre: 6900, capacity: 10, hidden: false }],
  });
  return fake;
}

async function addMachine(st: Setup, code: string): Promise<string> {
  const [m] = await asUser(st.owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: st.orgId, code, name: "Andra automaten", activeFrom: "2026-01-01" })
      .returning(),
  );
  return m!.id;
}

async function themeRow(orgId: string, machineId: string) {
  return asPostgres((tx) =>
    one<{ id: string; theme: Record<string, unknown> }>(
      tx,
      sql`select id::text as id, theme from public.kiosk_themes
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid and archived_at is null`,
    ),
  );
}

describe("tema: spara, roller och kontroll", () => {
  it("ägaren sparar; läsaren ser men sparar inte; påfyllaren ser inget", async () => {
    const st = await setup("TM1");
    const page0 = await loadThemePage(st.viewer, "tm1");
    expect(page0?.kind).toBe("ready");
    if (page0?.kind !== "ready") throw new Error("ej redo");
    expect(page0.saved).toBeNull();
    expect(page0.theme).toEqual(defaultTheme());
    expect(page0.slots.map((x) => x.code)).toEqual(["A1"]);

    const t = defaultTheme();
    t.colors.accent = "#ff112233";
    t.tagline.sv = "Kort ur automaten";
    const r = await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t,
      idempotencyKey: key(),
    });
    expect(r.warnings).toEqual([]);
    const row = await themeRow(st.orgId, st.machineId);
    expect((row.theme.colors as Record<string, string>).accent).toBe("#FF112233");

    // Sparar igen: samma rad (ett tema per automat).
    t.tagline.sv = "Andra";
    const r2 = await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t,
      idempotencyKey: key(),
    });
    expect(r2.themeId).toBe(row.id);

    const viewerUser = await createMember(st.orgId, "viewer");
    const v = await viewerFor(viewerUser, st.orgId);
    const vp = await loadThemePage(v, "TM1");
    expect(vp?.kind === "ready" && vp.canEdit).toBe(false);
    expect(vp?.kind === "ready" && vp.theme.tagline.sv).toBe("Andra");
    await expect(
      saveKioskThemeFor(v, { machineId: st.machineId, theme: t, idempotencyKey: key() }),
    ).rejects.toThrow();
    const viewerWrite = await asUser(viewerUser, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.kiosk_themes set name = 'x'
                                          where organization_id = ${st.orgId}::uuid`),
      ),
    );
    // RLS: läsarens uppdatering träffar inga rader.
    expect(viewerWrite.ok).toBe(true);
    expect((await themeRow(st.orgId, st.machineId)).id).toBe(row.id);
    const [named] = await asPostgres((tx) =>
      rows<{ name: string }>(
        tx,
        sql`select name from public.kiosk_themes where id = ${row.id}::uuid`,
      ),
    );
    expect(named!.name).not.toBe("x");

    const refiller = await createMember(st.orgId, "refiller");
    const rv = await viewerFor(refiller, st.orgId);
    expect(await loadThemePage(rv, "TM1")).toBeNull();
    const [cnt] = await asUser(refiller, (tx) =>
      rows<{ t: number; m: number }>(
        tx,
        sql`select (select count(*) from public.kiosk_themes)::int as t,
                   (select count(*) from public.kiosk_media)::int as m`,
      ),
    );
    expect(cnt).toEqual({ t: 0, m: 0 });
  });

  it("otillåtet ord och fel färg nekas; varningar stoppar inte", async () => {
    const st = await setup("TM2", { pair: false });
    const banned = defaultTheme();
    banned.tagline.en = "Powered by vNdY";
    await expect(
      saveKioskThemeFor(st.viewer, {
        machineId: st.machineId,
        theme: banned,
        idempotencyKey: key(),
      }),
    ).rejects.toThrow(/inte är tillåtet/);
    const badColor = defaultTheme();
    badColor.colors.text = "red";
    await expect(
      saveKioskThemeFor(st.viewer, {
        machineId: st.machineId,
        theme: badColor,
        idempotencyKey: key(),
      }),
    ).rejects.toThrow(/#AARRGGBB/);
    const low = defaultTheme();
    low.colors.text = "#FF101010";
    const r = await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: low,
      idempotencyKey: key(),
    });
    expect(r.warnings.join(" ")).toMatch(/svår att läsa/);
  });

  it("databasen: bara objekt, högst 64 kB (BL148); temat flyttas inte till en annan automat", async () => {
    const st = await setup("TM3", { pair: false });
    const other = await addMachine(st, "TM3B");
    const notObject = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.kiosk_themes (organization_id, machine_id, name, theme)
                       values (${st.orgId}::uuid, ${st.machineId}::uuid, 'Tema', '[1,2]'::jsonb)`),
      ),
    );
    expect(notObject.ok ? null : notObject.code).toBe("BL148");
    const huge = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.kiosk_themes (organization_id, machine_id, name, theme)
                       values (${st.orgId}::uuid, ${st.machineId}::uuid, 'Tema',
                               jsonb_build_object('x', repeat(md5(random()::text), 3000)))`),
      ),
    );
    expect(huge.ok ? null : huge.code).toBe("BL148");
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: defaultTheme(),
      idempotencyKey: key(),
    });
    const row = await themeRow(st.orgId, st.machineId);
    const moved = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_themes set machine_id = ${other}::uuid where id = ${row.id}::uuid`,
        ),
      ),
    );
    expect(moved.ok).toBe(false);
  });

  it("främmande nycklar: annan organisations automat och tema, och en annan automats tema", async () => {
    const a = await setup("TM4", { pair: false });
    const b = await setup("TM5", { pair: false });
    await saveKioskThemeFor(a.viewer, {
      machineId: a.machineId,
      theme: defaultTheme(),
      idempotencyKey: key(),
    });
    const themeA = await themeRow(a.orgId, a.machineId);

    // Ett tema i organisation B för A:s automat.
    const foreignMachine = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.kiosk_themes (organization_id, machine_id, name, theme)
                       values (${b.orgId}::uuid, ${a.machineId}::uuid, 'Tema', '{}'::jsonb)`),
      ),
    );
    expect(foreignMachine.ok ? null : foreignMachine.code).toBe("23503");

    // B:s styrning pekar på A:s tema.
    const foreignTheme = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.kiosk_machine_controls (organization_id, machine_id, theme_id)
                       values (${b.orgId}::uuid, ${b.machineId}::uuid, ${themeA.id}::uuid)`),
      ),
    );
    expect(foreignTheme.ok ? null : foreignTheme.code).toBe("23503");

    // En annan automat i samma organisation pekar på A:s tema.
    const sibling = await addMachine(a, "TM4B");
    const otherMachine = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.kiosk_machine_controls (organization_id, machine_id, theme_id)
                       values (${a.orgId}::uuid, ${sibling}::uuid, ${themeA.id}::uuid)`),
      ),
    );
    expect(otherMachine.ok ? null : otherMachine.code).toBe("23503");

    // B:s ägare ser inte A:s tema (RLS).
    const seen = await asUser(b.owner, (tx) =>
      rows(tx, sql`select 1 from public.kiosk_themes where id = ${themeA.id}::uuid`),
    );
    expect(seen).toHaveLength(0);
  });
});

describe("tema: packbilder", () => {
  it("bara bilder; samma bild återanvänds; en ny ersätter; bildvägen bara i den egna organisationen", async () => {
    const st = await setup("TM6", { pair: false });
    const store = memoryStore();
    await expect(
      uploadKioskPackImageFor(
        st.viewer,
        { titleId: st.titleId },
        new TextEncoder().encode("<svg/>"),
        { store },
      ),
    ).rejects.toThrow(/PNG, JPG eller WebP/);
    const first = await uploadKioskPackImageFor(st.viewer, { titleId: st.titleId }, png(1), {
      store,
    });
    const again = await uploadKioskPackImageFor(st.viewer, { titleId: st.titleId }, png(1), {
      store,
    });
    expect(again.mediaId).toBe(first.mediaId);
    expect(first.imageSrc).toBe(`/automater/tema/bild/${first.mediaId}`);
    const second = await uploadKioskPackImageFor(st.viewer, { titleId: st.titleId }, png(2), {
      store,
    });
    expect(second.mediaId).not.toBe(first.mediaId);
    const live = await asPostgres((tx) =>
      rows<{ id: string }>(
        tx,
        sql`select id::text as id from public.kiosk_media
            where organization_id = ${st.orgId}::uuid and archived_at is null`,
      ),
    );
    expect(live.map((r) => r.id)).toEqual([second.mediaId]);
    expect([...store.files.keys()].every((p) => p.startsWith(`${st.orgId}/`))).toBe(true);

    const img = await readKioskMediaFor(st.viewer, second.mediaId, { store });
    expect(img?.type).toBe("image/png");
    expect(Array.from(img!.bytes)).toEqual(Array.from(png(2)));

    const other = await setup("TM7", { pair: false });
    expect(await readKioskMediaFor(other.viewer, second.mediaId, { store })).toBeNull();
    const refiller = await createMember(st.orgId, "refiller");
    await expect(
      readKioskMediaFor(await viewerFor(refiller, st.orgId), second.mediaId, { store }),
    ).rejects.toThrow(/behörighet/);

    // En bild byter aldrig fil.
    const changed = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.kiosk_media set sha256 = ${"a".repeat(64)}
                       where id = ${second.mediaId}::uuid`),
      ),
    );
    expect(changed.ok).toBe(false);
  });
});

describe("tema: skicka till automaten och kopiera", () => {
  it("förhandsvisning, publicering och automatens config med egna bildadresser", async () => {
    const st = await setup("TM8");
    const fake = st.fake!;
    const store = memoryStore();

    // Inget sparat tema: hinder i förhandsvisningen.
    const none = await previewThemePublishFor(st.viewer, st.machineId);
    expect(none.blocking).toBe("Spara temat först.");

    const up = await uploadKioskPackImageFor(st.viewer, { titleId: st.titleId }, png(7), { store });
    const t = defaultTheme();
    t.colors.accent = "#FF0055AA";
    t.hero.banners[0]!.packs = [st.titleId];
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t,
      idempotencyKey: key(),
    });

    const preview = await previewThemePublishFor(st.viewer, st.machineId);
    expect(preview.blocking).toBeNull();
    expect(preview.lines).toContain("Skärmens tema skickas.");
    const done = await publishThemeFor(st.viewer, st.machineId, {
      fingerprint: preview.fingerprint,
      idempotencyKey: preview.idempotencyKey,
    });
    expect(done.revision).toBe(preview.revision);

    const [action] = await asPostgres((tx) =>
      rows<{ reason: string }>(
        tx,
        sql`select reason from public.kiosk_configs
            where organization_id = ${st.orgId}::uuid and machine_id = ${st.machineId}::uuid
            order by revision desc limit 1`,
      ),
    );
    expect(action!.reason).toBe("theme");

    const cfg = await fake.pullConfig();
    expect(cfg.status).toBe(200);
    const theme = cfg.body.theme as unknown as ConfigTheme;
    expect(theme.colors.accent).toBe("#FF0055AA");
    expect(theme.themeId).toEqual(expect.any(String));
    expect(theme.hero.banners[0]!.packs).toHaveLength(1);
    const url = theme.hero.banners[0]!.packs[0]!;
    // Publiceringen läser bildadressen med processens miljö (lokal lagring i testerna):
    // appens egen bildväg för bilden, aldrig public/packs.
    expect(url).toMatch(new RegExp(`/automater/tema/bild/${up.mediaId}$`));
    expect(url).not.toContain("/packs/");
    expect(theme.images).toEqual([
      { url, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), contentType: "image/png" },
    ]);
    // Bannrar utan egna pack skickas tomma (automaten tar sina pack i lager).
    expect(theme.hero.banners[1]!.packs).toEqual([]);

    // Sidan: skickat.
    const ack = await fake.ack(Number(cfg.body.revision), String(cfg.body.fingerprint));
    expect(ack.status).toBe(200);
    const page = await loadThemePage(st.viewer, "TM8");
    expect(page?.kind === "ready" && page.upToDate).toBe(true);
    expect(page?.kind === "ready" && page.sent?.ackedAt).toBeTruthy();

    // Samma tema igen: inget nytt att skicka.
    const same = await previewThemePublishFor(st.viewer, st.machineId);
    expect(same.blocking).toMatch(/Inget nytt att skicka/);

    // Ett nytt sparat tema: sidan säger att det inte är skickat.
    t.tagline.sv = "Nytt";
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t,
      idempotencyKey: key(),
    });
    const page2 = await loadThemePage(st.viewer, "TM8");
    expect(page2?.kind === "ready" && page2.upToDate).toBe(false);
    const next = await previewThemePublishFor(st.viewer, st.machineId);
    expect(next.lines).toContain("Skärmens tema uppdateras.");
  });

  it("stopp och beslut tar den publicerade versionen: varken utkastets tema eller priser följer med", async () => {
    const st = await setup("TM9");
    const fake = st.fake!;
    const t1 = defaultTheme();
    t1.colors.accent = "#FF112233";
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t1,
      idempotencyKey: key(),
    });
    const p1 = await previewThemePublishFor(st.viewer, st.machineId);
    await publishThemeFor(st.viewer, st.machineId, {
      fingerprint: p1.fingerprint,
      idempotencyKey: p1.idempotencyKey,
    });
    const sent = await fake.pullConfig();
    expect((sent.body.theme as unknown as ConfigTheme).colors.accent).toBe("#FF112233");

    // Utkast: ett nytt tema sparas och priset ändras, inget skickas.
    const t2 = defaultTheme();
    t2.colors.accent = "#FF445566";
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: t2,
      idempotencyKey: key(),
    });
    const [slot] = await asPostgres((tx) =>
      rows<{ id: string }>(
        tx,
        sql`select id::text as id from public.kiosk_slots
            where organization_id = ${st.orgId}::uuid and machine_id = ${st.machineId}::uuid and slot_code = 'A1'`,
      ),
    );
    await saveKioskSlotsFor(st.viewer, {
      machineId: st.machineId,
      rows: [
        { slotId: slot!.id, titleId: st.titleId, priceOre: 7900, capacity: 10, hidden: false },
      ],
    });

    // Ett stopp och ett beslut: temat och priset är de skickade, stoppet följer med.
    await setSlotStoppedFor(
      st.viewer,
      { machineId: st.machineId, slotId: slot!.id, idempotencyKey: key() },
      true,
    );
    await publishKioskConfig(db(), {
      orgId: st.orgId,
      machineId: st.machineId,
      reason: "decision",
      actorId: null,
    });
    const after = await fake.pullConfig(Number(sent.body.revision));
    const slots = after.body.slots as unknown as {
      code: string;
      priceOre: number;
      stopped: boolean;
    }[];
    expect(Number(after.body.revision)).toBeGreaterThan(Number(sent.body.revision));
    expect((after.body.theme as unknown as ConfigTheme).colors.accent).toBe("#FF112233");
    expect(after.body.theme).toEqual(sent.body.theme);
    expect(slots).toEqual([expect.objectContaining({ code: "A1", priceOre: 6900, stopped: true })]);
    const page = await loadThemePage(st.viewer, "TM9");
    expect(page?.kind === "ready" && page.upToDate).toBe(false);

    // Styrning → Skicka: priset följer med, temat är fortfarande det skickade.
    await publishKioskConfig(db(), {
      orgId: st.orgId,
      machineId: st.machineId,
      reason: "planogram",
      actorId: null,
    });
    const planogram = await fake.pullConfig(Number(after.body.revision));
    expect((planogram.body.slots as unknown as { priceOre: number }[])[0]!.priceOre).toBe(7900);
    expect((planogram.body.theme as unknown as ConfigTheme).colors.accent).toBe("#FF112233");

    // Tema → Skicka: först nu byts temat.
    const p2 = await previewThemePublishFor(st.viewer, st.machineId);
    await publishThemeFor(st.viewer, st.machineId, {
      fingerprint: p2.fingerprint,
      idempotencyKey: p2.idempotencyKey,
    });
    const themed = await fake.pullConfig(Number(planogram.body.revision));
    expect((themed.body.theme as unknown as ConfigTheme).colors.accent).toBe("#FF445566");
  });

  it("kopiera från en annan automat (loggas)", async () => {
    const st = await setup("TM9");
    const other = await addMachine(st, "TM9B");
    const t = defaultTheme();
    t.tagline.sv = "Från B";
    // Den andra automaten har fack (Egen app) så att dess tema kan sparas.
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr, motor_slot, capacity)
                     values (${st.orgId}::uuid, ${other}::uuid, 'A1', 1, 1, 10)`),
    );
    await saveKioskThemeFor(st.viewer, { machineId: other, theme: t, idempotencyKey: key() });
    const page = await loadThemePage(st.viewer, "TM9");
    if (page?.kind !== "ready") throw new Error("ej redo");
    expect(page.copyFrom.map((c) => c.code)).toEqual(["TM9B"]);
    const src = page.copyFrom[0]!;
    await saveKioskThemeFor(st.viewer, {
      machineId: st.machineId,
      theme: src.theme,
      copiedFrom: src.machineId,
      idempotencyKey: key(),
    });
    expect(
      ((await themeRow(st.orgId, st.machineId)).theme.tagline as Record<string, string>).sv,
    ).toBe("Från B");
    const [log] = await asPostgres((tx) =>
      rows<{ request: Record<string, unknown> }>(
        tx,
        sql`select request from public.kiosk_actions
            where organization_id = ${st.orgId}::uuid and machine_id = ${st.machineId}::uuid and kind = 'theme'
            order by created_at desc limit 1`,
      ),
    );
    expect(log!.request).toEqual({ saved: true, copiedFrom: "TM9B" });
  });
});
