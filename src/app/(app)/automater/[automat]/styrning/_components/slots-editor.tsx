"use client";

/**
 * Styrning → Fack: tabellen med automatens fack. Ägare och admin ändrar titel, pris,
 * kapacitet och dold (utkastet), stoppar och startar fack och skickar utkastet till automaten
 * efter en förhandsvisning (skillnaden mot senaste versionen och prisvaktens varningar).
 * Antalet kommer från automaten; "Ändra antal…" skickar en typad påfyllning, inventering eller
 * svinn. Produktens bild laddas upp direkt i facket (./slot-image.tsx); den hör till titeln.
 * Läsaren ser tabellen utan knappar.
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Badge, type BadgeTone } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Input, Select } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { toastV2 } from "@/components/v2/toast";
import { formatInt, formatSek } from "@/lib/format";
import type { KioskCountStatus, KioskSlotView, KioskTitleOption } from "@/server/kiosk/load";
import type { KioskPublishPreview } from "@/server/kiosk/publish";

import { ConfirmSheet, type PreviewView } from "../../styr/_components/confirm";
import {
  acceptKioskPriceAction,
  addKioskSlotAction,
  archiveKioskSlotAction,
  previewPublishAction,
  publishKioskAction,
  saveKioskSlotsAction,
  startSlotAction,
  stopSlotAction,
} from "../actions";
import {
  changedRows,
  COUNT_TEXT,
  draftProblem,
  initialDraft,
  isEmptySlot,
  pendingText,
  SLOT_STATE_TEXT,
  slotState,
  type SlotDraft,
  type SlotState,
} from "./slots-model";
import { SlotImage } from "./slot-image";
import { StockSheet, type StockSlot } from "./stock-sheet";
import { newKey, useKioskFlow } from "./use-kiosk-flow";

const COUNT_TONE: Record<KioskCountStatus, BadgeTone> = {
  raknat: "success",
  uppskattat: "info",
  behover_raknas: "warning",
};
const STATE_TONE: Record<SlotState, BadgeTone> = {
  i_forsaljning: "success",
  dold: "neutral",
  stoppad: "critical",
  tom: "warning",
  ej_till_salu: "neutral",
};

type SlotPlan = PreviewView & { key: string; slotId: string; stop: boolean };
type ArchivePlan = PreviewView & { slotId: string };

export interface PriceWarningView {
  slot: string;
  titleId: string;
  priceOre: number;
  text: string;
  severity: "critical" | "warning";
}

/** "12 jan. 14:05" i organisationens tidszon. */
export function deviceEditTime(iso: string, timeZone: string): string {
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

export function SlotsEditor({
  machineId,
  code,
  slots,
  titles,
  canEdit,
  showPrices,
  canCommand,
  priceWarnings,
  timeZone = "Europe/Stockholm",
}: {
  machineId: string;
  code: string;
  slots: readonly KioskSlotView[];
  titles: readonly KioskTitleOption[];
  canEdit: boolean;
  showPrices: boolean;
  /** Får skicka antal (ägare, admin; påfyllaren gör det under Fyll på). */
  canCommand: boolean;
  priceWarnings: readonly PriceWarningView[];
  /** Organisationens tidszon (för "Ändrat på automaten <tid>"). */
  timeZone?: string;
}) {
  const router = useRouter();
  const at = (iso: string) => deviceEditTime(iso, timeZone);
  const [drafts, setDrafts] = useState<Record<string, SlotDraft>>(() =>
    Object.fromEntries(slots.map((s) => [s.id, initialDraft(s)])),
  );
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ tone: "success" | "critical"; text: string } | null>(
    null,
  );
  const [stockSlot, setStockSlot] = useState<StockSlot | null>(null);
  const [adding, setAdding] = useState({ code: "", addr: "", slot: "" });
  // Nyss uppladdade bilder (titel → bildväg) tills sidan har laddats om.
  const [uploaded, setUploaded] = useState<Record<string, string>>({});
  const publish = useKioskFlow<KioskPublishPreview>();
  const slotFlow = useKioskFlow<SlotPlan>();
  const archive = useKioskFlow<ArchivePlan>();

  const changed = changedRows(slots, drafts, showPrices && canEdit);
  const problems = slots
    .map((s) => ({
      code: s.code,
      p: drafts[s.id] ? draftProblem(drafts[s.id]!, showPrices && canEdit) : null,
    }))
    .filter((x) => x.p !== null);
  const set = (id: string, patch: Partial<SlotDraft>) =>
    setDrafts((p) => ({
      ...p,
      [id]: { ...(p[id] ?? initialDraft(slots.find((s) => s.id === id)!)), ...patch },
    }));

  const save = () => {
    if (changed.length === 0 || problems.length > 0) return;
    start(async () => {
      const r = await saveKioskSlotsAction({ machineId, rows: changed });
      if (r.ok) {
        setMessage({
          tone: "success",
          text: `Utkastet är sparat (${formatInt(r.data.saved)} fack). Skicka det till automaten när du är klar.`,
        });
        router.refresh();
      } else setMessage({ tone: "critical", text: r.error });
    });
  };

  const add = () => {
    start(async () => {
      const r = await addKioskSlotAction({
        machineId,
        code: adding.code,
        motorAddr: Number(adding.addr),
        motorSlot: Number(adding.slot),
      });
      if (r.ok) {
        setAdding({ code: "", addr: "", slot: "" });
        setMessage({ tone: "success", text: "Facket är tillagt i utkastet." });
        router.refresh();
      } else setMessage({ tone: "critical", text: r.error });
    });
  };

  const accept = (w: PriceWarningView) => {
    start(async () => {
      const r = await acceptKioskPriceAction({
        machineId,
        slotCode: w.slot,
        titleId: w.titleId,
        priceOre: w.priceOre,
      });
      if (r.ok) {
        toastV2(`Priset i ${w.slot} är godkänt.`, { tone: "success" });
        router.refresh();
      } else setMessage({ tone: "critical", text: r.error });
    });
  };

  const titleName = (id: string | null) =>
    id ? (titles.find((t) => t.id === id)?.name ?? null) : null;
  const titleImage = (id: string | null) =>
    id ? (uploaded[id] ?? titles.find((t) => t.id === id)?.imageSrc ?? null) : null;

  const imageUploaded = (titleId: string, imageSrc: string) => {
    setUploaded((u) => ({ ...u, [titleId]: imageSrc }));
    setMessage({
      tone: "success",
      text: "Bilden är uppladdad. Den följer produkten till alla fack. Skicka till automaten så syns den där.",
    });
    router.refresh();
  };

  return (
    <Card title="Fack" count={slots.length} id="fack">
      <div className="flex flex-col gap-3 px-[18px] pt-3 pb-4 max-[900px]:px-4">
        {canEdit && priceWarnings.length > 0 ? (
          <Notice tone="warning" title="Prisvakten">
            <ul className="flex flex-col gap-1">
              {priceWarnings.map((w) => (
                <li key={w.slot} className="flex flex-wrap items-center gap-2">
                  <span>{w.text}</span>
                  <Button variant="quiet" size="sm" pending={pending} onClick={() => accept(w)}>
                    OK, avsiktligt
                  </Button>
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {slots.length === 0 ? (
          <p className="text-v2-sm text-v2-mute">
            Inga fack än. Automaten skickar sina fack när den startar, eller lägg till dem nedan.
          </p>
        ) : (
          // relative: rubrikernas sr-only-text (position: absolute) stannar inne i rutan.
          <div className="relative overflow-x-auto">
            <table className="v2-table kiosk-slots w-full text-v2-sm">
              <thead>
                <tr>
                  <th scope="col">Fack</th>
                  <th scope="col">Titel</th>
                  {showPrices ? (
                    <th scope="col" className="text-right">
                      Pris
                    </th>
                  ) : null}
                  <th scope="col">Kapacitet</th>
                  <th scope="col" className="text-right">
                    Antal
                  </th>
                  <th scope="col">Status</th>
                  {canEdit || canCommand ? (
                    <th scope="col">
                      <span className="sr-only">Åtgärder</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {slots.map((s) => {
                  const d = drafts[s.id] ?? initialDraft(s);
                  const state = slotState(s);
                  const problem = draftProblem(d, showPrices && canEdit);
                  // Tomt fack (ingen titel, inget pris): inget pris att skriva och inget att stoppa.
                  const empty = isEmptySlot(s, d);
                  const savedEmpty = isEmptySlot(s, initialDraft(s));
                  const waiting = pendingText(s.pendingChanges);
                  const stopPending =
                    s.pendingChanges.includes("stopp") || s.pendingChanges.includes("start");
                  return (
                    <tr key={s.id} id={`fack-${s.code}`}>
                      <td className="k-code tnum font-[650]">{s.code}</td>
                      <td className="k-title">
                        {canEdit ? (
                          <div className="flex flex-col gap-1">
                            <Select
                              aria-label={`Titel i ${s.code}`}
                              value={d.titleId}
                              // En vald titel ersätter automatens eget namn för facket.
                              onChange={(e) =>
                                set(s.id, {
                                  titleId: e.target.value,
                                  ...(e.target.value ? { displayName: "" } : {}),
                                })
                              }
                            >
                              <option value="">Ingen titel</option>
                              {titles.map((t) => (
                                <option key={t.id} value={t.id}>
                                  {t.name}
                                </option>
                              ))}
                            </Select>
                            <label className="flex items-center gap-2 text-v2-xs text-v2-mute">
                              <input
                                type="checkbox"
                                checked={d.hidden}
                                onChange={(e) => set(s.id, { hidden: e.target.checked })}
                              />
                              Dölj på skärmen
                            </label>
                            <SlotImage
                              slotCode={s.code}
                              titleId={d.titleId || null}
                              imageSrc={titleImage(d.titleId || null)}
                              canEdit
                              onUploaded={imageUploaded}
                              onError={(text) => setMessage({ tone: "critical", text })}
                            />
                          </div>
                        ) : (
                          <div className="flex flex-col gap-1">
                            <span>
                              {s.titleName ?? s.displayName ?? (
                                <span className="text-v2-mute">Ingen titel</span>
                              )}
                            </span>
                            {s.titleId ? (
                              <SlotImage
                                slotCode={s.code}
                                titleId={s.titleId}
                                imageSrc={titleImage(s.titleId)}
                                canEdit={false}
                                onUploaded={imageUploaded}
                                onError={(text) => setMessage({ tone: "critical", text })}
                              />
                            ) : null}
                          </div>
                        )}
                        {s.productFromDeviceAt ? (
                          <span className="block text-v2-xs text-v2-mute">
                            Ändrat på automaten {at(s.productFromDeviceAt)}
                          </span>
                        ) : null}
                      </td>
                      {showPrices ? (
                        <td
                          className="k-price tnum text-right max-[700px]:text-left"
                          data-label="Pris"
                        >
                          {empty ? (
                            <span className="text-v2-mute">–</span>
                          ) : canEdit ? (
                            <Input
                              aria-label={`Pris i ${s.code} (kr)`}
                              className="tnum w-24 text-right max-[700px]:w-full"
                              inputMode="decimal"
                              suffix="kr"
                              value={d.price}
                              placeholder="–"
                              onChange={(e) => set(s.id, { price: e.target.value })}
                            />
                          ) : s.priceOre === null || s.priceOre === undefined ? (
                            "–"
                          ) : (
                            formatSek(s.priceOre / 100)
                          )}
                          {s.priceFromDeviceAt ? (
                            <span
                              className="block text-v2-xs text-v2-mute"
                              data-testid="kiosk-price-device"
                            >
                              Ändrat på automaten {at(s.priceFromDeviceAt)}
                            </span>
                          ) : s.olderDevicePrice ? (
                            <span className="block text-v2-xs text-v2-mute">
                              Automaten satte {formatSek(s.olderDevicePrice.priceOre / 100)}{" "}
                              {at(s.olderDevicePrice.at)}. Binderlabs pris är nyare.
                            </span>
                          ) : null}
                        </td>
                      ) : null}
                      <td className="k-cap" data-label="Kapacitet">
                        {canEdit ? (
                          <Input
                            aria-label={`Kapacitet i ${s.code}`}
                            className="tnum w-20 max-[700px]:w-full"
                            inputMode="numeric"
                            value={d.capacity}
                            placeholder="okänd"
                            onChange={(e) => set(s.id, { capacity: e.target.value })}
                          />
                        ) : (
                          <span className="tnum">{s.capacity ?? "okänd"}</span>
                        )}
                        {problem ? (
                          <span className="block text-v2-xs text-v2-crit-text">{problem}</span>
                        ) : null}
                      </td>
                      <td
                        className="k-qty tnum text-right max-[700px]:text-left"
                        data-label="Antal"
                      >
                        {s.quantity === null ? "–" : formatInt(s.quantity)}
                        {s.countStatus ? (
                          <span className="mt-1 block">
                            <Badge tone={COUNT_TONE[s.countStatus]}>
                              {COUNT_TEXT[s.countStatus]}
                            </Badge>
                          </span>
                        ) : null}
                        {s.pendingCommands > 0 ? (
                          <span className="block text-v2-xs text-v2-mute">
                            Antal väntar på automaten
                          </span>
                        ) : null}
                      </td>
                      <td className="k-state">
                        {stopPending ? (
                          <Badge tone="warning">{s.stopped ? "Stoppas…" : "Startas…"}</Badge>
                        ) : (
                          <Badge tone={STATE_TONE[state]}>{SLOT_STATE_TEXT[state]}</Badge>
                        )}
                        {waiting ? (
                          <span
                            className="mt-1 block text-v2-xs text-v2-mute"
                            data-testid={`vantar-${s.code}`}
                          >
                            {waiting}
                          </span>
                        ) : null}
                      </td>
                      {canEdit || canCommand ? (
                        <td className="k-act">
                          <div className="flex flex-nowrap justify-end gap-1 max-[700px]:flex-wrap max-[700px]:justify-start">
                            {canEdit && !(savedEmpty && !s.stopped) ? (
                              <Button
                                size="sm"
                                variant="quiet"
                                className={s.stopped ? undefined : "styr-danger-outline"}
                                onClick={() =>
                                  slotFlow.start({
                                    lines: [
                                      s.stopped
                                        ? `${s.code} säljer igen.`
                                        : `${s.code} slutar sälja. Lagret ändras inte.`,
                                    ],
                                    warnings: [],
                                    blocking: null,
                                    confirm: null,
                                    typed: null,
                                    key: newKey(),
                                    slotId: s.id,
                                    stop: !s.stopped,
                                  })
                                }
                              >
                                {s.stopped ? "Starta" : "Stoppa fack"}
                              </Button>
                            ) : null}
                            {canCommand ? (
                              <Button
                                size="sm"
                                variant="quiet"
                                onClick={() =>
                                  setStockSlot({
                                    id: s.id,
                                    code: s.code,
                                    title: s.titleName ?? s.displayName,
                                    quantity: s.quantity,
                                    capacity: s.capacity,
                                  })
                                }
                              >
                                Ändra antal…
                              </Button>
                            ) : null}
                            {canEdit ? (
                              <Button
                                size="sm"
                                variant="quiet"
                                onClick={() =>
                                  archive.start({
                                    lines: [
                                      `Fack ${s.code} (${titleName(s.titleId) ?? "ingen titel"}) tas bort ur utkastet.`,
                                    ],
                                    warnings: [],
                                    blocking: null,
                                    confirm: null,
                                    typed: null,
                                    slotId: s.id,
                                  })
                                }
                              >
                                Ta bort
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {canEdit ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                touch
                pending={pending}
                disabled={changed.length === 0 || problems.length > 0}
                onClick={save}
              >
                Spara utkast
              </Button>
              <Button
                touch
                variant="act"
                disabled={changed.length > 0}
                onClick={() => publish.start(() => previewPublishAction(machineId))}
              >
                Skicka till automaten
              </Button>
              {changed.length > 0 ? (
                <span className="text-v2-xs text-v2-mute">
                  Spara utkastet först ({formatInt(changed.length)} ändrade fack).
                </span>
              ) : null}
            </div>
            <details className="kiosk-add">
              <summary className="text-v2-sm">Lägg till fack</summary>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <div className="v2-field">
                  <label htmlFor="kiosk-add-code">Fack</label>
                  <Input
                    id="kiosk-add-code"
                    className="w-20"
                    placeholder="A1"
                    autoCapitalize="characters"
                    value={adding.code}
                    onChange={(e) => setAdding((a) => ({ ...a, code: e.target.value }))}
                  />
                </div>
                <div className="v2-field">
                  <label htmlFor="kiosk-add-addr">Motoradress</label>
                  <Input
                    id="kiosk-add-addr"
                    className="w-20"
                    inputMode="numeric"
                    value={adding.addr}
                    onChange={(e) => setAdding((a) => ({ ...a, addr: e.target.value }))}
                  />
                </div>
                <div className="v2-field">
                  <label htmlFor="kiosk-add-slot">Motorplats</label>
                  <Input
                    id="kiosk-add-slot"
                    className="w-20"
                    inputMode="numeric"
                    value={adding.slot}
                    onChange={(e) => setAdding((a) => ({ ...a, slot: e.target.value }))}
                  />
                </div>
                <Button
                  touch
                  pending={pending}
                  disabled={
                    !adding.code.trim() || adding.addr.trim() === "" || adding.slot.trim() === ""
                  }
                  onClick={add}
                >
                  Lägg till
                </Button>
              </div>
            </details>
          </>
        ) : null}
        {message ? (
          <Notice tone={message.tone} live>
            {message.text}
          </Notice>
        ) : null}
      </div>

      <ConfirmSheet
        open={publish.open}
        onOpenChange={publish.onOpenChange}
        title={`Skicka till ${code}?`}
        description="Automaten hämtar versionen inom en minut och byter när ingen handlar."
        preview={publish.preview}
        loading={publish.loading}
        loadingText="Jämför med automatens version…"
        error={publish.error}
        pending={publish.pending}
        confirmLabel={publish.preview ? `Skicka version ${publish.preview.revision}` : "Skicka"}
        onConfirm={() =>
          publish.apply((p) =>
            publishKioskAction(machineId, {
              fingerprint: p.fingerprint,
              idempotencyKey: p.idempotencyKey,
            }),
          )
        }
      />
      <ConfirmSheet
        open={slotFlow.open}
        onOpenChange={slotFlow.onOpenChange}
        title={slotFlow.preview?.stop ? "Stoppa facket?" : "Starta facket?"}
        preview={slotFlow.preview}
        loading={slotFlow.loading}
        loadingText="Läser…"
        error={slotFlow.error}
        pending={slotFlow.pending}
        confirmLabel={slotFlow.preview?.stop ? "Stoppa" : "Starta"}
        danger={slotFlow.preview?.stop === true}
        onConfirm={() =>
          slotFlow.apply((p) =>
            (p.stop ? stopSlotAction : startSlotAction)({
              machineId,
              slotId: p.slotId,
              idempotencyKey: p.key,
            }),
          )
        }
      />
      <ConfirmSheet
        open={archive.open}
        onOpenChange={archive.onOpenChange}
        title="Ta bort facket?"
        description="Facket arkiveras. Skicka sedan utkastet till automaten."
        preview={archive.preview}
        loading={archive.loading}
        loadingText="Läser…"
        error={archive.error}
        pending={archive.pending}
        confirmLabel="Ta bort"
        danger
        onConfirm={() =>
          archive.apply(async (p) => {
            const r = await archiveKioskSlotAction({ machineId, slotId: p.slotId });
            return r.ok ? { ok: true, data: { message: "Facket är borttaget ur utkastet." } } : r;
          })
        }
      />
      <StockSheet
        machineId={machineId}
        slot={stockSlot}
        open={stockSlot !== null}
        onOpenChange={(o) => {
          if (!o) setStockSlot(null);
        }}
      />
    </Card>
  );
}
