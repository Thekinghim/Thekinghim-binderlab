"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import {
  ConfirmSheet,
  type PreviewView,
} from "@/app/(app)/automater/[automat]/styr/_components/confirm";
import { QrCode } from "@/components/ui/qr-code";
import { Badge } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import { Field, Select } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { dayStamp } from "@/components/shell/sync-stamp";
import { Sheet, SheetClose } from "@/components/v2/sheet";
import type { KioskDevicePanel, KioskPanelData, PairingCodeView } from "@/server/kiosk/manage";

import { formatWhen } from "../_lib/display";
import {
  confirmKioskDevice,
  createPairingCode,
  loadKioskPanelAction,
  revokeKioskDevice,
} from "../kiosk-actions";

/** Samma gränser som på servern (src/server/kiosk/manage.ts). */
const UNCONFIRMED_WARN_MS = 24 * 3_600_000;
const POLL_MS = 3_000;
/** Utan kontakt så här länge räknas enheten som offline (som cron-steget). */
const OFFLINE_AFTER_MS = 10 * 60_000;

function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function DeviceRow({
  d,
  when,
  nowMs,
  timeZone,
  demo,
  onConfirm,
  onRevoke,
  pending,
}: {
  d: KioskDevicePanel;
  timeZone: string;
  when: (iso: string | null) => string;
  nowMs: number;
  demo: boolean;
  onConfirm: (d: KioskDevicePanel) => void;
  onRevoke: (d: KioskDevicePanel) => void;
  pending: boolean;
}) {
  const confirmed = d.confirmedAt !== null;
  const online =
    d.lastSeenAt !== null && nowMs - new Date(d.lastSeenAt).getTime() < OFFLINE_AFTER_MS;
  const old = !confirmed && nowMs - new Date(d.pairedAt).getTime() > UNCONFIRMED_WARN_MS;
  const parts: string[] = [];
  if (d.appVersion) parts.push(`app ${d.appVersion}`);
  if (d.mode === "SIMULATOR") parts.push("simulator");
  // "i dag 09:39" (inte hela datumet för i dag), "i går 23:10", annars datum och tid.
  parts.push(
    d.lastSeenAt
      ? `senast hörd ${dayStamp(d.lastSeenAt, new Date(nowMs), timeZone) ?? when(d.lastSeenAt)}`
      : "inte hörd än",
  );
  if (confirmed && d.latestRevision !== null) {
    parts.push(
      d.appliedRevision === d.latestRevision
        ? "inställningarna är ute"
        : "väntar på nya inställningar",
    );
  }
  return (
    <li className="flex flex-col gap-2 border-t border-v2-line py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-v2-md">
          {d.machine.code} · {d.machine.name}
        </b>
        {!confirmed ? (
          <Badge tone={old ? "critical" : "warning"} dot>
            Ej bekräftad
          </Badge>
        ) : online ? (
          <Badge tone="success" dot>
            Online
          </Badge>
        ) : (
          <Badge tone="critical" dot>
            Offline
          </Badge>
        )}
      </div>
      <p className="text-v2-sm text-v2-mute">
        {d.label ? `${d.label} · ` : ""}
        {parts.join(" · ")}
      </p>
      {!confirmed && d.keyCode ? (
        <Notice
          tone="warning"
          title={`Automaten visar koden ${d.keyCode} – stämmer den?`}
          action={
            demo ? undefined : (
              <div className="flex gap-2">
                <Button size="sm" variant="act" pending={pending} onClick={() => onConfirm(d)}>
                  Ja, koppla
                </Button>
                <Button size="sm" disabled={pending} onClick={() => onRevoke(d)}>
                  Nej, spärra
                </Button>
              </div>
            )
          }
        >
          Jämför med koden på automatens skärm. Stämmer den inte är det en annan enhet: spärra den.
        </Notice>
      ) : null}
      {confirmed && !demo ? (
        <div>
          <Button size="sm" variant="quiet" onClick={() => onRevoke(d)}>
            Spärra
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * Kortet "Egen app": Binderlabs egen app i automaterna. Koppla en automat (kod och QR i 15
 * minuter), bekräfta enheten med koden som automaten visar och spärra en enhet. Kortet
 * frågar servern var tredje sekund medan en kod visas eller en enhet väntar på bekräftelse.
 */
export function KioskCard({
  data,
  demo,
  demoMessage,
  timeZone,
  now,
}: {
  data: KioskPanelData | null;
  demo: boolean;
  /** DEMO_MESSAGES.integrations (från servern). */
  demoMessage: string;
  timeZone: string;
  now: string;
}) {
  const router = useRouter();
  const [panel, setPanel] = useState<KioskPanelData | null>(data);
  const [machineId, setMachineId] = useState("");
  const [code, setCode] = useState<PairingCodeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => new Date(now).getTime());
  const [revoke, setRevoke] = useState<KioskDevicePanel | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  // Ny data från servern (router.refresh): ersätter det som kortet själv har läst.
  const [seenData, setSeenData] = useState(data);
  if (seenData !== data) {
    setSeenData(data);
    setPanel(data);
  }

  const waiting = code !== null || (panel?.devices.some((d) => d.confirmedAt === null) ?? false);

  useEffect(() => {
    if (!waiting || demo) return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
      void loadKioskPanelAction().then((r) => {
        if (r.ok) setPanel(r.data);
      });
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [waiting, demo]);

  // Koden visas tills en enhet kopplats till automaten (då frågar kortet om nyckelkoden).
  const pairedNow =
    code !== null &&
    (panel?.devices.some((d) => d.machine.code === code.machine.code && d.confirmedAt === null) ??
      false);
  const shownCode = pairedNow ? null : code;

  const when = (iso: string | null) => formatWhen(iso, timeZone, new Date(nowMs));

  if (demo) {
    return (
      <Card title={<span id="egen-app">Egen app</span>} actions={<Badge>Avstängt i demon</Badge>}>
        <CardBody>
          <p className="st-p">{demoMessage}</p>
        </CardBody>
      </Card>
    );
  }
  if (!panel) {
    return (
      <Card title={<span id="egen-app">Egen app</span>}>
        <CardBody>
          <Notice tone="warning" title="Egen app kunde inte läsas just nu." />
        </CardBody>
      </Card>
    );
  }

  function makeCode() {
    setError(null);
    start(async () => {
      const r = await createPairingCode({ machineId });
      if (r.ok) {
        setCode(r.data);
        setNowMs(Date.now());
      } else setError(r.error);
    });
  }

  function confirm(d: KioskDevicePanel) {
    setError(null);
    start(async () => {
      const r = await confirmKioskDevice({ deviceId: d.id, keyCode: d.keyCode ?? "" });
      if (!r.ok) setError(r.error);
      const p = await loadKioskPanelAction();
      if (p.ok) setPanel(p.data);
      router.refresh();
    });
  }

  function doRevoke(typed: string) {
    if (!revoke) return;
    setRevokeError(null);
    start(async () => {
      const r = await revokeKioskDevice({ deviceId: revoke.id, typed });
      if (!r.ok) {
        setRevokeError(r.error);
        return;
      }
      setRevoke(null);
      const p = await loadKioskPanelAction();
      if (p.ok) setPanel(p.data);
      router.refresh();
    });
  }

  const revokePreview: PreviewView | null = revoke
    ? {
        lines: [
          `${revoke.machine.code} · ${revoke.machine.name}`,
          "Enheten slutar synka med Binderlab. Automaten fortsätter sälja.",
          "För att koppla igen behövs en ny kod och en ny nyckel i appen.",
        ],
        warnings: [],
        blocking: null,
        confirm: null,
        typed: revoke.machine.code,
      }
    : null;

  const left = shownCode ? new Date(shownCode.expiresAt).getTime() - nowMs : 0;

  return (
    <Card
      title={<span id="egen-app">Egen app</span>}
      count={panel.devices.length}
      actions={<span className="lk">Binderlabs app i automaten</span>}
    >
      <CardBody className="flex flex-col gap-3">
        {error ? <Notice tone="critical" title={error} live /> : null}
        {panel.devices.length > 0 ? (
          <ul className="flex flex-col" aria-label="Kopplade enheter">
            {panel.devices.map((d) => (
              <DeviceRow
                key={d.id}
                d={d}
                when={when}
                timeZone={timeZone}
                nowMs={nowMs}
                demo={demo}
                onConfirm={confirm}
                onRevoke={(x) => {
                  setRevokeError(null);
                  setRevoke(x);
                }}
                pending={pending}
              />
            ))}
          </ul>
        ) : (
          <p className="st-p">Ingen automat har appen kopplad än.</p>
        )}

        {panel.devices.some((d) => d.confirmedAt !== null) ? (
          <p className="text-v2-sm">
            <Link className="ops-link" href="/automater/appversioner">
              Appversioner
            </Link>{" "}
            <span className="text-v2-mute">
              – ladda upp en ny version och skicka den till automaterna.
            </span>
          </p>
        ) : null}

        {panel.machines.length > 0 ? (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Koppla en automat" className="min-w-56 flex-1">
              {(p) => (
                <Select {...p} value={machineId} onChange={(e) => setMachineId(e.target.value)}>
                  <option value="">Välj automat</option>
                  {panel.machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.code} · {m.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Button variant="act" disabled={!machineId} pending={pending} onClick={makeCode}>
              Visa kod
            </Button>
          </div>
        ) : null}
      </CardBody>

      <Sheet
        open={shownCode !== null}
        onOpenChange={(o) => {
          if (!o) setCode(null);
        }}
        title="Koppla automaten"
        description={
          shownCode ? `${shownCode.machine.code} · ${shownCode.machine.name}` : undefined
        }
        footer={
          <SheetClose asChild>
            <Button touch>Stäng</Button>
          </SheetClose>
        }
      >
        {shownCode ? (
          <div className="flex flex-col items-center gap-4 text-center">
            <p className="text-v2-sm text-v2-mute">
              Öppna appen i automaten och skriv koden, eller skanna QR-koden.
            </p>
            <p
              className="tnum font-mono text-[40px] font-semibold tracking-[0.12em]"
              aria-label={`Koden ${shownCode.code.split("").join(" ")}`}
            >
              {shownCode.code}
            </p>
            <QrCode
              value={shownCode.qr}
              label={`QR-kod för koden ${shownCode.code}`}
              className="size-48"
            />
            {left > 0 ? (
              <p className="text-v2-sm text-v2-mute" aria-live="polite">
                Gäller i {countdown(left)}
              </p>
            ) : (
              <Notice tone="warning" title="Koden har gått ut. Skapa en ny." />
            )}
          </div>
        ) : null}
      </Sheet>

      <ConfirmSheet
        key={revoke?.id ?? "ingen"}
        open={revoke !== null}
        onOpenChange={(o) => {
          if (!o) setRevoke(null);
        }}
        title="Spärra enheten"
        preview={revokePreview}
        loading={false}
        error={revokeError}
        confirmLabel="Spärra"
        danger
        pending={pending}
        typedVerb="spärra"
        onConfirm={({ typed }) => doRevoke(typed)}
      />
    </Card>
  );
}
