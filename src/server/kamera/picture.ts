/**
 * En enda bild ur kamerans video, bara i minnet: avkodas här på servern och kastas sedan.
 * `grid` är gråvärdena som jämförs, `jpeg` används för inställningen och för hyllorna.
 */

import "server-only";

import { codecString } from "./protocol";
import type { VideoFrame } from "./eufy";
import { GRID_H, GRID_W, type Area, type Grid } from "./smart-model";

export interface Picture {
  readonly width: number;
  readonly height: number;
  /** I420: ljushet, sedan färg i halva storleken. */
  readonly y: Uint8Array;
  readonly u: Uint8Array;
  readonly v: Uint8Array;
}

/** Ta bort radernas utfyllnad. */
function tight(data: Uint8Array, offset: number, stride: number, w: number, h: number) {
  const out = new Uint8Array(w * h);
  for (let r = 0; r < h; r++)
    out.set(data.subarray(offset + r * stride, offset + r * stride + w), r * w);
  return out;
}

/** Avkodar en nyckelbild (Annex B). Kastar när den är trasig. */
export async function decodePicture(frame: VideoFrame): Promise<Picture> {
  const codec = codecString(frame.codec, frame.data);
  if (!codec) throw new Error("Okänt videoformat.");
  const { EncodedVideoChunk, VideoDecoder } = await import("@napi-rs/webcodecs");
  type Out = Parameters<ConstructorParameters<typeof VideoDecoder>[0]["output"]>[0];
  let picture: Out | null = null;
  const decoder = new VideoDecoder({
    output: (f) => {
      if (picture) f.close();
      else picture = f;
    },
    error: () => undefined,
  });
  try {
    decoder.configure({ codec });
    decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: 0, data: frame.data }));
    await decoder.flush();
    const f = picture as Out | null;
    if (!f || (f.format !== "I420" && f.format !== "NV12"))
      throw new Error("Bilden gick inte att läsa.");
    const data = new Uint8Array(f.allocationSize());
    const planes = await f.copyTo(data);
    const { codedWidth: width, codedHeight: height } = f;
    const cw = width >> 1;
    const ch = height >> 1;
    const y = tight(data, planes[0]!.offset, planes[0]!.stride, width, height);
    if (f.format === "I420") {
      return {
        width,
        height,
        y,
        u: tight(data, planes[1]!.offset, planes[1]!.stride, cw, ch),
        v: tight(data, planes[2]!.offset, planes[2]!.stride, cw, ch),
      };
    }
    const uv = tight(data, planes[1]!.offset, planes[1]!.stride, cw * 2, ch);
    return {
      width,
      height,
      y,
      u: uv.filter((_, i) => i % 2 === 0),
      v: uv.filter((_, i) => i % 2 === 1),
    };
  } finally {
    (picture as Out | null)?.close();
    try {
      decoder.close();
    } catch {
      // Redan stängd efter ett fel.
    }
  }
}

/** Medelvärdet i 64 x 36 rutor. */
export function gridOf(p: Picture): Grid {
  const out = new Uint8Array(GRID_W * GRID_H);
  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.floor((gy * p.height) / GRID_H);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * p.height) / GRID_H));
    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.floor((gx * p.width) / GRID_W);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * p.width) / GRID_W));
      let sum = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += p.y[y * p.width + x]!;
      out[gy * GRID_W + gx] = Math.round(sum / ((x1 - x0) * (y1 - y0)));
    }
  }
  return out;
}

/** JPEG av hela bilden, eller bara av en ruta. Längsta sidan högst `max` px. */
export async function jpegOf(p: Picture, max: number, area?: Area): Promise<Buffer> {
  const x0 = area ? Math.floor(area.x * p.width) : 0;
  const y0 = area ? Math.floor(area.y * p.height) : 0;
  const w = area ? Math.max(1, Math.min(p.width - x0, Math.round(area.w * p.width))) : p.width;
  const h = area ? Math.max(1, Math.min(p.height - y0, Math.round(area.h * p.height))) : p.height;
  const rgb = Buffer.alloc(w * h * 3);
  const cw = p.width >> 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x0 + x;
      const py = y0 + y;
      const c = Math.min(p.u.length - 1, (py >> 1) * cw + (px >> 1));
      const l = 1.164 * (p.y[py * p.width + px]! - 16);
      const u = p.u[c]! - 128;
      const v = p.v[c]! - 128;
      const o = (y * w + x) * 3;
      rgb[o] = Math.max(0, Math.min(255, l + 1.793 * v));
      rgb[o + 1] = Math.max(0, Math.min(255, l - 0.213 * u - 0.533 * v));
      rgb[o + 2] = Math.max(0, Math.min(255, l + 2.112 * u));
    }
  }
  const { default: sharp } = await import("sharp");
  return sharp(rgb, { raw: { width: w, height: h, channels: 3 } })
    .resize({ width: max, height: max, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
}
