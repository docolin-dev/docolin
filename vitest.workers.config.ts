import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// Runs these tests inside workerd, the runtime that actually ships them.
//
// `bun test` runs on JSC and the app's dev server on Node, so neither exercises the engine the
// Workers use. That gap is not theoretical: a locale check built on `Intl.DisplayNames` passed
// every Bun test while refusing Tibetan, Swiss German and Northern Sami on workerd, whose ICU
// build carries roughly a third of the language names. Anything whose behaviour comes from the
// runtime rather than from our own code belongs here.
//
// They live outside `workers/` so `bun test --cwd workers` cannot pick them up and run them on
// the wrong engine, which would make them pass for the wrong reason.
//
// The wrangler config is reused rather than restated, so these run with the same compatibility
// date and bindings as production.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./workers/edge/wrangler.toml" } })],
  test: {
    include: ["test/workerd/**/*.test.ts"],
  },
});
