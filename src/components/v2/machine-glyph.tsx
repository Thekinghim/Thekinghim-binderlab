import { useId } from "react";

import { cn } from "@/lib/cn";
import { DEFAULT_MACHINE_LOOK, type MachineLook } from "@/lib/machine-look";
import { PACK_IMAGES, packInitials, packKey } from "@/lib/pack-image";

import {
  GLYPH_HEIGHT,
  GLYPH_VIEW_H,
  glyphAriaLabel,
  glyphViewWidth,
  glyphWidth,
  isTinyGlyph,
  screenGrid,
  VNDY_LANES_PER_SHELF,
  VNDY_SHELVES,
  vndyLanes,
  type LaneCell,
  type GlyphSize,
  type GlyphSlot,
  type GlyphStatus,
  type ScreenCell,
} from "./machine-glyph-model";

export type { GlyphSize, GlyphSlot, GlyphStatus } from "./machine-glyph-model";
export { glyphStatusOf, slotsFromFill } from "./machine-glyph-model";

/**
 * Bilden av en av VÅRA automater (inline SVG): en smal kiosk på svart hjulbas med stor stående
 * pekskärm, lucka under skärmen och ett nedre skåp.
 *
 *   look="stjarnor"  svart med silverkant, gula stjärnor, blå och gula strålar från skärmen,
 *                    ordmärket "binderlab" ovanför skärmen (de flesta butiker)
 *   look="gul"       gul, svart skärm, två fyllda paneler med rund läsare, vit blixt på skåpet
 *   look="vndy"      Vndys breda spiralautomat (196 × 280): glasdörr med 6 × 10 fack och
 *                    PUSH-lucka till vänster, svart sidopanel med skärm, lås och kortläsare till
 *                    höger. Vår dekor: ordmärket ovanför skärmen, gula stjärnor och strålar.
 *                    Packen syns i facken (tomt fack = grått med röd kant); skärmen visar läget.
 *
 * Läget visas på skärmen: packbilderna (fack ur Awish) med fyllnadsstapel, tomt fack = grått
 * med röd kant, offline = släckt skärm med wifi-av, fyll på = orange prick, tom = röd prick.
 * I xs och s (≤ 40 px) är skärmen bara en färg. Gult betyder bara "den gula kiosken": läget
 * fyll på är orange, så att en svart automat aldrig ser gul ut i liten storlek. Inga externa bilder utom packbilderna
 * (public/packs, samma som PackImage), och de bara från m (96 px).
 */
