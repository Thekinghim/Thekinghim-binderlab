import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { V2Page } from "@/components/v2/shell/page";
import { loadAppVersionsPage } from "@/server/kiosk/releases";

import { currentViewer } from "../_lib/session";
import { AppVersions } from "./_components/app-versions";

import "../[automat]/styrning/styrning.css";

export const metadata: Metadata = { title: "Appversioner" };

/**
 * Appversioner för Egen app: ladda upp en ny APK, se versionen och signeraren och godkänn den
 * för en automat. Automaten installerar mellan 03 och 05 när ingen handlar och går tillbaka
 * till förra versionen om den nya inte startar. Ägare och admin ändrar, läsaren ser.
 */
export default async function AppVersionerPage() {
  const viewer = await currentViewer();
  const data = await loadAppVersionsPage(viewer);
  if (!data) notFound();
  return (
    <V2Page title="Appversioner" date="Egen app">
      <AppVersions data={data} timeZone={viewer.organization.timezone} />
    </V2Page>
  );
}
