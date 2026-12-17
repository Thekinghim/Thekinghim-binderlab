import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

import { PeriodSegment } from "../period-segment";
import { V2Back } from "./back";
import { HeaderTools, SyncChip, type DeviceContact } from "./header-tools";
import { PageFilters } from "./page-filters";
import { V2Logo } from "./nav-icon";

/**
 * Sidramen för en V2-sida: rubrik + datum, Uppdaterad, sök, Assistenten och (valfritt)
 * periodvalet, en rad under rubriken ("8 behöver påfyllning · 2 offline"), datastatusen och
 * innehållet. På telefonen står ett chip under rubriken när datan är gammal (SyncChip).
 * Med data-v2-page döljer skalet de gamla sidornas huvud (brödsmulor, filter, underflikar).
 * Sidbytet tonar bara in (150 ms). På telefon står periodvalet i full bredd under rubriken,
 * och sidor utanför bottenradens flikar har en tillbaka-pil före rubriken (V2Back).
 *
 * Serverkomponent: rubrik och text kommer från sidan, verktygen är klientdelar.
 */
export function V2Page({
  title,
  date,
  sub,
  period = false,
  filters = false,
  tools,
  status,
  contact,
  children,
  className,
}: {
  title: ReactNode;
  /** "lördag 21 november" (sidan formaterar i organisationens tidszon). */
  date?: ReactNode;
  /** Raden under rubriken. */
  sub?: ReactNode;
  /** Visa periodvalet 30 dagar / 7 dagar / I dag (?period). */
  period?: boolean;
  /**
   * Visa sidans filter Butik, Automat och "Med VMB" under rubriken (samma val som de gamla
   * sidornas kontextrad), för sidor som räknar per butik eller automat.
   */
  filters?: boolean;
  /** Egna verktyg före sök och periodval (t.ex. en knapp). */
  tools?: ReactNode;
  /**
   * Datastatus under rubriken: bannern när Awish inte hämtar och lagrets lästid (DataStatus i
   * src/app/(app)/_vakt/data-age-line.tsx). Sidan ger den, så att V2Page förblir klientsäker.
   */
  status?: ReactNode;
  /**
   * Automater med Egen app: sidhuvudets "Uppdaterad" visar automatens senaste kontakt i stället
   * för Awish-hämtningen (eller efter den, med also).
   */
  contact?: DeviceContact;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div data-v2-page className={cn("v2-enter", className)}>
      <header className="v2-top">
        <V2Back />
        <h1>
          <span className="mlogo" aria-hidden="true">
            <V2Logo size={24} />
          </span>
          <span className="ttl">{title}</span>
          {date ? <span className="date">{date}</span> : null}
        </h1>
        <div className="flex min-w-0 items-center gap-2">
          {tools}
          <HeaderTools period={period} contact={contact} />
        </div>
      </header>
      <SyncChip />
      {sub ? <div className="v2-sub">{sub}</div> : null}
      {status ? <div className="v2-datastatus">{status}</div> : null}
      {period ? (
        <div className="v2-mperiod">
          <PeriodSegment />
        </div>
      ) : null}
      {filters ? <PageFilters fold /> : null}
      <div className="v2-page-body">{children}</div>
    </div>
  );
}

/** "lördag 21 november" i tidszonen (sidhuvudets datum). */
export function headerDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone,
  }).format(now);
}
