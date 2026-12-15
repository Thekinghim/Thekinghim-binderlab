import { describe, expect, it, vi } from "vitest";
import webpush from "web-push";

vi.mock("server-only", () => ({}));

import { pushTopic } from "./push";

const TAGS = [
  "fyll-flera",
  "larm-2026-12-15T10:00:00.000Z",
  "fel-0b6c1f8e-5d0a-4c4e-9d61-0f3b0a6d2c11",
  "a",
  "åäö!?",
  "x".repeat(200),
];

describe("pushTopic", () => {
  it("exakt 32 tecken ur URL-säkra base64-alfabetet, giltig base64 utan utfyllnad", () => {
    for (const tag of TAGS) {
      const topic = pushTopic(tag)!;
      expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(Buffer.from(topic, "base64url")).toHaveLength(24);
    }
  });

  it("samma tagg ger samma topic, olika taggar olika", () => {
    expect(pushTopic("fyll-flera")).toBe(pushTopic("fyll-flera"));
    expect(new Set(TAGS.map(pushTopic)).size).toBe(TAGS.length);
  });

  it("tom tagg: inget Topic-huvud", () => {
    expect(pushTopic("")).toBeUndefined();
  });

  it("web-push godtar den som Topic-huvud", () => {
    const keys = webpush.generateVAPIDKeys();
    const subscriber = webpush.generateVAPIDKeys();
    for (const tag of TAGS) {
      const details = webpush.generateRequestDetails(
        {
          endpoint: "https://web.push.apple.com/exempel",
          keys: {
            p256dh: subscriber.publicKey,
            auth: Buffer.alloc(16, 1).toString("base64url"),
          },
        },
        "{}",
        {
          vapidDetails: {
            subject: "mailto:drift@example.se",
            publicKey: keys.publicKey,
            privateKey: keys.privateKey,
          },
          topic: pushTopic(tag),
        },
      );
      expect(details.headers.Topic).toBe(pushTopic(tag));
    }
  });
});
