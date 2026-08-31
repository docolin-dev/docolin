import { describe, expect, test } from "bun:test";
import { cachePurgeTargets } from "./cache-purge-targets";

describe("cachePurgeTargets", () => {
  test("keeps public URLs and mirrors them to the upstream cache hostname", () => {
    expect(
      cachePurgeTargets(
        ["https://docolin.com/org/project/guide?view=latest"],
        "https://ssr.docolin.com",
      ),
    ).toEqual([
      "https://docolin.com/org/project/guide?view=latest",
      "https://ssr.docolin.com/org/project/guide?view=latest",
    ]);
  });

  test("deduplicates an upstream URL already present", () => {
    expect(
      cachePurgeTargets(
        ["https://docolin.com/guide", "https://ssr.docolin.com/guide"],
        "https://ssr.docolin.com",
      ),
    ).toEqual(["https://docolin.com/guide", "https://ssr.docolin.com/guide"]);
  });

  test("keeps a double-slash path on the configured cache authority", () => {
    expect(
      cachePurgeTargets(
        ["https://docolin.com//malicious.example/guide"],
        "https://ssr.docolin.com",
      ),
    ).toEqual([
      "https://docolin.com//malicious.example/guide",
      "https://ssr.docolin.com//malicious.example/guide",
    ]);
  });

  test("falls back to the original targets when the origin is unavailable", () => {
    expect(cachePurgeTargets(["https://docolin.com/guide"], undefined)).toEqual([
      "https://docolin.com/guide",
    ]);
    expect(cachePurgeTargets(["https://docolin.com/guide"], "not a URL")).toEqual([
      "https://docolin.com/guide",
    ]);
  });
});