export function MachineGlyph({
  look = DEFAULT_MACHINE_LOOK,
  size = "m",
  status = "ok",
  slots,
  name,
  className,
  decorative = false,
}: {
  look?: MachineLook | null;
  size?: GlyphSize;
  status?: GlyphStatus;
  slots?: readonly GlyphSlot[];
  /** Automatens kod eller namn i skärmläsarens text ("BL-001, gul automat. …"). */
  name?: string | null;
  className?: string;
  /** Texten står redan bredvid (t.ex. i en listrad): bilden döljs för skärmläsare. */
  decorative?: boolean;
}) {
  const kind: MachineLook = look ?? DEFAULT_MACHINE_LOOK;
  const height = GLYPH_HEIGHT[size];
  const width = glyphWidth(size, kind);
  const viewW = glyphViewWidth(kind);
  const tiny = isTinyGlyph(size);
  // Ritenheter per skärmpixel: linjer hålls minst en pixel breda i alla storlekar.
  const px = GLYPH_VIEW_H / height;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const label = glyphAriaLabel({ look: kind, status, slots, name });
  const screen =
    kind === "gul"
      ? GUL_SCREEN
      : kind === "vndy"
        ? tiny
          ? VNDY_TINY_SCREEN
          : VNDY_SCREEN
        : STAR_SCREEN;

  return (
    <svg
      viewBox={`0 0 ${viewW} ${GLYPH_VIEW_H}`}
      width={width}
      height={height}
      className={cn("v2-mglyph", className)}
      data-look={kind}
      data-status={status}
      data-size={size}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      focusable="false"
    >
      {decorative ? null : <title>{label}</title>}
      {kind === "vndy" ? null : <Base look={kind} px={px} tiny={tiny} />}
      {kind === "gul" ? (
        <GulBody uid={uid} px={px} tiny={tiny} size={size} />
      ) : kind === "vndy" ? (
        <VndyBody uid={uid} px={px} tiny={tiny} size={size} status={status} slots={slots} />
      ) : (
        <StarBody uid={uid} px={px} tiny={tiny} size={size} />
      )}
      <Screen
        uid={uid}
        rect={screen}
        look={kind}
        status={status}
        // Vndy: packen syns i facken bakom glaset, skärmen visar bara läget.
        slots={kind === "vndy" ? undefined : slots}
        size={size}
        px={px}
        tiny={tiny}
      />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Mått (viewBox 100 × 280, mätta ur ägarens foton)
// ---------------------------------------------------------------------------

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const STAR_UPPER: Box = { x: 4, y: 4, w: 92, h: 164 };
const STAR_LOWER: Box = { x: 6, y: 170, w: 88, h: 86 };
const STAR_SCREEN: Box = { x: 14, y: 23, w: 72, h: 107 };

// Den gula är smalare (1 : 3,3 i fotot).
const GUL_UPPER: Box = { x: 12, y: 4, w: 76, h: 146 };
const GUL_LOWER: Box = { x: 12, y: 152, w: 76, h: 101 };
const GUL_SCREEN: Box = { x: 25, y: 15, w: 50, h: 92 };

/** Färger ur fotona. Bilden är en illustration av en fysisk sak: fasta färger, båda lägen. */
const C = {
  black: "#101013",
  blackEdge: "#4B4B52",
  trim: "#D4D6DB",
  trimShade: "#9EA1A8",
  star: "#F7D21B",
  ray: "#2F5FE0",
  rayYellow: "#F2CE1A",
  brandBlue: "#2F6BFF",
  yellow: "#F8CF1C",
  yellowShade: "#E7BC0E",
  yellowEdge: "#B38F00",
  screenOn: "#0F1630",
  screenOff: "#050507",
  screenTinyOk: "#3A62D8",
  cellBg: "#1B2546",
  track: "#2E3A63",
  bar: "#E9EDF7",
  warn: "#FFB800",
  /** Fyll på: orange, inte gul (gult = den gula kiosken). */
  refill: "#FF7A00",
  crit: "#E22C38",
  wheel: "#6B6E75",
  wheelHub: "#C9CBD0",
} as const;

// ---------------------------------------------------------------------------
// Bas med hjul
// ---------------------------------------------------------------------------

function Base({ look, px, tiny }: { look: MachineLook; px: number; tiny: boolean }) {
  const edge = Math.max(0.8, px);
  const plate =
    look === "gul"
      ? { x: 8, y: 253, w: 84, h: 11, fill: C.yellow, stroke: C.yellowEdge }
      : { x: 3, y: 256, w: 94, h: 9, fill: C.black, stroke: C.blackEdge };
  return (
    <g>
      {(look === "gul" ? [20, 80] : [16, 84]).map((cx) => (
        <g key={cx}>
          {tiny ? null : (
            <rect x={cx - 3} y={plate.y + plate.h} width={6} height={4} fill={C.wheel} />
          )}
          <circle cx={cx} cy={272} r={tiny ? 7 : 6} fill={C.wheel} />
          {tiny ? null : <circle cx={cx} cy={272} r={2.2} fill={C.wheelHub} />}
        </g>
      ))}
      <rect
        x={plate.x}
        y={plate.y}
        width={plate.w}
        height={plate.h}
        rx={2}
        fill={plate.fill}
        stroke={plate.stroke}
        strokeWidth={edge}
      />
    </g>
  );
}

// ---------------------------------------------------------------------------
// Svart med stjärnor
// ---------------------------------------------------------------------------

/** Femuddig stjärna kring (cx, cy). */
function starPath(cx: number, cy: number, r: number, turn = 0): string {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.42;
    const a = ((-90 + turn + i * 36) * Math.PI) / 180;
    pts.push(`${(cx + rad * Math.cos(a)).toFixed(2)} ${(cy + rad * Math.sin(a)).toFixed(2)}`);
  }
  return `M${pts.join("L")}Z`;
}

/** Kil från (cx, cy) i vinkeln `deg` (0 = höger, medurs), `spread` grader bred. */
function rayPath(cx: number, cy: number, deg: number, spread: number, len = 260): string {
  const a1 = ((deg - spread / 2) * Math.PI) / 180;
  const a2 = ((deg + spread / 2) * Math.PI) / 180;
  return `M${cx} ${cy}L${(cx + len * Math.cos(a1)).toFixed(2)} ${(cy + len * Math.sin(a1)).toFixed(2)}L${(cx + len * Math.cos(a2)).toFixed(2)} ${(cy + len * Math.sin(a2)).toFixed(2)}Z`;
}

// Strålarna i fotot: gula kilar upp till höger och ner till vänster, tunna blå runt om.
const UPPER_RAYS: readonly (readonly [number, number, "b" | "y"])[] = [
  [-62, 5, "y"],
  [-38, 2.2, "b"],
  [-14, 1.6, "b"],
  [12, 2, "b"],
  [38, 1.6, "b"],
  [66, 2.4, "b"],
  [118, 2.4, "b"],
  [134, 5.5, "y"],
  [158, 1.8, "b"],
  [186, 1.6, "b"],
  [208, 2.2, "b"],
  [232, 1.8, "b"],
  [-104, 2, "b"],
];
// Skåpet: en bred gul kil ner till vänster och några blå ner till höger (fotot).
const LOWER_RAYS: readonly (readonly [number, number, "b" | "y"])[] = [
  [126, 6, "y"],
  [64, 3.4, "b"],
  [46, 2, "b"],
  [104, 1.6, "b"],
];

// Stjärnorna (x, y, radie) runt skärmen och på skåpet, ungefär som på fotot.
const UPPER_STARS: readonly (readonly [number, number, number])[] = [
  [9.5, 13, 3.4],
  [90.5, 13, 3],
  [9, 40, 2.6],
  [91, 34, 2.2],
  [9, 62, 3],
  [91, 58, 3.2],
  [9, 84, 2.2],
  [91, 82, 2.4],
  [9, 104, 3],
  [91, 106, 3.4],
  [9, 124, 2],
  [91, 128, 2.4],
  [12, 146, 3.6],
  [28, 138, 2],
  [36, 158, 2.6],
  [64, 160, 2],
  [84, 140, 2],
  [88, 152, 3.4],
  [24, 160, 1.6],
  [80, 162, 1.8],
];
const LOWER_STARS: readonly (readonly [number, number, number])[] = [
  [14, 180, 2],
  [30, 192, 3.2],
  [54, 186, 2.2],
  [74, 182, 2.6],
  [86, 196, 3.6],
  [16, 212, 2.6],
  [44, 208, 2],
  [62, 216, 3],
  [80, 226, 2.2],
  [24, 236, 3.4],
  [50, 240, 2.4],
  [70, 246, 2],
  [88, 244, 3],
  [36, 224, 1.6],
  [12, 196, 1.4],
  [40, 176, 1.4],
  [64, 198, 1.6],
  [88, 214, 1.4],
  [56, 230, 1.4],
  [30, 250, 1.4],
  [80, 254, 1.2],
  [72, 172, 1.2],
];
// Små storlekar: färre och större stjärnor, så att de syns som stjärnor och inte som brus.
const TINY_STARS: readonly (readonly [number, number, number])[] = [
  [11, 150, 9],
  [86, 152, 7],
  [26, 206, 10],
  [74, 236, 9],
  [70, 190, 6],
];

function StarBody({
  uid,
  px,
  tiny,
  size,
}: {
  uid: string;
  px: number;
  tiny: boolean;
  size: GlyphSize;
}) {
  const U = STAR_UPPER;
  const L = STAR_LOWER;
  const S = STAR_SCREEN;
  const trim = Math.max(2.4, 1.1 * px);
  const edge = Math.max(0.8, px);
  const cx = S.x + S.w / 2;
  const cy = S.y + S.h / 2;
  const hatch = { x: 32, y: 139, w: 14, h: 14 };
  const reader = { x: 54, y: 137, w: 14, h: 18 };
  const upperClip = `${uid}-su`;
  const lowerClip = `${uid}-sl`;
  const rays = tiny
    ? UPPER_RAYS.filter(([, , c]) => c === "y").map(([d, w, c]) => [d, w * 1.6, c] as const)
    : UPPER_RAYS;
  const lowerRays = tiny ? LOWER_RAYS.filter(([, , c]) => c === "y") : LOWER_RAYS;
  return (
    <g>
      <defs>
        <clipPath id={upperClip}>
          <rect x={U.x} y={U.y} width={U.w} height={U.h} rx={9} />
        </clipPath>
        <clipPath id={lowerClip}>
          <rect x={L.x} y={L.y} width={L.w} height={L.h} rx={5} />
        </clipPath>
      </defs>

      {/* Nedre skåpet */}
      <rect
        x={L.x}
        y={L.y}
        width={L.w}
        height={L.h}
        rx={5}
        fill={C.black}
        stroke={C.blackEdge}
        strokeWidth={edge}
      />
      <g clipPath={`url(#${lowerClip})`}>
        {lowerRays.map(([deg, spread, c]) => (
          <path
            key={`l${deg}`}
            d={rayPath(50, L.y - 6, deg, spread)}
            fill={c === "y" ? C.rayYellow : C.ray}
          />
        ))}
        {(tiny ? TINY_STARS.filter(([, y]) => y > L.y) : LOWER_STARS).map(([x, y, r]) => (
          <path key={`ls${x}-${y}`} d={starPath(x, y, r, (x * 7) % 30)} fill={C.star} />
        ))}
      </g>

      {/* Övre delen: silverkanten syns mest på höger sida och undertill (fotot) */}
      <rect x={U.x} y={U.y} width={U.w + 1.2} height={U.h + 1.6} rx={9.5} fill={C.trimShade} />
      <rect
        x={U.x}
        y={U.y}
        width={U.w}
        height={U.h}
        rx={9}
        fill={C.black}
        stroke={C.trim}
        strokeWidth={trim}
      />
      <g clipPath={`url(#${upperClip})`}>
        {rays.map(([deg, spread, c]) => (
          <path
            key={`u${deg}`}
            d={rayPath(cx, cy, deg, spread)}
            fill={c === "y" ? C.rayYellow : C.ray}
          />
        ))}
        {(tiny ? TINY_STARS.filter(([, y]) => y < U.y + U.h) : UPPER_STARS).map(([x, y, r]) => (
          <path key={`us${x}-${y}`} d={starPath(x, y, r, (y * 3) % 30)} fill={C.star} />
        ))}
      </g>
      {/* Kanten igen, ovanpå strålarna */}
      <rect
        x={U.x}
        y={U.y}
        width={U.w}
        height={U.h}
        rx={9}
        fill="none"
        stroke={C.trim}
        strokeWidth={trim}
      />

      {/* Ordmärket ovanför skärmen */}
      {tiny ? null : size === "m" ? (
        <rect x={34} y={12.5} width={32} height={4.5} rx={1} fill="#F4F4F6" />
      ) : (
        <text
          x={50}
          y={19.2}
          textAnchor="middle"
          fontSize={11.5}
          fontWeight={700}
          letterSpacing={-0.3}
          style={{
            fontFamily:
              'var(--font-google-sans), "Google Sans", system-ui, -apple-system, sans-serif',
          }}
        >
          <tspan fill="#FFFFFF">binder</tspan>
          <tspan fill={C.brandBlue}>lab</tspan>
        </text>
      )}

      {/* Kortläsaren till höger om luckan (fotot): ram, liten skärm och kortspringa */}
      {tiny ? null : (
        <g>
          <rect
            x={reader.x}
            y={reader.y}
            width={reader.w}
            height={reader.h}
            rx={2}
            fill="#1C1C21"
            stroke={C.trimShade}
            strokeWidth={Math.max(0.6, 0.6 * px)}
          />
          <rect
            x={reader.x + 2.5}
            y={reader.y + 2.5}
            width={reader.w - 5}
            height={6}
            rx={0.8}
            fill="#2C4FB8"
          />
          <rect
            x={reader.x + 2.5}
            y={reader.y + reader.h - 4.5}
            width={reader.w - 5}
            height={1.6}
            rx={0.8}
            fill="#050506"
          />
        </g>
      )}

      {/* Luckan under skärmen */}
      {tiny ? null : (
        <rect
          x={hatch.x}
          y={hatch.y}
          width={hatch.w}
          height={hatch.h}
          rx={1.5}
          fill="#050506"
          stroke="#2C2C31"
          strokeWidth={Math.max(0.6, 0.6 * px)}
        />
      )}
    </g>
  );
}

// ---------------------------------------------------------------------------
// Gul
// ---------------------------------------------------------------------------

/** Vit blixtkrans bakom mitten av skåpet (som på fotot, utan figurer eller loggor). */
function burstPath(cx: number, cy: number): string {
  // Oregelbundna spetsar: lång, kort, lång … så att den ser ritad ut, inte som en stjärna.
  const radii = [38, 20, 33, 18, 42, 21, 31, 17, 39, 20, 35, 19, 43, 20, 30, 18];
  const pts = radii.map((r, i) => {
    const a = ((i * 360) / radii.length - 80) * (Math.PI / 180);
    return `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * 0.92 * Math.sin(a)).toFixed(2)}`;
  });
  return `M${pts.join("L")}Z`;
}

/** Sicksackblixt från (x, y) i riktningen `deg`. */
function boltPath(x: number, y: number, deg: number, len: number): string {
  const a = (deg * Math.PI) / 180;
  const n = (deg + 90) * (Math.PI / 180);
  const step = len / 4;
  const jag = len * 0.16;
  const pts: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const side = i === 0 || i === 4 ? 0 : i % 2 === 0 ? -jag : jag;
    pts.push(
      `${(x + step * i * Math.cos(a) + side * Math.cos(n)).toFixed(2)} ${(y + step * i * Math.sin(a) + side * Math.sin(n)).toFixed(2)}`,
    );
  }
  return `M${pts.join("L")}`;
}

