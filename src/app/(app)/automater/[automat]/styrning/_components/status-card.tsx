import { wallClockIn } from "@/components/shell/period-state";
import { Card } from "@/components/v2/card";
import { KeyValues } from "@/components/v2/key-values";
import { Notice } from "@/components/v2/notice";
import { StatusDot } from "@/components/v2/status-dot";
import { formatDateTime, formatInt, formatTime } from "@/lib/format";
import type { KioskConfigView, KioskDeviceView } from "@/server/kiosk/load";

/** Efter så lång tid utan kvittens är "väntar på automaten" en varning. */
export const ACK_WARN_MS = 30 * 60_000;

/** "Version 7 skickad 14:02 · bekräftad 14:03" eller "… väntar på automaten". */
export function configStatusText(
  config: KioskConfigView,
  device: KioskDeviceView | null,
  fmt: (iso: string) => string,
): { text: string; waiting: boolean } {
  const sent = `Version ${config.revision} skickad ${fmt(config.publishedAt)}`;
  if (config.ackedAt && config.ackStatus === "applied") {
    return { text: `${sent} · bekräftad ${fmt(config.ackedAt)}`, waiting: false };
  }
  if (config.ackedAt && config.ackStatus === "rejected") {
    return { text: `${sent} · automaten avvisade den`, waiting: false };
  }
  // En senare kvittens täcker de äldre versionerna (automaten har tillämpat minst den).
  if (device?.appliedRevision !== null && device?.appliedRevision !== undefined && device.appliedRevision >= config.revision) {
    return { text: `${sent} · bekräftad`, waiting: false };
  }
  return { text: `${sent} · väntar på automaten`, waiting: true };
}

export function StatusCard({
  device,
  config,
  stopped,
  timeZone,
  now,
}: {
  device: KioskDeviceView | null;
  config: KioskConfigView | null;
  stopped: { at: string; reason: string | null } | null;
  timeZone: string;
  now: Date;
}) {
  const local = (iso: string) => wallClockIn(new Date(iso), timeZone);
  const nowLocal = wallClockIn(now, timeZone);
  const fmt = (iso: string) => {
    const d = local(iso);
    return now.getTime() - Date.parse(iso) < 20 * 3_600_000 ? formatTime(d) : formatDateTime(d, { now: nowLocal });
  };
  const cfg = config ? configStatusText(config, device, fmt) : null;
  const waitingLong =
    cfg?.waiting === true && config !== null && now.getTime() - Date.parse(config.publishedAt) > ACK_WARN_MS;
  const latch = device?.latch?.vend ?? device?.latch?.payment ?? null;

  return (
    <Card title="Läge" id="lage">
      <div className="flex flex-col gap-3 px-[18px] pt-3 pb-4 max-[900px]:px-4">
        {!device ? (
          <Notice tone="info" title="Ingen kopplad Egen app.">
            Koppla automaten under Datakällor. Facken kan ändå förberedas här.
          </Notice>
        ) : !device.confirmed ? (
          <Notice tone="warning" title="Kopplingen är inte bekräftad.">
            Bekräfta nyckelkoden under Datakällor → Egen app.
          </Notice>
        ) : null}
        {stopped ? (
          <Notice tone="critical" title="Automaten är stoppad.">
            {stopped.reason ?? "Ingen orsak angiven."}
          </Notice>
        ) : null}
        {latch ? (
          <Notice tone="critical" title={`Spärrad: ${latch}`}>
            Låses upp på automaten.
          </Notice>
        ) : null}
        {device?.mode === "SIMULATOR" ? (
          <Notice tone="warning" title="Automaten kör i testläge (simulator).">
            Köp i testläge blir inga riktiga köp.
          </Notice>
        ) : null}
        {device ? (
          <KeyValues
            items={[
              {
                label: "Anslutning",
                value: (
                  <StatusDot
                    tone={device.online ? "neutral" : "critical"}
                    label={
                      device.online
                        ? "Online"
                        : device.lastSeenAt
                          ? `Offline · senast ${fmt(device.lastSeenAt)}`
                          : "Offline"
                    }
                  />
                ),
              },
              { label: "Appversion", value: device.appVersion ?? "–" },
              {
                label: "Väntande händelser",
                value: device.outboxLen === null ? "–" : formatInt(device.outboxLen),
              },
              { label: "Senaste fel", value: device.lastFault ?? "Inget" },
            ]}
          />
        ) : null}
        {cfg ? (
          waitingLong ? (
            <Notice tone="warning" title={cfg.text}>
              Automaten har inte bekräftat på över 30 minuter. Kontrollera att den är online.
            </Notice>
          ) : (
            <p className="text-v2-sm" data-testid="kiosk-config-status">
              {cfg.text}
            </p>
          )
        ) : (
          <p className="text-v2-sm text-v2-mute">Inget skickat till automaten ännu.</p>
        )}
      </div>
    </Card>
  );
}
