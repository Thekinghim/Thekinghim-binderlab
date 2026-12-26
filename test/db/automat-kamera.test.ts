/**
 * Kameralänken per automat (20270122000000_automat_kamera.sql): ägaren sparar, ändrar och tar
 * bort den, en ändring utan fältet rör den inte, och läsaren och påfyllaren får den aldrig.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { loadCameraUrlFor, updateMachineFor } from "@/app/(app)/automater/_lib/service";
import * as s from "@/db/schema";
import { listOrganizationsFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

import {
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
  settle,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

const URL_A = "https://kamera.example.com/#/login";
let owner: Viewer;
let reader: Viewer;
let refiller: Viewer;
let machineId: string;

beforeAll(async () => {
  const user = await createUser(`kamera-${uniqueSuffix()}@test.binderlab.se`);
  const orgId = await createOrg(user, `Kamera ${uniqueSuffix()}`);
  const viewerFor = async (u: TestUser): Promise<Viewer> => {
    const who = { userId: u.id, email: u.email };
    const organization = (await listOrganizationsFor(who)).find((o) => o.id === orgId)!;
    return { user: who, organization };
  };
  owner = await viewerFor(user);
  reader = await viewerFor(await createMember(orgId, "viewer"));
  refiller = await viewerFor(await createMember(orgId, "refiller"));
  machineId = await asUser(user, async (tx) => {
    const [m] = await tx
      .insert(s.machines)
      .values({ organizationId: orgId, code: "BL-001", name: "A", activeFrom: "2025-01-01" })
      .returning();
    return m!.id;
  });
});

const save = (v: Viewer, cameraUrl?: string) =>
  updateMachineFor(v, { machineId, name: "A", activeFrom: "2025-01-01", cameraUrl });

describe("kameralänken", () => {
  it("sparas, ligger kvar när fältet utelämnas och tas bort när det är tomt", async () => {
    expect(await loadCameraUrlFor(owner, machineId)).toBeNull();
    expect(await save(owner, URL_A)).toMatchObject({ ok: true });
    expect(await save(owner)).toMatchObject({ ok: true });
    expect(await loadCameraUrlFor(owner, machineId)).toBe(URL_A);
    expect(await save(owner, "")).toMatchObject({ ok: true });
    expect(await loadCameraUrlFor(owner, machineId)).toBeNull();
  });

  it("läsaren och påfyllaren får den inte och kan inte ändra den", async () => {
    await save(owner, URL_A);
    for (const v of [reader, refiller]) {
      expect(await loadCameraUrlFor(v, machineId)).toBeNull();
      expect(await save(v, "https://annan.example.com")).toMatchObject({ ok: false });
    }
    expect(await loadCameraUrlFor(owner, machineId)).toBe(URL_A);
  });

  it("osäkra adresser stoppas i formuläret och i databasen", async () => {
    for (const bad of [
      "http://kamera.example.com",
      "javascript:alert(1)",
      "https://namn:hemligt@kamera.example.com",
      "https://kamera",
    ]) {
      expect(await save(owner, bad), bad).toMatchObject({ ok: false });
    }
    const direct = await settle(
      db().execute(
        sql`update public.machines set camera_url = 'javascript:alert(1)' where id = ${machineId}::uuid`,
      ),
    );
    expect(direct).toMatchObject({ ok: false, code: "23514" });
    expect(await loadCameraUrlFor(owner, machineId)).toBe(URL_A);
  });
});
