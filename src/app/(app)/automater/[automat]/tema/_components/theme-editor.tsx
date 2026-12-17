"use client";

/**
 * Tema → redigeraren (vänster) och förhandsvisningen 9:16 (höger), ritade från samma
 * tillståndsobjekt. Ägare och admin ändrar, sparar, kopierar från en annan automat och skickar
 * till automaten (förhandsvisning och fingeravtryck som i Styrning). Läsaren ser allt utan
 * knappar. Kontrollen är samma zod-schema som på servern (theme-model.ts); kontrast och det
 * blå ordet är varningar som inte stoppar.
 */

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition, type ReactNode } from "react";

import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Input, Select } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { Segmented } from "@/components/v2/segmented";
import { toastV2 } from "@/components/v2/toast";
import type { KioskPublishPreview } from "@/server/kiosk/publish";
import {
  COLOR_KEYS,
  DECORS,
  defaultTheme,
  MAX_BANNERS,
  newBanner,
  RADIUS_KEYS,
  themeSchema,
  themeWarnings,
  type BannerDecor,
  type ColorKey,
  type HeroBanner,
  type Localized,
  type RadiusKey,
  type ScreenTheme,
} from "@/server/kiosk/theme-model";

import { ConfirmSheet } from "../../styr/_components/confirm";
import { newKey, useKioskFlow } from "../../styrning/_components/use-kiosk-flow";
import {
  previewThemePublishAction,
  publishThemeAction,
  saveKioskThemeAction,
  uploadKioskPackImageAction,
} from "../actions";
import { ColorField } from "./color-field";
import { ThemePreview, type PreviewLang, type PreviewSlot } from "./theme-preview";

export interface EditorTitle {
  titleId: string;
  name: string;
  imageSrc: string | null;
}

export interface EditorCopySource {
  machineId: string;
  code: string;
  name: string;
  theme: ScreenTheme;
}

const COLOR_LABEL: Record<ColorKey, string> = {
  background: "Bakgrund",
  surface: "Rutor",
  surfaceRaised: "Upphöjda delar",
  border: "Kantlinje",
  borderStrong: "Kraftig kantlinje",
  text: "Text",
  textMuted: "Dämpad text",
  textFaint: "Svag text",
  accent: "Knappar (accent)",
  accentDeep: "Knappar, mörkare",
  onAccent: "Text på knappar",
  accentText: "Blå text",
  logoBlue: "Logans blå",
  warning: "Få kvar (gul)",
  onWarning: "Text på gul",
  danger: "Fel",
  dangerBackground: "Felets bakgrund",
  success: "Klart",
  soldOut: "Slut",
  spotlight: "Glöd bakom pack",
  popularBackground: "Populär-etikett",
  onPopular: "Text på Populär",
  simulatorBackground: "Simulatorns rad",
  simulatorText: "Simulatorns text",
};

const MAIN_COLORS: readonly ColorKey[] = [
  "background",
  "surface",
  "text",
  "textMuted",
  "accent",
  "onAccent",
  "accentText",
  "logoBlue",
  "warning",
  "spotlight",
];

const RADIUS_LABEL: Record<RadiusKey, string> = {
  badge: "Etiketter",
  button: "Knappar",
  card: "Kort",
  tile: "Packrutor",
  hero: "Banner",
  cta: "Stora knappar",
  dock: "Varukorgen",
};

const DECOR_LABEL: Record<BannerDecor, string> = { CARD: "Kort", WINTER: "Vinter", NONE: "Ingen" };

function sameTheme(a: ScreenTheme, b: ScreenTheme): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Ett tal i fältet; tomt eller fel blir NaN, som kontrollen säger ifrån om. */
function NumberField({
  id,
  label,
  value,
  onChange,
  suffix,
  step,
  disabled,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
  suffix?: string;
  step?: number;
  disabled?: boolean;
}) {
  return (
    <div className="v2-field tema-num">
      <label htmlFor={id}>{label}</label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        step={step ?? 1}
        suffix={suffix}
        disabled={disabled}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? Number.NaN : Number(e.target.value))}
      />
    </div>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="v2-field">
      <label htmlFor={id}>{label}</label>
      <Input
        id={id}
        value={value}
        maxLength={80}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function Check({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 text-v2-sm">
      <input
        type="checkbox"
        className="size-4"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card title={title}>
      <div className="tema-body">{children}</div>
    </Card>
  );
}

