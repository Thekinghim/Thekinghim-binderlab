import { Duplex } from "node:stream";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ReceiverRejected } from "./eufy";
import { asReceiver, readInbox, type Receiver } from "./inbox";

const RECEIVER: Receiver = {
  creds: { androidId: "4611686018427387905", securityToken: "987" },
  persistentIds: ["gammal"],
};
const SENT = 1_800_000_000_000;

const varint = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))];
const text = (field: number, v: string | Buffer) => {
  const b = Buffer.from(v as string);
  return Buffer.from([...varint(field * 8 + 2), ...varint(b.length), ...b]);
};
const num = (field: number, v: number) => Buffer.from([...varint(field * 8), ...varint(v)]);
const frame = (tag: number, ...fields: Buffer[]) => {
  const b = Buffer.concat(fields);
  return Buffer.from([tag, ...varint(b.length), ...b]);
};
const pair = (key: string, value: string) => text(7, Buffer.concat([text(1, key), text(2, value)]));
const base64 = (v: unknown) => Buffer.from(`${JSON.stringify(v)}\0skräp`).toString("base64");
const message = (id: string, ...data: Buffer[]) =>
  frame(8, text(3, "348804314802"), text(5, "app"), ...data, text(9, id), num(18, SENT));
const LOGIN_OK = frame(3, text(1, "x"), num(8, SENT));

/** En låtsastjänst: svarar på inloggningen med `parts`, en bit i taget. */
function service(parts: Buffer[], options: { end?: boolean } = {}) {
  const written: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _e, done) {
      written.push(chunk);
      done();
      parts.forEach((p) => socket.push(p));
      if (options.end) socket.destroy();
    },
  });
  return { written, socket, deps: { connect: () => socket, quietMs: 20, maxMs: 200 } };
}
const V = Buffer.from([41]);

describe("händelserna", () => {
  it("läser sort, kamera och tid i alla lager, och kvitterar nästa gång", async () => {
    const at = 1_799_999_000;
    const s = service([
      Buffer.concat([
        V,
        LOGIN_OK,
        message(
          "a",
          pair("device_sn", "T8W11A"),
          pair("payload", base64({ event_type: 3102, trigger_time: at })),
        ),
        // Ett lager till, som text, och kameran under `s`. Tiden är när det skickades.
        message(
          "b",
          pair("payload", base64({ payload: JSON.stringify({ a: 3101, s: "T8W11B" }) })),
        ),
        // Ett husdjur, en trasig text och ett meddelande utan uppgifter: bara kvitteras.
        message("c", pair("device_sn", "T8W11A"), pair("payload", base64({ a: 3106 }))),
        message("d", pair("payload", Buffer.from("{trasig").toString("base64"))),
        message("e"),
      ]),
    ]);
    const got = await readInbox(RECEIVER, s.deps);
    expect(got.events).toEqual([
      { serial: "T8W11A", kind: "person", at: new Date(at * 1000) },
      { serial: "T8W11B", kind: "motion", at: new Date(SENT) },
    ]);
    expect(got.receiver).toEqual({ ...RECEIVER, persistentIds: ["a", "b", "c", "d", "e"] });
    expect(s.socket.destroyed).toBe(true);
    const sent = s.written[0]!.toString("latin1");
    expect(s.written[0]!.subarray(0, 2)).toEqual(Buffer.from([41, 2]));
    for (const part of ["mcs.android.com", "android-4000000000000001", "987", "gammal"]) {
      expect(sent).toContain(part);
    }
  });

  it("klarar att nätet klipper svaret byte för byte", async () => {
    const all = Buffer.concat([
      V,
      LOGIN_OK,
      message("a", pair("payload", base64({ a: 3111, s: "K", text: "å".repeat(300) }))),
    ]);
    const s = service([...all].map((b) => Buffer.from([b])));
    expect((await readInbox(RECEIVER, s.deps)).events).toMatchObject([{ kind: "person" }]);
  });

  it("en tom kö kvitterar de gamla, och en stängd förbindelse behåller det som kom", async () => {
    const empty = await readInbox(RECEIVER, service([V, LOGIN_OK]).deps);
    expect(empty).toEqual({ events: [], receiver: { ...RECEIVER, persistentIds: [] } });
    const cut = service([V, LOGIN_OK, message("a"), frame(4)]);
    expect((await readInbox(RECEIVER, cut.deps)).receiver.persistentIds).toEqual(["a"]);
  });

  it("ett nej från tjänsten, tystnad, skräp och en stängd dörr är fel", async () => {
    const rejected = service([V, frame(3, text(1, "x"), text(3, num(1, 401)))]);
    await expect(readInbox(RECEIVER, rejected.deps)).rejects.toBeInstanceOf(ReceiverRejected);
    await expect(readInbox(RECEIVER, service([]).deps)).rejects.toThrow("svarade inte");
    await expect(readInbox(RECEIVER, service([Buffer.from([7])]).deps)).rejects.toThrow("version");
    await expect(
      readInbox(RECEIVER, service([V, Buffer.from([8, 3, 10, 50, 1])]).deps),
    ).rejects.toThrow("Trasigt");
    await expect(readInbox(RECEIVER, service([], { end: true }).deps)).rejects.toThrow("stängde");
  });
});

it("en halv eller gammal mottagare används inte", () => {
  expect(asReceiver(RECEIVER)).toEqual(RECEIVER);
  for (const bad of [
    {},
    { creds: "x", persistentIds: [] },
    { creds: { androidId: "12", securityToken: "" }, persistentIds: [] },
    { creds: { androidId: "0x1", securityToken: "1" }, persistentIds: [] },
    { creds: RECEIVER.creds },
  ]) {
    expect(asReceiver(bad)).toBeNull();
  }
});