function GulBody({
  uid,
  px,
  tiny,
  size,
}: {
  uid: string;
  px: number;
  tiny: boolean;
  size: GlyphSize;
}) {
  const U = GUL_UPPER;
  const L = GUL_LOWER;
  const edge = Math.max(0.8, px);
  const lowerClip = `${uid}-gl`;
  const bcx = 50;
  const bcy = L.y + L.h * 0.52;
  const big = size === "l" || size === "xl";
  return (
    <g>
      <defs>
        <clipPath id={lowerClip}>
          <rect x={L.x} y={L.y} width={L.w} height={L.h} rx={3} />
        </clipPath>
      </defs>

      {/* Nedre skåpet med vit blixt */}
      <rect
        x={L.x}
        y={L.y}
        width={L.w}
        height={L.h}
        rx={3}
        fill={C.yellow}
        stroke={C.yellowEdge}
        strokeWidth={edge}
      />
      <g clipPath={`url(#${lowerClip})`}>
        <path
          d={burstPath(bcx, bcy)}
          fill="#FCE27A"
          stroke="#FFFFFF"
          strokeWidth={tiny ? Math.max(3, 1.2 * px) : 2.6}
          strokeLinejoin="miter"
        />
        {tiny ? null : (
          <g fill="none" stroke="#FFFFFF" strokeWidth={2.4} strokeLinejoin="miter">
            <path d={boltPath(24, 166, 210, 12)} />
            <path d={boltPath(76, 164, -30, 12)} />
            <path d={boltPath(22, 226, 165, 10)} />
            <path d={boltPath(78, 238, 15, 10)} />
          </g>
        )}
        {/* Blixten i mitten */}
        <path
          d="M54 182 L42 206 L49.5 206 L44.5 228 L60 200 L52 200 L57.5 182 Z"
          fill="#FFFFFF"
          stroke={C.yellowEdge}
          strokeWidth={tiny ? 0 : 0.8}
          strokeLinejoin="round"
        />
      </g>
      {/* Gångjärnsbandet mellan delarna */}
      <rect x={L.x} y={U.y + U.h} width={L.w} height={2} fill={C.trimShade} />

      {/* Övre delen */}
      <rect
        x={U.x}
        y={U.y}
        width={U.w}
        height={U.h}
        rx={6}
        fill={C.yellow}
        stroke={C.yellowEdge}
        strokeWidth={edge}
      />
      {/* Två försänkta paneler; läsaren (rund, svart) på den högra */}
      {tiny ? null : (
        <g>
          <rect
            x={18}
            y={116}
            width={26}
            height={27}
            rx={3}
            fill={C.yellowShade}
            stroke={C.yellowEdge}
            strokeWidth={Math.max(0.6, 0.7 * px)}
            strokeOpacity={0.55}
          />
          <rect
            x={47.5}
            y={116}
            width={34.5}
            height={27}
            rx={3}
            fill={C.yellowShade}
            stroke={C.yellowEdge}
            strokeWidth={Math.max(0.6, 0.7 * px)}
            strokeOpacity={0.55}
          />
          <circle cx={73.5} cy={129.5} r={7.4} fill={C.trim} />
          <circle cx={73.5} cy={129.5} r={6.2} fill="#0B0B0D" />
        </g>
      )}
      {/* Skruvarna på sidorna (fotot) */}
      {big ? (
        <g fill={C.trim} stroke={C.trimShade} strokeWidth={0.5}>
          <rect x={9.6} y={21} width={2.6} height={4} rx={1} />
          <rect x={87.8} y={21} width={2.6} height={4} rx={1} />
          <rect x={9.6} y={148} width={2.6} height={4} rx={1} />
          <rect x={87.8} y={148} width={2.6} height={4} rx={1} />
        </g>
      ) : null}
    </g>
  );
}

