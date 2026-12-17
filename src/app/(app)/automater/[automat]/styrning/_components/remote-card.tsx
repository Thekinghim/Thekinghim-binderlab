"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { Badge, type BadgeTone } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Select } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { toastV2 } from "@/components/v2/toast";
import type { DeviceCommandView } from "@/server/kiosk/device-commands";
import {
  commandStatusText,
  REASON_TEXT,
  type CreateDeviceCommand,
  type DeviceCommandStatus,
} from "@/server/kiosk/device-commands-model";

import { ConfirmSheet, type PreviewView } from "../../styr/_components/confirm";
import { cancelDeviceCommandAction, deviceCommandAction } from "../actions";
import { newKey, useKioskFlow } from "./use-kiosk-flow";

type Plan = PreviewView & { key: string; command: CreateDeviceCommand };

const OPEN: readonly DeviceCommandStatus[] = ["queued", "delivered", "deferred", "running"];
const CANCELLABLE: readonly DeviceCommandStatus[] = ["queued", "delivered", "deferred"];

function tone(s: DeviceCommandStatus): BadgeTone {
  if (s === "succeeded") return "success";
  if (s === "failed") return "critical";
  if (s === "unsupported" || s === "expired") return "warning";
  if (s === "cancelled") return "neutral";
  return "info";
}

/** "för 3 min sedan" för väntande kommandon. */
function age(iso: string, now: number): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (min < 1) return "nyss";
  if (min < 60) return `för ${min} min sedan`;
  return `för ${Math.round(min / 60)} h sedan`;
}

/** Diagnostiken i korthet (resten i "Visa allt"). */
function diagnosticsLines(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  const board = (r.board ?? {}) as Record<string, unknown>;
  const mdb = (r.mdb ?? {}) as Record<string, unknown>;
  const latch = (r.latch ?? {}) as Record<string, unknown>;
  const wifi = (r.wifi ?? {}) as Record<string, unknown>;
  const storage = (r.storage ?? {}) as Record<string, unknown>;
  if (typeof r.versionName === "string")
    out.push(
      `App ${r.versionName}${typeof r.versionCode === "number" ? ` (${r.versionCode})` : ""}`,
    );
  if (typeof r.uptimeS === "number") out.push(`Igång i ${Math.round(r.uptimeS / 3600)} h`);
  if (typeof board.firmware === "string") out.push(`Styrkort ${board.firmware}`);
  if (typeof board.temperatureC === "number")
    out.push(`Temperatur ${board.temperatureC.toFixed(1).replace(".", ",")} °C`);
  if (typeof mdb.readerState === "string") out.push(`Kortläsaren: ${mdb.readerState}`);
  if (typeof latch.vend === "string" && latch.vend) out.push(`Spärr (utmatning): ${latch.vend}`);
  if (typeof latch.payment === "string" && latch.payment)
    out.push(`Spärr (betalning): ${latch.payment}`);
  if (typeof wifi.rssi === "number") out.push(`Wi-Fi ${wifi.rssi} dBm`);
  if (typeof storage.freeMb === "number") out.push(`Ledigt minne ${storage.freeMb} MB`);
  if (Array.isArray(r.lastFaults) && r.lastFaults.length > 0) {
    const f = r.lastFaults[0] as Record<string, unknown>;
    out.push(
      `Senaste fel: ${String(f.code ?? "okänt")}${typeof f.slot === "string" ? ` (${f.slot})` : ""}`,
    );
  }
  return out;
}

function testVendLine(r: Record<string, unknown>): string | null {
  const item = r.itemResult;
  if (item === "DELIVERED") return "Förpackningen kom ut. Räknas som svinn (Fjärrtest).";
  if (item === "NOT_DELIVERED") return "Ingen förpackning kom ut.";
  if (item === "UNCERTAIN")
    return "Osäkert om förpackningen kom ut. Räknas som svinn; kontrollera facket.";
  return null;
}

/**
 * Fjärrstyrning (ägare och admin): kommandon till automaten och deras läge. Automaten hämtar
 * dem inom en halv minut; omstarter och test väntar tills ingen handlar. Betalspärren släpps
 * aldrig härifrån.
 */
