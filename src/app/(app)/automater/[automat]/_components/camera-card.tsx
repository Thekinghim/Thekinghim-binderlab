import type { Viewer } from "@/server/data/core/loaders";
import { safeErrorForLog } from "@/server/errors";
import { loadSmartFor } from "@/server/kamera/smart";
import type { SmartView } from "@/server/kamera/smart-model";
import { cameraStateFor } from "@/server/kamera/store";

import { CameraPanel } from "./camera-panel";

/**
 * Kortet "Kamera" på automatens sida (ägare och admin): livebilden, eller inloggningen till
 * kamerakontot när ingen kamera är kopplad. Visas bara för en automat som har en kamera.
 */
export async function CameraCard({
  viewer,
  machineId,
  hasLink,
}: {
  viewer: Viewer;
  machineId: string;
  /** Automaten har en kameralänk (Redigera): då erbjuds livebilden. */
  hasLink: boolean;
}) {
  let state: Awaited<ReturnType<typeof cameraStateFor>>;
  let smart: SmartView | null = null;
  try {
    state = await cameraStateFor(viewer, machineId);
    if (state.connected && state.serial) smart = await loadSmartFor(viewer, machineId);
  } catch (error) {
    // Kameran får aldrig ta ner automatens sida.
    console.error("[kamera]", safeErrorForLog(error));
    return null;
  }
  if (!hasLink && !state.serial) return null;
  return (
    <CameraPanel
      machineId={machineId}
      connected={state.connected}
      smart={smart}
      ready={state.connected && state.serial !== null}
    />
  );
}
