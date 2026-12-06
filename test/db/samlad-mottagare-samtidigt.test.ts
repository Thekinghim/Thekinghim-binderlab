/**
 * Samlad butiksrapport: två utkast samtidigt (dubbeltryck, två personer) ger inte dubbla
 * mottagare för butiksägarens bolag (då skulle bolaget få mejlet två gånger). Allt är påhittat.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { listOrganizationsFor } from "@/server/access";
import { createReportFor, listRecipientsFor, type Viewer } from "@/server/reports/service";

import { db, one, type TestUser } from "./helpers";
import { seedPortalFixture, type PortalFixture } from "./portal-fixture";

let f: PortalFixture;
let ownerId: string;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

beforeAll(async () => {
  f = await seedPortalFixture();
  const o = await one<{ id: string }>(
    db(),
    sql`insert into public.store_owners
          (organization_id, legal_name, org_number, contact_name, email, invoice_email)
        values (${f.a.orgId}::uuid, 'Samtidiga Kiosker AB', '559900-1251', 'Alex Exempel',
                'alex@example.se', 'fakturor@example.se')
        returning id`,
  );
  ownerId = o.id;
  await db().execute(
    sql`update public.stores set owner_id = ${ownerId}::uuid
        where id in (${f.a.storeId}::uuid, ${f.a2.storeId}::uuid)`,
  );
}, 120_000);

describe("samlad rapport: mottagarna skapas en gång", () => {
  it("tio samtidiga utkast ger två mottagare, inte fler", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        createReportFor(owner, { type: "samlad", month: "2025-03", ownerId }),
      ),
    );
    const group = (await listRecipientsFor(owner)).filter(
      (r) => r.kind === "store_group" && r.storeOwnerId === ownerId,
    );
    expect(group.map((r) => r.email).sort()).toEqual(["alex@example.se", "fakturor@example.se"]);
  });
});