// ---------------------------------------------------------------------------
// Vndy: bred spiralautomat med glasfront (viewBox 196 × 280, mätt ur Vndys foto 770 × 1100)
// ---------------------------------------------------------------------------

/** Vänstra skåpet med glasdörren och högra sidopanelen. */
const VNDY_CAB: Box = { x: 1, y: 4, w: 138.5, h: 268 };
const VNDY_SIDE: Box = { x: 140.5, y: 4, w: 54.5, h: 268 };
/** Glasdörrens silverram och glaset innanför. */
const VNDY_FRAME: Box = { x: 10, y: 15, w: 122, h: 192 };
const VNDY_GLASS: Box = { x: 12.6, y: 17.6, w: 116.8, h: 186.8 };
/** Hyllorna: facken och de vita nummerlisterna. */
const VNDY_SHELF_X = 17;
const VNDY_SHELF_W = 108;
const VNDY_SHELF_TOP = 21;
const VNDY_ROW_H = 30.2;
const VNDY_STRIP_H = 3.6;
const VNDY_DRAWER: Box = { x: 36, y: 221, w: 68, h: 29 };
const VNDY_SCREEN: Box = { x: 148.5, y: 49, w: 38.5, h: 78 };
const VNDY_BEZEL: Box = { x: 145.5, y: 45.5, w: 44.5, h: 85 };
/** Små storlekar: läget fyller sidopanelens övre halva (skärmen ensam blir för liten). */
const VNDY_TINY_SCREEN: Box = { x: 143, y: 14, w: 50, h: 120 };

// Vår stjärndekor på sidopanelen och under glaset (x, y, radie).
const VNDY_STARS: readonly (readonly [number, number, number])[] = [
  [146, 11, 2.2],
  [190, 13, 1.8],
  [192, 140, 1.6],
  [146, 190, 2.6],
  [160, 198, 1.6],
  [184, 194, 2.2],
  [151, 212, 1.8],
  [176, 210, 3.2],
  [190, 226, 1.6],
  [160, 228, 2.6],
  [146, 238, 1.4],
  [182, 246, 2],
  [148, 262, 2.4],
  [180, 266, 1.6],
  [190, 258, 2.8],
  [8, 214, 2.6],
  [22, 226, 1.8],
  [12, 244, 3.2],
  [26, 258, 2],
  [6, 264, 1.4],
  [118, 214, 2.4],
  [128, 230, 3.2],
  [114, 246, 1.8],
  [130, 258, 2.2],
  [112, 266, 1.4],
  [70, 262, 1.6],
  [50, 260, 1.2],
  [92, 262, 1.4],
];
// Små storlekar: några stora stjärnor (bara de syns).
const VNDY_TINY_STARS: readonly (readonly [number, number, number])[] = [
  [168, 200, 11],
  [160, 250, 8],
  [18, 240, 11],
  [122, 240, 10],
];
// Strålarna: från skärmen på sidopanelen och från luckan under glaset (grader, bredd, färg).
const VNDY_SIDE_RAYS: readonly (readonly [number, number, "b" | "y"])[] = [
  [-60, 5, "y"],
  [-128, 2, "b"],
  [-20, 2, "b"],
  [20, 1.6, "b"],
  [60, 2.2, "b"],
  [108, 5.5, "y"],
  [124, 2, "b"],
  [160, 1.6, "b"],
  [200, 2, "b"],
];
const VNDY_FRONT_RAYS: readonly (readonly [number, number, "b" | "y"])[] = [
  [-160, 5, "y"],
  [-24, 5, "y"],
  [-176, 2, "b"],
  [-6, 2, "b"],
  [190, 2.4, "b"],
  [10, 1.6, "b"],
];

