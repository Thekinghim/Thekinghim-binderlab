import { afterEach, beforeEach, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn(async () => ({ checked: 1, polled: 0, failed: 0 })));
vi.mock("@/server/kamera/smart", () => ({ runCameraJobs: run }));
vi.mock("@/db/client", () => ({ freshServiceDb: vi.fn(async () => undefined) }));

import { GET } from "./route";

const SECRET = "hemlig-nyckel-for-test";
const call = (auth?: string) =>
  GET(new Request("http://x/api/cron/kamera", auth ? { headers: { authorization: auth } } : {}));

beforeEach(() => run.mockClear());
afterEach(() => vi.unstubAllEnvs());

it("gör ingenting utan hemlighet eller med fel nyckel", async () => {
  vi.stubEnv("CRON_SECRET", "");
  expect((await call(`Bearer ${SECRET}`)).status).toBe(503);
  vi.stubEnv("CRON_SECRET", SECRET);
  expect((await call()).status).toBe(401);
  expect((await call("Bearer fel")).status).toBe(401);
  expect(run).not.toHaveBeenCalled();
});

it("kör jobbet och svarar bara med antal", async () => {
  vi.stubEnv("CRON_SECRET", SECRET);
  const response = await call(`Bearer ${SECRET}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ checked: 1, polled: 0, failed: 0 });
});
