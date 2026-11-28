import type { Metadata } from "next";

import { FoldCard } from "@/app/(app)/installningar/_components/fold-card";
import "@/app/(app)/installningar/_components/settings.css";
import { Badge } from "@/components/v2/badge";
import { Card, CardBody } from "@/components/v2/card";
import { KeyValues } from "@/components/v2/key-values";
import { V2Page } from "@/components/v2/shell/page";
import { formatInt, formatRelative } from "@/lib/format";
import { loadAdvisorStateFor } from "@/server/assistant/advisor/service";
import { getAssistantConfig } from "@/server/assistant/config";
import { listConversationsFor, loadConversationTurnsFor } from "@/server/assistant/log";
import { toolsForRole } from "@/server/assistant/tools";
import { loadContext } from "@/server/data/core";
import { getActiveOrganization, requireUser } from "@/server/session";

import { ChatScreen } from "./_components/chat-screen";
import { ChatTools, ConversationList } from "./_components/chat-tools";
import { Suggestions } from "./_components/suggestions";

export const metadata: Metadata = { title: "Assistent" };

/** Vad varje verktyg räknar, för användaren (modellen läser verktygens egna beskrivningar). */
const TOOL_ABOUT: Record<string, string> = {
  nyckeltal: "Intäkt, vinst, marginal och order för en period, mot perioden före.",
  lonsamhet: "Lönsamhet per automat, butik, titel, månad, vecka eller dag.",
  iakttagelser: "Det som sticker ut i perioden, med regel och underlag.",
  inkopsforslag: "Vad som ska beställas i dag, hur mycket och när, utifrån prognos och lager.",
  prognos: "Försäljningsprognos för de kommande fyra veckorna, med intervall.",
  salda_pack: "Sålda pack per titel, automat eller dag.",
  lager: "Lagersaldo i automater och våra lager just nu.",
  rackvidd: "Hur många dagar lagret i varje automat räcker vid nuvarande takt.",
  att_gora: "Punkterna i Att göra, mest brådskande först.",
  hitta: "Automater, butiker och titlar med namn och kod.",
  forandring: "Varför vinsten ändrades: mot perioden före, per automat, butik eller titel.",
  butiksandel: "Vad butikerna får enligt avtalet, per månad och i snitt.",
  inkopspriser: "Inköpspris, vad varje order lämnar och marginal per titel.",
  tid_monster: "Försäljning per timme och veckodag.",
  slutsalt: "Vad slutsålda fack kostade i förlorad försäljning.",
  vart_lager: "Vårt lager hemma: pack, räckvidd och veckans behov.",
  besoksplan: "Veckans besök och packlistor, i ordning.",
  automat_status: "Status per automat: i drift, tyst, fel.",
  avtal: "Avtalen: villkor, slutdatum och uppsägning.",
  bokforing: "Bokföringens månader: klara, skickade, siffror.",
  synk: "Hämtningen från Awish: status och senaste gången.",
  foresla_knapp: "Knappar till rätt sida och följdfrågor (ändrar inget).",
  sql_fraga: "Egna uträkningar ur order, lager och priser (bara läsning).",
  dagslage: "Hur dagen går mot en vanlig dag vid samma klockslag.",
  prognos_datum: "Prognos för en dag eller ett datumintervall.",
  butik_resultat: "En butiks resultat och marginal, jämfört mellan perioder.",
  prissimulering: "Vad ett annat pris skulle ge, räknat som appen räknar.",
  takt_i_automat: "Säljtakt per titel i en automat, per dag i maskinen.",
  rakna: "Räknar härledda tal exakt (summor, andelar, skillnader).",
  foresla_atgard: "Föreslår en ändring som du bekräftar (testköp, priser, påminnelser).",
  spara_minne: "Sparar sådant du berättar, till kommande samtal.",
  glom_minne: "Tar bort något ur minnet.",
  web_search: "Söker på webben, t.ex. marknadspriser (med källa).",
};

const ECONOMY_EXAMPLES = [
  "Hur går det i dag jämfört med en vanlig dag?",
  "Vilken automat tjänade mest de senaste 30 dagarna?",
  "Vad ska jag beställa inför nästa vecka?",
  "Hur gick förra veckan jämfört med veckan innan?",
];
/** Ägare och admin: också en åtgärd (som bekräftas) och minnet. */
const OPERATOR_EXAMPLES = [
  ...ECONOMY_EXAMPLES.slice(0, 3),
  "Markera gårdagens köp på 1 kr som testköp",
];
const REFILLER_EXAMPLES = [
  "Vad behöver fyllas på i dag?",
  "Hur många pack finns kvar i BL-002?",
  "Vilka titlar sålde mest förra veckan?",
];

/**
 * Assistenten: en helskärmschatt på telefonen (samtalet fyller skärmen, fältet nederst ovanför
 * bottenraden) och chatten med en sidokolumn på datorn (tidigare samtal, rådgivarens förslag,
 * läget och verktygen). Samtalet ligger i skalet (chat-context.tsx), så det är detsamma som i
 * panelen och följer med mellan sidorna. Alla roller med assistent; verktygen väljs på servern
 * efter rollen (påfyllaren får bara lager, inga belopp).
 */
