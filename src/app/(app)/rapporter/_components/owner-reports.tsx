"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { StateMessage } from "@/components/ui/state-message";
import { useToast } from "@/components/ui/toast";

import { createReport } from "../actions";
import { createOwnerReports } from "../owner-actions";

/** En butiksägare med de butiker som kan få en rapport för perioden. */
export type OwnerReportChoice = {
  id: string;
  name: string;
  stores: ReadonlyArray<{ id: string; name: string }>;
};

/**
 * "Alla butiker hos en ägare". Standard: EN samlad rapport (utkast) till butiksägaren för
 * alla butikerna, med samma månad eller eget datum och samma hälsning som formuläret
 * bredvid; sedan visas den för granskning (?typ=samlad). Vill man ändå ha en vanlig
 * butiksrapport per butik finns det kvar som ett val under.
 */
export function OwnerReports({
  owners,
  month,
  range,
  greeting,
  disabled,
}: {
  owners: readonly OwnerReportChoice[];
  month: string;
  range: { start: string; end: string } | null;
  greeting: string;
  /** Datumet är ändrat men inte visat än (som "Skapa utkast"). */
  disabled: boolean;
}) {
  const [ownerId, setOwnerId] = useState(owners[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const toast = useToast();
  const owner = owners.find((o) => o.id === ownerId) ?? null;
  if (owners.length === 0) return null;
  const createGroup = () =>
    startTransition(async () => {
      setError(null);
      const r = await createReport({
        type: "samlad",
        month: range ? range.start.slice(0, 7) : month,
        from: range?.start ?? null,
        to: range?.end ?? null,
        ownerId,
        storeIds: owner?.stores.map((s) => s.id) ?? [],
        greeting,
      });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      toast({ title: "Samlad rapport skapad", description: "Granska och godkänn.", tone: "ok" });
      const q = new URLSearchParams({ typ: "samlad", agare: ownerId, manad: month });
      if (range) {
        q.set("fran", range.start);
        q.set("till", range.end);
        q.set("manad", range.start.slice(0, 7));
      }
      router.push(`/rapporter?${q.toString()}`);
    });
  const create = () =>
    startTransition(async () => {
      setError(null);
      const r = await createOwnerReports({
        ownerId,
        month: range ? range.start.slice(0, 7) : month,
        from: range?.start ?? null,
        to: range?.end ?? null,
        greeting,
        storeIds: owner?.stores.map((s) => s.id) ?? [],
      });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      toast({ title: r.data.title, description: r.data.description, tone: "ok" });
      router.refresh();
    });
  return (
    <div className="flex flex-col gap-3 border-t border-v2-line2 pt-4" data-owner-reports>
      <Select
        label="Alla butiker hos en butiksägare"
        value={ownerId}
        onChange={(e) => setOwnerId(e.target.value)}
        options={owners.map((o) => ({
          value: o.id,
          label: `${o.name} (${o.stores.length} butiker)`,
        }))}
      />
      {owner ? (
        <p className="text-sm text-muted">{owner.stores.map((s) => s.name).join(", ")}.</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          onClick={createGroup}
          loading={pending}
          disabled={disabled || !owner}
          iconLeft="plus"
        >
          Skapa en samlad rapport
        </Button>
        <button
          type="button"
          onClick={create}
          disabled={pending || disabled || !owner}
          className="rounded-xs text-sm text-muted underline-offset-4 transition-colors duration-fast ease-instrument hover:text-fg hover:underline disabled:opacity-50 max-md:tap"
        >
          {owner ? `eller en rapport per butik (${owner.stores.length} utkast)` : null}
        </button>
      </div>
      {error ? <StateMessage kind="error" compact message={error} className="px-0" /> : null}
    </div>
  );
}