export function ThemeEditor({
  machineId,
  code,
  canEdit,
  initial,
  saved,
  status,
  slots,
  titles: initialTitles,
  copyFrom,
}: {
  machineId: string;
  code: string;
  canEdit: boolean;
  initial: ScreenTheme;
  saved: boolean;
  /** "Skickat till automaten", "Ändrat sedan senaste versionen" … */
  status: string;
  slots: PreviewSlot[];
  titles: EditorTitle[];
  copyFrom: EditorCopySource[];
}) {
  const router = useRouter();
  const [theme, setTheme] = useState<ScreenTheme>(initial);
  const [baseline, setBaseline] = useState<ScreenTheme>(initial);
  const [isSaved, setIsSaved] = useState(saved);
  const [lang, setLang] = useState<PreviewLang>("sv");
  const [showAttract, setShowAttract] = useState(false);
  const [copiedFrom, setCopiedFrom] = useState<string | null>(null);
  const [copyPick, setCopyPick] = useState(copyFrom[0]?.machineId ?? "");
  const [titles, setTitles] = useState(initialTitles);
  const [message, setMessage] = useState<{
    tone: "success" | "critical" | "info";
    text: string;
  } | null>(null);
  const [pending, startTransition] = useTransition();
  const [uploading, setUploading] = useState<string | null>(null);
  const publish = useKioskFlow<KioskPublishPreview>();
  const keyRef = useRef(newKey());

  const ro = !canEdit;
  const dirty = !sameTheme(theme, baseline);
  const parsed = useMemo(() => themeSchema.safeParse(theme), [theme]);
  const errors = parsed.success ? [] : [...new Set(parsed.error.issues.map((i) => i.message))];
  const warnings = parsed.success ? themeWarnings(parsed.data) : [];
  const images = useMemo(
    () => new Map(titles.filter((t) => t.imageSrc).map((t) => [t.titleId, t.imageSrc as string])),
    [titles],
  );
  const titleName = useMemo(() => new Map(titles.map((t) => [t.titleId, t.name])), [titles]);
  // Titlarna i automatens fack: bara de kan stå i en banner (automaten visar bara pack den har).
  const inMachine = useMemo(
    () => new Set(slots.flatMap((s) => (s.titleId ? [s.titleId] : []))),
    [slots],
  );

  function edit(fn: (t: ScreenTheme) => void) {
    setTheme((prev) => {
      const next = structuredClone(prev);
      fn(next);
      return next;
    });
    keyRef.current = newKey();
  }

  function editBanner(i: number, fn: (b: HeroBanner) => void) {
    edit((t) => {
      const b = t.hero.banners[i];
      if (b) fn(b);
    });
  }

  function setText(target: Localized, v: string) {
    target[lang] = v;
  }

  function save() {
    if (!parsed.success) return;
    setMessage(null);
    const sent = theme;
    startTransition(async () => {
      try {
        const res = await saveKioskThemeAction({
          machineId,
          theme: sent,
          copiedFrom,
          idempotencyKey: keyRef.current,
        });
        if (res.ok) {
          setBaseline(sent);
          setIsSaved(true);
          setCopiedFrom(null);
          keyRef.current = newKey();
          toastV2("Temat är sparat.", { tone: "success" });
          router.refresh();
        } else {
          setMessage({ tone: "critical", text: res.error });
        }
      } catch {
        setMessage({ tone: "critical", text: "Vi vet inte om temat sparades. Ladda om sidan." });
      }
    });
  }

  async function upload(titleId: string, file: File | undefined) {
    if (!file) return;
    setUploading(titleId);
    setMessage(null);
    try {
      const form = new FormData();
      form.set("titleId", titleId);
      form.set("image", file);
      const res = await uploadKioskPackImageAction(form);
      if (res.ok) {
        setTitles((list) =>
          list.map((t) =>
            t.titleId === titleId ? { ...t, imageSrc: `${res.data.imageSrc}?v=${Date.now()}` } : t,
          ),
        );
        setMessage({
          tone: "success",
          text: "Bilden är uppladdad. Skicka temat igen för att automaten ska få den.",
        });
      } else {
        setMessage({ tone: "critical", text: res.error });
      }
    } catch {
      setMessage({ tone: "critical", text: "Bilden gick inte att ladda upp. Försök igen." });
    } finally {
      setUploading(null);
    }
  }

  const source = copyFrom.find((c) => c.machineId === copyPick) ?? null;

  return (
    <div className="v2-cols tema-cols">
      <div className="v2-stack">
        {ro ? <Notice tone="info" title="Du kan se temat men inte ändra det." /> : null}

        {canEdit ? (
          <Card title="Tema">
            <div className="tema-body">
              <p className="text-v2-sm text-v2-mute">{status}</p>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  touch
                  pending={pending}
                  disabled={!dirty || errors.length > 0}
                  onClick={save}
                >
                  Spara
                </Button>
                <Button
                  touch
                  variant="act"
                  disabled={dirty || !isSaved}
                  onClick={() => publish.start(() => previewThemePublishAction(machineId))}
                >
                  Skicka till automaten
                </Button>
                <Button
                  touch
                  variant="quiet"
                  disabled={sameTheme(theme, defaultTheme())}
                  onClick={() => {
                    edit((t) => Object.assign(t, defaultTheme()));
                    setCopiedFrom(null);
                    setMessage({
                      tone: "info",
                      text: "Standardtemat är tillbaka. Spara för att behålla det.",
                    });
                  }}
                >
                  Återställ standard
                </Button>
                {dirty ? (
                  <span className="text-v2-xs text-v2-mute">Ändringar som inte är sparade.</span>
                ) : null}
                {!dirty && !isSaved ? (
                  <span className="text-v2-xs text-v2-mute">Spara temat innan det skickas.</span>
                ) : null}
              </div>
              {copyFrom.length > 0 ? (
                <div className="flex flex-wrap items-end gap-2">
                  <div className="v2-field">
                    <label htmlFor="tema-copy">Kopiera från en annan automat</label>
                    <Select
                      id="tema-copy"
                      value={copyPick}
                      onChange={(e) => setCopyPick(e.target.value)}
                    >
                      {copyFrom.map((c) => (
                        <option key={c.machineId} value={c.machineId}>
                          {c.code} · {c.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <Button
                    touch
                    disabled={!source}
                    onClick={() => {
                      if (!source) return;
                      edit((t) => Object.assign(t, structuredClone(source.theme)));
                      setCopiedFrom(source.machineId);
                      setMessage({
                        tone: "info",
                        text: `Temat från ${source.code} är kopierat. Spara för att behålla det.`,
                      });
                    }}
                  >
                    Kopiera
                  </Button>
                </div>
              ) : null}
              {errors.length > 0 ? (
                <Notice tone="critical" title="Rätta innan du sparar">
                  {errors.map((e) => (
                    <p key={e}>{e}</p>
                  ))}
                </Notice>
              ) : null}
              {warnings.length > 0 ? (
                <Notice tone="warning" title="Att se över">
                  {warnings.map((w) => (
                    <p key={w}>{w}</p>
                  ))}
                </Notice>
              ) : null}
              {message ? (
                <Notice tone={message.tone} live>
                  {message.text}
                </Notice>
              ) : null}
            </div>
          </Card>
        ) : null}

        <Section title="Språk att redigera">
          <Segmented
            ariaLabel="Språk"
            options={[
              { value: "sv", label: "Svenska" },
              { value: "en", label: "English" },
            ]}
            value={lang}
            onChange={setLang}
          />
          <TextField
            id="tema-tagline"
            label="Undertiteln i rubrikraden"
            value={theme.tagline[lang]}
            disabled={ro}
            onChange={(v) => edit((t) => setText(t.tagline, v))}
          />
        </Section>

        <Section title="Färger">
          <div className="tema-colors">
            {MAIN_COLORS.map((k) => (
              <ColorField
                key={k}
                id={`tema-c-${k}`}
                label={COLOR_LABEL[k]}
                value={theme.colors[k]}
                disabled={ro}
                onChange={(v) => edit((t) => void (t.colors[k] = v))}
              />
            ))}
          </div>
          <NumberField
            id="tema-spot"
            label="Glödens styrka"
            suffix="%"
            value={Math.round(theme.colors.spotlightAlpha * 100)}
            disabled={ro}
            onChange={(v) => edit((t) => void (t.colors.spotlightAlpha = v / 100))}
          />
          <details>
            <summary className="text-v2-sm text-v2-mute">Fler färger</summary>
            <div className="tema-colors mt-2">
              {COLOR_KEYS.filter((k) => !MAIN_COLORS.includes(k)).map((k) => (
                <ColorField
                  key={k}
                  id={`tema-c-${k}`}
                  label={COLOR_LABEL[k]}
                  value={theme.colors[k]}
                  disabled={ro}
                  onChange={(v) => edit((t) => void (t.colors[k] = v))}
                />
              ))}
            </div>
          </details>
        </Section>

        <Section title="Hörn">
          <div className="tema-grid">
            {RADIUS_KEYS.map((k) => (
              <NumberField
                key={k}
                id={`tema-r-${k}`}
                label={RADIUS_LABEL[k]}
                suffix="dp"
                value={theme.radii[k]}
                disabled={ro}
                onChange={(v) => edit((t) => void (t.radii[k] = v))}
              />
            ))}
          </div>
        </Section>

        <Section title="Bannrar">
          <Check
            label="Visa bannrar överst"
            checked={theme.hero.enabled}
            disabled={ro}
            onChange={(v) => edit((t) => void (t.hero.enabled = v))}
          />
          <div className="tema-grid">
            <NumberField
              id="tema-h-int"
              label="Tid per banner"
              suffix="s"
              step={0.5}
              value={theme.hero.intervalMs / 1000}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.hero.intervalMs = Math.round(v * 1000)))}
            />
            <NumberField
              id="tema-h-tr"
              label="Bytets längd"
              suffix="ms"
              step={50}
              value={theme.hero.transitionMs}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.hero.transitionMs = v))}
            />
            <NumberField
              id="tema-h-hf"
              label="Höjd av skärmen"
              suffix="%"
              value={Math.round(theme.hero.heightFraction * 100)}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.hero.heightFraction = v / 100))}
            />
            <NumberField
              id="tema-h-max"
              label="Största höjd"
              suffix="dp"
              step={10}
              value={theme.hero.maxHeightDp}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.hero.maxHeightDp = v))}
            />
          </div>

          <ol className="tema-banners">
            {theme.hero.banners.map((b, i) => (
              <li key={b.id} className="tema-banner">
                <div className="flex flex-wrap items-center gap-2">
                  <b className="text-v2-sm">
                    Banner {i + 1}
                    {b.headline[lang] ? ` · ${b.headline[lang]}` : ""}
                  </b>
                  {canEdit ? (
                    <span className="ml-auto flex gap-1">
                      <Button
                        size="sm"
                        variant="quiet"
                        aria-label={`Flytta banner ${i + 1} upp`}
                        disabled={i === 0}
                        onClick={() =>
                          edit((t) => {
                            const list = t.hero.banners;
                            [list[i - 1], list[i]] = [list[i]!, list[i - 1]!];
                          })
                        }
                      >
                        ↑
                      </Button>
                      <Button
                        size="sm"
                        variant="quiet"
                        aria-label={`Flytta banner ${i + 1} ner`}
                        disabled={i === theme.hero.banners.length - 1}
                        onClick={() =>
                          edit((t) => {
                            const list = t.hero.banners;
                            [list[i], list[i + 1]] = [list[i + 1]!, list[i]!];
                          })
                        }
                      >
                        ↓
                      </Button>
                      <Button
                        size="sm"
                        variant="quiet"
                        onClick={() => edit((t) => void t.hero.banners.splice(i, 1))}
                      >
                        Ta bort
                      </Button>
                    </span>
                  ) : null}
                </div>
                <div className="tema-grid">
                  <TextField
                    id={`tema-b${i}-label`}
                    label="Etikett"
                    value={b.label[lang]}
                    disabled={ro}
                    onChange={(v) => editBanner(i, (x) => setText(x.label, v))}
                  />
                  <TextField
                    id={`tema-b${i}-head`}
                    label="Rubrik"
                    value={b.headline[lang]}
                    disabled={ro}
                    onChange={(v) => editBanner(i, (x) => setText(x.headline, v))}
                  />
                  <TextField
                    id={`tema-b${i}-acc`}
                    label="Ordet i blått"
                    value={b.accentWord[lang]}
                    disabled={ro}
                    onChange={(v) => editBanner(i, (x) => setText(x.accentWord, v))}
                  />
                  <TextField
                    id={`tema-b${i}-sub`}
                    label="Undertext"
                    value={b.subline[lang]}
                    disabled={ro}
                    onChange={(v) => editBanner(i, (x) => setText(x.subline, v))}
                  />
                </div>
                <div className="v2-field">
                  <span className="text-v2-sm font-semibold">Mönster</span>
                  <Segmented
                    ariaLabel={`Banner ${i + 1}: mönster`}
                    options={DECORS.map((d) => ({ value: d, label: DECOR_LABEL[d] }))}
                    value={b.decor}
                    onChange={(d) => !ro && editBanner(i, (x) => void (x.decor = d))}
                  />
                </div>
                <div className="tema-colors">
                  {b.gradient.map((g, gi) => (
                    <div key={gi} className="flex items-end gap-1">
                      <ColorField
                        id={`tema-b${i}-g${gi}`}
                        label={`Bakgrund ${gi + 1}`}
                        value={g}
                        disabled={ro}
                        onChange={(v) => editBanner(i, (x) => void (x.gradient[gi] = v))}
                      />
                      {canEdit && b.gradient.length > 2 ? (
                        <Button
                          size="sm"
                          variant="quiet"
                          aria-label={`Ta bort bakgrund ${gi + 1}`}
                          onClick={() => editBanner(i, (x) => void x.gradient.splice(gi, 1))}
                        >
                          ×
                        </Button>
                      ) : null}
                    </div>
                  ))}
                  {canEdit && b.gradient.length < 4 ? (
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() =>
                        editBanner(
                          i,
                          (x) => void x.gradient.push(x.gradient[x.gradient.length - 1]!),
                        )
                      }
                    >
                      Lägg till färg
                    </Button>
                  ) : null}
                </div>

                <div className="tema-packs">
                  <span className="text-v2-sm font-semibold">Pack (högst 3)</span>
                  <p className="text-v2-xs text-v2-mute">
                    Bara pack som finns i automaten visas. Utan pack visar automaten de första
                    packen i lager. Bara bilder som ni laddat upp här skickas till automaten.
                  </p>
                  <ul>
                    {b.packs.map((titleId, pi) => {
                      const t = titles.find((x) => x.titleId === titleId);
                      return (
                        <li key={`${titleId}-${pi}`} className="tema-pack-row">
                          {t?.imageSrc ? (
                            // eslint-disable-next-line @next/next/no-img-element -- egen bildväg, samma ursprung
                            <img src={t.imageSrc} alt="" className="tema-thumb" />
                          ) : (
                            <span className="tema-thumb tema-thumb-empty" aria-hidden="true" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-v2-sm">
                            {titleName.get(titleId) ?? "Okänt pack"}
                            {!inMachine.has(titleId) ? (
                              <span className="text-v2-warn-text">
                                {" "}
                                · finns inte i automaten, visas inte
                              </span>
                            ) : t && !t.imageSrc ? (
                              <span className="text-v2-mute"> · ingen bild</span>
                            ) : null}
                          </span>
                          {canEdit ? (
                            <>
                              <label className="tema-upload text-v2-xs">
                                {uploading === titleId
                                  ? "Laddar upp…"
                                  : t?.imageSrc
                                    ? "Byt bild"
                                    : "Ladda upp bild"}
                                <input
                                  type="file"
                                  accept="image/png,image/jpeg,image/webp"
                                  className="sr-only"
                                  disabled={uploading !== null}
                                  onChange={(e) => {
                                    void upload(titleId, e.target.files?.[0]);
                                    e.target.value = "";
                                  }}
                                />
                              </label>
                              <Button
                                size="sm"
                                variant="quiet"
                                aria-label="Ta bort packet"
                                onClick={() => editBanner(i, (x) => void x.packs.splice(pi, 1))}
                              >
                                ×
                              </Button>
                            </>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                  {canEdit && b.packs.length < 3 ? (
                    <Select
                      aria-label={`Banner ${i + 1}: lägg till pack`}
                      value=""
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v) editBanner(i, (x) => void (x.packs.includes(v) || x.packs.push(v)));
                      }}
                    >
                      <option value="">Lägg till pack…</option>
                      {titles
                        .filter((t) => inMachine.has(t.titleId) && !b.packs.includes(t.titleId))
                        .map((t) => (
                          <option key={t.titleId} value={t.titleId}>
                            {t.name}
                            {t.imageSrc ? "" : " (ingen bild)"}
                          </option>
                        ))}
                    </Select>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
          {canEdit && theme.hero.banners.length < MAX_BANNERS ? (
            <div>
              <Button
                touch
                onClick={() => edit((t) => void t.hero.banners.push(newBanner(t.hero.banners)))}
              >
                Lägg till banner
              </Button>
            </div>
          ) : null}
        </Section>

        <Section title="Vilobild">
          <Check
            label="Visa vilobilden när ingen rört skärmen"
            checked={theme.attract.enabled}
            disabled={ro}
            onChange={(v) => edit((t) => void (t.attract.enabled = v))}
          />
          <div className="tema-grid">
            <NumberField
              id="tema-a-idle"
              label="Efter"
              suffix="s"
              step={5}
              value={theme.attract.afterIdleMs / 1000}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.attract.afterIdleMs = Math.round(v * 1000)))}
            />
            <NumberField
              id="tema-a-panel"
              label="Tid per panel"
              suffix="s"
              step={0.5}
              value={theme.attract.panelIntervalMs / 1000}
              disabled={ro}
              onChange={(v) => edit((t) => void (t.attract.panelIntervalMs = Math.round(v * 1000)))}
            />
            <TextField
              id="tema-a-head"
              label="Rubrik"
              value={theme.attract.headline[lang]}
              disabled={ro}
              onChange={(v) => edit((t) => setText(t.attract.headline, v))}
            />
            <TextField
              id="tema-a-acc"
              label="Ordet i blått"
              value={theme.attract.accentWord[lang]}
              disabled={ro}
              onChange={(v) => edit((t) => setText(t.attract.accentWord, v))}
            />
            <TextField
              id="tema-a-sub"
              label="Undertext"
              value={theme.attract.subline[lang]}
              disabled={ro}
              onChange={(v) => edit((t) => setText(t.attract.subline, v))}
            />
            <TextField
              id="tema-a-btn"
              label="Knappen"
              value={theme.attract.button[lang]}
              disabled={ro}
              onChange={(v) => edit((t) => setText(t.attract.button, v))}
            />
          </div>
        </Section>
      </div>

      <div className="tema-aside">
        <Card title="Förhandsvisning">
          <div className="tema-body">
            <Segmented
              ariaLabel="Visa"
              options={[
                { value: "shop", label: "Handla" },
                { value: "attract", label: "Vilobild" },
              ]}
              value={showAttract ? "attract" : "shop"}
              onChange={(v) => setShowAttract(v === "attract")}
            />
            <ThemePreview
              theme={theme}
              lang={lang}
              slots={slots}
              images={images}
              attract={showAttract}
            />
            <p className="text-v2-xs text-v2-mute">
              Ungefär som automatens skärm (stående, 9:16). Facken och priserna är automatens.
            </p>
          </div>
        </Card>
      </div>

      <ConfirmSheet
        open={publish.open}
        onOpenChange={publish.onOpenChange}
        title={`Skicka temat till ${code}?`}
        description="Automaten hämtar versionen inom en minut och byter när ingen handlar."
        preview={publish.preview}
        loading={publish.loading}
        loadingText="Jämför med automatens version…"
        error={publish.error}
        pending={publish.pending}
        confirmLabel={publish.preview ? `Skicka version ${publish.preview.revision}` : "Skicka"}
        onConfirm={() =>
          publish.apply((p) =>
            publishThemeAction(machineId, {
              fingerprint: p.fingerprint,
              idempotencyKey: p.idempotencyKey,
            }),
          )
        }
      />
    </div>
  );
}
