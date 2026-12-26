/**
 * Koppla kamerakontot. Inloggningen kan kräva en bildkod eller en kod via mejl, och paketet
 * håller den påbörjade inloggningen i minnet. Därför sköts allt i en enda förfrågan som svarar
 * rad för rad (JSON): behövs ett svar frågar den bildrutan och väntar på att svaret kommer in
 * via /svar (Vault, eftersom det kan landa på en annan server).
 *
 * Lösenordet sparas först när inloggningen gick bra.
 */

import "server-only";

import { randomBytes, randomUUID } from "node:crypto";

import { z } from "zod";

import type { Viewer } from "@/server/data/core/loaders";

import { openEufyClient, type LoginStep, type OpenCameraClient } from "./eufy";
import {
  cameraStateFor,
  readLogin,
  readSecret,
  resumeSmart,
  saveCameraSerialFor,
  saveSecret,
  type CameraLogin,
} from "./store";

export const connectSchema = z.union([
  z.object({
    email: z.string().trim().email({ message: "Skriv e-postadressen till Eufy-kontot." }).max(200),
    password: z.string().min(1, { message: "Skriv lösenordet till Eufy-kontot." }).max(200),
    country: z.string().regex(/^[A-Z]{2}$/, { message: "Välj land." }),
  }),
  /** Kontot är redan kopplat: hämta kamerorna, eller välj en av dem. */
  z.object({ serial: z.string().max(40).optional() }).strict(),
]);

export type ConnectEvent =
  | {
      readonly t: "fraga";
      readonly kind: "captcha" | "2fa";
      readonly id: string;
      image?: string;
      retry?: boolean;
    }
  | { readonly t: "valj"; readonly cameras: { serial: string; name: string }[] }
  | { readonly t: "klar" }
  | { readonly t: "fel"; readonly error: string };

export interface ConnectDeps {
  readonly open?: OpenCameraClient;
  readonly pollMs?: number;
  readonly answerTimeoutMs?: number;
}

const FAILED =
  "Det gick inte att logga in. Kontrollera e-post, lösenord och land, och försök inte många gånger i rad.";

export async function connectCameraFor(
  viewer: Viewer,
  machineId: string,
  input: z.output<typeof connectSchema>,
  emit: (event: ConnectEvent) => void,
  signal: AbortSignal,
  deps: ConnectDeps = {},
): Promise<void> {
  const orgId = viewer.organization.id;
  await cameraStateFor(viewer, machineId);
  const old = await readLogin(orgId);
  let login: CameraLogin;
  let session: object | null = null;
  if ("email" in input) {
    const same = old?.email === input.email;
    login = {
      email: input.email,
      password: input.password,
      country: input.country,
      deviceId: same ? old.deviceId : randomBytes(8).toString("hex"),
    };
  } else {
    if (!old) return emit({ t: "fel", error: "Koppla Eufy-kontot först." });
    login = old;
    session = await readSecret(orgId, "session");
    if (Object.keys(session).length === 0 || "stopp" in session) session = null;
  }

  const client = await (deps.open ?? openEufyClient)(login, session);
  try {
    let step: LoginStep;
    try {
      step = await client.login();
      for (let round = 0; step.status !== "ok"; round++) {
        if (round >= 6) return emit({ t: "fel", error: FAILED });
        const id = randomUUID();
        emit(
          step.status === "captcha"
            ? { t: "fraga", kind: "captcha", id, image: step.image, retry: step.retry }
            : { t: "fraga", kind: "2fa", id },
        );
        const text = await waitForAnswer(orgId, id, signal, deps);
        if (text === null) return emit({ t: "fel", error: "Ingen kod kom in. Försök igen." });
        step = await client.answer(step.status, text);
      }
    } catch {
      return emit({ t: "fel", error: FAILED });
    }
    await saveSecret(orgId, "login", login);
    // Händelserna ska anmälas från det nya kontot.
    await saveSecret(orgId, "push", {});
    const now = client.session();
    if (now) await saveSecret(orgId, "session", now);
    await resumeSmart(orgId);

    let cameras: { serial: string; name: string }[];
    try {
      cameras = await client.cameras();
    } catch {
      return emit({ t: "fel", error: "Inloggad, men kamerorna kunde inte läsas. Försök igen." });
    }
    const wanted = "serial" in input ? input.serial : undefined;
    const chosen = wanted
      ? cameras.find((c) => c.serial === wanted)
      : cameras.length === 1
        ? cameras[0]
        : undefined;
    if (chosen) {
      await saveCameraSerialFor(viewer, machineId, chosen.serial);
      return emit({ t: "klar" });
    }
    if (cameras.length === 0) {
      return emit({
        t: "fel",
        error: "Inloggad, men kontot ser ingen kamera. Dela kameran med kontot i Eufy-appen.",
      });
    }
    emit({ t: "valj", cameras });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function waitForAnswer(
  orgId: string,
  id: string,
  signal: AbortSignal,
  deps: ConnectDeps,
): Promise<string | null> {
  const until = Date.now() + (deps.answerTimeoutMs ?? 200_000);
  while (Date.now() < until && !signal.aborted) {
    const answer = await readSecret(orgId, "svar");
    if (answer.id === id && typeof answer.text === "string") {
      await saveSecret(orgId, "svar", {});
      return answer.text;
    }
    await new Promise((r) => setTimeout(r, deps.pollMs ?? 1_500));
  }
  return null;
}

export const answerSchema = z.object({
  id: z.string().uuid(),
  text: z.string().trim().min(1, { message: "Skriv koden." }).max(40),
});

export async function answerCameraFor(
  viewer: Viewer,
  machineId: string,
  input: z.output<typeof answerSchema>,
): Promise<void> {
  await cameraStateFor(viewer, machineId);
  await saveSecret(viewer.organization.id, "svar", input);
}
