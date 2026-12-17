/**
 * Egen app (20270110000100_automat_enheter.sql): en datakälla, en automat hos källan, en
 * enhet (en nyskapad P-256-nyckel), ett fack med titel och pris, ett godkänt pris, styrningen, en version,
 * ett kommando, en åtgärd, en händelse, ett köp och ett köps fack, ett tema och en packbild,
 * ett stickprov av livstecknet, ett fjärrkommando, en appversion och ett byte, så att varje kiosk-tabell har en rad per
 * organisation i isoleringstesterna. Bara låtsasdata.
 */
import { generateKeyPairSync, createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { asPostgres, one, type TenantFixture } from "./helpers";

export interface KioskFixture {
  dataSourceId: string;
  sourceMachineId: string;
  deviceId: string;
  slotId: string;
}

/** En ny P-256-nyckel (SPKI DER) och dess fingeravtryck. */
export function newKioskKey(): { spki: Buffer; fingerprint: string } {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { spki, fingerprint: createHash("sha256").update(spki).digest("hex") };
}

export async function seedKiosk(f: TenantFixture): Promise<KioskFixture> {
  return asPostgres(async (tx) => {
    const { id: source } = await one<{ id: string }>(
      tx,
      sql`select private.kiosk_ensure_source(${f.orgId}::uuid)::text as id`,
    );
    const { id: sm } = await one<{ id: string }>(
      tx,
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, machine_id)
          values (${f.orgId}::uuid, ${source}::uuid, ${f.machineId}, 'Egen app fixtur',
            ${f.machineId}::uuid)
          returning id::text as id`,
    );
    const key = newKioskKey();
    const { id: device } = await one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id,
            machine_id, public_key, key_fingerprint, label, confirmed_at, app_version, mode,
            last_seq, applied_revision)
          values (${f.orgId}::uuid, ${source}::uuid, ${sm}::uuid, ${f.machineId}::uuid,
            ${key.spki}, ${key.fingerprint}, 'Fixturenhet', now(), '1.0.0', 'SIMULATOR', 1, 1)
          returning id::text as id`,
    );
    const { id: slot } = await one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr,
            motor_slot, title_id, capacity, quantity, quantity_at, count_status, count_reason)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'A1', 1, 1, ${f.titleId}::uuid, 10, 4,
            now(), 'raknat', 'manuell')
          returning id::text as id`,
    );
    await tx.execute(
      sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, ${slot}::uuid, 6900)`,
    );
    await tx.execute(
      sql`insert into public.kiosk_price_acks (organization_id, machine_id, slot_code, title_id,
            price_ore)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'A1', ${f.titleId}::uuid, 6900)`,
    );
    // Steg 4 (20270110000400_automat_tema.sql): automatens tema och en egen packbild.
    const { id: theme } = await one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_themes (organization_id, machine_id, name, theme)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'Fixturtema', '{"colors":{}}'::jsonb)
          returning id::text as id`,
    );
    const sha = createHash("sha256").update(`fixtur-${f.orgId}`).digest("hex");
    await tx.execute(
      sql`insert into public.kiosk_media (organization_id, title_id, content_type, byte_size, sha256,
            storage_path)
          values (${f.orgId}::uuid, ${f.titleId}::uuid, 'image/png', 12, ${sha},
            ${`${f.orgId}/${sha}.png`})`,
    );
    await tx.execute(
      sql`insert into public.kiosk_machine_controls (organization_id, machine_id, theme_id)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, ${theme}::uuid)`,
    );
    await tx.execute(
      sql`insert into public.kiosk_configs (organization_id, machine_id, revision, body,
            fingerprint, reason)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 1, '{"schema":1}'::jsonb,
            ${"0".repeat(64)}, 'pairing')`,
    );
    await tx.execute(
      sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
            quantity, expected_quantity, expires_at, from_location_id, idempotency_key)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, ${slot}::uuid, 'refill', 3, 4,
            now() + interval '1 day', ${f.centralLocationId}::uuid,
            ${`fixtur-${device.slice(0, 8)}`})`,
    );
    await tx.execute(
      sql`insert into public.kiosk_actions (organization_id, machine_id, kind, idempotency_key,
            status)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'publish',
            ${`fixtur:${device}`}, 'ok')`,
    );
    await tx.execute(
      sql`insert into public.kiosk_events (organization_id, device_id, machine_id, seq, event_id,
            kind, occurred_at, payload, projected_at)
          values (${f.orgId}::uuid, ${device}::uuid, ${f.machineId}::uuid, 1, gen_random_uuid(),
            'count', now(), '{"slot":"A1","quantity":4}'::jsonb, now())`,
    );
    // Steg 3 (20270110000300_automat_forsaljning.sql): ett köp och vilket fack en order kom
    // från (fixturens befintliga order; bara låtsasdata).
    const { id: incident } = await one<{ id: string }>(
      tx,
      sql`insert into public.incidents (organization_id, machine_id, kind, started_at, description)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'refund', now(), 'Fixturåterbetalning')
          returning id::text as id`,
    );
    const { id: attempt } = await one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_vend_attempts (organization_id, machine_id, device_id, order_ref,
            reference, started_at, finished_at, result, mode, paid_ore, items, import_id,
            decision, decided_at, decision_origin, decision_refund_ore, incident_id, decision_acked_at)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, ${device}::uuid, ${`fixtur-${device}`},
            'FIXTUR', now() - interval '1 minute', now(), 'NEEDS_REVIEW', 'REAL', 6900,
            '[{"code":"A1","name":"Fixturpack","priceOre":6900,"result":"UNCERTAIN"}]'::jsonb,
            ${f.importId}::uuid, 'REFUND_APPROVED', now(), 'web', 6900, ${incident}::uuid, now())
          returning id::text as id`,
    );
    if (f.orderIds[0]) {
      await tx.execute(
        sql`insert into public.kiosk_order_slots (organization_id, order_id, vend_attempt_id,
              slot_code, item_index)
            values (${f.orgId}::uuid, ${f.orderIds[0]}::uuid, ${attempt}::uuid, 'A1', 0)
            on conflict do nothing`,
      );
    }
    // Synk del B (20270112000000–0200): ett stickprov av livstecknet, ett fjärrkommando, en
    // appversion och ett byte.
    await tx.execute(
      sql`insert into public.kiosk_heartbeats (organization_id, device_id, machine_id, at, version_code)
          values (${f.orgId}::uuid, ${device}::uuid, ${f.machineId}::uuid, now(), 1)`,
    );
    await tx.execute(
      sql`insert into public.kiosk_device_commands (organization_id, machine_id, device_id, kind,
            expires_at, idempotency_key)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, ${device}::uuid, 'sync_now',
            now() + interval '10 minutes', ${`cmd:fixtur-${device.slice(0, 8)}`})`,
    );
    const apkSha = createHash("sha256").update(`apk-${f.orgId}`).digest("hex");
    const { id: release } = await one<{ id: string }>(
      tx,
      sql`insert into public.kiosk_app_releases (organization_id, version_code, version_name,
            package_name, sha256, size_bytes, signer_sha256, storage_path)
          values (${f.orgId}::uuid, 2, '0.2.0', 'se.binderlab.automat', ${apkSha}, 1234,
            ${"a".repeat(64)}, ${`${f.orgId}/fixtur.apk`})
          returning id::text as id`,
    );
    await tx.execute(
      sql`insert into public.kiosk_app_rollouts (organization_id, release_id, machine_id,
            idempotency_key)
          values (${f.orgId}::uuid, ${release}::uuid, ${f.machineId}::uuid,
            ${`rollout:fixtur-${device.slice(0, 8)}`})`,
    );
    return { dataSourceId: source, sourceMachineId: sm, deviceId: device, slotId: slot };
  });
}
