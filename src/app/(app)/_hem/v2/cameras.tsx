import { Suspense, type ReactNode } from "react";

import { Card } from "@/components/v2/card";
import type { Viewer } from "@/server/data/core/loaders";
import { safeErrorForLog } from "@/server/errors";
import { loadSmartFor } from "@/server/kamera/smart";
import { listCamerasFor } from "@/server/kamera/store";

import { LiveView } from "../../automater/[automat]/_components/camera-live";
import { WatchFoot } from "../../automater/[automat]/_components/camera-smart";

type HemCamera = Awaited<ReturnType<typeof listCamerasFor>>[number];

/** Kamerorna att visa på Hem. Ett fel döljer bara dem. */
export async function loadHemCameras(viewer: Viewer): Promise<HemCamera[]> {
  return listCamerasFor(viewer).catch((error: unknown) => {
    console.error("[hem] Kamerorna kunde inte läsas:", safeErrorForLog(error));
    return [];
  });
}

/**
 * Livebilden från automaterna med kamera (ägarens begäran, dec. 2026). Bara ägare och admin
 * (listCamerasFor kontrollerar rollen). `children` = kortet bredvid på datorn.
 */
export function HemCameras({
  viewer,
  cameras,
  children,
}: {
  viewer: Viewer;
  cameras: readonly HemCamera[];
  children: ReactNode;
}) {
  return (
    <div className="o-cam">
      {cameras.map((c) => (
        <Card
          key={c.machineId}
          title={c.name}
          className="cam-card"
          link={{
            href: `/automater/${encodeURIComponent(c.code.toLowerCase())}`,
            label: "Automaten",
          }}
        >
          <LiveView machineId={c.machineId} name={c.name} auto />
          <Suspense fallback={null}>
            <Watch viewer={viewer} machineId={c.machineId} />
          </Suspense>
        </Card>
      ))}
      {children}
    </div>
  );
}

/** Kameravaktens läge under bilden, när den är på. */
async function Watch({ viewer, machineId }: { viewer: Viewer; machineId: string }) {
  const view = await loadSmartFor(viewer, machineId).catch(() => null);
  return view ? <WatchFoot view={view} /> : null;
}
