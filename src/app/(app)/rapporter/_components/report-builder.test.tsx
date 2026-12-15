import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams("typ=butik&manad=2026-11"),
}));
vi.mock("../actions", () => ({ createReport: vi.fn() }));
vi.mock("../owner-actions", () => ({ createOwnerReports: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => () => {} }));

const { RangeDraftProvider } = await import("./range-draft");
const { ReportBuilder } = await import("./report-builder");

const props = {
  type: "butik" as const,
  month: "2026-11",
  range: null,
  today: "2026-12-15",
  months: [{ value: "2026-11", label: "november 2026" }],
  stores: [{ id: "s1", name: "Exempelbutiken" }],
  storeId: "s1",
  canEdit: true,
  canCreate: true,
  currentId: null,
  paymentPeriod: { start: "2026-11-15", end: "2026-12-13" },
};

function render(extra: Partial<Parameters<typeof ReportBuilder>[0]> = {}): string {
  return renderToStaticMarkup(
    <RangeDraftProvider>
      <ReportBuilder {...props} rangeProblem={null} {...extra} />
    </RangeDraftProvider>,
  );
}

/** Knappen med texten i den renderade HTML:en. */
function button(html: string, text: string): string {
  const at = html.indexOf(text);
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", start) + 1);
}

describe("ReportBuilder och betalperioden", () => {
  it("eget datum förväljs till betalperioden, men Skapa väntar tills den visas", () => {
    // Sidan visar fortfarande hela november (range null). Fälten har betalperioden, så
    // utkastet räknas som inte visat: Visa går att trycka och Skapa inte (felet i granskningen:
    // fälten visade 15 nov.–13 dec. men Skapa gjorde novemberrapporten).
    const html = render({ rangeProblem: "Ogiltigt datum." });
    expect(html).toContain('value="2026-11-15"');
    expect(html).toContain('value="2026-12-13"');
    expect(button(html, "Visa")).not.toContain("disabled");
    expect(button(html, "Skapa utkast")).toContain("disabled");
  });

  it("när betalperioden visas går Skapa att trycka", () => {
    const html = render({
      range: { start: "2026-11-15", end: "2026-12-13" },
      month: "2026-11",
    });
    expect(html).toContain('value="2026-11-15"');
    expect(button(html, "Visa")).toContain("disabled");
    expect(button(html, "Skapa utkast")).not.toContain("disabled");
  });

  it("hela månaden (inget eget datum valt): Skapa gäller månaden och går att trycka", () => {
    const html = render();
    expect(html).not.toContain('value="2026-11-15"');
    expect(button(html, "Skapa utkast")).not.toContain("disabled");
  });
});
