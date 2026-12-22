import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { isPublicPath } from "@/server/auth/paths";

import {
  KIOSK_STANDARD_IMAGES,
  KIOSK_STANDARD_IMAGE_PATH,
  kioskStandardImage,
  kioskStandardImageSrc,
} from "./standard-images";

const dir = path.resolve(__dirname, "../../../public/automat-bilder");

describe("automatens standardbilder", () => {
  it("varje fil finns, har rätt sha256, namnet följer summan och bilden är öppen", () => {
    const files = Object.values(KIOSK_STANDARD_IMAGES);
    for (const { file, sha256 } of files) {
      const sha = createHash("sha256")
        .update(readFileSync(path.join(dir, file)))
        .digest("hex");
      expect(sha, file).toBe(sha256);
      expect(file).toContain(`.${sha256.slice(0, 8)}.`);
      expect(isPublicPath(`${KIOSK_STANDARD_IMAGE_PATH}/${file}`)).toBe(true);
    }
    expect(readdirSync(dir).sort()).toEqual(files.map((f) => f.file).sort());
  });

  it("hittar titeln oavsett versaler; okänd titel och lokal miljö ger ingen bild", () => {
    const production = { APP_ENV: "production" };
    expect(kioskStandardImage(" Mystery pack premium", production)?.url).toMatch(
      /^https:\/\/[^/]+\/automat-bilder\/mystery-pack-premium\.[0-9a-f]{8}\.webp$/,
    );
    expect(kioskStandardImage("Mystery Pack", production)?.url).toContain("/mystery-pack.");
    expect(kioskStandardImage("Något annat", production)).toBeNull();
    expect(kioskStandardImage("constructor", production)).toBeNull();
    expect(kioskStandardImage(null, production)).toBeNull();
    expect(kioskStandardImage("Surging Sparks", { APP_ENV: "development" })).toBeNull();
    expect(kioskStandardImageSrc("surging sparks")).toMatch(/^\/automat-bilder\/surging-sparks\./);
  });
});
