import { describe, expect, test } from "bun:test";
import { publicRequestHref, publicRequestOrigin, SITE_URL } from "./site";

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
