import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("../actions", () => ({
  approveReport: vi.fn(),
  createReport: vi.fn(),
  markReportShared: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({ useToast: () => () => {} }));

const { RangeDraftProvider } = await import("./range-draft");
const { ShareFlow } = await import("./share-flow");

const props = {
  target: { type: "butik" as const, month: "2026-11", storeId: "s1", from: null, to: null },
  reportId: null,
  approved: false,
  shared: false,
  sharedText: null,
  title: "Butiksrapport november 2026, Exempelbutiken",
  portal: false,
};

/** Dela-knappen i den renderade HTML:en. */
function shareButton(html: string): string {
  const at = html.indexOf("Dela");
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", start) + 1);
}

describe("ShareFlow och ett inskrivet datum", () => {
  it("Dela går inte att trycka när ett eget datum är inskrivet men inte visat", () => {
    // Ägaren skrev 14 nov.–6 dec. men sidan visar fortfarande november: Dela skulle skapa
    // novemberrapporten (felet 2026-12-06).
    const html = renderToStaticMarkup(
      <RangeDraftProvider initialPending>
        <ShareFlow {...props} />
      </RangeDraftProvider>,
    );
    expect(shareButton(html)).toContain("disabled");
    expect(html).toContain("Perioden du skrev in visas inte än");
  });

  it("utan inskrivet datum går Dela att trycka", () => {
    const html = renderToStaticMarkup(
      <RangeDraftProvider>
        <ShareFlow {...props} />
      </RangeDraftProvider>,
    );
    expect(shareButton(html)).not.toContain("disabled");
  });
});
