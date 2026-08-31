import { COUNTRY_BREAKDOWN_METRIC } from "./subject-stats";

/** Where a row's subject and metric live, since the rollup and the export shape them differently. */
export interface CountrySubject {
  subjectType: string;
  subjectId: string;
  metric: string;
}

/**
 * Which rule a row is judged by, or null for the rows this has no opinion about.
 *
 * Only a country breakdown is ever withheld here, and only for the two subject types that can
 * cover a single doco. A doco's own country rows are already that doco's, and a `kind` never
 * carries them.
 */
export function countryScopeOf(subject: CountrySubject): "project" | "site" | null {
  if (subject.metric !== COUNTRY_BREAKDOWN_METRIC) return null;
  if (subject.subjectType === "project") return "project";
  return subject.subjectType === "site" ? "site" : null;
}

/**
 * Drops the country breakdown of any subject here that covers at most one doco.
 *
 * A country is never broken out for a single doco at any audience size, so a one-doco project's
 * country totals, or a one-doco site's, would be that doco's under another name.
 *
 * All three publishers decide it here: the rollup on the way in, the stats page on the way out,
 * and the open-data export, where withdrawing one costs a reissue. Both scopes are handled for the
 * same reason. The two facts it needs are looked up by the caller, which is what keeps the
 * decision itself free of the database and so reachable by a test.
 */
export function withoutSingleDocoCountryRows<T>(
  rows: T[],
  subjectOf: (row: T) => CountrySubject,
  projectsPublishingSeveral: ReadonlySet<string>,
  hidesSite: boolean,
): T[] {
  return rows.filter((row) => {
    const scope = countryScopeOf(subjectOf(row));
    if (scope === null) return true;
    return scope === "site" ? !hidesSite : projectsPublishingSeveral.has(subjectOf(row).subjectId);
  });
}
