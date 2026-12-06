import { describe, it, expect } from "bun:test";
import { resolvePreviewTargetPath } from "./popovers";

describe("resolvePreviewTargetPath", () => {
  it("normalizes 2-segment /{org}/{project} links to /{org}/{project}/index", () => {
    expect(resolvePreviewTargetPath("/docolin/docolin")).toBe("/docolin/docolin/index");
    expect(resolvePreviewTargetPath("/docolin/docolin#install")).toBe("/docolin/docolin/index");
    expect(resolvePreviewTargetPath("/de/docolin/docolin")).toBe("/docolin/docolin/index");
    expect(resolvePreviewTargetPath("/fr/docolin/docolin/intro?tab=1#top")).toBe(
      "/docolin/docolin/intro",
    );
  });

  it("allows unreserved 1-segment static route slugs like for-projects as org handles at depth 2+", () => {
    expect(resolvePreviewTargetPath("/for-projects/manual")).toBe("/for-projects/manual/index");
    expect(resolvePreviewTargetPath("/for-projects/manual/index")).toBe(
      "/for-projects/manual/index",
    );
    expect(resolvePreviewTargetPath("/for-projects/manual/guides/setup")).toBe(
      "/for-projects/manual/guides/setup",
    );
    // 1-segment /for-projects is a static marketing page, not a doco.
    expect(resolvePreviewTargetPath("/for-projects")).toBeNull();
  });

  it("rejects reserved app subtrees, non-relative hrefs, and 1-segment paths", () => {
    expect(resolvePreviewTargetPath(null)).toBeNull();
    expect(resolvePreviewTargetPath("https://docolin.com/docolin/docolin")).toBeNull();
    expect(resolvePreviewTargetPath("/docolin")).toBeNull();
    expect(resolvePreviewTargetPath("/dashboard/projects")).toBeNull();
    expect(resolvePreviewTargetPath("/preview/local-1")).toBeNull();
    expect(resolvePreviewTargetPath("/og/doco/docolin/docolin")).toBeNull();
    expect(resolvePreviewTargetPath("/search/query")).toBeNull();
  });
});
