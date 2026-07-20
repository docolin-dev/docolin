import { describe, expect, test } from "bun:test";
import { parseDocoMeta, serializeDocoMeta } from "./meta";

describe("doco response metadata", () => {
  test("round-trips the five public routing dimensions", () => {
    const meta = {
      docoId: "11111111-1111-4111-8111-111111111111",
      versionId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
      kindPath: "hardware/gpu/nvidia",
      locale: "en",
    };
    expect(parseDocoMeta(serializeDocoMeta(meta))).toEqual(meta);
  });

  test("refuses incomplete or empty metadata", () => {
    expect(parseDocoMeta(null)).toBeNull();
    expect(parseDocoMeta("a;b;c;d")).toBeNull();
    expect(parseDocoMeta("a;b;c;;en")).toBeNull();
  });

  test("refuses ids that are not uuids", () => {
    // The navigation beacon carries this in its body, so any caller picks these. An invented id
    // becomes a subject in the rollup, and a bare metric row has no bucket for the k floor to
    // withhold, so it would reach the open data verbatim.
    const real = "11111111-1111-4111-8111-111111111111";
    expect(parseDocoMeta(`BUY CRYPTO NOW;${real};${real};k;en`)).toBeNull();
    expect(parseDocoMeta(`${real};${real};not-a-uuid;k;en`)).toBeNull();
  });
});
