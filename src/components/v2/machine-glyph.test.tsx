import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MACHINE_LOOK_LABEL, MACHINE_LOOKS, machineLookOf } from "@/lib/machine-look";

import { MachineGlyph } from "./machine-glyph";
import {
  cellOf,
  glyphAriaLabel,
  glyphStatusOf,
  glyphViewWidth,
  glyphWidth,
  screenGrid,
  slotsFromFill,
  VNDY_LANE_COUNT,
  vndyLanes,
  type GlyphSlot,
} from "./machine-glyph-model";

const slot = (title: string, fill: number | null, empty = false): GlyphSlot => ({
  title,
  fill,
  empty,
});

describe("glyphStatusOf", () => {
  it("mappar flottans läge till bildens", () => {
    expect(glyphStatusOf("offline")).toBe("offline");
    expect(glyphStatusOf("tom")).toBe("empty");
    expect(glyphStatusOf("fyll-pa")).toBe("refill");
    for (const s of ["startklar", "strom-av", "tom-snart", "i-drift"] as const) {
      expect(glyphStatusOf(s)).toBe("ok");
    }
  });
});

describe("cellOf", () => {
  it("klämmer fyllnaden och sätter ton", () => {
    expect(cellOf(slot("A", 1.4))).toMatchObject({ fill: 1, empty: false, tone: "ok" });
    expect(cellOf(slot("A", 0.25))).toMatchObject({ tone: "low" });
    expect(cellOf(slot("A", 0.26))).toMatchObject({ tone: "ok" });
    expect(cellOf(slot("A", null))).toMatchObject({ fill: null, tone: "unknown" });
  });
  it("0 % eller tomt fack = tom", () => {
    expect(cellOf(slot("A", 0))).toMatchObject({ empty: true, tone: "empty", fill: 0 });
    expect(cellOf(slot("A", 0.6, true))).toMatchObject({ empty: true, tone: "empty", fill: 0 });
    expect(cellOf(slot("A", -2))).toMatchObject({ empty: true });
  });
});

describe("slotsFromFill", () => {
  const names = new Map([
    ["t1", "Prismatic Evolutions"],
    ["t2", "Black Bolt"],
  ]);
  it("räknar fyllnad per titel och markerar tomma fack", () => {
    const out = slotsFromFill(
      [
        { title_id: "t1", units: 6, capacity: 12, channels: 2, empty: 0 },
        { title_id: "t2", units: 3, capacity: 12, channels: 2, empty: 1 },
        { title_id: "okänd", units: 3, capacity: 3, channels: 1, empty: 0 },
      ],
      (id) => names.get(id),
    );
    expect(out).toEqual([
      { title: "Prismatic Evolutions", fill: 0.5, empty: false, lanes: 2, emptyLanes: 0 },
      { title: "Black Bolt", fill: 0.25, empty: true, lanes: 2, emptyLanes: 1 },
    ]);
  });
  it("kapacitet 0 = okänd fyllnad, inga pack = tom", () => {
    expect(
      slotsFromFill([{ title_id: "t1", units: 0, capacity: 0, channels: 1, empty: 0 }], (id) =>
        names.get(id),
      ),
    ).toEqual([
      { title: "Prismatic Evolutions", fill: null, empty: true, lanes: 1, emptyLanes: 1 },
    ]);
    expect(slotsFromFill(null, () => "x")).toEqual([]);
  });
});

describe("screenGrid", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => slot(`T${i}`, 0.5));
  it("inga packbilder i xs och s", () => {
    expect(screenGrid("xs", many(4)).cells).toHaveLength(0);
    expect(screenGrid("s", many(4)).cells).toHaveLength(0);
  });
  it("två kolumner för få fack", () => {
    const g = screenGrid("xl", many(3));
    expect(g).toMatchObject({ cols: 2, rows: 2, more: 0 });
    expect(g.cells).toHaveLength(3);
  });
  it("tre kolumner i xl när fler än fyra", () => {
    expect(screenGrid("xl", many(7))).toMatchObject({ cols: 3, rows: 3, more: 0 });
  });
  it("sista rutan blir +N när alla inte får plats", () => {
    const m = screenGrid("m", many(6));
    expect(m).toMatchObject({ cols: 2, rows: 2, more: 3 });
    expect(m.cells).toHaveLength(3);
    const l = screenGrid("l", many(6));
    expect(l).toMatchObject({ cols: 2, rows: 3, more: 0 });
    expect(screenGrid("xl", many(20))).toMatchObject({ cols: 3, rows: 4, more: 9 });
  });
});

