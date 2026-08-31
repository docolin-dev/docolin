import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { publicRequestHref, publicRequestOrigin, SITE_URL, SSR_HOSTNAME } from "./site";

describe("publicRequestOrigin", () => {
  test("maps the SSR custom domain back to the public site", () => {
    expect(publicRequestOrigin(new URL("https://ssr.docolin.com/api/mcp"))).toBe(SITE_URL);
    expect(publicRequestHref(new URL("https://ssr.docolin.com/de/browse?kind=os#results"))).toBe(
      "https://docolin.com/de/browse?kind=os#results",
    );
    expect(publicRequestHref(new URL("https://ssr.docolin.com//malicious.example/path"))).toBe(
      "https://docolin.com//malicious.example/path",
    );
  });

  test("preserves local and preview origins", () => {
    expect(publicRequestOrigin(new URL("http://localhost:5173/de/mcp"))).toBe(
      "http://localhost:5173",
    );
    expect(publicRequestOrigin(new URL("https://preview.example.workers.dev/mcp"))).toBe(
      "https://preview.example.workers.dev",
    );
  });
});

describe("the upstream hostname", () => {
  test("matches what both wrangler configs point at", () => {
    // site.ts cannot read either config: it reaches the client through the URL helpers, so it
    // holds the hostname as a literal. Changed in a config alone, the rewrite stops matching and
    // the upstream host leaks into canonical URLs, JSON-LD, webhook URLs and MCP results with
    // nothing failing, which is a sitewide SEO defect that no other test would notice.
    const app = readFileSync("wrangler.toml", "utf8");
    const edge = readFileSync("workers/edge/wrangler.toml", "utf8");

    expect(app).toContain(`CLOUDFLARE_CACHE_ORIGIN = "https://${SSR_HOSTNAME}"`);
    expect(app).toContain(`{ pattern = "${SSR_HOSTNAME}", custom_domain = true }`);
    expect(edge).toContain(`SSR_ORIGIN = "https://${SSR_HOSTNAME}"`);
  });
});
