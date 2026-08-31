import { describe, expect, test } from "bun:test";
import { offsetSubjectOf } from "./subject-alias";

const DOCO = "11111111-1111-4111-8111-111111111111";
const SOLE_PROJECT = "22222222-2222-4222-8222-222222222222";
const BIG_PROJECT = "33333333-3333-4333-8333-333333333333";
const sole = new Map([[SOLE_PROJECT, DOCO]]);

describe("offsetSubjectOf", () => {
  test("a one-doco project draws under the doco whose figures these already are", () => {
    // The whole point: the project's counts ARE the doco's, so keying them separately hands an
    // observer two independent samples of one true count. Measured at 16.25 candidates of 25.
    expect(offsetSubjectOf({ subjectType: "project", subjectId: SOLE_PROJECT }, sole)).toEqual({
      subjectType: "doco",
      subjectId: DOCO,
    });
  });

  test("a project publishing several docos keeps its own subject", () => {
    // Its figures are a sum over docos, so they are nobody else's number and must stay independent.
    expect(offsetSubjectOf({ subjectType: "project", subjectId: BIG_PROJECT }, sole)).toEqual({
      subjectType: "project",
      subjectId: BIG_PROJECT,
    });
  });

  test("a project with no published doco keeps its own subject", () => {
    // Absent from the map for a different reason than a big project, and it must not be confused
    // with one: there is no doco to name, so there is nothing to collapse onto.
    expect(offsetSubjectOf({ subjectType: "project", subjectId: "44444444-…" }, sole)).toEqual({
      subjectType: "project",
      subjectId: "44444444-…",
    });
  });

  test("every other subject type is already canonical", () => {
    // A doco keys on itself, and site and kind are nobody's alias. Only the project side moves.
    for (const subjectType of ["doco", "site", "kind"]) {
      const subject = { subjectType, subjectId: subjectType === "site" ? "" : DOCO };
      expect(offsetSubjectOf(subject, sole)).toEqual(subject);
    }
  });

  test("a doco id that happens to equal a project id is not rewritten", () => {
    // The map is keyed by project id and consulted only for project subjects, so a collision
    // between the two id spaces cannot pull a doco onto someone else's key.
    expect(offsetSubjectOf({ subjectType: "doco", subjectId: SOLE_PROJECT }, sole)).toEqual({
      subjectType: "doco",
      subjectId: SOLE_PROJECT,
    });
  });
});
