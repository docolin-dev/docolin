/** A subject an offset is drawn for. Shaped by the caller, since the rollup, the page and the
 *  export each carry subjects differently. */
export interface OffsetSubject {
  subjectType: string;
  subjectId: string;
}

/**
 * The subject a published figure draws its offset under.
 *
 * Every observation is counted against the site, the doco, its project and its kind, with the same
 * number each time. So a project publishing one doco publishes that doco's figures again under
 * another name, and because the offset is keyed on the subject the two draw DIFFERENT offsets for
 * one true count. Both land in a single export object and on two pages, and intersecting the two
 * candidate sets leaves an observer far fewer than the floor's worth: measured at 16.25 of 25.
 *
 * Naming the doco for both collapses them back to one sample. Nothing is withheld, and the figures
 * do not change; the project's numbers were the doco's already, which is the same reasoning
 * `country-scope` uses to drop a one-doco project's country rows outright.
 *
 * The doco subject itself is already canonical, so only the project side moves.
 */
export function offsetSubjectOf(
  subject: OffsetSubject,
  soleDocoByProject: ReadonlyMap<string, string>,
): OffsetSubject {
  if (subject.subjectType !== "project") return subject;
  const soleDoco = soleDocoByProject.get(subject.subjectId);
  return soleDoco === undefined ? subject : { subjectType: "doco", subjectId: soleDoco };
}