function VndyBody({
  uid,
  px,
  tiny,
  size,
  status,
  slots,
}: {
  uid: string;
  px: number;
  tiny: boolean;
  size: GlyphSize;
  status: GlyphStatus;
  slots: readonly GlyphSlot[] | undefined;
}) {
  const A = VNDY_CAB;
  const P = VNDY_SIDE;
  const F = VNDY_FRAME;
  const G = VNDY_GLASS;
  const D = VNDY_DRAWER;
  const B = VNDY_BEZEL;
  const edge = Math.max(0.8, px);
  const thin = Math.max(0.5, 0.6 * px);
  const offline = status === "offline";
  const sideClip = `${uid}-vs`;
  const frontClip = `${uid}-vf`;
  const glassShade = `${uid}-vg`;
  const scx = VNDY_SCREEN.x + VNDY_SCREEN.w / 2;
  const scy = VNDY_SCREEN.y + VNDY_SCREEN.h / 2;
  const sideRays = tiny
    ? VNDY_SIDE_RAYS.filter(([, , c]) => c === "y").map(([d, w, c]) => [d, w * 1.6, c] as const)
    : VNDY_SIDE_RAYS;
  const frontRays = tiny ? VNDY_FRONT_RAYS.filter(([, , c]) => c === "y") : VNDY_FRONT_RAYS;
  const stars = tiny ? VNDY_TINY_STARS : VNDY_STARS;
  return (
    <g>
      <defs>
        <clipPath id={sideClip}>
          <rect x={P.x} y={P.y} width={P.w} height={P.h} rx={2.5} />
        </clipPath>
        <clipPath id={frontClip}>
          <rect x={A.x} y={F.y + F.h} width={A.w} height={A.y + A.h - F.y - F.h} />
        </clipPath>
        <linearGradient id={glassShade} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity={0.1} />
          <stop offset="0.45" stopColor="#FFFFFF" stopOpacity={0.02} />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
        </linearGradient>
      </defs>

      {/* Fötterna */}
      {[10, 186].map((cx) => (
        <rect
          key={cx}
          x={cx - (tiny ? 5 : 3.5)}
          y={271}
          width={tiny ? 10 : 7}
          height={tiny ? 8 : 6}
          rx={1}
          fill={C.wheel}
        />
      ))}

      {/* Skåpet och sidopanelen (svarta, med skarv emellan) */}
      <rect
        x={A.x}
        y={A.y}
        width={A.w}
        height={A.h}
        rx={2.5}
        fill={C.black}
        stroke={C.blackEdge}
        strokeWidth={edge}
      />
      <rect
        x={P.x}
        y={P.y}
        width={P.w}
        height={P.h}
        rx={2.5}
        fill={C.black}
        stroke={C.blackEdge}
        strokeWidth={edge}
      />

      {/* Vår dekor: strålar och stjärnor på sidopanelen och under glaset */}
      <g clipPath={`url(#${sideClip})`}>
        {sideRays.map(([deg, spread, c]) => (
          <path
            key={`s${deg}`}
            d={rayPath(scx, scy, deg, spread)}
            fill={c === "y" ? C.rayYellow : C.ray}
          />
        ))}
        {stars
          .filter(([x]) => x > P.x)
          .map(([x, y, r]) => (
            <path key={`ss${x}-${y}`} d={starPath(x, y, r, (y * 3) % 30)} fill={C.star} />
          ))}
      </g>
      <g clipPath={`url(#${frontClip})`}>
        {frontRays.map(([deg, spread, c]) => (
          <path
            key={`f${deg}`}
            d={rayPath(D.x + D.w / 2, D.y + D.h / 2, deg, spread)}
            fill={c === "y" ? C.rayYellow : C.ray}
          />
        ))}
        {stars
          .filter(([x]) => x < A.x + A.w)
          .map(([x, y, r]) => (
            <path key={`fs${x}-${y}`} d={starPath(x, y, r, (x * 7) % 30)} fill={C.star} />
          ))}
      </g>

      {/* Glasdörren: silverram, glaset och facken */}
      <rect
        x={F.x}
        y={F.y}
        width={F.w}
        height={F.h}
        rx={1.5}
        fill={C.trimShade}
        stroke={C.trim}
        strokeWidth={Math.max(1, 0.8 * px)}
      />
      <rect
        x={G.x}
        y={G.y}
        width={G.w}
        height={G.h}
        fill={offline ? "#08080A" : "#17181D"}
        stroke="#050506"
        strokeWidth={thin}
      />
      <Lanes px={px} tiny={tiny} size={size} offline={offline} slots={slots} />
      <rect x={G.x} y={G.y} width={G.w} height={G.h} fill={`url(#${glassShade})`} />

      {/* PUSH och luckan (texten bara i xl: mindre blir den en grå fläck) */}
      {size !== "xl" ? null : (
        <text
          x={D.x + D.w / 2}
          y={D.y - 3.2}
          textAnchor="middle"
          fontSize={6.4}
          fontWeight={700}
          letterSpacing={0.9}
          fill="#F4F4F6"
          style={{ fontFamily: 'Georgia, "Times New Roman", serif' }}
        >
          PUSH
        </text>
      )}
      <rect
        x={D.x}
        y={D.y}
        width={D.w}
        height={D.h}
        rx={1}
        fill="#0B0B0D"
        stroke={tiny ? "#2C2C31" : "#3A3A41"}
        strokeWidth={Math.max(0.8, 0.8 * px)}
      />
      {tiny ? null : (
        <g>
          <rect
            x={D.x + 4}
            y={D.y + 4}
            width={D.w - 8}
            height={D.h - 8}
            fill="#050506"
            stroke="#26262B"
            strokeWidth={thin}
          />
          <path
            d={`M${D.x + D.w / 2 - 7} ${D.y - 0.4}L${D.x + D.w / 2 + 7} ${D.y - 0.4}L${D.x + D.w / 2 + 5} ${D.y + 1.4}L${D.x + D.w / 2 - 5} ${D.y + 1.4}Z`}
            fill={C.trim}
          />
        </g>
      )}

      {/* Sidopanelen: kamera, ordmärket, skärmens ram, lås, knappar och kortläsare */}
      <rect
        x={B.x}
        y={B.y}
        width={B.w}
        height={B.h}
        rx={1.5}
        fill="#050506"
        stroke={tiny ? "none" : "#3A3A41"}
        strokeWidth={thin}
      />
      {tiny ? null : (
        <g>
          <circle cx={168} cy={18.5} r={2.3} fill="#0B0B0D" stroke="#4B4B52" strokeWidth={thin} />
          {size !== "xl" ? (
            // Ordmärket som vit list i m och l (texten blir oläslig under ~6 px).
            <rect x={155} y={28} width={26} height={5} rx={1} fill="#F4F4F6" />
          ) : (
            <text
              x={168}
              y={34}
              textAnchor="middle"
              fontSize={8.4}
              fontWeight={700}
              letterSpacing={-0.3}
              style={{
                fontFamily:
                  'var(--font-google-sans), "Google Sans", system-ui, -apple-system, sans-serif',
              }}
            >
              <tspan fill="#FFFFFF">binder</tspan>
              <tspan fill={C.brandBlue}>lab</tspan>
            </text>
          )}
          <rect
            x={163}
            y={37.6}
            width={10}
            height={3.6}
            rx={1.8}
            fill="#0B0B0D"
            stroke="#4B4B52"
            strokeWidth={thin}
          />
          {/* Låset */}
          <rect x={144.6} y={142} width={4.6} height={9} rx={0.6} fill={C.trim} />
          <rect x={146.2} y={144.6} width={1.4} height={3.6} rx={0.5} fill="#5A5A61" />
          {/* Kortläsaren och knapparna */}
          <g fill="#141417" stroke="#4B4B52" strokeWidth={thin}>
            <rect x={174.5} y={145.5} width={11.5} height={15.5} rx={0.8} />
            <rect x={174.5} y={164.5} width={11.5} height={14} rx={0.8} />
            <circle cx={154} cy={171} r={3.9} />
            <circle cx={164.4} cy={171} r={3.9} />
            <rect x={153} y={243.5} width={18} height={15.5} rx={0.6} />
          </g>
          <path d="M150 184.5H187" stroke="#2C2C31" strokeWidth={thin} />
        </g>
      )}
    </g>
  );
}