export default async function AssistentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [ctx, user, organization, sp] = await Promise.all([
    loadContext(),
    requireUser(),
    getActiveOrganization(),
    searchParams,
  ]);
  // "Fråga assistenten" från ett förslag: frågan fylls i, skickas inte.
  const prefill = typeof sp.fraga === "string" ? sp.fraga.slice(0, 2000) : "";
  // Ett tidigare samtal ur listan (bara användarens egna rader, under RLS).
  const samtal =
    typeof sp.samtal === "string" && /^[0-9a-f-]{36}$/i.test(sp.samtal)
      ? sp.samtal.toLowerCase()
      : null;
  const config = getAssistantConfig();
  const tools = toolsForRole(ctx.role);
  const operator = ctx.role === "owner" || ctx.role === "admin";
  // Bara rader som rollen får se nu (en nedgraderad användare ser inte gamla ekonomisvar).
  const [conversations, advisor, earlier] = await Promise.all([
    listConversationsFor(user, ctx.organization.id, 30, { role: ctx.role }),
    organization ? loadAdvisorStateFor({ user, organization }) : Promise.resolve(null),
    samtal
      ? loadConversationTurnsFor(user, ctx.organization.id, samtal, { role: ctx.role })
      : Promise.resolve([]),
  ]);
  const ready = config.status === "ready";
  const local = ready && config.provider === "local";
  const modelLabel = ready ? (local ? "lokal testmodell" : config.model) : "–";

  // Tekniken (API-nyckel, miljövariabel) bara för den som kan göra något åt den.
  const offMessage = ready
    ? null
    : ctx.role === "owner"
      ? config.status === "not-configured"
        ? "Assistenten är inte påslagen: den behöver en nyckel till Claude API."
        : `${config.variable} har ett ogiltigt värde.`
      : "Assistenten är inte påslagen än.";

  const examples = !ctx.canSeeEconomy
    ? REFILLER_EXAMPLES
    : operator
      ? OPERATOR_EXAMPLES
      : ECONOMY_EXAMPLES;

  const suggestionsCard = advisor ? (
    <Card
      title={<span id="forslag">Förslag</span>}
      actions={
        <span className="lk">
          {advisor.lastRun
            ? `Körd ${formatRelative(new Date(advisor.lastRun.createdAt))}`
            : "Varje morgon"}
        </span>
      }
    >
      <CardBody>
        <Suggestions
          items={advisor.suggestions}
          manualLeft={advisor.manualLeft}
          canGenerate={ready && !local}
          emptyText={
            advisor.staleCount > 0
              ? "Priser eller inställningar har ändrats. Nya förslag kommer i morgon bitti."
              : "Inga förslag just nu."
          }
        />
      </CardBody>
    </Card>
  ) : null;

  const statusCard = (
    <Card
      id="installning"
      className="scroll-mt-24"
      title={<span id="installning-rubrik">{ready ? "Ansluten" : "Inte ansluten"}</span>}
      actions={<Badge tone={ready ? "success" : "neutral"}>{ready ? "På" : "Av"}</Badge>}
    >
      <CardBody className="flex flex-col gap-3">
        <p className="st-p">
          {ready
            ? local
              ? "Lokal testmodell utan AI (bara i utveckling)."
              : `Claude API med ${config.model}.`
            : "Nyckeln sätts i miljövariablerna, aldrig i appen."}
        </p>
        {ctx.role === "owner" ? (
          // Variabelnamnen är för driften: bakom "Visa detaljer", inte i sidans första läsning.
          <details className="group text-v2-sm">
            <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-v2-mute transition-colors hover:text-v2-ink [&::-webkit-details-marker]:hidden">
              <span aria-hidden className="text-v2-faint group-open:rotate-90">
                ›
              </span>
              Visa detaljer för driften
            </summary>
            <KeyValues
              className="mt-1"
              items={[
                {
                  label: "ASSISTANT_PROVIDER",
                  value: ready ? config.provider : (process.env.ASSISTANT_PROVIDER ?? "anthropic"),
                },
                {
                  label: "ANTHROPIC_API_KEY",
                  value: process.env.ANTHROPIC_API_KEY?.trim() ? "satt" : "saknas",
                },
                {
                  label: "ANTHROPIC_MODEL",
                  value: process.env.ANTHROPIC_MODEL?.trim() || "claude-opus-5-5 (standard)",
                },
              ]}
            />
          </details>
        ) : null}
      </CardBody>
    </Card>
  );

  return (
    <V2Page
      title="Assistent"
      className="ai-page"
      sub={
        <>
          <b>{ready ? "Fråga om er data." : "Assistenten är inte påslagen än."}</b>{" "}
          {ready ? `Modell ${modelLabel}.` : null}
        </>
      }
      tools={
        <ChatTools conversations={conversations}>
          {suggestionsCard}
          {statusCard}
        </ChatTools>
      }
    >
      <div className="ai-wrap">
        <ChatScreen
          ready={ready}
          local={local}
          offMessage={offMessage}
          examples={examples}
          initialQuestion={prefill}
          initialConversation={
            samtal && earlier.length > 0
              ? {
                  id: samtal,
                  turns: earlier.map((e) => ({
                    question: e.question,
                    answer: e.answer,
                    status: e.status,
                    verification: e.verification,
                    toolCalls: e.toolCalls,
                    durationMs: e.durationMs,
                    proposals: e.proposals,
                  })),
                }
              : null
          }
        />
        <aside className="ai-side" aria-label="Om samtalen">
          <Card
            title="Samtal"
            actions={<span className="lk">{formatInt(conversations.length)} st</span>}
          >
            <CardBody>
              <ConversationList items={conversations} />
            </CardBody>
          </Card>
          {suggestionsCard}
          {statusCard}
          <FoldCard id="verktyg" title="Verktyg" aside={`${formatInt(tools.length)} st`}>
            <ul className="st-list">
              {tools.map((t) => (
                <li key={t.name} className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-v2-md font-[550] text-v2-ink">{t.title}</span>
                  {TOOL_ABOUT[t.name] ? (
                    <span className="text-v2-sm text-v2-mute">{TOOL_ABOUT[t.name]}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </FoldCard>
        </aside>
      </div>
    </V2Page>
  );
}