describe("glyphAriaLabel", () => {
  it("säger utseende, läge och tomma titlar på svenska", () => {
    expect(glyphAriaLabel({ look: "stjarnor", status: "ok" })).toBe(
      "Svart automat med stjärnor. I drift.",
    );
    expect(
      glyphAriaLabel({
        look: "gul",
        status: "refill",
        name: "BL-001",
        slots: [slot("A", 0.5), slot("B", 0, true), slot("C", 0)],
      }),
    ).toBe("BL-001, gul automat. Behöver fyllas på. 3 titlar, 2 tomma.");
    expect(glyphAriaLabel({ look: "gul", status: "offline", slots: [slot("A", 0)] })).toBe(
      "Gul automat. Offline.",
    );
    expect(glyphAriaLabel({ look: "vndy", status: "ok", name: "BL-005" })).toBe(
      "BL-005, glasfront-automat med 60 fack. I drift.",
    );
  });
});

describe("machineLookOf", () => {
  it("null och okänt = svart med stjärnor", () => {
    expect(machineLookOf(null)).toBe("stjarnor");
    expect(machineLookOf("lila")).toBe("stjarnor");
    expect(machineLookOf("gul")).toBe("gul");
    expect(machineLookOf("vndy")).toBe("vndy");
  });
  it("tre utseenden med svenska etiketter", () => {
    expect(MACHINE_LOOKS).toEqual(["stjarnor", "gul", "vndy"]);
    expect(MACHINE_LOOK_LABEL.vndy).toBe("Vndy, glasfront (60 fack)");
  });
});

describe("glyphWidth", () => {
  it("kioskerna 100 : 280, Vndy 196 : 280", () => {
    expect(glyphViewWidth("stjarnor")).toBe(100);
    expect(glyphViewWidth("vndy")).toBe(196);
    expect(glyphWidth("xl")).toBe(86);
    expect(glyphWidth("xl", "gul")).toBe(86);
    expect(glyphWidth("xl", "vndy")).toBe(168);
    expect(glyphWidth("s", "vndy")).toBe(28);
  });
});

describe("vndyLanes", () => {
  it("fyller facken i titlarnas ordning, tomma fack sist per titel", () => {
    const lanes = vndyLanes([
      { title: "A", fill: null, lanes: 3 },
      { title: "B", fill: null, empty: true, lanes: 2, emptyLanes: 1 },
      { title: "C", fill: 0, lanes: 2 },
    ]);
    expect(lanes).toHaveLength(VNDY_LANE_COUNT);
    expect(lanes.slice(0, 7).map((l) => l && `${l.title}${l.empty ? "-" : "+"}`)).toEqual([
      "A+",
      "A+",
      "A+",
      "B+",
      "B-",
      "C-",
      "C-",
    ]);
    expect(lanes[7]).toBeNull();
  });
  it("facknummer placerar titeln i just de facken; resten fyller lediga fack", () => {
    const lanes = vndyLanes([
      { title: "A", fill: 0.2 },
      { title: "B", fill: 0.9, slotNos: [1, 60, 99] },
    ]);
    expect(lanes[0]).toMatchObject({ title: "B", empty: false, tone: "ok" });
    expect(lanes[59]).toMatchObject({ title: "B" });
    expect(lanes[1]).toMatchObject({ title: "A", tone: "low" });
  });
  it("tomma fack efter nummer när de är kända", () => {
    const lanes = vndyLanes([
      { title: "A", fill: null, empty: true, slotNos: [37, 38, 45], emptySlotNos: [37] },
    ]);
    expect(lanes[36]).toMatchObject({ title: "A", empty: true });
    expect(lanes[37]).toMatchObject({ title: "A", empty: false });
    expect(lanes[44]).toMatchObject({ title: "A", empty: false });
    expect(lanes.filter((l) => l !== null)).toHaveLength(3);
  });
  it("awish_fill med Vndys facknummer → titlarna i rätt fack bakom glaset", () => {
    const names: Record<string, string> = { t1: "Black Bolt", t2: "White Flare" };
    const slots = slotsFromFill(
      [
        {
          title_id: "t1",
          units: 6,
          capacity: 0,
          channels: 2,
          empty: 1,
          slot_nos: [38, 37],
          empty_slot_nos: [38],
        },
        { title_id: "t2", units: 4, capacity: 0, channels: 1, empty: 0, slot_nos: [5] },
        { title_id: "t3", units: 2, capacity: 0, channels: 1, empty: 0 },
      ],
      (id) => names[id] ?? "Okänd",
    );
    expect(slots[0]).toMatchObject({ slotNos: [37, 38], emptySlotNos: [38] });
    expect(slots[2]).not.toHaveProperty("slotNos");
    const lanes = vndyLanes(slots);
    expect(lanes[36]).toMatchObject({ title: "Black Bolt", empty: false });
    expect(lanes[37]).toMatchObject({ title: "Black Bolt", empty: true });
    expect(lanes[4]).toMatchObject({ title: "White Flare", empty: false });
    // Utan nummer: första lediga facket.
    expect(lanes[0]).toMatchObject({ title: "Okänd" });
    expect(lanes.filter((l) => l !== null)).toHaveLength(4);
  });
  it("fler fack än 60 ritas inte, inga titlar = bara spiraler", () => {
    expect(vndyLanes([{ title: "A", fill: null, lanes: 80 }]).every((l) => l !== null)).toBe(true);
    expect(vndyLanes(undefined).every((l) => l === null)).toBe(true);
  });
});