/** Facken bakom glaset: hyllorna, spiralerna och packen (packbilder från m). */
function Lanes({
  px,
  tiny,
  size,
  offline,
  slots,
}: {
  px: number;
  tiny: boolean;
  size: GlyphSize;
  offline: boolean;
  slots: readonly GlyphSlot[] | undefined;
}) {
  const laneW = VNDY_SHELF_W / VNDY_LANES_PER_SHELF;
  const shelves = Array.from({ length: VNDY_SHELVES }, (_, i) => i);
  const stripY = (row: number) => VNDY_SHELF_TOP + row * VNDY_ROW_H + VNDY_ROW_H - VNDY_STRIP_H;
  if (tiny) {
    // Bara hyllkanterna: glaset med sex ljusa streck. Offline släcks glaset (nästan inga streck).
    return (
      <g opacity={offline ? 0.12 : 1}>
        {shelves.map((row) => (
          <rect
            key={row}
            x={VNDY_SHELF_X}
            y={stripY(row)}
            width={VNDY_SHELF_W}
            height={Math.max(VNDY_STRIP_H, 1.2 * px)}
            fill="#C9CBD0"
          />
        ))}
      </g>
    );
  }
  const lanes = vndyLanes(slots);
  const big = size === "l" || size === "xl";
  const coil = offline ? "#4B4B52" : "#8E9199";
  return (
    <g>
      {/* Facken: packen står i spiralerna ovanför nummerlisten */}
      <g opacity={offline ? 0.55 : 1}>
        {lanes.map((lane, i) => {
          const row = Math.floor(i / VNDY_LANES_PER_SHELF);
          const col = i % VNDY_LANES_PER_SHELF;
          const x = VNDY_SHELF_X + col * laneW;
          const floor = stripY(row);
          return (
            <Lane key={i} lane={lane} x={x} w={laneW} floor={floor} big={big} px={px} coil={coil} />
          );
        })}
      </g>
      {/* Nummerlisterna (vita) med fackens streck */}
      {shelves.map((row) => (
        <g key={row}>
          <rect
            x={VNDY_SHELF_X - 1}
            y={stripY(row)}
            width={VNDY_SHELF_W + 2}
            height={VNDY_STRIP_H}
            fill={offline ? "#8E9199" : "#E9EAEE"}
          />
          {Array.from({ length: VNDY_LANES_PER_SHELF }, (_, col) => {
            const lane = lanes[row * VNDY_LANES_PER_SHELF + col];
            const x = VNDY_SHELF_X + col * laneW;
            // Snart slut: orange på listen under facket. Annars fackets nummerstreck (l, xl).
            if (lane?.tone === "low" && !offline) {
              return (
                <rect
                  key={col}
                  x={x + 0.8}
                  y={stripY(row)}
                  width={laneW - 1.6}
                  height={VNDY_STRIP_H}
                  fill={C.refill}
                />
              );
            }
            return big ? (
              <rect
                key={col}
                x={x + laneW / 2 - 1.3}
                y={stripY(row) + 1.2}
                width={2.6}
                height={1.2}
                fill="#2C2C31"
              />
            ) : null;
          })}
        </g>
      ))}
    </g>
  );
}

