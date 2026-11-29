/**
 * foresla_knapp: assistenten föreslår knappar som användaren själv klickar på, t.ex.
 * "Öppna påfyllning för Sega gubben" eller "Gå till Inköpspriser för Perfect Order".
 *
 * Knapparna är bara navigering till sidor som rollen får se. Ingen knapp skriver data:
 * ändringar görs på sidan, med sidans egna knappar och bekräftelser. Modellen anger typ
 * och namn; adressen byggs här av en vitlista, aldrig av modellens text.
 */

import "server-only";

import { z } from "zod";

import { routeById, type RouteId } from "@/components/shell/nav";

import {
  ActionInputError,
  MAX_ACTION_ORDERS,
  proposeActionFor,
  type ProposalInput,
} from "../actions-service";
import type { ToolLink } from "../protocol";
import { defineTool, resolveOne, resolveTitle, ToolInputError, type ToolContext } from "./common";

const PAGES = {
  hem: "hem",
  att_gora: "att-gora",
  lonsamhet: "lonsamhet",
  order: "order",
  lager: "lager",
  vart_lager: "vart-lager",
  automater: "automater",
  butiker: "butiker",
  inkopspriser: "inkopspriser",
  prognos: "prognos",
  drift: "drift",
  ekonomi: "ekonomi",
  avtal: "avtal",
  rapporter: "rapporter",
  datakallor: "datakallor",
} as const satisfies Record<string, RouteId>;

const buttonSchema = z
  .object({
    typ: z
      .enum(["sida", "pafyllning", "inkopslista", "inkopspris", "automat", "butik", "besoksplan"])
      .describe(
        "sida: öppna en sida (ange sida). pafyllning: packlistan för en automat eller butik (ange automat eller butik). inkopslista: inköpsförslaget på Prognos & inköp. inkopspris: Inköpspriser för en titel (ange titel). automat/butik: automatens eller butikens sida. besoksplan: veckans besök.",
      ),
    etikett: z
      .string()
      .min(2)
      .max(60)
      .describe("Knappens text, kort och på svenska: 'Öppna påfyllning för Sega gubben'."),
    sida: z.enum(Object.keys(PAGES) as [keyof typeof PAGES, ...(keyof typeof PAGES)[]]).optional(),
    automat: z.string().min(1).max(100).optional(),
    butik: z.string().min(1).max(100).optional(),
    titel: z.string().min(1).max(200).optional(),
  })
  .strict();

const actionsInput = z
  .object({
    knappar: z.array(buttonSchema).max(3).optional().describe("0–3 knappar, viktigast först."),
    foljdfragor: z
      .array(z.string().min(3).max(80))
      .max(3)
      .optional()
      .describe(
        "Högst 3 korta följdfrågor som användaren troligen vill ställa härnäst, i användarens ton ('Och per automat?', 'Jämför med förra veckan'). Visas som knappar.",
      ),
  })
  .strict()
  .refine((v) => (v.knappar?.length ?? 0) + (v.foljdfragor?.length ?? 0) > 0, {
    message: "Ange minst en knapp eller en följdfråga.",
  });

type Button = z.infer<typeof buttonSchema>;

async function hrefFor(ctx: ToolContext, b: Button): Promise<{ href: string; route: RouteId }> {
  const master = await ctx.master();
  const q = (params: Record<string, string>) => `?${new URLSearchParams(params).toString()}`;
  switch (b.typ) {
    case "sida": {
      const route = PAGES[b.sida ?? "hem"];
      return { href: routeById(route).href, route };
    }
    case "pafyllning": {
      if (b.automat) {
        const m = resolveOne(master.machines, b.automat, "automat");
        return { href: `/lager${q({ automat: m.id })}`, route: "lager" };
      }
      if (b.butik) {
        const s = resolveOne(master.stores, b.butik, "butik");
        return { href: `/lager${q({ butik: s.id })}`, route: "lager" };
      }
      return { href: "/lager", route: "lager" };
    }
    case "inkopslista":
      return { href: "/prognos#inkopsforslag", route: "prognos" };
    case "inkopspris": {
      if (!b.titel) return { href: "/inkopspriser", route: "inkopspriser" };
      const t = resolveTitle(master, b.titel);
      return { href: `/inkopspriser${q({ titel: t.id })}`, route: "inkopspriser" };
    }
    case "automat": {
      const m = resolveOne(master.machines, b.automat ?? "", "automat");
      return {
        href: `/automater/${encodeURIComponent(m.code.toLowerCase())}`,
        route: "automater",
      };
    }
    case "butik": {
      const s = resolveOne(master.stores, b.butik ?? "", "butik");
      return { href: `/butiker/${encodeURIComponent(s.id)}`, route: "butiker" };
    }
    case "besoksplan":
      return { href: "/drift/besok", route: "drift" };
  }
}

