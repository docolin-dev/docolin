import { describe, expect, test } from "bun:test";
import { KIND_BUCKET_ALL } from "./buckets";
import { ANALYTICS_EVENTS } from "./events";
import { COUNTRY_BREAKDOWN_METRIC } from "./subject-stats";
import {
  buildCounterRollup,
  counterDeltas,
  refusesEmptyReplacement,
  type CounterRollupRow,
  type WaeCounterRow,
} from "./counter-rollup";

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
  const knownProjects = new Set(["project-1"]);

  test("every event writes exactly the breakdowns it is meant to", () => {
    // Asserted as (dimension, bucket, count), never by name alone: `BREAKDOWN_DIMENSIONS` pairs a
    // name with the field that fills it, and an entry pointing at the WRONG field still produces
    // the right name. The `satisfies` clause refuses a field the event does not carry, so what is
    // left to catch here is an event carrying several: `search_click` can take `rank` from
    // `surface` and compile, and only the bucket shows it.
    //
    // Losing a breakdown is silent and expensive: it goes from the rollup, the live page and every
    // CC0 day at once, while the edge keeps writing and being billed for the dimension, and the WAE
    // rows behind it age out after 89 days.
    //
    // One fixture with every dimension populated with a DISTINCT value, so a wrong entry names the
    // field it actually read.
    const populated = row({
      docoId: "doco-1",
      projectId: "project-1",
      surface: "web",
      uaClass: "browser",
      botFamily: "gptbot",
      tool: "search",
      clientFamily: "claude",
      host: "example.com",
      bucket: "0-25",
      country: "CH",
      versionId: "version-1",
      n: 1,
    });
    type Breakdown = [dimension: string, bucket: string, n: number];
    const breakdownsOf = (event: (typeof ANALYTICS_EVENTS)[number]): Breakdown[] =>
      buildCounterRollup([{ ...populated, event }], contexts, knownProjects)
        .filter((item) => item.subjectType === "doco" && item.metric.startsWith(`${event}.`))
        .map((item): Breakdown => [item.metric.slice(event.length + 1), item.bucket, item.n])
        .sort();

    // `page_geo` carries no doco, so its rows land on the project and site subjects and it is
    // asserted on its own below. Every other event is named here.
    const expected: Record<string, Breakdown[]> = {
      page_request: [
        ["bot_family", "gptbot", 1],
        ["ua_class", "browser", 1],
        ["version", "version-1", 1],
      ],
      raw_fetch: [
        ["bot_family", "gptbot", 1],
        ["ua_class", "browser", 1],
      ],
      referrer: [["host", "example.com", 1]],
      mcp_tool_call: [["tool", "search", 1]],
      mcp_connect: [["client", "claude", 1]],
      mcp_fetch: [["version", "version-1", 1]],
      search_impression: [["surface", "web", 1]],
      search_click: [
        ["rank", "0-25", 1],
        ["surface", "web", 1],
      ],
      search_run: [
        ["bucket", "0-25", 1],
        ["surface", "web", 1],
      ],
      search_zero: [
        ["bucket", "0-25", 1],
        ["surface", "web", 1],
      ],
      scroll_depth: [["bucket", "0-25", 1]],
      read_time: [["bucket", "0-25", 1]],
      tab_choice: [["bucket", "0-25", 1]],
      kind_click: [["bucket", "0-25", 1]],
      read: [["version", "version-1", 1]],
      code_copy: [["version", "version-1", 1]],
      markdown_copy: [["version", "version-1", 1]],
      raw_view: [["version", "version-1", 1]],
      page_edit: [["version", "version-1", 1]],
      source_view: [["version", "version-1", 1]],
      discussion_open: [["version", "version-1", 1]],
      chart_copy: [["version", "version-1", 1]],
      page_next: [["version", "version-1", 1]],
      page_prev: [["version", "version-1", 1]],
    };

    // Every event is named, so adding one to the taxonomy without deciding its breakdowns fails
    // here rather than shipping a dimension the rollup writes and nothing reads.
    expect(
      ANALYTICS_EVENTS.filter((event) => !(event in expected) && event !== "page_geo"),
    ).toEqual([]);
    for (const [event, breakdowns] of Object.entries(expected)) {
      expect([event, breakdownsOf(event as (typeof ANALYTICS_EVENTS)[number])]).toEqual([
        event,
        breakdowns,
      ]);
    }
  });

  test("a doco with no kind path writes no kind subject", () => {
    // Reachable on day one: `docoContexts` LEFT-JOINs the published version, so a doco without one
    // legitimately has an empty kind path. Without the length check every such doco mints a `kind`
    // subject whose id is "", pooling every version-less doco's traffic into one anonymous bucket
    // in `analytics_counters`, in `stats_total`, which is never recomputed, and in the CC0 feed.
    const noKind = new Map([
      ["doco-2", { projectId: "project-1", kindPath: "", versionIds: new Set<string>() }],
    ]);
    const result = buildCounterRollup([row({ docoId: "doco-2" })], noKind, knownProjects);

    expect(result.filter((item) => item.subjectType === "kind")).toEqual([]);
    expect(result.map((item) => item.subjectType).sort()).toEqual(["doco", "project", "site"]);
  });

  test("fans a doco event into public site, project, kind, and doco totals", () => {
    const result = buildCounterRollup([row()], contexts, knownProjects);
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
      knownProjects,
    );
    // Filtered by prefix, so `page_geo` cannot quietly acquire a second breakdown: it is the one
    // event the table above skips, because it carries no doco and so has no doco-scope rows. The
    // expected rows still name `COUNTRY_BREAKDOWN_METRIC`, so renaming the event or the dimension
    // fails here rather than leaving the privacy gates matching nothing.
    expect(result.filter((item) => item.metric.startsWith("page_geo."))).toEqual([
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
      knownProjects,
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
      knownProjects,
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

  test("files a doco under its own project, not the one the beacon claimed", () => {
    // The navigation beacon carries both ids in a body any caller controls, and isUuid only
    // checks shape, so an unrelated project's real id would otherwise collect this traffic.
    const result = buildCounterRollup(
      [row({ event: "page_request", projectId: "44444444-4444-4444-4444-444444444444" })],
      contexts,
      knownProjects,
    );

    expect(result.filter((item) => item.subjectType === "project")).toEqual([
      { subjectType: "project", subjectId: "project-1", metric: "page_request", bucket: "", n: 2 },
    ]);
  });

  test("publishes nothing for a doco the database does not have", () => {
    // A beacon supplies its own ids and a uuid check proves shape only, so an unnamed doco would
    // otherwise mint its own subject rows and file them under whatever project it claimed. Both
    // reach the public pages and the CC0 export, where withdrawing them costs a reissue.
    const result = buildCounterRollup(
      [row({ docoId: "99999999-9999-4999-8999-999999999999", projectId: "project-1" })],
      contexts,
      knownProjects,
    );

    expect(result.filter((item) => item.subjectType !== "site")).toEqual([]);
  });

  test("publishes nothing for a project the database does not have", () => {
    // `page_geo` names a project and no doco, so it has no context to be checked against.
    const result = buildCounterRollup(
      [row({ event: "page_geo", docoId: "", projectId: "not-a-real-project", country: "CH" })],
      contexts,
      knownProjects,
    );

    expect(result.filter((item) => item.subjectType === "project")).toEqual([]);
  });

  test("ignores a count that is not a whole positive number", () => {
    // `n` lands in a bigint column, so a fractional value aborts the day's transaction and the
    // cursor never advances past it: the same day then fails on every retry until it ages out.
    expect(buildCounterRollup([row({ n: 1.5 })], contexts, knownProjects)).toEqual([]);
    // Zero and negative are the other half of the same guard. They would reach stats_total through
    // counterDeltas, which nothing ever recomputes from scratch, so a negative total is permanent.
    expect(buildCounterRollup([row({ n: 0 })], contexts, knownProjects)).toEqual([]);
    expect(buildCounterRollup([row({ n: -5 })], contexts, knownProjects)).toEqual([]);
  });

  test("drops a version attribution that does not belong to the doco", () => {
    const result = buildCounterRollup(
      [row({ event: "page_request", versionId: "forged-version" })],
      contexts,
      knownProjects,
    );

    expect(result.some((item) => item.metric === "page_request.version")).toBe(false);
  });

  test("a search run counts site-wide only, since it names no doco", () => {
    const result = buildCounterRollup(
      [row({ event: "search_run", docoId: "", surface: "palette", bucket: KIND_BUCKET_ALL })],
      contexts,
      knownProjects,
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
      const result = buildCounterRollup(
        [row({ event: "search_impression", surface })],
        contexts,
        knownProjects,
      );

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

describe("the all-time delta a re-roll applies", () => {
  function stored(metric: string, n: number): CounterRollupRow {
    return { subjectType: "doco", subjectId: "doco-1", metric, bucket: "", n };
  }

  test("moves a total by the difference, in the right direction", () => {
    // stats_total is never recomputed from scratch; it is only ever moved by these deltas. A
    // reversed subtraction does not look wrong on any single run, it drifts the all-time figure
    // further from the truth on every re-roll of every day.
    expect(counterDeltas([stored("read", 10)], [stored("read", 14)])).toEqual([stored("read", 4)]);
    expect(counterDeltas([stored("read", 14)], [stored("read", 10)])).toEqual([stored("read", -4)]);
  });

  test("adds a metric that is new to the day and subtracts one that has gone", () => {
    expect(counterDeltas([], [stored("read", 7)])).toEqual([stored("read", 7)]);
    expect(counterDeltas([stored("read", 7)], [])).toEqual([stored("read", -7)]);
  });

  test("says nothing about a day that did not change", () => {
    // Re-rolling the same day is the common case, not the exception: every tick re-reads the last
    // two completed days. An unchanged day must apply no delta at all, or the totals double.
    const rows = [stored("read", 10), stored("mcp_fetch", 3)];
    expect(counterDeltas(rows, rows)).toEqual([]);
  });

  test("tells two buckets of one metric apart", () => {
    // The bucket is part of the identity, and it is the part every other field can be equal
    // across. Without it every band of a ladder collapses into one row carrying the last band's
    // name and every band's count, and the same wrong identity drives this diff, so stats_total
    // is corrupted permanently with nothing failing anywhere.
    const band = (bucket: string, n: number): CounterRollupRow => ({
      subjectType: "doco",
      subjectId: "doco-1",
      metric: "scroll_depth.bucket",
      bucket,
      n,
    });

    expect(counterDeltas([band("0-25", 10), band("75-100", 4)], [band("0-25", 10)])).toEqual([
      band("75-100", -4),
    ]);
    expect(counterDeltas([], [band("0-25", 10), band("75-100", 4)])).toEqual([
      band("0-25", 10),
      band("75-100", 4),
    ]);
  });
});

describe("refusing to replace a stored day with an empty read", () => {
  test("refuses only when the day already holds rows", () => {
    // The most destructive thing the rollup can do: an upstream query failure deletes a stored
    // day AND subtracts it from the all-time totals, and the cursor advances past it, so nothing
    // ever revisits it.
    expect(refusesEmptyReplacement(0, true)).toBe(true);
    expect(refusesEmptyReplacement(0, false)).toBe(false);
    expect(refusesEmptyReplacement(12, true)).toBe(false);
  });
});
