import { test, expect } from "bun:test";
import { signAnalyticsToken, signSearchToken, verifyToken } from "../analytics-token";
import { browserBatch, mcpBatch } from "./events";
import { category } from "../../client/metrics-client";
import { actions } from "../../stats/dimensions";
const keys = { ANALYTICS_TOKEN_SECRET: "offline-test" };
const docoId = crypto.randomUUID(),
  projectId = crypto.randomUUID(),
  versionId = crypto.randomUUID();
const token = signAnalyticsToken(docoId, versionId, projectId, keys) ?? "";
const search = signSearchToken(docoId, projectId, keys) ?? "";
test("signed claims are domain bound and survive one rotation", () => {
  expect(token).toHaveLength(91);
  expect(search).toHaveLength(68);
  expect(verifyToken("analytics", token, keys)).toEqual({ docoId, projectId, versionId });
  expect(verifyToken("analytics", search, keys)).toBeNull();
  expect(
    verifyToken("search", search, {
      ANALYTICS_TOKEN_SECRET: "next",
      ANALYTICS_TOKEN_SECRET_PREVIOUS: keys.ANALYTICS_TOKEN_SECRET,
    }),
  ).toEqual({ docoId, projectId, versionId: null });
  expect(verifyToken("analytics", token, { ANALYTICS_TOKEN_SECRET: "next" })).toBeNull();
  expect(signSearchToken(docoId.toUpperCase(), projectId, keys)).toBe(search);
  expect(signSearchToken(docoId.replaceAll("-", ""), projectId, keys)).toBeNull();
  // Flip an unused bit in the final character without changing the decoded tag.
  const alias = "BRhx"["AQgw".indexOf(token.slice(-1))];
  expect(verifyToken("analytics", token.slice(0, -1) + alias, keys)).toBeNull();
  expect(signSearchToken("preview", projectId, keys)).toBeNull();
});
test("browser dimensions and UUIDs are closed, events capped and unsigned identifiers refused", () => {
  const view = { type: "view", token, referrer: "direct" };
  const good = browserBatch(
    [view, ...actions.map((action) => ({ type: "action", token, action }))],
    keys,
    null,
  );
  expect(good?.views).toHaveLength(3);
  expect(good?.counters).toHaveLength(40);
  expect(good?.groups?.[0].views.map((v) => v.scope)).toEqual([
    "site_ref",
    "project_ref",
    "doco_ref",
  ]);
  for (const invalid of [
    { ...view, query: "x" },
    { ...view, referrer: "example.com" },
    { ...view, docoId },
    { ...view, token: "x" },
    { type: "search_click", token: search, rank: "999" },
    { type: "search_run", zero: true, kind: "arbitrary", surface: "hero" },
  ])
    expect(browserBatch([view, invalid], keys, null)).toBeNull();
  expect(
    browserBatch(
      Array.from({ length: 26 }, () => view),
      keys,
      null,
    ),
  ).toBeNull();
  expect(
    browserBatch(
      [{ type: "search_click", token: search, rank: "1" }],
      keys,
      null,
    )?.groups?.[0].items.map((x) => x.subjectType),
  ).toEqual(["site", "project", "doco", "site", "project"]);
});
test("MCP binds fetches to all scopes, bounds batches and discards client free text", () => {
  const e = { tool: "fetch", doco: { docoId, projectId, versionId } };
  const batch = mcpBatch(
    [{ client: "unknown-1234" }, ...Array.from({ length: 25 }, () => e)],
    null,
  );
  expect(batch.truncated).toBe(true);
  expect(batch.counters).toHaveLength(96);
  expect(batch.counters.every((c) => c.class === "mcp")).toBe(true);
  expect(JSON.stringify(batch)).not.toContain("unknown-1234");
});
test("referrer classification counts same-origin full loads as direct and only uses exact domain boundaries", () => {
  const origin = "https://docolin.com";
  expect(category(origin + "/search", origin)).toBe("direct");
  expect(category("https://github.com/user/private", origin)).toBe("code_host");
  expect(category("https://notgithub.com", origin)).toBe("other_site");
});
