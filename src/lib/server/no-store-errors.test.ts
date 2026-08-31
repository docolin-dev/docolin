import { describe, expect, test } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";
import { noStoreErrorsHandle } from "./no-store-errors";

/** The handle passes the event straight through, so only its presence matters. */
const event = { url: new URL("https://docolin.com/anything") } as RequestEvent;

const answer = (response: Response): Promise<Response> =>
  noStoreErrorsHandle({ event, resolve: () => response }) as Promise<Response>;

describe("noStoreErrorsHandle", () => {
  test("stops an error response being cached at the edge", async () => {
    // The edge fetches with cacheEverything and the cache key ignores cookies, so a 404 raised by
    // an auth guard would otherwise be stored and handed to the next reader, whoever they are.
    const answered = await answer(new Response("nope", { status: 404 }));

    expect(answered.headers.get("cache-control")).toBe("private, no-store");
    expect(answered.status).toBe(404);
    expect(await answered.text()).toBe("nope");
  });

  test("leaves a route's own caching decision alone", async () => {
    // Every cacheable route sets this itself, and those responses are what the whole cache-first
    // architecture rests on: overwriting them here would send the site to the origin for good.
    const answered = await answer(
      new Response("gone", { status: 410, headers: { "cache-control": "public, max-age=60" } }),
    );

    expect(answered.headers.get("cache-control")).toBe("public, max-age=60");
  });

  test("passes a successful response through untouched", async () => {
    const ok = new Response("hi", { status: 200 });

    expect(await answer(ok)).toBe(ok);
  });

  test("treats a redirect as cacheable, since it is not an error", async () => {
    // 3xx sits below the threshold on purpose: the OG card redirects to a default image, and that
    // is exactly the kind of response worth keeping at the edge.
    const redirect = new Response(null, { status: 302, headers: { location: "/x" } });

    expect(await answer(redirect)).toBe(redirect);
  });
});