export const actionsTool = defineTool({
  name: "foresla_knapp",
  title: "Föreslå knappar",
  label: () => "Förslag på knappar",
  description:
    "Visar 1–3 knappar under svaret som tar användaren till rätt ställe för nästa steg, t.ex. 'Öppna påfyllning för butik A', 'Skapa inköpslista' (inköpsförslaget), 'Gå till Inköpspriser för en titel', och/eller högst 3 följdfrågor som chips. Knapparna öppnar bara sidor; ingenting ändras förrän användaren själv gör det på sidan (ändringar föreslås med foresla_atgard). Valfri: använd den bara när en knapp verkligen hjälper. Anropa högst en gång per svar, tillsammans med andra verktyg; skriv alltid hela svaret i texten.",
  roles: ["owner", "admin", "viewer", "refiller"],
  input: actionsInput,
  async run(ctx: ToolContext, input) {
    const actions: ToolLink[] = [];
    const skipped: string[] = [];
    for (const b of input.knappar ?? []) {
      const { href, route } = await hrefFor(ctx, b);
      if (!routeById(route).roles.includes(ctx.role)) {
        skipped.push(b.etikett);
        continue;
      }
      if (!actions.some((a) => a.href === href)) actions.push({ label: b.etikett, href });
    }
    const followups = (input.foljdfragor ?? []).map((q) => q.trim()).filter(Boolean);
    return {
      summary:
        actions.length > 0
          ? `Visar ${actions.length === 1 ? "en knapp" : `${actions.length} knappar`}: ${actions.map((a) => a.label).join(", ")}.`
          : followups.length > 0
            ? `Visar ${followups.length} följdfrågor.`
            : "Inga knappar (rollen ser inte de sidorna).",
      data: { knappar: actions, utelamnade: skipped, foljdfragor: followups },
      figures: [],
      links: [],
      actions,
      followups,
    };
  },
});

// ---------------------------------------------------------------------------
// foresla_atgard: en åtgärd som användaren bekräftar
// ---------------------------------------------------------------------------

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datum skrivs ÅÅÅÅ-MM-DD.");

const PROPOSAL_TYPES = [
  "testkop_markera",
  "testkop_avmarkera",
  "inkopspris",
  "kundpris",
  "paminnelse",
  "awish_pris",
] as const;

/**
 * Ett platt objekt (API:t kräver ett objekt överst i input_schema); vilka fält som krävs för
 * varje typ kontrolleras i superRefine och står i beskrivningarna.
 */
const proposalSchema = z
  .object({
    typ: z
      .enum(PROPOSAL_TYPES)
      .describe(
        "testkop_markera/testkop_avmarkera (order_id eller urval), inkopspris (titel, inkop_kr), kundpris (titel, kundpris_kr), paminnelse (text, datum, klockslag), awish_pris (titel, pris_kr).",
      ),
    order_id: z
      .array(z.string().min(1).max(40))
      .max(MAX_ACTION_ORDERS)
      .optional()
      .describe("Testköp: order-id ur sql_fraga (kolumnen order_id)."),
    fran: dateString.optional().describe("Testköp: första dagen i urvalet."),
    till: dateString.optional().describe("Testköp: sista dagen i urvalet."),
    automat: z.string().min(1).max(100).optional().describe("Testköp: automatens kod eller namn."),
    belopp_kr: z.number().min(0).max(100_000).optional().describe("Testköp: beloppet, t.ex. 1."),
    awish_namn: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Testköp: namnet i Awish, t.ex. 'goods'."),
    titel: z.string().min(1).max(200).optional().describe("Inköpspris, kundpris, awish_pris."),
    inkop_kr: z.number().min(0).max(100_000).optional().describe("Inköpspris: nytt pris i kr."),
    giltig_fran: dateString.optional().describe("Inköpspris: gäller från (standard i dag)."),
    ratta_bakat: z
      .boolean()
      .optional()
      .describe(
        "Inköpspris: true = rätta priset för all försäljning hittills (fel pris inmatat), inte bara framåt.",
      ),
    kundpris_kr: z
      .number()
      .min(0)
      .max(100_000)
      .nullable()
      .optional()
      .describe("Kundpris: pris mot kund i kr, null tar bort det."),
    text: z.string().min(2).max(300).optional().describe("Påminnelse: texten."),
    datum: dateString
      .optional()
      .describe("Påminnelse: dagen i organisationens tidszon ('söndag' = nästa söndag)."),
    klockslag: z
      .string()
      .regex(/^\d{1,2}:\d{2}$/, "Klockslaget skrivs HH:MM.")
      .optional()
      .describe("Påminnelse: HH:MM."),
    pris_kr: z.number().min(0).max(100_000).optional().describe("awish_pris: nytt pris i Awish."),
  })
  .strict()
  .superRefine((v, issue) => {
    const need = (field: keyof typeof v) => {
      if (v[field] === undefined) {
        issue.addIssue({ code: "custom", path: [field], message: `Krävs för ${v.typ}.` });
      }
    };
    if (v.typ === "inkopspris") (["titel", "inkop_kr"] as const).forEach(need);
    if (v.typ === "kundpris") (["titel", "kundpris_kr"] as const).forEach(need);
    if (v.typ === "paminnelse") (["text", "datum", "klockslag"] as const).forEach(need);
    if (v.typ === "awish_pris") (["titel", "pris_kr"] as const).forEach(need);
  });

