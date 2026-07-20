import { describe, expect, test } from "bun:test";
import { KIND_BUCKET_ALL } from "./buckets";
import { COUNTRY_BREAKDOWN_METRIC } from "./subject-stats";
import { buildCounterRollup, type WaeCounterRow } from "./counter-rollup";

function row(overrides: Partial<WaeCounterRow> = {}): WaeCounterRow {
  return {
    event: "read",
    docoId: "doco-1",
    projectId: "",
    surface: "",
    uaClass: "",
    botFamily: "",
    tool: "",
    clientFamily: "",
    host: "",
    bucket: "",
    country: "",
    locale: "",
    versionId: "",
    n: 2,
    ...overrides,
  };
}

describe("buildCounterRollup", () => {
  const contexts = new Map([
    [
      "doco-1",
      {
        projectId: "project-1",
        kindPath: "os/linux",
        versionIds: new Set(["version-1", "version-2"]),
      },
    ],
  ]);

  test("fans a doco event into public site, project, kind, and doco totals", () => {
    const result = buildCounterRollup([row()], contexts);
    expect(result.filter((item) => item.metric === "read")).toEqual([
      { subjectType: "site", subjectId: "", metric: "read", bucket: "", n: 2 },
      { subjectType: "doco", subjectId: "doco-1", metric: "read", bucket: "", n: 2 },
      { subjectType: "project", subjectId: "project-1", metric: "read", bucket: "", n: 2 },
      { subjectType: "kind", subjectId: "os/linux", metric: "read", bucket: "", n: 2 },
    ]);
  });

  test("country is only stored at site and project scope", () => {
    const result = buildCounterRollup(
      [row({ event: "page_geo", docoId: "", projectId: "project-1", country: "CH" })],
      contexts,
    );
    // Asserted through the constant the privacy gates match on, not a literal. Renaming the event
    // or the dimension has to fail here rather than leave the gates silently matching nothing.
    expect(result.filter((item) => item.metric === COUNTRY_BREAKDOWN_METRIC)).toEqual([
      { subjectType: "site", subjectId: "", metric: COUNTRY_BREAKDOWN_METRIC, bucket: "CH", n: 2 },
      {
        subjectType: "project",
        subjectId: "project-1",
        metric: COUNTRY_BREAKDOWN_METRIC,
        bucket: "CH",
        n: 2,
      },
    ]);
  });

  test("collapses WAE groups that differ only in an irrelevant dimension", () => {
    const result = buildCounterRollup(
      [row({ n: 2, uaClass: "browser" }), row({ n: 3, uaClass: "crawler" })],
      contexts,
    );
    expect(result.find((item) => item.subjectType === "doco" && item.metric === "read")?.n).toBe(5);
  });

  test("attributes supported metrics to a known version only at doco scope", () => {
    const result = buildCounterRollup(
      [
        row({
          event: "page_request",
          projectId: "project-1",
          uaClass: "browser",
          versionId: "version-1",
        }),
      ],
      contexts,
    );

    expect(result.filter((item) => item.metric === "page_request.version")).toEqual([
      {
        subjectType: "doco",
        subjectId: "doco-1",
        metric: "page_request.version",
        bucket: "version-1",
        n: 2,
      },
    ]);
  });

  test("creates version rows for reads, AI fetches, and each reader action", () => {
    const events = [
      "read",
      "mcp_fetch",
      "code_copy",
      "markdown_copy",
      "raw_view",
      "page_edit",
      "source_view",
      "discussion_open",
      "chart_copy",
    ] as const;
    const result = buildCounterRollup(
      events.map((event) => row({ event, versionId: "version-2" })),
      contexts,
    );

    for (const event of events) {
      expect(result.filter((item) => item.metric === `${event}.version`)).toEqual([
        {
          subjectType: "doco",
          subjectId: "doco-1",
          metric: `${event}.version`,
          bucket: "version-2",
          n: 2,
        },
      ]);
    }
  });

  test("drops a version attribution that does not belong to the doco", () => {
    const result = buildCounterRollup(
      [row({ event: "page_request", versionId: "forged-version" })],
      contexts,
    );

    expect(result.some((item) => item.metric === "page_request.version")).toBe(false);
  });

  test("a search run counts site-wide only, since it names no doco", () => {
    const result = buildCounterRollup(
      [row({ event: "search_run", docoId: "", surface: "palette", bucket: KIND_BUCKET_ALL })],
      contexts,
    );

    expect(result.filter((item) => item.metric === "search_run")).toEqual([
      { subjectType: "site", subjectId: "", metric: "search_run", bucket: "", n: 2 },
    ]);
    expect(result).toContainEqual({
      subjectType: "site",
      subjectId: "",
      metric: "search_run.surface",
      bucket: "palette",
      n: 2,
    });
  });

  test("a search impression reaches the doco it showed, for either surface", () => {
    for (const surface of ["search", "mcp"]) {
      const result = buildCounterRollup([row({ event: "search_impression", surface })], contexts);

      expect(result).toContainEqual({
        subjectType: "doco",
        subjectId: "doco-1",
        metric: "search_impression",
        bucket: "",
        n: 2,
      });
      expect(result).toContainEqual({
        subjectType: "doco",
        subjectId: "doco-1",
        metric: "search_impression.surface",
        bucket: surface,
        n: 2,
      });
    }
  });
});
