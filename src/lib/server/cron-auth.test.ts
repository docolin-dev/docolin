import { describe, expect, test } from "bun:test";
import { isCronRequest } from "./cron-auth";

const withHeader = (authorization?: string): Request =>
  new Request("https://docolin.com/api/cron/rollup-stats", {
    method: "POST",
    headers: authorization === undefined ? {} : { authorization },
  });

describe("isCronRequest", () => {
  test("accepts only the exact bearer secret", () => {
    expect(isCronRequest(withHeader("Bearer s3cret"), "s3cret")).toBe(true);
    // Trailing space included: the Headers API strips surrounding whitespace from a field value,
    // per the HTTP grammar, so this is the same header rather than a near miss.
    expect(isCronRequest(withHeader("Bearer s3cret "), "s3cret")).toBe(true);
    expect(isCronRequest(withHeader("Bearer s3cre"), "s3cret")).toBe(false);
    expect(isCronRequest(withHeader("Bearer s3cretx"), "s3cret")).toBe(false);
    expect(isCronRequest(withHeader("bearer s3cret"), "s3cret")).toBe(false);
    expect(isCronRequest(withHeader("s3cret"), "s3cret")).toBe(false);
    expect(isCronRequest(withHeader(), "s3cret")).toBe(false);
  });

  test("an empty secret refuses everything", () => {
    // The header that would match is `Bearer ` with a trailing space, and no request can carry
    // one: the Headers API strips surrounding whitespace from a field value. The property is
    // therefore the platform's rather than this function's, which is exactly why it is pinned
    // here, on the check standing in front of an endpoint that rewrites stored days.
    expect(isCronRequest(withHeader("Bearer "), "")).toBe(false);
    expect(isCronRequest(withHeader("Bearer"), "")).toBe(false);
    expect(isCronRequest(withHeader(), "")).toBe(false);
  });
});
