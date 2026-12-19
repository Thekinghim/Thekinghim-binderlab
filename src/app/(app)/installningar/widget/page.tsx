import type { Metadata } from "next";

import { Card, CardBody } from "@/components/v2/card";
import { V2Page } from "@/components/v2/shell/page";
import { requireRoute, requireViewer } from "@/server/data/core";
import { listWidgetTokensFor } from "@/server/widget/manage";

import "../_components/settings.css";
import { WidgetPanel } from "./widget-panel";

export const metadata: Metadata = { title: "Widget" };

/**
 * Inställningar → Widget: dagens försäljning på iPhones hemskärm (appen Scriptable).
 * Ägare och admin (requireRoute skickar andra vidare); nycklarna är personliga.
 */
export default async function WidgetPage() {
  await requireRoute("installningar");
  const tokens = await listWidgetTokensFor(await requireViewer());
  return (
    <V2Page title="Widget" sub="Dagens försäljning på iPhones hemskärm.">
      <div className="v2-stack">
        <Card title="Så gör du">
          <CardBody>
            <ol className="st-p flex list-decimal flex-col gap-1.5 pl-5">
              <li>Hämta den gratis appen Scriptable i App Store.</li>
              <li>Tryck på Skapa widget här nedanför och sedan på Kopiera skriptet.</li>
              <li>Öppna Scriptable, tryck på + uppe till höger och klistra in skriptet.</li>
              <li>Tryck på namnet högst upp, döp skriptet till Binderlab och tryck Klar.</li>
              <li>
                Håll fingret på hemskärmen, tryck på + uppe till vänster, välj Scriptable och den
                mellanstora storleken.
              </li>
              <li>
                Håll på widgeten, välj Redigera widget och välj skriptet Binderlab under Script.
              </li>
            </ol>
            <p className="st-p mt-3 text-v2-mute">
              Widgeten visar sålt i dag, antal köp, jämförelse med samma tid förra veckan och varje
              automat. Den uppdateras ungefär var 15:e minut. Nyckeln är personlig: spärra den här
              om telefonen tappas bort.
            </p>
          </CardBody>
        </Card>
        <Card title="Din widget">
          <CardBody>
            <WidgetPanel initial={tokens} />
          </CardBody>
        </Card>
      </div>
    </V2Page>
  );
}
