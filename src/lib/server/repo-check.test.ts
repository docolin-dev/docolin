import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const { verifyForgeRepo } = await import("./repo-check");

describe("verifyForgeRepo", () => {
  afterEach(() => {
    mock.restore();
  });

  it("reads a 403 as a block on Codeberg and as a rate limit on GitHub", async () => {
    spyOn(globalThis, "fetch").mockImplementation((() =>
      Promise.resolve(new Response(null, { status: 403 }))) as unknown as typeof fetch);
    expect(await verifyForgeRepo("https://codeberg.org/acme/docs")).toEqual({
      ok: false,
      reason: "blocked",
    });
    expect(await verifyForgeRepo("https://github.com/acme/docs")).toEqual({
      ok: false,
      reason: "rate_limited",
    });
  });
});
