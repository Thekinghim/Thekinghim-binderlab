"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";

import { Badge, type BadgeTone } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import { Field, Select, Textarea } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { toastV2 } from "@/components/v2/toast";
import type { AppVersionsPage } from "@/server/kiosk/releases";
import {
  OTA_REASON_TEXT,
  rolloutStatusText,
  type ReleaseView,
  type RolloutView,
} from "@/server/kiosk/releases-model";

import {
  approveReleaseAction,
  cancelRolloutAction,
  createReleaseAction,
  prepareApkUploadAction,
  resumeReleaseAction,
} from "../actions";

type ApkSummary = Extract<
  Awaited<ReturnType<typeof createReleaseAction>>,
  { ok: true }
>["data"]["info"];

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** "4d74 23b8 … 8629": början och slutet av signerarens sha256. */
export function shortHash(hex: string): string {
  const groups = hex.match(/.{1,4}/g) ?? [hex];
  return `${groups.slice(0, 4).join(" ")} … ${groups.slice(-2).join(" ")}`;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

function when(iso: string | null, timeZone: string): string {
  if (!iso) return "–";
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

function rolloutTone(r: RolloutView): BadgeTone {
  if (r.status === "installed") return "success";
  if (r.status === "failed" || r.status === "rolled_back") return "critical";
  if (r.status === "cancelled") return "neutral";
  return "info";
}

export function AppVersions({ data, timeZone }: { data: AppVersionsPage; timeZone: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [signerAsk, setSignerAsk] = useState<{
    storagePath: string;
    info: ApkSummary;
    previousSigner: string;
    previousVersion: string;
  } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState<Record<string, string>>({});
  const latest = data.releases[0] ?? null;

  async function save(storagePath: string, confirmSignerChange: boolean) {
    const res = await createReleaseAction({
      storagePath,
      notes: notes.trim() || null,
      confirmSignerChange,
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    if (res.data.kind === "signer_changed") {
      setSignerAsk({
        storagePath,
        info: res.data.info,
        previousSigner: res.data.previousSigner,
        previousVersion: res.data.previousVersion,
      });
      return;
    }
    setSignerAsk(null);
    setNotes("");
    if (fileRef.current) fileRef.current.value = "";
    toastV2(
      res.data.replayed
        ? `Version ${res.data.info.versionName} fanns redan.`
        : `Version ${res.data.info.versionName} (${res.data.info.versionCode}) sparad.`,
      { tone: "success" },
    );
    router.refresh();
  }

  async function upload() {
    const file = fileRef.current?.files?.[0];
    setError(null);
    if (!file) {
      setError("Välj APK-filen först.");
      return;
    }
    if (!/\.apk$/i.test(file.name)) {
      setError("Filen ska vara en APK (.apk).");
      return;
    }
    setUploading(true);
    try {
      const prep = await prepareApkUploadAction();
      if (!prep.ok) {
        setError(prep.error);
        return;
      }
      if (file.size > prep.data.maxBytes) {
        setError("Filen är större än 200 MB.");
        return;
      }
      const put = await fetch(prep.data.url, {
        method: prep.data.method,
        headers: prep.data.headers,
        body: file,
      });
      if (!put.ok) {
        setError("Uppladdningen misslyckades. Försök igen.");
        return;
      }
      await save(prep.data.storagePath, false);
    } catch {
      setError("Uppladdningen avbröts. Kontrollera nätet och försök igen.");
    } finally {
      setUploading(false);
    }
  }

  function run(
    fn: () => Promise<{ ok: true; data: { message: string } } | { ok: false; error: string }>,
  ) {
    startTransition(async () => {
      const res = await fn();
      toastV2(res.ok ? res.data.message : res.error, { tone: res.ok ? "success" : "critical" });
      if (res.ok) router.refresh();
    });
  }

  function releaseLabel(r: ReleaseView): string {
    return `${r.versionName} (${r.versionCode})`;
  }

  return (
    <div className="v2-stack">
      <p className="text-v2-sm text-v2-mute">
        Automaten byter version mellan 03 och 05 (svensk tid) när ingen handlar. Startar den nya
        versionen inte går automaten tillbaka till den förra av sig själv, och versionen pausas för
        alla automater.
      </p>

      {data.canEdit ? (
        <Card title="Ladda upp en ny version">
          <CardBody className="flex flex-col gap-3">
            <Field label="APK-filen">
              {(p) => (
                <input
                  {...p}
                  ref={fileRef}
                  type="file"
                  accept=".apk,application/vnd.android.package-archive"
                  className="text-v2-sm"
                />
              )}
            </Field>
            <Field label="Vad är nytt? (valfritt)">
              {(p) => (
                <Textarea
                  {...p}
                  rows={2}
                  maxLength={500}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              )}
            </Field>
            {error ? <Notice tone="critical" title={error} live /> : null}
            {signerAsk ? (
              <Notice
                tone="warning"
                title="Versionen är signerad med en annan nyckel än förra versionen."
              >
                <p>
                  Förra versionen {signerAsk.previousVersion}: {shortHash(signerAsk.previousSigner)}
                  <br />
                  Den här {signerAsk.info.versionName} ({signerAsk.info.versionCode}):{" "}
                  {shortHash(signerAsk.info.signerSha256)}
                </p>
                <p className="mt-2">
                  Automaterna installerar bara en version med samma signerare som den de kör. Spara
                  bara om du vet att nyckeln är bytt med avsikt.
                </p>
                <div className="mt-2 flex gap-2">
                  <Button
                    size="sm"
                    className="styr-danger-outline"
                    pending={uploading}
                    onClick={() => {
                      setUploading(true);
                      void save(signerAsk.storagePath, true).finally(() => setUploading(false));
                    }}
                  >
                    Spara ändå
                  </Button>
                  <Button size="sm" variant="quiet" onClick={() => setSignerAsk(null)}>
                    Avbryt
                  </Button>
                </div>
              </Notice>
            ) : null}
            <div>
              <Button
                variant="act"
                touch
                pending={uploading}
                disabled={signerAsk !== null}
                onClick={() => void upload()}
              >
                {uploading ? "Laddar upp…" : "Ladda upp"}
              </Button>
            </div>
          </CardBody>
        </Card>
      ) : null}

      <Card title="Versioner" count={data.releases.length}>
        <CardBody className="flex flex-col gap-2">
          {data.releases.length === 0 ? (
            <p className="text-v2-sm text-v2-mute">Ingen version uppladdad än.</p>
          ) : (
            <ul className="kiosk-faults text-v2-sm">
              {data.releases.map((r) => (
                <li key={r.id} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <b>{releaseLabel(r)}</b>
                    <span className="text-v2-mute">{when(r.createdAt, timeZone)}</span>
                    <span className="text-v2-mute">{mb(r.sizeBytes)}</span>
                    {r.pausedAt ? (
                      <Badge tone="critical" dot>
                        Pausad
                      </Badge>
                    ) : null}
                    {r.signerChangeConfirmed ? <Badge tone="warning">Ny signerare</Badge> : null}
                  </div>
                  <span className="tnum text-v2-mute">Signerare {shortHash(r.signerSha256)}</span>
                  {r.notes ? <span>{r.notes}</span> : null}
                  {r.pausedAt ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span>
                        Pausad efter ett misslyckat byte
                        {r.pausedReason
                          ? ` (${OTA_REASON_TEXT[r.pausedReason] ?? r.pausedReason})`
                          : ""}
                        .
                      </span>
                      {data.canEdit ? (
                        <Button
                          size="sm"
                          disabled={pending}
                          onClick={() => run(() => resumeReleaseAction({ releaseId: r.id }))}
                        >
                          Återuppta
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <Card title="Automater" count={data.machines.length}>
        <CardBody className="flex flex-col gap-2">
          {data.machines.length === 0 ? (
            <p className="text-v2-sm text-v2-mute">Ingen automat har en bekräftad Egen app.</p>
          ) : (
            <ul className="kiosk-faults text-v2-sm">
              {data.machines.map((m) => {
                const r = m.rollout;
                const active =
                  r &&
                  (r.status === "approved" ||
                    r.status === "downloaded" ||
                    r.status === "installing");
                const choices = data.releases.filter(
                  (x) => !x.pausedAt && (m.versionCode === null || x.versionCode > m.versionCode),
                );
                const chosen = target[m.id] ?? choices[0]?.id ?? "";
                return (
                  <li key={m.id} className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <b>
                        {m.code} · {m.name}
                      </b>
                      <span>
                        Installerad version:{" "}
                        {m.versionName
                          ? `${m.versionName}${m.versionCode !== null ? ` (${m.versionCode})` : ""}`
                          : "okänd"}
                      </span>
                      {latest && m.versionCode !== null && m.versionCode >= latest.versionCode ? (
                        <Badge tone="success">Senaste</Badge>
                      ) : null}
                    </div>
                    {r && r.status !== "cancelled" ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={rolloutTone(r)} dot={Boolean(active)}>
                          {rolloutStatusText(r)}
                        </Badge>
                        <span className="text-v2-mute">
                          {when(r.updatedAt ?? r.approvedAt, timeZone)}
                        </span>
                        {r.reason ? <span>{OTA_REASON_TEXT[r.reason] ?? r.reason}</span> : null}
                        {r.detail ? <span className="text-v2-mute">{r.detail}</span> : null}
                        {data.canEdit && (r.status === "approved" || r.status === "downloaded") ? (
                          <Button
                            size="sm"
                            variant="quiet"
                            disabled={pending}
                            onClick={() => run(() => cancelRolloutAction({ rolloutId: r.id }))}
                          >
                            Avbryt
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {m.otaState && m.otaState.state !== "idle" && active ? (
                      <span className="text-v2-mute">
                        Automaten:{" "}
                        {m.otaState.state === "downloading"
                          ? `hämtar${m.otaState.progressPct != null ? ` (${Math.round(m.otaState.progressPct)} %)` : ""}`
                          : m.otaState.state === "waiting_window"
                            ? "väntar på nattfönstret (03–05)"
                            : m.otaState.state === "waiting_idle"
                              ? "väntar tills ingen handlar"
                              : m.otaState.state === "downloaded"
                                ? "hämtad"
                                : m.otaState.state === "installing"
                                  ? "installerar"
                                  : "misslyckades"}
                      </span>
                    ) : null}
                    {data.canEdit && choices.length > 0 && r?.status !== "installing" ? (
                      <div className="flex flex-wrap items-end gap-2">
                        <Select
                          aria-label={`Version till ${m.code}`}
                          value={chosen}
                          onChange={(e) => setTarget((t) => ({ ...t, [m.id]: e.target.value }))}
                        >
                          {choices.map((x) => (
                            <option key={x.id} value={x.id}>
                              {releaseLabel(x)}
                            </option>
                          ))}
                        </Select>
                        <Button
                          size="sm"
                          variant="act"
                          disabled={pending || !chosen}
                          onClick={() =>
                            run(() =>
                              approveReleaseAction({
                                releaseId: chosen,
                                machineId: m.id,
                                idempotencyKey: newKey(),
                              }),
                            )
                          }
                        >
                          Godkänn för {m.code}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
