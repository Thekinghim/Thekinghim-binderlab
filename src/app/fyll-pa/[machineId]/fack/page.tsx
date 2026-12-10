import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { and, eq } from "drizzle-orm";

import { VndyLaneEditor } from "@/app/(app)/automater/[automat]/_components/vndy-lane-editor";
import { currentViewer } from "@/app/(app)/lager/_lib/session";
import * as s from "@/db/schema";
import { withUserDbFor } from "@/server/access";
import { loadOptionalContext } from "@/server/data/core";
import { LANE_SETTINGS_ROLES } from "@/server/vndy/lane-settings";
import { loadVndyLanesFor } from "@/server/vndy/lanes-view";

export const metadata: Metadata = { title: "Fack i Vndy" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Fyll på → "Ändra fack": kapacitet och räknestatus per fack i en Vndy-automat, för ägare,
 * admin och påfyllare (påfyllaren har inte automatens sida). Inga kronor för påfyllaren.
 * Övriga roller skickas tillbaka till Fyll på för automaten.
 */
export default async function FillLanesPage({
  params,
}: {
  params: Promise<{ machineId: string }>;
}) {
  const { machineId } = await params;
  if (!UUID.test(machineId)) notFound();
  const ctx = await loadOptionalContext();
  if (!ctx) redirect("/");
  if (!(LANE_SETTINGS_ROLES as readonly string[]).includes(ctx.role)) {
    redirect(`/fyll-pa/${machineId}`);
  }
  const viewer = await currentViewer();
  const machine = await withUserDbFor(viewer.user, async (tx) => {
    const [m] = await tx
      .select({ id: s.machines.id, code: s.machines.code, name: s.machines.name })
      .from(s.machines)
      .where(and(eq(s.machines.organizationId, ctx.organization.id), eq(s.machines.id, machineId)));
    return m ?? null;
  });
  if (!machine) notFound();
  const data = await loadVndyLanesFor(viewer.user, ctx.organization.id, machine.id);

  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4 px-4 pt-[max(16px,env(safe-area-inset-top))] pb-10">
      <Link
        href={`/fyll-pa/${machine.id}`}
        className="v2-btn quiet touch -ml-2.5 self-start text-v2-mute"
      >
        ← Fyll på {machine.code}
      </Link>
      <h1 className="text-v2-xl font-[650]">Fack i {machine.code}</h1>
      <p className="text-v2-sm text-v2-mute">
        Skriv hur många pack som får plats i varje fack. Då visar Fyll på när facket är fullt och
        hur många pack du ska ta med. Räknestatusen visar om antalet i facket är räknat.
      </p>
      {data && data.lanes.length > 0 ? (
        <VndyLaneEditor machineId={machine.id} lanes={data.lanes} canEdit={data.canEdit} />
      ) : (
        <p className="text-v2-sm">Automaten har inga Vndy-fack än.</p>
      )}
    </div>
  );
}
