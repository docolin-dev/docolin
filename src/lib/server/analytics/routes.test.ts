import { test, expect, mock, spyOn } from "bun:test";
import type { RequestEvent, ServerLoadEvent } from "@sveltejs/kit";
import type { PublicSubjectStats } from "../../stats/types";

test("only canonical localized stats URLs receive shared cache headers", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { statsPage, statsApi } = await import("./routes");
  const reader = await import("./public");
  const read = spyOn(reader, "readSubjectStats").mockResolvedValue({
    scope: "site",
  } as PublicSubjectStats);
  const base = "https://example.invalid";
  try {
    for (const prefix of ["", "/fr", "/de", "/en"]) {
      for (const suffix of ["", "?", "?alias"]) {
        const valid = prefix !== "/en" && suffix === "";
        const cache = valid ? "public, max-age=0, s-maxage=900" : "private, no-store";
        const api = await statsApi("site")({
          request: new Request(base + "/api/stats/site" + suffix),
          url: new URL(base + prefix + "/api/stats/site" + suffix),
          params: {},
        } as RequestEvent);
        expect(api.headers.get("cache-control")).toBe(cache);
        for (const isDataRequest of [true, false]) {
          let headers: Record<string, string> = {};
          const raw = isDataRequest ? "/__data.json?x-sveltekit-invalidated=01" + suffix : suffix;
          const event = {
            url: new URL(base + prefix + "/stats" + suffix),
            request: new Request(base + "/stats" + raw),
            params: {},
            isDataRequest,
            setHeaders: (values: Record<string, string>) => {
              headers = values;
            },
          } as ServerLoadEvent;
          const code = await statsPage(event).then(
            () => 200,
            (err: unknown) => (err as { status: number }).status,
          );
          expect(code).toBe(valid ? 200 : suffix ? 400 : 404);
          expect(headers["cache-control"]).toBe(cache);
        }
      }
    }
    expect(read).toHaveBeenCalledTimes(9);
  } finally {
    read.mockRestore();
  }
});

test("stats navigation accepts Kit's .html suffix and rejects the extra slash", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { statsPage } = await import("./routes");
  const resolver = await import("../doco-resolve");
  const reader = await import("./public");
  const owner = spyOn(resolver, "resolveProjectDoco").mockResolvedValue({
    doco: { docoId: "b", pathInSource: "guide.html.md", latestPublishedVersionId: "v" },
    proj: { subpath: null },
  } as Awaited<ReturnType<typeof resolver.resolveProjectDoco>>);
  const read = spyOn(reader, "readSubjectStats").mockResolvedValue({
    scope: "doco",
  } as PublicSubjectStats);
  const base = "https://example.invalid";
  const path = "/stats/o/p/guide.html";
  try {
    for (const prefix of ["", "/de", "/fr", "/en"])
      for (const suffix of ["", "__data.json", "/__data.json"]) {
        let cache = "";
        const event = {
          url: new URL(base + prefix + path),
          request: new Request(
            base + path + suffix + (suffix ? "?x-sveltekit-invalidated=01" : ""),
          ),
          params: { org: "o", project: "p", path: "guide.html" },
          isDataRequest: !!suffix,
          setHeaders: (h: Record<string, string>) => {
            cache = h["cache-control"];
          },
        } as ServerLoadEvent;
        const valid = prefix !== "/en" && !suffix.startsWith("/");
        const loaded = await statsPage(event).catch(
          (err: unknown) => (err as { status: number }).status,
        );
        if (valid) expect(loaded).toMatchObject({ api: "/api/stats/doco/b" });
        else expect(loaded).toBe(404);
        expect(cache).toBe(valid ? "public, max-age=0, s-maxage=900" : "private, no-store");
      }
  } finally {
    read.mockRestore();
    owner.mockRestore();
  }
});
