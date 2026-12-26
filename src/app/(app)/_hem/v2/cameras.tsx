import type { ReactNode } from "react";

import { Card } from "@/components/v2/card";
import type { Viewer } from "@/server/data/core/loaders";
import { safeErrorForLog } from "@/server/errors";
import { listCamerasFor } from "@/server/kamera/store";

import { LiveView } from "../../automater/[automat]/_components/camera-live";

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
  cameras,
  children,
}: {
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
        </Card>
      ))}
      {children}
    </div>
  );
}