function Lane({
  lane,
  x,
  w,
  floor,
  big,
  px,
  coil,
}: {
  lane: LaneCell | null;
  x: number;
  w: number;
  floor: number;
  big: boolean;
  px: number;
  coil: string;
}) {
  const packW = w - 2;
  const key = lane ? packKey(lane.title) : null;
  const [iw, ih] = key ? PACK_IMAGES[key] : [131, 240];
  const packH = Math.min(VNDY_ROW_H - VNDY_STRIP_H - 6, packW * (ih / iw));
  const px0 = x + 1;
  const py0 = floor - packH - 1;
  const spiral = big ? (
    <ellipse
      cx={x + w / 2}
      cy={floor - 3.2}
      rx={w / 2 - 0.9}
      ry={2.6}
      fill="none"
      stroke={coil}
      strokeWidth={Math.max(0.45, 0.5 * px)}
    />
  ) : null;
  if (!lane) return spiral;
  if (lane.empty) {
    // Tomt fack: grå skugga av packet med röd kant.
    return (
      <g>
        <rect x={px0} y={py0} width={packW} height={packH} rx={0.6} fill="#3A3A41" opacity={0.6} />
        <rect
          x={px0 - 0.2}
          y={py0 - 0.2}
          width={packW + 0.4}
          height={packH + 0.4}
          rx={0.8}
          fill="none"
          stroke={C.crit}
          strokeWidth={Math.max(0.9, 0.9 * px)}
        />
        {spiral}
      </g>
    );
  }
  return (
    <g>
      {key ? (
        <image
          href={`/packs/${key}.webp`}
          x={px0}
          y={py0}
          width={packW}
          height={packH}
          preserveAspectRatio="xMidYMid meet"
        />
      ) : (
        // Pack utan bild: neutral folie med ljusare svets upptill och nertill.
        <g>
          <rect x={px0} y={py0} width={packW} height={packH} rx={0.6} fill="#A9ADB7" />
          <rect x={px0} y={py0} width={packW} height={packH * 0.14} rx={0.6} fill="#DCDEE3" />
          <rect
            x={px0}
            y={py0 + packH * 0.9}
            width={packW}
            height={packH * 0.1}
            rx={0.6}
            fill="#C6C9D0"
          />
          <rect
            x={px0 + packW * 0.18}
            y={py0 + packH * 0.3}
            width={packW * 0.64}
            height={packH * 0.42}
            rx={0.8}
            fill="#8D929E"
          />
        </g>
      )}
      {spiral}
    </g>
  );
}

// ---------------------------------------------------------------------------
// Skärmen: läget och packen
// ---------------------------------------------------------------------------

const TINY_SCREEN_FILL: Readonly<Record<GlyphStatus, string>> = {
  ok: C.screenTinyOk,
  refill: C.refill,
  empty: C.crit,
  offline: "#26262B",
};

function Screen({
  uid,
  rect,
  look,
  status,
  slots,
  size,
  px,
  tiny,
}: {
  uid: string;
  rect: Box;
  look: MachineLook;
  status: GlyphStatus;
  slots: readonly GlyphSlot[] | undefined;
  size: GlyphSize;
  px: number;
  tiny: boolean;
}) {
  const { x, y, w, h } = rect;
  if (tiny) {
    return (
      <g>
        <rect
          x={x}
          y={y}
          width={w}
          height={h}
          rx={2}
          fill={TINY_SCREEN_FILL[status]}
          // Den gula har svart ram runt skärmen (fotot).
          stroke={look === "gul" ? "#101013" : status === "offline" ? "#5A5A61" : "none"}
          strokeWidth={look === "gul" ? 1.6 * px : px}
        />
        {status === "offline" ? (
          <path
            d={`M${x + w * 0.22} ${y + h * 0.72}L${x + w * 0.78} ${y + h * 0.28}`}
            stroke="#9A9AA2"
            // Vndy: snedstrecket syns även på den smala sidopanelen.
            strokeWidth={(look === "vndy" ? 2.5 : 1.4) * px}
            strokeLinecap="round"
          />
        ) : null}
      </g>
    );
  }

  const offline = status === "offline";
  const grid = offline ? null : screenGrid(size, slots);
  // Överst på skärmen en rad som i kioskens gränssnitt: rubrikstreck och lägets prick.
  const dotR = Math.max(2.6, 2.2 * px);
  const headH = 2 * dotR + 4;
  const body: Box = { x, y: y + headH, w, h: h - headH };
  return (
    <g>
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={1.6}
        fill={offline ? C.screenOff : C.screenOn}
        stroke="#000000"
        strokeWidth={Math.max(0.8, 0.8 * px)}
      />
      {offline ? (
        <OfflineBadge cx={x + w / 2} cy={y + h / 2} r={Math.min(w, h) * 0.22} />
      ) : (
        <g>
          <rect
            x={x + 3}
            y={y + headH / 2 - Math.max(1, 0.6 * px)}
            width={w * 0.34}
            height={Math.max(2, 1.2 * px)}
            rx={Math.max(1, 0.6 * px)}
            fill="#33407A"
          />
          {grid && grid.cells.length > 0 ? (
            <PackGrid uid={uid} rect={body} grid={grid} px={px} />
          ) : (
            <IdleScreen rect={body} />
          )}
        </g>
      )}
      {/* Fyll på / tom: prick uppe till höger (formen bärs också av rutorna och texten) */}
      {status === "refill" || status === "empty" ? (
        <circle
          cx={x + w - dotR - 2.5}
          cy={y + headH / 2 + 0.5}
          r={dotR}
          fill={status === "refill" ? C.refill : C.crit}
        />
      ) : null}
      {/* Glansen i glaset (fotot på den gula) */}
      {offline ? (
        <path
          d={`M${x + w * 0.55} ${y}L${x + w} ${y}L${x + w} ${y + h * 0.35}Z`}
          fill="#FFFFFF"
          opacity={0.05}
        />
      ) : null}
    </g>
  );
}

/** Skärmen utan fackdata: en lugn startskärm (fyra rutor), inte tom. */
function IdleScreen({ rect }: { rect: Box }) {
  const p = 3;
  const g = 4;
  const cw = (rect.w - 2 * p - g) / 2;
  const ch = (rect.h - 2 * p - g) / 2;
  return (
    <g fill={C.cellBg}>
      {[0, 1, 2, 3].map((i) => (
        <rect
          key={i}
          x={rect.x + p + (i % 2) * (cw + g)}
          y={rect.y + p + Math.floor(i / 2) * (ch + g)}
          width={cw}
          height={ch}
          rx={1.5}
        />
      ))}
    </g>
  );
}

