import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { verifyForgeRepo } from "./repo-check";

describe("verifyForgeRepo", () => {
  const fetchSpy = spyOn(globalThis, "fetch");
  afterEach(() => fetchSpy.mockReset());

  it("reads a 403 as a block on Codeberg and as a rate limit on GitHub", async () => {
    fetchSpy.mockImplementation((() =>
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
