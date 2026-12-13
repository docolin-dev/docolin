import { describe, expect, it } from "bun:test";
import { prunedVersionIds } from "./version-selection.ts";

const versions = [{ versionId: "a" }, { versionId: "b" }, { versionId: "c" }];

describe("prunedVersionIds", () => {
  it("returns null when every selected id still exists, so callers skip a reassign", () => {
    expect(prunedVersionIds(["a", "c"], versions)).toBeNull();
    expect(prunedVersionIds([], versions)).toBeNull();
  });

  it("drops ids whose version no longer exists", () => {
    expect(prunedVersionIds(["a", "gone", "c"], versions)).toEqual(["a", "c"]);
  });

  it("allows pruning down to an empty selection", () => {
    expect(prunedVersionIds(["x", "y"], versions)).toEqual([]);
  });

  it("preserves the caller's order of the surviving ids", () => {
    expect(prunedVersionIds(["c", "a"], versions)).toBeNull();
    expect(prunedVersionIds(["c", "gone", "a"], versions)).toEqual(["c", "a"]);
  });
});
