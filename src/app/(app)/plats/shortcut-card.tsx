"use client";

import { useState, useTransition } from "react";

import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";

import { createShortcutKey } from "./actions";
import { agoText } from "./plats-model";

/**
 * "Var är vi": platsen även när Binderlab är stängt, med iPhones inbyggda app Genvägar.
 * Nyckeln visas en gång; stegen är exakt vad man trycker på.
 */
export function ShortcutCard({
  status,
  now,
}: {
  status: { hasKey: boolean; lastSeenAt: string | null };
  now: number;
}) {
  const [made, setMade] = useState<{ key: string; url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const make = () =>
    startTransition(async () => {
      setError(null);
      const r = await createShortcutKey().catch(() => null);
      if (!r?.ok) return setError(r?.error ?? "Ingen kontakt med servern. Försök igen.");
      setMade(r.data);
    });

  const copy = async (what: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
    } catch {
      setCopied(null);
    }
  };

  return (
    <Card title="Syns även när Binderlab är stängt (iPhone)">
      <CardBody>
        <div className="flex flex-col gap-3 text-sm">
          <p>
            iPhone låter inga webbsidor skicka platsen i bakgrunden. Därför gör vi det med appen{" "}
            <b>Genvägar</b> som redan finns på din iPhone. Du ställer in det en gång (ca 3 min),
            sedan skickas platsen av sig själv, t.ex. varje gång du öppnar en app eller sätter dig i
            bilen.
          </p>
          <p>
            Status:{" "}
            {status.lastSeenAt ? (
              <b>
                senast skickad {agoText(status.lastSeenAt, now || Date.parse(status.lastSeenAt))}
              </b>
            ) : status.hasKey ? (
              "nyckel skapad, men genvägen har inte skickat något än"
            ) : (
              "inte inställt"
            )}
          </p>

          {!made ? (
            <div>
              <Button variant="act" touch onClick={make} pending={pending}>
                {status.hasKey ? "Skapa ny nyckel" : "1. Skapa min nyckel"}
              </Button>
              {status.hasKey ? (
                <p className="mt-1 text-xs text-v2-mute">Den gamla nyckeln slutar då att gälla.</p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="rounded-xl border-black/10 border p-3">
                <p className="font-semibold">Din adress</p>
                <p className="font-mono text-xs break-all">{made.url}</p>
                <Button size="sm" onClick={() => void copy("url", made.url)}>
                  {copied === "url" ? "Kopierad ✓" : "Kopiera adressen"}
                </Button>
              </div>
              <div className="rounded-xl border-black/10 border p-3">
                <p className="font-semibold">Din nyckel (visas bara nu)</p>
                <p className="font-mono text-xs break-all">{made.key}</p>
                <Button size="sm" onClick={() => void copy("key", made.key)}>
                  {copied === "key" ? "Kopierad ✓" : "Kopiera nyckeln"}
                </Button>
              </div>
            </div>
          )}

          <details>
            <summary className="cursor-pointer font-semibold">2. Gör genvägen (en gång)</summary>
            <ol className="mt-2 ml-5 list-decimal space-y-1">
              <li>
                Öppna appen <b>Genvägar</b> → fliken <b>Genvägar</b> → <b>+</b> uppe till höger.
              </li>
              <li>
                Tryck <b>Lägg till åtgärd</b>, sök <b>Hämta nuvarande plats</b> och tryck på den.
              </li>
              <li>
                Sök <b>Hämta innehåll i URL</b> och tryck på den. Tryck på <b>URL</b> och klistra in{" "}
                <b>din adress</b>.
              </li>
              <li>
                Tryck på pilen <b>›</b> i samma åtgärd: <b>Metod</b> = <b>POST</b>,{" "}
                <b>Begärans innehåll</b> = <b>JSON</b>.
              </li>
              <li>
                Tryck <b>Lägg till nytt fält → Text</b>: nyckel <code>nyckel</code>, värde = klistra
                in <b>din nyckel</b>.
              </li>
              <li>
                <b>Lägg till nytt fält → Text</b>: nyckel <code>lat</code>, värde: tryck i fältet →{" "}
                <b>Välj variabel</b> → <b>Nuvarande plats</b> → tryck på den igen → <b>Latitud</b>.
              </li>
              <li>
                Samma sak igen med nyckel <code>lng</code> och <b>Longitud</b>.
              </li>
              <li>
                Döp genvägen till <b>Binderlab plats</b> (överst) och tryck <b>Klar</b>. Tryck på
                den en gång för att testa: svara <b>Tillåt alltid</b> på frågorna. Statusen ovan
                visar &quot;senast skickad nyss&quot;.
              </li>
            </ol>
          </details>

          <details>
            <summary className="cursor-pointer font-semibold">
              3. Låt den köras av sig själv (en gång)
            </summary>
            <ol className="mt-2 ml-5 list-decimal space-y-1">
              <li>
                I Genvägar: fliken <b>Automatisering</b> → <b>+</b> (eller <b>Ny automatisering</b>
                ).
              </li>
              <li>
                Välj <b>App</b> → <b>Välj</b> → bocka i appar du öppnar ofta (t.ex. Meddelanden,
                Telefon, Kartor, Safari, Instagram) → <b>Klar</b>. Låt <b>Är öppnad</b> vara
                ibockat.
              </li>
              <li>
                Välj <b>Kör omedelbart</b> och stäng av <b>Notifiera vid körning</b> → <b>Nästa</b>.
              </li>
              <li>
                Välj genvägen <b>Binderlab plats</b>. Klart!
              </li>
              <li>
                Tips: gör en till automatisering med <b>Bluetooth</b> (eller <b>CarPlay</b>) → din
                bil → <b>Är ansluten</b>, så syns du när du sätter dig i bilen.
              </li>
            </ol>
          </details>

          {error ? (
            <p className="text-red-600" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}
