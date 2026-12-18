"use client";

/**
 * Produktens bild i facket (Styrning → Fack): titelns bild som liten bild eller "Ingen bild",
 * och "Ladda upp bild" / "Byt bild". Bilden hör till titeln (kiosk_media, samma uppladdning som
 * Tema), så den följer produkten till alla fack och automater. Automaten får den med nästa
 * version ("Skicka till automaten").
 */

import { useRef, useState } from "react";

import { Button } from "@/components/v2/button";

import { uploadSlotImageAction } from "../actions";

/** Samma gräns som servern (CAMPAIGN_IMAGE_MAX_BYTES): 3 MB. */
const MAX_BYTES = 3 * 1024 * 1024;
const ACCEPT = "image/png,image/jpeg,image/webp";

export function SlotImage({
  slotCode,
  titleId,
  imageSrc,
  canEdit,
  onUploaded,
  onError,
}: {
  slotCode: string;
  /** Titeln i facket (utkastet), eller null: utan titel finns ingen produkt att sätta bild på. */
  titleId: string | null;
  imageSrc: string | null;
  canEdit: boolean;
  onUploaded: (titleId: string, imageSrc: string) => void;
  onError: (text: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  if (!titleId) {
    return canEdit ? (
      <span className="text-v2-xs text-v2-mute">Välj en titel för att lägga till en bild.</span>
    ) : null;
  }

  async function upload(file: File | undefined) {
    if (!file || !titleId) return;
    if (!ACCEPT.split(",").includes(file.type)) {
      onError("Bilden måste vara PNG, JPG eller WebP.");
      return;
    }
    if (file.size > MAX_BYTES) {
      onError("Bilden är för stor (högst 3 MB).");
      return;
    }
    setUploading(true);
    try {
      const form = new FormData();
      form.set("titleId", titleId);
      form.set("image", file);
      const res = await uploadSlotImageAction(form);
      if (res.ok) onUploaded(titleId, res.data.imageSrc);
      else onError(res.error);
    } catch {
      onError("Bilden gick inte att ladda upp. Försök igen.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="kiosk-img" data-testid={`bild-${slotCode}`}>
      {imageSrc ? (
        // eslint-disable-next-line @next/next/no-img-element -- egen bildväg, samma ursprung
        <img src={imageSrc} alt={`Bild i ${slotCode}`} className="kiosk-thumb" />
      ) : (
        <span className="kiosk-thumb kiosk-thumb-empty">Ingen bild</span>
      )}
      {canEdit ? (
        <div className="flex min-w-0 flex-col items-start gap-1">
          <Button
            size="sm"
            touch
            pending={uploading}
            aria-label={`${imageSrc ? "Byt bild" : "Ladda upp bild"} i ${slotCode}`}
            onClick={() => input.current?.click()}
          >
            {uploading ? "Laddar upp…" : imageSrc ? "Byt bild" : "Ladda upp bild"}
          </Button>
          <span className="text-v2-xs text-v2-mute">Bilden följer produkten.</span>
          <input
            ref={input}
            type="file"
            accept={ACCEPT}
            hidden
            aria-label={`Bild i ${slotCode}`}
            onChange={(e) => {
              void upload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