export const proposeActionTool = defineTool({
  name: "foresla_atgard",
  title: "Föreslå en åtgärd",
  label: (input) => `Förslag: ${input.typ}`,
  description:
    "Föreslår en ändring som användaren bekräftar med en knapp: markera eller avmarkera testköp (order_id ur sql_fraga eller ett urval), nytt eller rättat inköpspris, pris mot kund, en påminnelse ('påminn mig söndag 20:00 …': räkna ut datumet från dagens datum), eller ett nytt pris i Awish (awish_pris: ger bara en knapp till Inköpspriser, där ändringen görs med förhandsvisningen; Awish ändras aldrig härifrån). Servern slår upp exakt vad som berörs och visar det i kortet. Inget är gjort förrän användaren tryckt Bekräfta: säg 'Jag har lagt fram förslaget, tryck Bekräfta', aldrig att det är gjort.",
  roles: ["owner", "admin"],
  available: (ctx) => ctx.demo !== true,
  input: proposalSchema,
  async run(ctx: ToolContext, input) {
    const master = await ctx.master();
    if (input.typ === "awish_pris") {
      const t = resolveTitle(master, input.titel!);
      const href = `/inkopspriser?${new URLSearchParams({ titel: t.id }).toString()}`;
      return {
        summary: `Knapp till Inköpspriser för ${t.name}: ändra priset i Awish där (förhandsvisning först).`,
        data: {
          titel: t.name,
          pris_kr: input.pris_kr ?? null,
          anmarkning: "Awish ändras bara på sidan, efter förhandsvisningen. Inget är ändrat.",
        },
        figures: [],
        links: [],
        actions: [{ label: `Ändra priset för ${t.name}`, href }],
      };
    }
    let proposalInput: ProposalInput;
    if (input.typ === "inkopspris") {
      const t = resolveTitle(master, input.titel!);
      proposalInput = {
        typ: "inkopspris",
        titel_id: t.id,
        inkop_kr: input.inkop_kr!,
        ...(input.giltig_fran ? { giltig_fran: input.giltig_fran } : {}),
        ...(input.ratta_bakat !== undefined ? { ratta_bakat: input.ratta_bakat } : {}),
      };
    } else if (input.typ === "kundpris") {
      const t = resolveTitle(master, input.titel!);
      proposalInput = { typ: "kundpris", titel_id: t.id, kundpris_kr: input.kundpris_kr ?? null };
    } else if (input.typ === "paminnelse") {
      proposalInput = {
        typ: "paminnelse",
        text: input.text!,
        datum: input.datum!,
        klockslag: input.klockslag!,
      };
    } else {
      proposalInput = {
        typ: input.typ,
        ...(input.order_id ? { order_id: input.order_id } : {}),
        ...(input.fran ? { fran: input.fran } : {}),
        ...(input.till ? { till: input.till } : {}),
        ...(input.automat ? { automat: input.automat } : {}),
        ...(input.belopp_kr !== undefined ? { belopp_kr: input.belopp_kr } : {}),
        ...(input.awish_namn ? { awish_namn: input.awish_namn } : {}),
      };
    }
    let proposal;
    try {
      proposal = await proposeActionFor(
        ctx.viewer,
        ctx.conversationId ?? null,
        proposalInput,
        ctx.now,
      );
    } catch (error) {
      if (error instanceof ActionInputError) throw new ToolInputError(error.message);
      throw error;
    }
    return {
      summary: `Förslaget visas för användaren: ${proposal.summary} Inget är gjort förrän användaren tryckt Bekräfta.`,
      data: {
        forslag: proposal.summary,
        berors: proposal.preview,
        varning: proposal.warning ?? null,
        status: "väntar på Bekräfta",
        anmarkning: "Säg inte att det är gjort. Användaren bekräftar i kortet.",
      },
      figures: [],
      links: [],
      proposal,
    };
  },
});
