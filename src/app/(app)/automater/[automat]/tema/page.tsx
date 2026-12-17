import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { wallClockIn } from "@/components/shell/period-state";
import { ButtonLink } from "@/components/v2/button";
import { Notice } from "@/components/v2/notice";
import { V2Page } from "@/components/v2/shell/page";
import { formatDateTime } from "@/lib/format";
import { DEMO_MESSAGES } from "@/server/demo/guard";
import { loadThemePage, type ThemePageData } from "@/server/kiosk/theme";

import { currentViewer } from "../../_lib/session";
import { ThemeEditor } from "./_components/theme-editor";

import "../../../drift/_components/ops.css";
import "./tema.css";

export const metadata: Metadata = { title: "Tema" };

type Params = Promise<{ automat: string }>;

function statusText(data: Extract<ThemePageData, { kind: "ready" }>, tz: string): string {
  const now = wallClockIn(new Date(), tz);
  const when = (at: string) => formatDateTime(wallClockIn(new Date(at), tz), { now });
  if (!data.saved)
    return "Automaten använder sitt eget standardtema. Spara ett tema här för att ändra det.";
  const savedAt = `Sparat ${when(data.saved.updatedAt)}.`;
  if (data.upToDate && data.sent) {
    return data.sent.ackedAt
      ? `${savedAt} Skickat i version ${data.sent.revision}, som automaten har tagit emot.`
      : `${savedAt} Skickat i version ${data.sent.revision}; automaten har inte hämtat den än.`;
  }
  return `${savedAt} Inte skickat till automaten än.`;
}

/**
 * Tema för en automat med Egen app: skärmens färger, hörn, texter, bannrar och vilobild med en
 * förhandsvisning (9:16). Ett tema per automat; det kan kopieras från en annan automat.
 * Ägare och admin ändrar och skickar, läsaren ser; andra får 404.
 */
export default async function TemaPage({ params }: { params: Params }) {
  const { automat } = await params;
  const viewer = await currentViewer();
  const data = await loadThemePage(viewer, decodeURIComponent(automat));
  if (!data) notFound();
  const { machine } = data;
  const base = `/automater/${encodeURIComponent(machine.code.toLowerCase())}`;
  const tz = viewer.organization.timezone;

  const crumb = (
    <nav aria-label="Brödsmulor" className="ops-bar max-[900px]:hidden">
      <Link href={base} className="ops-link text-v2-mute">
        <span aria-hidden>← </span>
        {machine.code}
      </Link>
      <Link href={`${base}/styrning`} className="ops-link text-v2-mute">
        Styrning
      </Link>
    </nav>
  );

  if (data.kind !== "ready") {
    return (
      <V2Page title="Tema" date={`${machine.code} · ${machine.name}`}>
        <div className="v2-stack">
          {crumb}
          <Notice
            tone="info"
            title={
              data.kind === "demo"
                ? DEMO_MESSAGES.integrations
                : `${machine.code} har ingen Egen app.`
            }
            action={
              data.kind === "not_paired" && data.canEdit ? (
                <ButtonLink href="/datakallor" size="sm" touch>
                  Datakällor
                </ButtonLink>
              ) : undefined
            }
          />
        </div>
      </V2Page>
    );
  }

  return (
    <V2Page
      title="Tema"
      date={`${machine.code} · ${machine.name}`}
      contact={{ at: data.deviceSeenAt }}
    >
      <div className="v2-stack">
        {crumb}
        {data.errors.map((e) => (
          <Notice key={e} tone="critical" title={e} />
        ))}
        <ThemeEditor
          machineId={machine.id}
          code={machine.code}
          canEdit={data.canEdit}
          initial={data.theme}
          saved={data.saved !== null}
          status={statusText(data, tz)}
          slots={data.slots}
          titles={data.titles}
          copyFrom={data.copyFrom}
        />
      </div>
    </V2Page>
  );
}