describe("MachineGlyph", () => {
  it("ritar rätt storlek med svensk etikett", () => {
    const html = renderToStaticMarkup(
      <MachineGlyph look="gul" size="l" status="empty" name="BL-001" />,
    );
    expect(html).toContain(`height="160"`);
    expect(html).toContain(`width="${glyphWidth("l")}"`);
    expect(html).toContain('aria-label="BL-001, gul automat. Tom."');
    expect(html).toContain('data-look="gul"');
  });
  it("packbilder bara från m och aldrig när den är offline", () => {
    const slots = [slot("Prismatic Evolutions", 0.8)];
    expect(renderToStaticMarkup(<MachineGlyph size="s" slots={slots} />)).not.toContain("/packs/");
    expect(renderToStaticMarkup(<MachineGlyph size="m" slots={slots} />)).toContain(
      "/packs/prismatic-evolutions.webp",
    );
    expect(
      renderToStaticMarkup(<MachineGlyph size="xl" status="offline" slots={slots} />),
    ).not.toContain("/packs/");
  });
  it("Vndy: bred, packen i facken bakom glaset, inte på skärmen", () => {
    const slots: GlyphSlot[] = [
      { title: "Prismatic Evolutions", fill: null, lanes: 3 },
      { title: "Black Bolt", fill: 0, empty: true, lanes: 2 },
    ];
    const html = renderToStaticMarkup(
      <MachineGlyph look="vndy" size="xl" slots={slots} name="BL-005" />,
    );
    expect(html).toContain('data-look="vndy"');
    expect(html).toContain('viewBox="0 0 196 280"');
    expect(html).toContain(`width="${glyphWidth("xl", "vndy")}"`);
    expect(html).toContain("PUSH");
    expect(html).toContain("binder");
    expect(html.match(/\/packs\/prismatic-evolutions\.webp/g)).toHaveLength(3);
    expect(html).not.toContain("black-bolt.webp");
    expect(html).toContain(
      'aria-label="BL-005, glasfront-automat med 60 fack. I drift. 2 titlar, 1 tom."',
    );
    // Små storlekar: inga packbilder, inget ordmärke.
    const tiny = renderToStaticMarkup(<MachineGlyph look="vndy" size="s" slots={slots} />);
    expect(tiny).not.toContain("/packs/");
    expect(tiny).not.toContain("PUSH");
  });
  it("Vndy offline: släckt skärm med wifi-av och mörkt glas", () => {
    const slots: GlyphSlot[] = [{ title: "Prismatic Evolutions", fill: 0.8, lanes: 2 }];
    const html = renderToStaticMarkup(
      <MachineGlyph look="vndy" size="l" status="offline" slots={slots} />,
    );
    const on = renderToStaticMarkup(<MachineGlyph look="vndy" size="l" slots={slots} />);
    expect(html).toContain('data-status="offline"');
    // Wifi-av-märket (rött snedstreck) bara offline.
    expect(html).toContain("#E22C38");
    expect(on).not.toContain("#E22C38");
    // Glaset släckt och facken dämpade.
    expect(html).toContain('fill="#08080A"');
    expect(html).toContain('opacity="0.55"');
    expect(on).not.toContain('fill="#08080A"');
    expect(on).not.toContain('opacity="0.55"');
  });
  it("Vndy i små storlekar: läget fyller sidopanelens övre halva, offline släcks glaset", () => {
    const ok = renderToStaticMarkup(<MachineGlyph look="vndy" size="xs" status="refill" />);
    expect(ok).toMatch(/<rect x="143" y="14" width="50" height="120"[^>]*fill="#[0-9A-Fa-f]{6}"/);
    const off = renderToStaticMarkup(<MachineGlyph look="vndy" size="xs" status="offline" />);
    expect(off).toContain('opacity="0.12"');
    expect(ok).not.toContain('opacity="0.12"');
  });
  it("Vndy: ordmärkets text och PUSH bara i xl (mindre = list och skåra)", () => {
    for (const size of ["m", "l"] as const) {
      const html = renderToStaticMarkup(<MachineGlyph look="vndy" size={size} />);
      expect(html).not.toContain("PUSH");
      expect(html).not.toContain(">binder<");
    }
    const xl = renderToStaticMarkup(<MachineGlyph look="vndy" size="xl" />);
    expect(xl).toContain("PUSH");
    expect(xl).toContain(">binder<");
  });
  it("dekorativ = dold för skärmläsare", () => {
    const html = renderToStaticMarkup(<MachineGlyph size="xs" decorative />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("aria-label");
  });
});
