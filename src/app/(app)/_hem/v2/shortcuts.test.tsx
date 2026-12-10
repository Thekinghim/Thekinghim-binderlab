import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HemShortcuts } from "./shortcuts";

describe("Genvägar på Hem", () => {
  it("länkar till Rapporter och Inköpspriser", () => {
    const html = renderToStaticMarkup(<HemShortcuts />);
    expect(html).toContain('href="/rapporter"');
    expect(html).toContain('href="/inkopspriser"');
    expect(html).toContain('aria-label="Genvägar"');
  });
});
