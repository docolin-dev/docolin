import { describe, expect, it } from "bun:test";
import { parseResourceId } from "./tools";

describe("parseResourceId", () => {
  it("parses standard doco paths and full URLs", () => {
    expect(parseResourceId("/docolin/docolin/authoring/quickstart")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "authoring/quickstart",
      discussionRef: null,
    });
    expect(parseResourceId("https://docolin.com/docolin/docolin/intro@v1.0")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "intro@v1.0",
      discussionRef: null,
    });
  });

  it("maps 2-segment /{org}/{project} paths and URLs to the project-root index", () => {
    expect(parseResourceId("/docolin/docolin")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "index",
      discussionRef: null,
    });
    expect(parseResourceId("https://docolin.com/docolin/docolin")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "index",
      discussionRef: null,
    });
    expect(parseResourceId("docolin/docolin/")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "index",
      discussionRef: null,
    });
  });

  it("parses discussion thread ids including index discussions", () => {
    expect(parseResourceId("/docolin/docolin/index/discussions/7-broken-link")).toEqual({
      org: "docolin",
      project: "docolin",
      path: "index",
      discussionRef: "7-broken-link",
    });
  });

  it("strips non-base locale prefixes on localized doco and discussion URLs", () => {
    expect(parseResourceId("https://docolin.com/de/acme/manual")).toEqual({
      org: "acme",
      project: "manual",
      path: "index",
      discussionRef: null,
    });
    expect(parseResourceId("/fr/acme/manual/intro")).toEqual({
      org: "acme",
      project: "manual",
      path: "intro",
      discussionRef: null,
    });
    expect(parseResourceId("https://docolin.com/de/acme/manual/index/discussions/1-bug")).toEqual({
      org: "acme",
      project: "manual",
      path: "index",
      discussionRef: "1-bug",
    });
    expect(parseResourceId("/de/acme/manual#install")).toEqual({
      org: "acme",
      project: "manual",
      path: "index",
      discussionRef: null,
    });
    expect(parseResourceId("https://docolin.com/fr/acme/manual/intro?tab=1#top")).toEqual({
      org: "acme",
      project: "manual",
      path: "intro",
      discussionRef: null,
    });
    expect(parseResourceId("/DE/acme/manual")).toEqual({
      org: "acme",
      project: "manual",
      path: "index",
      discussionRef: null,
    });
    expect(parseResourceId("https://docolin.com/FR/acme/manual#install")).toEqual({
      org: "acme",
      project: "manual",
      path: "index",
      discussionRef: null,
    });
  });

  it("preserves # and ? inside raw MCP doco and discussion ids", () => {
    expect(parseResourceId("/acme/manual/languages/c#")).toEqual({
      org: "acme",
      project: "manual",
      path: "languages/c#",
      discussionRef: null,
    });
    expect(parseResourceId("/acme/manual/languages/c#/discussions/1-bug")).toEqual({
      org: "acme",
      project: "manual",
      path: "languages/c#",
      discussionRef: "1-bug",
    });
    expect(parseResourceId("/acme/manual/faq?v=1")).toEqual({
      org: "acme",
      project: "manual",
      path: "faq?v=1",
      discussionRef: null,
    });
  });

  it("rejects single-segment or empty ids", () => {
    expect(parseResourceId("")).toBeNull();
    expect(parseResourceId("/")).toBeNull();
    expect(parseResourceId("/docolin")).toBeNull();
    expect(parseResourceId("https://docolin.com/docolin")).toBeNull();
    expect(parseResourceId("/de/docolin")).toBeNull();
  });
});
