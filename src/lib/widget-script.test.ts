import { describe, expect, it } from "vitest";

import { widgetScript } from "./widget-script";

const token = `blw_${"A".repeat(43)}`;

describe("skriptet för Scriptable", () => {
  it("har adressen och nyckeln inbakade, och hämtar dagens siffror med Bearer", () => {
    const s = widgetScript("https://exempel.vercel.app/", token);
    expect(s).toContain('const BASE = "https://exempel.vercel.app";');
    expect(s).toContain(`const KEY = "${token}";`);
    expect(s).toContain('"/api/widget/v1/idag"');
    expect(s).toContain('Authorization: "Bearer " + KEY');
    expect(s).toContain("Script.setWidget(widget)");
  });

  it("vägrar konstiga adresser och nycklar (inget kan smugglas in i skriptet)", () => {
    expect(() => widgetScript('https://a.se";alert(1)//', token)).toThrow();
    expect(() => widgetScript("http://exempel.se", token)).toThrow();
    expect(() => widgetScript("https://a.se", 'blw_"; x')).toThrow();
    expect(() => widgetScript("http://localhost:3000", token)).not.toThrow();
  });
});
