import { describe, expect, test } from "bun:test";
import { hasMatchingOrigin } from "./origin";

const URL_UNDER_TEST = "https://docolin.com/api/e";

function request(headers: Record<string, string>): Request {
  return new Request(URL_UNDER_TEST, { method: "POST", headers });
}

describe("hasMatchingOrigin", () => {
  test("accepts docolin's own page", () => {
    expect(
      hasMatchingOrigin(
        request({ "sec-fetch-site": "same-origin", origin: "https://docolin.com" }),
      ),
    ).toBe(true);
  });

  // Each header is checked on its own: sending both a bad origin and a cross-site header would
  // pass whenever either check survived, leaving the other unproven.
  test("refuses a matching origin when the fetch metadata does not say same-origin", () => {
    for (const site of ["cross-site", "same-site", "none", ""]) {
      expect(
        hasMatchingOrigin(request({ "sec-fetch-site": site, origin: "https://docolin.com" })),
      ).toBe(false);
    }
  });

  test("refuses a same-origin claim whose Origin is another host", () => {
    for (const origin of [
      "https://malicious.example",
      "http://docolin.com",
      "https://docolin.com.malicious.example",
      "https://sub.docolin.com",
    ]) {
      expect(hasMatchingOrigin(request({ "sec-fetch-site": "same-origin", origin }))).toBe(false);
    }
  });

  test("refuses a missing or unparseable Origin", () => {
    expect(hasMatchingOrigin(request({ "sec-fetch-site": "same-origin" }))).toBe(false);
    for (const origin of ["null", "docolin.com", "://docolin.com"]) {
      expect(hasMatchingOrigin(request({ "sec-fetch-site": "same-origin", origin }))).toBe(false);
    }
  });

  test("refuses a request carrying neither header", () => {
    expect(hasMatchingOrigin(request({}))).toBe(false);
  });
});
