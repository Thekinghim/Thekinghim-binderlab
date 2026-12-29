import Link from "next/link";

import { Card } from "@/components/v2/card";
import { CARD_PROVIDER_LABEL } from "@/lib/card-provider";
import { coverageRangeText } from "@/domain/payout-coverage";
import type { IncomingProvider, IncomingView } from "@/server/payouts/incoming";

import { dayMonth, kr, krExact, monthName } from "../../_components/fmt";
import { LoomisSheet } from "./loomis-sheet";

function Row({ p, today }: { p: IncomingProvider; today: string }) {
  const name = CARD_PROVIDER_LABEL[p.provider];
  return (
    <div className="ut-row" data-incoming={p.provider}>
      <div>
        <div className="nm">{name}</div>
        {p.last ? (
          <>
            <div className="sm">
              {p.from <= today
                ? `Sålt sedan ${dayMonth(p.from)}: ${kr(p.soldOre)}`
                : "Allt till och med i dag är betalt"}
            </div>
            <div className="sm">
              Kom senast: {krExact(p.last.amountOre)} den {dayMonth(p.last.date)}
            </div>
            <div className="sm">
              Har betalat i {monthName(today)}: {krExact(p.receivedMonthOre)}
            </div>
            {p.gaps.map((g) => (
              <div className="sm ut-warn" key={g.start} data-gap={g.start}>
                Ingen utbetalning inlagd för {coverageRangeText(g.start, g.end)} (sålt för{" "}
                {kr(g.soldOre)})
              </div>
            ))}
            {p.provider === "loomis" ? (
              <div className="sm">
                <Link
                  href={`/ekonomi?vy=kortsystem&from=${p.last.date.slice(0, 7)}-01&to=${today}`}
                  className="ut-link"
                >
                  Se eller ta bort utbetalningar från Loomis
                </Link>
              </div>
            ) : null}
          </>
        ) : (
          <div className="sm">
            Ingen utbetalning är inlagd än. Lägg in det som har kommit, så räknar vi ut resten. Sålt
            sedan {dayMonth(p.from)}: {kr(p.soldOre)}
          </div>
        )}
      </div>
      <div className="am">{p.expectedOre === null ? "–" : `ca ${kr(p.expectedOre)}`}</div>
      {p.provider === "loomis" && (p.gaps.length > 0 || p.from <= today) ? (
        <div className="go">
          <LoomisSheet
            today={today}
            from={p.gaps[0]?.start ?? p.from}
            until={p.gaps[0]?.end ?? today}
            days={p.days}
            daysFrom={p.daysFrom}
          />
        </div>
      ) : null}
    </div>
  );
}

/** "Pengar på väg in": vad Nayax och Loomis Pay har betalat och ungefär ska betala än. */
export function IncomingCard({ view }: { view: IncomingView }) {
  if (view.providers.length === 0) return null;
  return (
    <Card title="Pengar på väg in">
      <div className="ut-rows" data-testid="incoming">
        {view.providers.map((p) => (
          <Row key={p.provider} p={p} today={view.today} />
        ))}
        {view.totalOre !== null && view.providers.length > 1 ? (
          <div className="ut-row">
            <div className="nm">Tillsammans</div>
            <div className="am" data-testid="incoming-total">
              ca {kr(view.totalOre)}
            </div>
          </div>
        ) : null}
        <div className="ut-row info">
          <div className="sm">
            Uppskattning: det som sålts och inte är betalt än, minus kortavgiften. Pengar som kommit
            men inte är inlagda här räknas fortfarande som på väg.
          </div>
        </div>
      </div>
    </Card>
  );
}