export function RemoteCard({
  machineId,
  code,
  canEdit,
  online,
  slots,
  vendLatch,
  paymentLatch,
  commands,
  fileBase,
}: {
  machineId: string;
  code: string;
  canEdit: boolean;
  online: boolean;
  slots: readonly string[];
  vendLatch: string | null;
  paymentLatch: string | null;
  commands: readonly DeviceCommandView[];
  /** /automater/<kod>/styrning/fil */
  fileBase: string;
}) {
  const router = useRouter();
  const flow = useKioskFlow<Plan>();
  const [pending, startTransition] = useTransition();
  const [slot, setSlot] = useState(slots[0] ?? "");
  const [now, setNow] = useState(() => Date.now());
  const waiting = commands.some((c) => OPEN.includes(c.status));

  // Medan något väntar: läs om sidan var 5:e sekund (högst 10 minuter).
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const t = setInterval(() => {
      setNow(Date.now());
      if (Date.now() - started > 10 * 60_000) clearInterval(t);
      else router.refresh();
    }, 5_000);
    return () => clearInterval(t);
  }, [waiting, router]);

  function send(command: CreateDeviceCommand) {
    startTransition(async () => {
      try {
        const res = await deviceCommandAction({ machineId, command, idempotencyKey: newKey() });
        if (res.ok) {
          toastV2(res.data.message, { tone: "success" });
          router.refresh();
        } else {
          toastV2(res.error, { tone: "critical" });
        }
      } catch {
        toastV2("Vi vet inte om kommandot skickades. Ladda om sidan.", { tone: "critical" });
      }
    });
  }

  function cancel(commandId: string) {
    startTransition(async () => {
      const res = await cancelDeviceCommandAction({ machineId, commandId });
      toastV2(res.ok ? res.data.message : res.error, { tone: res.ok ? "success" : "critical" });
      router.refresh();
    });
  }

  function ask(command: CreateDeviceCommand, lines: string[], typed: string | null = null) {
    flow.start({
      lines,
      warnings: [],
      blocking: null,
      confirm: null,
      typed,
      key: newKey(),
      command,
    });
  }

  const plan = flow.preview;
  const title =
    plan?.command.kind === "reboot"
      ? `Starta om ${code}?`
      : plan?.command.kind === "test_vend"
        ? `Testa fack ${plan.command.slot}?`
        : plan?.command.kind === "restart_app"
          ? "Starta om appen?"
          : "Återuppta efter fel?";

  return (
    <Card title="Fjärrstyrning" id="fjarrstyrning">
      <div className="flex flex-col gap-3 px-[18px] pt-3 pb-4 max-[900px]:px-4">
        {canEdit ? (
          <>
            <p className="text-v2-sm text-v2-mute">
              Automaten hämtar kommandot inom en halv minut. Omstarter och test väntar tills ingen
              handlar.
              {online
                ? ""
                : " Automaten är offline just nu: kommandot väntar tills den är online igen."}
            </p>
            <div className="styr-remote-row flex flex-wrap gap-2">
              <Button touch disabled={pending} onClick={() => send({ kind: "sync_now" })}>
                Synka nu
              </Button>
              <Button touch disabled={pending} onClick={() => send({ kind: "read_diagnostics" })}>
                Läs diagnostik
              </Button>
              <Button touch disabled={pending} onClick={() => send({ kind: "screenshot" })}>
                Skärmbild
              </Button>
              <Button
                touch
                disabled={pending}
                onClick={() => send({ kind: "upload_logs", sinceHours: 24 })}
              >
                Hämta loggar
              </Button>
              <Button
                touch
                disabled={pending}
                onClick={() =>
                  ask({ kind: "restart_app" }, [
                    "Appen stängs och startar igen när ingen handlar. Det tar ungefär en halv minut.",
                  ])
                }
              >
                Starta om appen
              </Button>
              <Button
                touch
                className="styr-danger-outline"
                disabled={pending}
                onClick={() =>
                  ask(
                    { kind: "reboot", confirmed: true },
                    [
                      `${code} startar om när ingen handlar. Det tar ett par minuter.`,
                      "Kortläsaren stängs av under tiden. Högst 3 gånger i timmen.",
                    ],
                    code,
                  )
                }
              >
                Starta om automaten…
              </Button>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <div className="v2-field">
                <label htmlFor="kiosk-test-slot">Testa fack</label>
                <Select id="kiosk-test-slot" value={slot} onChange={(e) => setSlot(e.target.value)}>
                  {slots.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
              </div>
              <Button
                touch
                disabled={pending || !slot}
                onClick={() =>
                  ask({ kind: "test_vend", slot, confirmed: true }, [
                    `Motorn i ${slot} går ett varv när ingen handlar.`,
                    "Kommer en förpackning ut räknas den som svinn (Fjärrtest). Kortläsaren är avstängd under testet.",
                  ])
                }
              >
                Testa…
              </Button>
            </div>

            {vendLatch ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="text-v2-sm">
                  <b>Spärrad efter fel:</b> {vendLatch}. Facket som felade förblir stoppat.
                </p>
                <Button
                  touch
                  disabled={pending || paymentLatch !== null}
                  onClick={() =>
                    ask({ kind: "resume_after_fault" }, [
                      `Utmatningsspärren släpps (${vendLatch}). Facket som felade förblir stoppat.`,
                      "Felar det igen spärras automaten på nytt.",
                    ])
                  }
                >
                  Återuppta efter fel…
                </Button>
              </div>
            ) : null}
            {paymentLatch ? (
              <Notice tone="warning" title="Betalspärren släpps inte på distans.">
                Avgör köpet under{" "}
                <Link className="ops-link" href="/att-gora">
                  Att granska
                </Link>
                . Automaten släpper spärren när beslutet kommit fram.
              </Notice>
            ) : null}
          </>
        ) : (
          <p className="text-v2-sm text-v2-mute">Bara ägare och admin kan skicka kommandon.</p>
        )}

        {commands.length > 0 ? (
          <ul className="styr-remote-log flex flex-col gap-2" aria-label="Kommandon">
            {commands.map((c) => {
              const open = OPEN.includes(c.status);
              const reason = c.reasonCode ? (REASON_TEXT[c.reasonCode] ?? c.reasonCode) : null;
              const lines =
                c.status === "succeeded" && c.result
                  ? c.kind === "read_diagnostics"
                    ? diagnosticsLines(c.result)
                    : c.kind === "test_vend"
                      ? [testVendLine(c.result)].filter((l): l is string => l !== null)
                      : []
                  : [];
              return (
                <li key={c.id} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2 text-v2-sm">
                    <b>
                      {c.label}
                      {c.slot ? ` ${c.slot}` : ""}
                    </b>
                    <Badge tone={tone(c.status)} dot={open}>
                      {commandStatusText(c.status)}
                      {c.status === "deferred" && reason ? ` (${reason})` : ""}
                    </Badge>
                    <span className="text-v2-mute">{age(c.createdAt, now)}</span>
                    {canEdit && CANCELLABLE.includes(c.status) ? (
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={pending}
                        onClick={() => cancel(c.id)}
                      >
                        Avbryt
                      </Button>
                    ) : null}
                  </div>
                  {c.detail || (reason && c.status !== "deferred") ? (
                    <p className="text-v2-sm text-v2-mute">{c.detail ?? reason}</p>
                  ) : null}
                  {lines.length > 0 ? (
                    <ul className="text-v2-sm">
                      {lines.map((l) => (
                        <li key={l}>{l}</li>
                      ))}
                    </ul>
                  ) : null}
                  {c.kind === "read_diagnostics" && c.status === "succeeded" && c.result ? (
                    <details className="text-v2-sm">
                      <summary>Visa allt</summary>
                      <pre className="styr-remote-pre">{JSON.stringify(c.result, null, 2)}</pre>
                    </details>
                  ) : null}
                  {c.hasFile && c.kind === "screenshot" ? (
                    // En mycket stor skärmbild hämtas via en signerad adress: länken öppnar den då.
                    <a href={`${fileBase}/${c.id}`} target="_blank" rel="noopener noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element -- privat bild genom appens route */}
                      <img
                        src={`${fileBase}/${c.id}`}
                        alt={`Skärmbild från ${code}`}
                        className="styr-remote-shot"
                        loading="lazy"
                      />
                    </a>
                  ) : null}
                  {c.hasFile && c.kind === "upload_logs" ? (
                    <a className="ops-link text-v2-sm" href={`${fileBase}/${c.id}`} download>
                      Ladda ner loggarna (zip)
                    </a>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-v2-sm text-v2-mute">Inga kommandon skickade ännu.</p>
        )}
      </div>

      <ConfirmSheet
        open={flow.open}
        onOpenChange={flow.onOpenChange}
        title={title}
        preview={flow.preview}
        loading={flow.loading}
        loadingText="Läser…"
        error={flow.error}
        pending={flow.pending}
        confirmLabel={
          plan?.command.kind === "test_vend"
            ? "Testa"
            : plan?.command.kind === "resume_after_fault"
              ? "Återuppta"
              : "Starta om"
        }
        typedVerb={plan?.command.kind === "reboot" ? "starta om automaten" : undefined}
        danger={plan?.command.kind === "reboot"}
        onConfirm={() =>
          flow.apply(async (p) => {
            const res = await deviceCommandAction({
              machineId,
              command: p.command,
              idempotencyKey: p.key,
            });
            return res.ok ? { ok: true, data: { message: res.data.message } } : res;
          })
        }
      />
    </Card>
  );
}
