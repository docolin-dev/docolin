import { describe, expect, it } from "bun:test";
import { countryScopeOf, withoutSingleDocoCountryRows } from "./country-scope";
import { COUNTRY_BREAKDOWN_METRIC } from "./subject-stats";

interface Row {
  subjectType: string;
  subjectId: string;
  metric: string;
}

const subjectOf = (row: Row): Row => row;
const row = (over: Partial<Row> = {}): Row => ({
  subjectType: "project",
  subjectId: "p1",
  metric: COUNTRY_BREAKDOWN_METRIC,
  ...over,
});

describe("countryScopeOf", () => {
  it("claims only the country metric on the two subject types that can cover one doco", () => {
    expect(countryScopeOf(row())).toBe("project");
    expect(countryScopeOf(row({ subjectType: "site", subjectId: "" }))).toBe("site");
    // A doco's country rows are already that doco's, so there is nothing to withhold them from.
    expect(countryScopeOf(row({ subjectType: "doco", subjectId: "d1" }))).toBeNull();
    expect(countryScopeOf(row({ subjectType: "kind" }))).toBeNull();
    expect(countryScopeOf(row({ metric: "page_request.ua_class" }))).toBeNull();
  });
});

describe("withoutSingleDocoCountryRows", () => {
  it("drops a one-doco project's country rows and keeps a larger project's", () => {
    const rows = [row({ subjectId: "small" }), row({ subjectId: "large" })];
    // The lookup reports only the projects publishing MORE than one doco, so absence is the
    // withholding case: a project the query never saw must not be published by default.
    const kept = withoutSingleDocoCountryRows(rows, subjectOf, new Set(["large"]), false);
    expect(kept.map((r) => r.subjectId)).toEqual(["large"]);
  });

  it("drops the site's country rows while the whole corpus is one doco", () => {
    const rows = [row({ subjectType: "site", subjectId: "" })];
    expect(withoutSingleDocoCountryRows(rows, subjectOf, new Set(), true)).toEqual([]);
    expect(withoutSingleDocoCountryRows(rows, subjectOf, new Set(), false)).toEqual(rows);
  });

  it("passes through every row it has no opinion about, including a one-doco project's", () => {
    // Same subject as the dropped row above, so this pins that the METRIC is what is withheld and
    // not the subject: withholding a quiet project's read totals would be a different rule.
    const rows = [
      row({ subjectId: "small", metric: "page_request.ua_class" }),
      row({ subjectType: "doco", subjectId: "d1" }),
      row({ subjectType: "site", subjectId: "", metric: "read" }),
    ];
    expect(withoutSingleDocoCountryRows(rows, subjectOf, new Set(), true)).toEqual(rows);
  });
});
