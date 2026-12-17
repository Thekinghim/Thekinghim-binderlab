/**
 * Egen app i databasen (20270110000100_automat_enheter.sql): RPC:erna för kopplingskod,
 * bekräftelse och spärr (bara ägare och admin, aldrig i en demo), koden gäller en gång och i
 * 15 minuter, en levande enhet per automat, skydden på enheten (BL141/BL142), append-only på
 * versionerna (BL143), nonce och seq unika per enhet, och nyckelkoden lika i SQL och TS.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { keyCodeOf, sha256Hex } from "../../src/server/kiosk/signature";

import {
  asPostgres,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  one,
  rows,
  type TestUser,
} from "./helpers";
import { newKioskKey } from "./kiosk-fixture";

vi.mock("server-only", () => ({}));

interface Org {
  owner: TestUser;
  orgId: string;
  machineId: string;
  sourceId: string;
  smId: string;
}

async function makeOrg(code = "T-01"): Promise<Org> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Testautomat", activeFrom: "2026-01-01" })
      .returning(),
  );
  const { sourceId, smId } = await asPostgres(async (tx) => {
    const { id } = await one<{ id: string }>(
      tx,
      sql`select private.kiosk_ensure_source(${orgId}::uuid)::text as id`,
    );
    const sm = await one<{ id: string }>(
      tx,
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, machine_id)
          values (${orgId}::uuid, ${id}::uuid, ${machine!.id}, 'x', ${machine!.id}::uuid)
          returning id::text as id`,
    );
    return { sourceId: id, smId: sm.id };
  });
  return { owner, orgId, machineId: machine!.id, sourceId, smId };
}

async function insertDevice(o: Org, opts: { confirmed?: boolean } = {}) {
  const key = newKioskKey();
  const { id } = await asPostgres((tx) =>
    one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id,
            machine_id, public_key, key_fingerprint, confirmed_at)
          values (${o.orgId}::uuid, ${o.sourceId}::uuid, ${o.smId}::uuid, ${o.machineId}::uuid,
            ${key.spki}, ${key.fingerprint}, ${opts.confirmed ? sql`now()` : sql`null`})
          returning id::text as id`,
    ),
  );
  return { id, fingerprint: key.fingerprint };
}

const hash = (code: string) => sha256Hex(`binderlab-automat-pair:${code}`);

describe("kiosk_create_pairing_code", () => {
  let o: Org;
  beforeAll(async () => {
    o = await makeOrg();
  });

  it("bara ägare och admin; påfyllare och läsare får 42501", async () => {
    const admin = await createMember(o.orgId, "admin");
    const refiller = await createMember(o.orgId, "refiller");
    const viewer = await createMember(o.orgId, "viewer");
    for (const u of [refiller, viewer]) {
      const r = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(
            sql`select public.kiosk_create_pairing_code(${o.orgId}::uuid, ${o.machineId}::uuid, ${hash("AAAAAAAA")})`,
          ),
        ),
      );
      expect(r.ok ? null : r.code).toBe("42501");
    }
    const ok = await asUser(admin, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_create_pairing_code(${o.orgId}::uuid, ${o.machineId}::uuid, ${hash("AAAAAAAB")})`,
        ),
      ),
    );
    expect(ok.ok).toBe(true);
  });

  it("ersätter en äldre oanvänd kod, gäller i 15 minuter och loggas", async () => {
    await asUser(o.owner, (tx) =>
      tx.execute(
        sql`select public.kiosk_create_pairing_code(${o.orgId}::uuid, ${o.machineId}::uuid, ${hash("BBBBBBBB")})`,
      ),
    );
    const codes = await asPostgres((tx) =>
      rows<{ code_hash: string; minutes: number }>(
        tx,
        sql`select code_hash, round(extract(epoch from expires_at - now()) / 60)::int as minutes
            from private.kiosk_pairing_codes where organization_id = ${o.orgId}::uuid`,
      ),
    );
    expect(codes.map((c) => c.code_hash)).toEqual([hash("BBBBBBBB")]);
    expect(codes[0]!.minutes).toBe(15);
    const actions = await asPostgres((tx) =>
      rows(
        tx,
        sql`select 1 from public.kiosk_actions where organization_id = ${o.orgId}::uuid and kind = 'pair_code'`,
      ),
    );
    expect(actions.length).toBeGreaterThanOrEqual(1);
  });

  it("vägrar en automat med en levande enhet (BL145) och en ogiltig hash", async () => {
    const other = await makeOrg("T-02");
    await insertDevice(other);
    const r = await asUser(other.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_create_pairing_code(${other.orgId}::uuid, ${other.machineId}::uuid, ${hash("CCCCCCCC")})`,
        ),
      ),
    );
    expect(r.ok ? null : r.code).toBe("BL145");
    const bad = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_create_pairing_code(${o.orgId}::uuid, ${o.machineId}::uuid, 'inte-en-hash')`,
        ),
      ),
    );
    expect(bad.ok ? null : bad.code).toBe("22023");
  });

  it("vägrar i en demo (BL092) och för en annan organisations automat", async () => {
    const demo = await makeOrg("D-01");
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.organizations set is_demo = true where id = ${demo.orgId}::uuid`,
      ),
    );
    const r = await asUser(demo.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_create_pairing_code(${demo.orgId}::uuid, ${demo.machineId}::uuid, ${hash("DDDDDDDD")})`,
        ),
      ),
    );
    expect(r.ok ? null : r.code).toBe("BL092");
    const cross = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_create_pairing_code(${demo.orgId}::uuid, ${demo.machineId}::uuid, ${hash("EEEEEEEE")})`,
        ),
      ),
    );
    expect(cross.ok ? null : cross.code).toBe("42501");
  });

  it("anon och klienter kommer inte åt kodtabellen", async () => {
    const r = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) => sp.execute(sql`select * from private.kiosk_pairing_codes`)),
    );
    expect(r.ok).toBe(false);
  });
});

describe("kiosk_confirm_device och kiosk_revoke_device", () => {
  it("bekräftar med rätt nyckelkod (BL144 annars), en gång", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o);
    const wrong = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.kiosk_confirm_device(${o.orgId}::uuid, ${d.id}::uuid, 'ZZZZZZ')`,
        ),
      ),
    );
    // Nyckelkoden kan råka vara ZZZZZZ i 1 av 2^30 fall.
    if (keyCodeOf(d.fingerprint) !== "ZZZZZZ") expect(wrong.ok ? null : wrong.code).toBe("BL144");
    const code = keyCodeOf(d.fingerprint);
    const spaced = `${code.slice(0, 3).toLowerCase()}-${code.slice(3)}`;
    const first = await asUser(o.owner, (tx) =>
      one<{ r: boolean }>(
        tx,
        sql`select public.kiosk_confirm_device(${o.orgId}::uuid, ${d.id}::uuid, ${spaced}) as r`,
      ),
    );
    expect(first.r).toBe(true);
    const again = await asUser(o.owner, (tx) =>
      one<{ r: boolean }>(
        tx,
        sql`select public.kiosk_confirm_device(${o.orgId}::uuid, ${d.id}::uuid, ${code}) as r`,
      ),
    );
    expect(again.r).toBe(false);
  });

  it("påfyllaren och läsaren kan varken bekräfta eller spärra", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o);
    for (const role of ["refiller", "viewer"] as const) {
      const u = await createMember(o.orgId, role);
      const c = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(
            sql`select public.kiosk_confirm_device(${o.orgId}::uuid, ${d.id}::uuid, ${keyCodeOf(d.fingerprint)})`,
          ),
        ),
      );
      expect(c.ok ? null : c.code).toBe("42501");
      const r = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(sql`select public.kiosk_revoke_device(${o.orgId}::uuid, ${d.id}::uuid)`),
        ),
      );
      expect(r.ok ? null : r.code).toBe("42501");
    }
  });

  it("spärren går inte att ångra (BL141) och loggas", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o, { confirmed: true });
    const r = await asUser(o.owner, (tx) =>
      one<{ r: boolean }>(
        tx,
        sql`select public.kiosk_revoke_device(${o.orgId}::uuid, ${d.id}::uuid) as r`,
      ),
    );
    expect(r.r).toBe(true);
    const undo = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.kiosk_devices set revoked_at = null where id = ${d.id}::uuid`),
      ),
    );
    expect(undo.ok ? null : undo.code).toBe("BL141");
    const logged = await asPostgres((tx) =>
      rows(
        tx,
        sql`select actor_role from public.kiosk_actions
            where organization_id = ${o.orgId}::uuid and kind = 'revoke'`,
      ),
    );
    expect(logged).toEqual([{ actor_role: "owner" }]);
  });
});

describe("skydden på tabellerna", () => {
  it("en kopplad enhets nyckel och automat ändras aldrig (BL141), inte ens av systemet", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o);
    const r = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_devices set key_fingerprint = ${"a".repeat(64)} where id = ${d.id}::uuid`,
        ),
      ),
    );
    expect(r.ok ? null : r.code).toBe("BL141");
  });

  it("klienten kan inte bekräfta själv eller ändra serverns fält (BL142/42501)", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o);
    const confirm = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_devices set confirmed_at = now() where id = ${d.id}::uuid`,
        ),
      ),
    );
    expect(confirm.ok).toBe(false);
    const insert = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id,
                machine_id, public_key, key_fingerprint)
              values (${o.orgId}::uuid, ${o.sourceId}::uuid, ${o.smId}::uuid, ${o.machineId}::uuid,
                ${newKioskKey().spki}, ${"b".repeat(64)})`,
        ),
      ),
    );
    expect(insert.ok).toBe(false);
    const label = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.kiosk_devices set label = 'Ny' where id = ${d.id}::uuid`),
      ),
    );
    expect(label.ok).toBe(true);
  });

  it("klienten skriver aldrig fackets antal (BL142)", async () => {
    const o = await makeOrg();
    const r = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr,
                motor_slot, quantity)
              values (${o.orgId}::uuid, ${o.machineId}::uuid, 'A1', 1, 1, 5)`,
        ),
      ),
    );
    expect(r.ok).toBe(false);
    const ok = await asUser(o.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr, motor_slot)
              values (${o.orgId}::uuid, ${o.machineId}::uuid, 'A1', 1, 1)`,
        ),
      ),
    );
    expect(ok.ok).toBe(true);
  });

  it("en publicerad version ändras inte, bara kvittensen (BL143)", async () => {
    const o = await makeOrg();
    const { id } = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`insert into public.kiosk_configs (organization_id, machine_id, revision, body, fingerprint, reason)
            values (${o.orgId}::uuid, ${o.machineId}::uuid, 1, '{}'::jsonb, ${"0".repeat(64)}, 'pairing')
            returning id::text as id`,
      ),
    );
    const body = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_configs set body = '{"x":1}'::jsonb where id = ${id}::uuid`,
        ),
      ),
    );
    expect(body.ok ? null : body.code).toBe("BL143");
    const ack = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_configs set acked_at = now(), ack_status = 'applied' where id = ${id}::uuid`,
        ),
      ),
    );
    expect(ack.ok).toBe(true);
    const del = await asPostgres((tx) =>
      attempt(tx, (sp) => sp.execute(sql`delete from public.kiosk_configs where id = ${id}::uuid`)),
    );
    expect(del.ok).toBe(false);
  });

  it("nonce och seq är unika per enhet", async () => {
    const o = await makeOrg();
    const d = await insertDevice(o, { confirmed: true });
    const nonce = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into private.kiosk_nonces (device_id, nonce, expires_at)
              values (${d.id}::uuid, 'n-1234567890abcdef', now() + interval '10 minutes'),
                     (${d.id}::uuid, 'n-1234567890abcdef', now() + interval '10 minutes')`,
        ),
      ),
    );
    expect(nonce.ok ? null : nonce.code).toBe("23505");
    const seq = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.kiosk_events (organization_id, device_id, machine_id, seq, event_id, kind, occurred_at, payload)
              values (${o.orgId}::uuid, ${d.id}::uuid, ${o.machineId}::uuid, 1, gen_random_uuid(), 'fault', now(), '{}'::jsonb),
                     (${o.orgId}::uuid, ${d.id}::uuid, ${o.machineId}::uuid, 1, gen_random_uuid(), 'fault', now(), '{}'::jsonb)`,
        ),
      ),
    );
    expect(seq.ok ? null : seq.code).toBe("23505");
  });

  it("påfyllaren ser fack och styrning men inte enheter, priser eller händelser", async () => {
    const o = await makeOrg();
    await insertDevice(o, { confirmed: true });
    const refiller = await createMember(o.orgId, "refiller");
    const seen = await asUser(refiller, async (tx) => ({
      devices: (await rows(tx, sql`select id from public.kiosk_devices`)).length,
      prices: (await rows(tx, sql`select id from public.kiosk_slot_prices`)).length,
      events: (await rows(tx, sql`select id from public.kiosk_events`)).length,
      configs: (await rows(tx, sql`select id from public.kiosk_configs`)).length,
    }));
    expect(seen).toEqual({ devices: 0, prices: 0, events: 0, configs: 0 });
  });
});

describe("nyckelkoden", () => {
  it("är samma i SQL (private.kiosk_key_code) och TS (keyCodeOf)", async () => {
    const fps = [
      "0".repeat(64),
      "f".repeat(64),
      ...Array.from({ length: 20 }, () => newKioskKey().fingerprint),
    ];
    const sqlCodes = await asPostgres((tx) =>
      rows<{ code: string }>(
        tx,
        sql`select private.kiosk_key_code(fp) as code
            from unnest(${`{${fps.join(",")}}`}::text[]) with ordinality as t(fp, n) order by n`,
      ),
    );
    expect(sqlCodes.map((r) => r.code)).toEqual(fps.map(keyCodeOf));
  });
});