function OfflineBadge({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  const s = r / 10;
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill="#1C1C21" stroke="#3A3A41" strokeWidth={0.8} />
      <g
        fill="none"
        stroke="#B9B9C0"
        strokeWidth={1.3 * s}
        strokeLinecap="round"
        transform={`translate(${cx} ${cy + 1.5 * s})`}
      >
        <path d={`M${-6 * s} ${-2.5 * s}A${8.5 * s} ${8.5 * s} 0 0 1 ${6 * s} ${-2.5 * s}`} />
        <path d={`M${-3.4 * s} ${0.6 * s}A${4.8 * s} ${4.8 * s} 0 0 1 ${3.4 * s} ${0.6 * s}`} />
        <circle cx={0} cy={3.6 * s} r={0.6 * s} fill="#B9B9C0" />
        <path d={`M${-6.5 * s} ${-7 * s}L${6.5 * s} ${6 * s}`} stroke="#E22C38" />
      </g>
    </g>
  );
}

function PackGrid({
  uid,
  rect,
  grid,
  px,
}: {
  uid: string;
  rect: Box;
  grid: ReturnType<typeof screenGrid>;
  px: number;
}) {
  const pad = 3;
  const gap = 2.6;
  // rect börjar under rubrikraden: ingen extra luft upptill.
  const cw = (rect.w - 2 * pad - (grid.cols - 1) * gap) / grid.cols;
  const ch = (rect.h - 2 * pad - (grid.rows - 1) * gap) / grid.rows;
  const barH = Math.max(2.2, 2 * px);
  const greyId = `${uid}-grey`;
  const cells: (ScreenCell | "more")[] = [...grid.cells];
  if (grid.more > 0) cells.push("more");
  return (
    <g>
      <defs>
        <filter id={greyId} colorInterpolationFilters="sRGB">
          <feColorMatrix type="saturate" values="0" />
        </filter>
      </defs>
      {cells.map((cell, i) => {
        const cx = rect.x + pad + (i % grid.cols) * (cw + gap);
        const cy = rect.y + pad + Math.floor(i / grid.cols) * (ch + gap);
        if (cell === "more") {
          return (
            <g key="more">
              <rect x={cx} y={cy} width={cw} height={ch} rx={1.4} fill={C.cellBg} />
              <text
                x={cx + cw / 2}
                y={cy + ch / 2}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={Math.min(cw, ch) * 0.34}
                fontWeight={600}
                fill="#C9D1E8"
                style={{ fontFamily: "var(--font-google-sans), system-ui, sans-serif" }}
              >
                +{grid.more}
              </text>
            </g>
          );
        }
        return (
          <Cell
            key={`${cell.title}-${i}`}
            cell={cell}
            x={cx}
            y={cy}
            w={cw}
            h={ch}
            barH={barH}
            px={px}
            greyId={greyId}
          />
        );
      })}
    </g>
  );
}

function Cell({
  cell,
  x,
  y,
  w,
  h,
  barH,
  px,
  greyId,
}: {
  cell: ScreenCell;
  x: number;
  y: number;
  w: number;
  h: number;
  barH: number;
  px: number;
  greyId: string;
}) {
  const barGap = Math.max(1.2, 0.8 * px);
  const imgH = h - barH - barGap - 1;
  const key = packKey(cell.title);
  const [iw, ih] = key ? PACK_IMAGES[key] : [131, 240];
  const aspect = iw / ih;
  // Bilden så stor som rutan tillåter, centrerad.
  const dispH = Math.min(imgH, (w - 1) / aspect);
  const dispW = dispH * aspect;
  const ix = x + (w - dispW) / 2;
  const iy = y + (imgH - dispH) / 2 + 0.5;
  const barColor =
    cell.tone === "empty"
      ? C.crit
      : cell.tone === "low"
        ? C.warn
        : cell.tone === "ok"
          ? C.bar
          : C.track;
  const fill = cell.fill ?? 0;
  const unknown = cell.tone === "unknown";
  return (
    <g>
      {/* Okänd fyllnad (ingen Awish-läsning): blekt, med "?" över bilden. */}
      <g
        opacity={cell.empty ? 0.38 : unknown ? 0.32 : 1}
        filter={cell.empty || unknown ? `url(#${greyId})` : undefined}
      >
        {key ? (
          <image
            href={`/packs/${key}.webp`}
            x={ix}
            y={iy}
            width={dispW}
            height={dispH}
            preserveAspectRatio="xMidYMid meet"
          />
        ) : (
          <g>
            <rect x={ix} y={iy} width={dispW} height={dispH} rx={1} fill="#3A4366" />
            <text
              x={ix + dispW / 2}
              y={iy + dispH / 2}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={Math.min(dispW * 0.42, 9)}
              fontWeight={600}
              fill="#DDE3F5"
              style={{ fontFamily: "var(--font-google-sans), system-ui, sans-serif" }}
            >
              {packInitials(cell.title)}
            </text>
          </g>
        )}
      </g>
      {unknown ? (
        <text
          x={ix + dispW / 2}
          y={iy + dispH / 2}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={Math.min(dispW * 0.7, dispH * 0.5)}
          fontWeight={700}
          fill="#DDE3F5"
          style={{ fontFamily: "var(--font-google-sans), system-ui, sans-serif" }}
        >
          ?
        </text>
      ) : null}
      {cell.empty ? (
        <rect
          x={ix - 0.8}
          y={iy - 0.8}
          width={dispW + 1.6}
          height={dispH + 1.6}
          rx={1.4}
          fill="none"
          stroke={C.crit}
          strokeWidth={Math.max(1, 0.9 * px)}
        />
      ) : null}
      {/* Fyllnaden */}
      <rect x={x + 1} y={y + h - barH} width={w - 2} height={barH} rx={barH / 2} fill={C.track} />
      {fill > 0 ? (
        <rect
          x={x + 1}
          y={y + h - barH}
          width={Math.max(barH, (w - 2) * fill)}
          height={barH}
          rx={barH / 2}
          fill={barColor}
        />
      ) : cell.empty ? (
        <rect x={x + 1} y={y + h - barH} width={barH} height={barH} rx={barH / 2} fill={C.crit} />
      ) : null}
    </g>
  );
}
