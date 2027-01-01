"use client";

import { useState } from "react";

import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Field, Input } from "@/components/v2/field";
import { fileNameFrom, saveFile, saveRoute } from "@/components/v2/save-file";

import { saveDocumentParties } from "../actions";

type Lang = "en" | "sv";

/** Telefonen har en dela-meny med "Spara i Filer" (src/components/v2/save-file.ts). */
const shares = (file: File) =>
  saveRoute(navigator, window.matchMedia("(pointer: coarse)").matches, file) === "share";

/**
 * Underlaget till partnern som PDF. Bolagen skrivs en gång och sparas. På datorn laddas
 * PDF:en ned direkt, på telefonen sparas eller skickas den med en knapp när den är klar.
 */
export function PdfCard({
  start,
  end,
  parties,
}: {
  start: string;
  end: string;
  parties: { from: string; to: string; saved: boolean };
}) {
  // from = partnerns bolag, to = vårt (som fakturan); underlaget skrivs från oss till partnern.
  const [from, setFrom] = useState(parties.from);
  const [to, setTo] = useState(parties.to);
  const [saved, setSaved] = useState(parties.saved ? `${parties.from}|${parties.to}` : "");
  const [busy, setBusy] = useState<Lang | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);

  const make = async (lang: Lang) => {
    setError(null);
    setFile(null);
    setBusy(lang);
    try {
      if (saved !== `${from}|${to}`) {
        const res = await saveDocumentParties({ from, to });
        if (!res.ok) return setError(res.error);
        setSaved(`${from}|${to}`);
      }
      const res = await fetch(
        `/pengar/utbetalningar/period/pdf?fran=${start}&till=${end}&sprak=${lang}`,
        { credentials: "same-origin" },
      );
      if (res.redirected) return setError("Du har loggats ut. Ladda om sidan och logga in igen.");
      if (!(res.headers.get("content-type") ?? "").includes("application/pdf")) {
        const plain = (res.headers.get("content-type") ?? "").includes("text/plain");
        return setError(plain ? await res.text() : "PDF:en kunde inte skapas. Försök igen.");
      }
      const name = fileNameFrom(res.headers.get("content-disposition"), "underlag.pdf");
      const pdf = new File([await res.blob()], name, { type: "application/pdf" });
      setFile(pdf);
      // Telefonen kräver ett nytt tryck för dela-menyn: knappen nedanför.
      if (!shares(pdf)) await saveFile(pdf, name);
    } catch {
      setError("Ingen kontakt med servern. Försök igen.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Ladda ner som PDF" className="ut-full">
      <div className="ut-form ut-pad" data-testid="period-pdf">
        <p>Summan att fakturera och hur många av varje pack som har sålts. Inga inköpspriser.</p>
        <Field label="Från (ert bolag)" hint="Namn, org.nr, moms.nr och adress.">
          {(p) => (
            <Input {...p} value={to} maxLength={300} onChange={(e) => setTo(e.target.value)} />
          )}
        </Field>
        <Field label="Till (partnerns bolag)" hint="Namn och org.nr. Båda sparas till nästa gång.">
          {(p) => (
            <Input {...p} value={from} maxLength={300} onChange={(e) => setFrom(e.target.value)} />
          )}
        </Field>
        {error ? (
          <p role="alert" className="ut-err">
            {error}
          </p>
        ) : null}
        <Button
          size="lg"
          variant="act"
          pending={busy === "en"}
          disabled={busy !== null}
          onClick={() => void make("en")}
          data-testid="pdf-en"
        >
          Ladda ner PDF på engelska
        </Button>
        <Button
          size="lg"
          pending={busy === "sv"}
          disabled={busy !== null}
          onClick={() => void make("sv")}
          data-testid="pdf-sv"
        >
          Ladda ner PDF på svenska
        </Button>
        {file ? (
          <div role="status" className="ut-form" data-testid="pdf-done">
            {shares(file) ? (
              <>
                <p>PDF:en är klar. Tryck på knappen och välj Spara i Filer eller skicka den.</p>
                <Button size="lg" variant="act" onClick={() => void saveFile(file, file.name)}>
                  Spara eller skicka PDF:en
                </Button>
              </>
            ) : (
              <p>Nedladdad: {file.name}</p>
            )}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
