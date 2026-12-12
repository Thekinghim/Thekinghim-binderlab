import { Card, CardBody } from "@/components/v2/card";
import { formatDateTime } from "@/lib/format";
import { wallClockIn } from "@/components/shell/period-state";
import type { SessionUser } from "@/server/access";
import { LANE_SOURCE_LABEL, laneEventText } from "@/server/vndy/lane-text";
import { loadVndyLanesFor, type VndyLaneHistoryRow } from "@/server/vndy/lanes-view";

import { VndyLaneEditor } from "./vndy-lane-editor";
import { VndyPriceEditor } from "./vndy-price-editor";

/**
 * Kortet "Fack i Vndy" på automatens sida (fliken Lager): kapacitet och räknestatus per fack,
 * "Priser i Vndy" (försäljningspriset per vara, ägare och admin) och historiken per fack
 * (ägare och admin). Visas bara för Vndy-automater.
 */
export async function VndyLanesCard({
  user,
  orgId,
  machineId,
  timeZone,
  now,
}: {
  user: SessionUser;
  orgId: string;
  machineId: string;
  timeZone: string;
  now: string;
}) {
  const data = await loadVndyLanesFor(user, orgId, machineId, new Date(now)).catch(
    (error: unknown) => {
      console.error("[vndy] facken kunde inte läsas:", error instanceof Error ? error.name : error);
      return null;
    },
  );
  if (!data || data.lanes.length === 0) return null;
  return (
    <>
      <Card title="Fack i Vndy" id="fack">
        <CardBody>
          <VndyLaneEditor machineId={machineId} lanes={data.lanes} canEdit={data.canEdit} />
        </CardBody>
      </Card>
      {data.showPrices ? (
        <Card title="Priser i Vndy" id="priser">
          <CardBody>
            <VndyPriceEditor machineId={machineId} lanes={data.lanes} />
          </CardBody>
        </Card>
      ) : null}
      {data.showPrices ? <LaneHistory rows={data.history} timeZone={timeZone} now={now} /> : null}
    </>
  );
}

function LaneHistory({
  rows,
  timeZone,
  now,
}: {
  rows: readonly VndyLaneHistoryRow[];
  timeZone: string;
  now: string;
}) {
  const at = (iso: string) =>
    formatDateTime(wallClockIn(new Date(iso), timeZone), {
      now: wallClockIn(new Date(now), timeZone),
    });
  return (
    <Card title="Historik per fack" id="fack-historik">
      <CardBody>
        {rows.length === 0 ? (
          <p className="ops-p">
            Inga ändringar än. Ny vara, nytt pris, dolda fack och stora hopp i antalet sparas här
            (vanliga köp sparas inte).
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-v2-line2 text-v2-sm">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap gap-x-2 py-2">
                <span className="tnum font-[650]">Fack {r.slotNo}</span>
                <span className="tnum text-v2-mute">{at(r.at)}</span>
                <span>{laneEventText(r, true)}</span>
                <span className="text-v2-mute">· {LANE_SOURCE_LABEL[r.source]}</span>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}
