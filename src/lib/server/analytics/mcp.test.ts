import { expect, test, spyOn, mock } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";

test("a stalled MCP fold uses one five second deadline for local wait and remote expiry", async () => {
  const origin = "https://app.invalid";
  void mock.module("$env/dynamic/private", () => ({
    env: {
      CANONICAL_ANALYTICS_ORIGIN: origin,
      ANALYTICS_DO_INSTANCE: "test",
      ANALYTICS_INGEST_ENABLED: "true",
    },
  }));
  const { collectMcp } = await import("./ingest");
  const now = 20000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const timer = spyOn(globalThis, "setTimeout");
  const fold = mock((_input: { rpcExpiresAtMs: number }) => new Promise(() => undefined));
  const waitUntil = mock((_p: Promise<unknown>) => undefined);
  const warning = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const event = {
      request: new Request(origin),
      platform: {
        env: { ANALYTICS_ACCUMULATOR: { idFromName: () => "id", get: () => ({ fold }) } },
        context: { waitUntil },
      },
    } as unknown as RequestEvent;
    for (const duration of [0, 18000]) {
      collectMcp(event, now - duration, [{ tool: "fetch" }]);
      const timerCall = timer.mock.calls.at(-1);
      const pending = waitUntil.mock.calls.at(-1);
      if (!timerCall || !pending) throw Error("MCP did not schedule a bounded wait");
      const [timeout, delay] = timerCall;
      const expected = Math.min(5000, 20000 - duration);
      const [promise] = pending;
      if (typeof timeout === "function") timeout();
      await promise;
      expect(fold.mock.calls.at(-1)?.[0].rpcExpiresAtMs).toBe(now + expected);
      expect(delay).toBe(expected);
    }
    expect(warning).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
    timer.mockRestore();
    warning.mockRestore();
  }
});

test("explicitly refused calls do not crowd a valid fetch out of the analytics batch", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const tools = await import("../mcp/tools");
  const { handleMcp } = await import("../mcp/server");
  const doco = { docoId: "d", versionId: "v", projectId: "p" };
  const execute = spyOn(tools, "executeTool").mockImplementation((name, args, ctx) => {
    if (name === "fetch") ctx.fetched?.(doco);
    return Promise.resolve({ ok: args.accepted === true });
  });
  const events: unknown[] = [];
  const call = (name: string, accepted: boolean): ReturnType<typeof handleMcp> =>
    handleMcp(
      { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: { accepted } } },
      { origin: "https://app.invalid", fetch, userId: null, report: (event) => events.push(event) },
    );
  try {
    for (let i = 0; i < 25; i++) await call("verify", false);
    await call("verify", true);
    await call("fetch", true);
    expect(events).toEqual([
      { tool: "verify", doco: undefined },
      { tool: "fetch", doco },
    ]);
  } finally {
    execute.mockRestore();
  }
});
