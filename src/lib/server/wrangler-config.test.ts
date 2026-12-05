import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface WranglerConfig {
  name?: string;
  routes?: { pattern?: string; custom_domain?: boolean }[];
  placement?: { mode?: string; routes?: unknown };
}

describe("wrangler.toml", () => {
  it("declares production custom domain routes at the top level alongside smart placement", () => {
    const raw = readFileSync(resolve(import.meta.dir, "../../../wrangler.toml"), "utf8");
    const parsed = Bun.TOML.parse(raw) as WranglerConfig;

    expect(parsed.name).toBe("docolin");
    expect(parsed.placement?.mode).toBe("smart");
    expect(parsed.placement?.routes).toBeUndefined();
    expect(parsed.routes).toEqual([{ pattern: "docolin.com", custom_domain: true }]);
  });
});
