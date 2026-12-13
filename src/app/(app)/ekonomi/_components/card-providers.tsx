import { StateMessage } from "@/components/ui/state-message";
import { Card, CardBody } from "@/components/v2/card";
import { formatDate, formatInt } from "@/lib/format";
import { CARD_PROVIDER_LABEL } from "@/lib/card-provider";
import type { CardProviderView } from "@/server/accounting";

import { isoToDate, periodText, plural, sek } from "../_lib/view";
import { CardProviderTable } from "./card-provider-table";
import { LoomisPayout } from "./loomis-payout";
import { PayoutArchive } from "./payout-archive";

/**
 * Ekonomi → Kortsystem: sålt i automaterna och inkommet på kontot, uppdelat på Nayax och
 * Loomis Pay. Sålt räknas på det kortsystem automaten har nu (ändras på automatens sida).
 */
export function CardProviders({
  view,
  today,
  canEdit,
}: {
  view: CardProviderView;
  today: string;
  canEdit: boolean;
}) {
  const loomis = view.providers.find((p) => p.provider === "loomis");
  const noLoomisMachines = (loomis?.machines ?? 0) === 0;
  const formPeriod = {
    start: view.period.start > today ? today : view.period.start,
    end: view.period.end > today ? today : view.period.end,
  };
  return (
    <>
      <div className="grid grid-cols-1 gap-[14px] md:grid-cols-2">
        {view.providers.map((p) => (
          <div key={p.provider} className="v2-card" data-card-provider={p.provider}>
            <div className="v2-card-hd">
              <div className="flex min-w-0 flex-col gap-0.5">
                <h2>{CARD_PROVIDER_LABEL[p.provider]}</h2>
                <p className="text-v2-sm text-v2-mute">
                  {plural(p.machines, "automat", "automater")}
                </p>
              </div>
            </div>
            <dl className="v2-card-body grid grid-cols-2 gap-x-4 gap-y-3">
              <div>
                <dt className="text-v2-sm text-v2-mute">Sålt</dt>
                <dd className="tnum text-v2-lg font-[650] text-v2-ink">{sek(p.salesOre)}</dd>
                <dd className="text-v2-sm text-v2-mute">{formatInt(p.orders)} köp</dd>
              </div>
              <div>
                <dt className="text-v2-sm text-v2-mute">Inkommet</dt>
                <dd className="tnum text-v2-lg font-[650] text-v2-ink">{sek(p.receivedOre)}</dd>
                <dd className="text-v2-sm text-v2-mute">
                  {plural(p.payouts, "utbetalning", "utbetalningar")}
                </dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
      <p className="text-v2-sm text-v2-mute">
        Sålt är före kortavgift, inkommet är det som kom in på kontot (dagen pengarna kom). Köpen
        räknas på det kortsystem automaten har nu.
        {noLoomisMachines
          ? " Ingen automat har Loomis Pay än: välj kortsystem under Redigera på automatens sida."
          : ""}
      </p>

      <div className="v2-cols">
        <div className="v2-stack">
          <Card title="Per månad">
            <CardBody>
              {view.months.length > 0 ? (
                <CardProviderTable
                  rows={view.months.map((m) => ({
                    month: m.month,
                    nayaxSalesOre: m.byProvider.nayax.salesOre,
                    nayaxReceivedOre: m.byProvider.nayax.receivedOre,
                    loomisSalesOre: m.byProvider.loomis.salesOre,
                    loomisReceivedOre: m.byProvider.loomis.receivedOre,
                  }))}
                />
              ) : (
                <StateMessage kind="empty" message="Inget sålt och inget inkommet i perioden." />
              )}
            </CardBody>
          </Card>
          <Card title="Utbetalningar i perioden" count={view.payouts.length || null}>
            <CardBody>
              {view.payouts.length > 0 ? (
                <ul className="flex flex-col">
                  {view.payouts.map((p) => (
                    <li
                      key={p.id}
                      data-provider-payout={p.provider}
                      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line py-3 first:border-t-0 first:pt-0"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <p className="text-v2-md text-fg">
                          {CARD_PROVIDER_LABEL[p.provider]} · {p.reference}
                        </p>
                        <p className="text-v2-sm text-v2-mute">
                          Gäller {periodText({ start: p.periodStart, end: p.periodEnd })}
                          {p.paidOn
                            ? ` · kom in ${formatDate(isoToDate(p.paidOn), { year: "auto" })}`
                            : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <p className="tnum text-v2-md text-fg">{sek(p.amountOre)}</p>
                        {canEdit && p.provider === "loomis" ? (
                          <PayoutArchive id={p.id} reference={p.reference} />
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <StateMessage kind="empty" message="Ingen utbetalning kom in i perioden." />
              )}
            </CardBody>
          </Card>
        </div>
        {canEdit ? (
          <div className="v2-stack">
            <Card title="Lägg in utbetalning från Loomis" id="loomis-utbetalning">
              <CardBody>
                <LoomisPayout
                  key={`${formPeriod.start}-${formPeriod.end}`}
                  today={today}
                  period={formPeriod}
                />
                <p className="mt-3 text-v2-sm text-v2-mute">
                  Utbetalningar från Nayax läggs in under Avstämning eller Pengar → Utbetalningar.
                </p>
              </CardBody>
            </Card>
          </div>
        ) : null}
      </div>
    </>
  );
}
