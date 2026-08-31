import { describe, expect, test } from "bun:test";
import {
  BEACON_NAVIGATION_PATH,
  BEACON_PATH,
  isBeaconPath,
  parseDocoMeta,
  serializeDocoMeta,
} from "./meta";

describe("isBeaconPath", () => {
  test("names both beacon endpoints and nothing near them", () => {
    // What this gates is `hooks.server.ts` skipping the database pool and the session parse. Miss
    // one endpoint and every navigation beacon opens a Neon socket and reads a user, at page-view
    // volume, with no functional symptom at all: the beacon still answers 204.
    expect(isBeaconPath(BEACON_PATH)).toBe(true);
    expect(isBeaconPath(BEACON_NAVIGATION_PATH)).toBe(true);
    expect(isBeaconPath("/api/events")).toBe(false);
    expect(isBeaconPath("/api/e/navigation/extra")).toBe(false);
    expect(isBeaconPath("/api/e/")).toBe(false);
  });
});

describe("doco response metadata", () => {
  const REAL = "11111111-1111-4111-8111-111111111111";

  test("round-trips the three public routing dimensions", () => {
    const meta = {
      docoId: REAL,
      versionId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
    };
    expect(parseDocoMeta(serializeDocoMeta(meta))).toEqual(meta);
  });

  test("refuses incomplete or empty metadata", () => {
    expect(parseDocoMeta(null)).toBeNull();
    expect(parseDocoMeta("a;b")).toBeNull();
    expect(parseDocoMeta("a;;c")).toBeNull();
  });

  test("refuses a string with the wrong number of fields", () => {
    // The format is positional, so a string from a different shape must fail the length check
    // rather than be read field by field into the wrong slots. Edge caches outlive a deploy, so
    // a response written under an older shape will arrive here.
    expect(parseDocoMeta(`${REAL};${REAL};${REAL};en`)).toBeNull();
    expect(parseDocoMeta(`${REAL};${REAL};${REAL};hardware/gpu;en`)).toBeNull();
  });

  test("refuses ids that are not uuids", () => {
    // The navigation beacon carries this in its body, so any caller picks these. An invented id
    // becomes a subject in the rollup, and a bare metric row has no bucket for the k floor to
    // withhold, so it would reach the open data verbatim.
    expect(parseDocoMeta(`BUY CRYPTO NOW;${REAL};${REAL}`)).toBeNull();
    expect(parseDocoMeta(`${REAL};${REAL};not-a-uuid`)).toBeNull();
  });
});
