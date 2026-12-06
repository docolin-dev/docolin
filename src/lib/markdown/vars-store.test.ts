import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, compileModule } from "svelte/compiler";
import { validateInputValue, type InputDeclaration } from "./inputs.ts";

// Mirrors the compiled Svelte 5 wiring between InputsCard (`value={store.displayValue(decl)}`)
// and shadcn's Input (`let { value = $bindable() } = $props()` + `<input bind:value>`):
// a writable `$derived(parentProp)` accepts local writes and only resets when
// `parentProp` itself changes. Compiled via svelte/compiler so tests use only
// public Svelte 5 runes (never importing svelte/internal directly).
interface BindableChildHarness {
  observed: unknown[];
  localWrite(value: unknown): void;
  current(): unknown;
  destroy(): void;
}

interface DerivedWatcher<T> {
  observed: T[];
  destroy(): void;
}

interface HarnessModule {
  watchBindableChild: (getter: () => string) => BindableChildHarness;
  watchDerived: <T>(getter: () => T) => DerivedWatcher<T>;
}

const STORE_PATH = join(import.meta.dir, "vars-store.svelte.ts");
const HARNESS_PATH = join(import.meta.dir, "__vars-store-harness.svelte.ts");
const INPUTS_CARD_PATH = join(import.meta.dir, "../components/markdown/InputsCard.svelte");
const SVELTE_DIR = dirname(fileURLToPath(import.meta.resolve("svelte/package.json")));
const SVELTE_REACTIVITY_CLIENT = join(SVELTE_DIR, "src/reactivity/index-client.js");

const HARNESS_SOURCE = `
export function watchBindableChild(getter) {
  let parentProp = $derived.by(getter);
  let childValue = $derived(parentProp);
  const observed = [];
  const destroy = $effect.root(() => {
    $effect.pre(() => {
      observed.push(childValue);
    });
  });
  return {
    observed,
    localWrite(value) {
      childValue = value;
    },
    current() {
      return childValue;
    },
    destroy,
  };
}

export function watchDerived(getter) {
  let value = $derived.by(getter);
  const observed = [];
  const destroy = $effect.root(() => {
    $effect.pre(() => {
      observed.push(value);
    });
  });
  return { observed, destroy };
}
`;

// Bun's test runner does not invoke Vite's Svelte plugin and resolves package
// exports without the "browser" condition. Scope the plugin strictly to this
// test's two files (vars-store.svelte.ts and the virtual harness) so it cannot
// alter any other test in the process, and redirect svelte/reactivity to its
// client entry so store.touched runs against the real reactive SvelteSet.
// Bun's plugin API requires RegExp filters for onResolve/onLoad.
plugin({
  name: "svelte-ts-vars-store-test",
  setup(build) {
    build.onResolve({ filter: /__vars-store-harness\.svelte\.ts$/ }, () => ({
      path: HARNESS_PATH,
    }));
    build.onLoad({ filter: /(?:vars-store|__vars-store-harness)\.svelte\.ts$/ }, ({ path }) => {
      if (path !== STORE_PATH && path !== HARNESS_PATH) return undefined;
      const source = path === HARNESS_PATH ? HARNESS_SOURCE : readFileSync(path, "utf8");
      const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
      const compiled = compileModule(js, { filename: path, generate: "client" });
      const clientReactivity = JSON.stringify(SVELTE_REACTIVITY_CLIENT);
      const contents = compiled.js.code
        .replaceAll('"svelte/reactivity"', clientReactivity)
        .replaceAll("'svelte/reactivity'", clientReactivity);
      return { contents, loader: "js" };
    });
  },
});

const { watchBindableChild, watchDerived } = (await import(HARNESS_PATH)) as HarnessModule;
const { VarsStore } = await import("./vars-store.svelte.ts");

function flush(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(resolve);
  });
}

function makeInput(name: string, overrides: Partial<InputDeclaration> = {}): InputDeclaration {
  return {
    kind: "input",
    name,
    label: name,
    type: "text",
    secret: false,
    placeholder: null,
    defaultValue: null,
    min: null,
    max: null,
    maxlen: null,
    options: null,
    ...overrides,
  };
}

// Minimal in-memory Storage shim so persistence tests run without a browser.
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

let prevStorage: Storage | undefined;
let storage: MemoryStorage;

beforeEach(() => {
  prevStorage = globalThis.localStorage;
  storage = new MemoryStorage();
  globalThis.localStorage = storage;
});

afterEach(() => {
  if (prevStorage === undefined) {
    Reflect.deleteProperty(globalThis, "localStorage");
  } else {
    globalThis.localStorage = prevStorage;
  }
});

describe("VarsStore reactivity and reset", () => {
  it("resets a defaulted numeric field without bind_value type mismatches across repeated cycles", async () => {
    const port = makeInput("port", { type: "number", defaultValue: "8080" });
    const store = new VarsStore([port], "/docs/server");
    const child = watchBindableChild(() => store.displayValue(port));
    await flush();

    expect(child.current()).toBe("8080");
    expect(store.hasValues).toBe(false);

    // Models Svelte 5 bind_value on type="text" (string in, string out) plus its
    // post-tick reconciliation (`if (written !== get()) input.value = ...`).
    // Partial numeric inputs ("-", "1.", "1e") and mid-number edits must keep
    // `written === child.current()` after tick so Svelte never wipes or jumps the caret.
    for (const typed of ["-", "-5", "1.", "1e", "1e5", "9090"]) {
      child.localWrite(typed);
      store.setValue("port", typed);
      await flush();
      expect(child.current()).toBe(typed);
    }
    expect(store.hasValues).toBe(true);
    expect(storage.getItem("docolin:vars:/docs/server")).toBe(JSON.stringify({ port: "9090" }));

    // Reset must push "8080" back down to the bindable child and clear storage.
    store.reset();
    await flush();
    expect(child.current()).toBe("8080");
    expect(store.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/server")).toBeNull();

    // Cycle 2: editing again after reset must still track and reset cleanly.
    child.localWrite("7070");
    store.setValue("port", "7070");
    await flush();
    expect(child.current()).toBe("7070");

    store.reset();
    await flush();
    expect(child.current()).toBe("8080");
    expect(child.observed).toEqual([
      "8080",
      "-",
      "-5",
      "1.",
      "1e",
      "1e5",
      "9090",
      "8080",
      "7070",
      "8080",
    ]);

    child.destroy();
  });

  it("resets an untouched non-defaulted field after typing", async () => {
    const host = makeInput("host");
    const store = new VarsStore([host], "/docs/host");
    const child = watchBindableChild(() => store.displayValue(host));
    await flush();

    expect(child.current()).toBe("");

    child.localWrite("example.com");
    store.setValue("host", "example.com");
    await flush();
    expect(child.current()).toBe("example.com");
    expect(store.hasValues).toBe(true);

    store.reset();
    await flush();
    expect(child.current()).toBe("");
    expect(store.hasValues).toBe(false);
    expect(child.observed).toEqual(["", "example.com", ""]);

    child.destroy();
  });

  it("propagates picker updates (ColorPicker / DatePicker / Select) on untouched fields and resets them", async () => {
    const accent = makeInput("accent", { type: "color", defaultValue: "#112233" });
    const store = new VarsStore([accent], "/docs/theme");
    const child = watchBindableChild(() => store.displayValue(accent));
    await flush();

    // Picker calls store.setValue directly without typing into the input.
    store.setValue("accent", "#ff0000");
    await flush();
    expect(child.current()).toBe("#ff0000");

    store.reset();
    await flush();
    expect(child.current()).toBe("#112233");
    expect(child.observed).toEqual(["#112233", "#ff0000", "#112233"]);

    child.destroy();
  });

  it("enables reset and persists when clearing a defaulted field, then restores default on reset", async () => {
    const port = makeInput("port", { type: "number", defaultValue: "8080" });
    const store = new VarsStore([port], "/docs/clear");
    const child = watchBindableChild(() => store.displayValue(port));
    const hasValues = watchDerived(() => store.hasValues);
    await flush();

    child.localWrite("");
    store.setValue("port", "");
    await flush();
    expect(child.current()).toBe("");
    expect(store.hasValues).toBe(true);
    expect(store.resolved.tainted.has("port")).toBe(true);
    expect(storage.getItem("docolin:vars:/docs/clear")).toBe(JSON.stringify({ port: "" }));

    // Reloading preserves the cleared state and keeps reset enabled.
    const reloaded = new VarsStore([port], "/docs/clear");
    expect(reloaded.displayValue(port)).toBe("");
    expect(reloaded.hasValues).toBe(true);

    store.reset();
    await flush();
    expect(child.current()).toBe("8080");
    expect(store.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/clear")).toBeNull();
    expect(hasValues.observed).toEqual([false, true, false]);

    hasValues.destroy();
    child.destroy();
  });

  it("disables reset and drops storage when the reader types the default value back", () => {
    const port = makeInput("port", { type: "number", defaultValue: "8080" });
    const store = new VarsStore([port], "/docs/revert");

    store.setValue("port", "9090");
    expect(store.hasValues).toBe(true);
    expect(storage.getItem("docolin:vars:/docs/revert")).toBe(JSON.stringify({ port: "9090" }));

    store.setValue("port", "8080");
    expect(store.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/revert")).toBeNull();
  });

  it("prunes legacy default-equal storage entries on restore so later default changes take effect", () => {
    const port = makeInput("port", { type: "number", defaultValue: "8080" });
    const host = makeInput("host");

    // Case 1: only a legacy default-equal entry exists -> storage key is removed.
    storage.setItem("docolin:vars:/docs/legacy-only", JSON.stringify({ port: "8080" }));
    const first = new VarsStore([port], "/docs/legacy-only");
    expect(first.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/legacy-only")).toBeNull();

    // Later doco revision changes default from 8080 to 9000; old 8080 must not resurface.
    const portUpdated = makeInput("port", { type: "number", defaultValue: "9000" });
    const afterDefaultChange = new VarsStore([portUpdated], "/docs/legacy-only");
    expect(afterDefaultChange.displayValue(portUpdated)).toBe("9000");
    expect(afterDefaultChange.hasValues).toBe(false);

    // Case 2: legacy default-equal entry alongside a valid override -> preserves only the valid override.
    storage.setItem(
      "docolin:vars:/docs/legacy-mixed",
      JSON.stringify({ port: "8080", host: "docs.example.com" }),
    );
    const mixed = new VarsStore([port, host], "/docs/legacy-mixed");
    expect(mixed.displayValue(port)).toBe("8080");
    expect(mixed.displayValue(host)).toBe("docs.example.com");
    expect(mixed.hasValues).toBe(true);
    expect(storage.getItem("docolin:vars:/docs/legacy-mixed")).toBe(
      JSON.stringify({ host: "docs.example.com" }),
    );

    // Case 3: legacy default-equal entry alongside a temporarily absent variable ->
    // pruning removes only the redundant key and preserves the unrelated override.
    storage.setItem(
      "docolin:vars:/docs/legacy-absent",
      JSON.stringify({ port: "8080", other: "keep" }),
    );
    const absent = new VarsStore([port], "/docs/legacy-absent");
    expect(absent.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/legacy-absent")).toBe(
      JSON.stringify({ other: "keep" }),
    );
    const other = makeInput("other");
    const restoredLater = new VarsStore([port, other], "/docs/legacy-absent");
    expect(restoredLater.displayValue(other)).toBe("keep");

    // Case 4: field newly marked secret -> its old stored value is scrubbed
    // even alongside a default-equal entry, while unrelated overrides survive.
    storage.setItem(
      "docolin:vars:/docs/legacy-secret",
      JSON.stringify({ port: "8080", token: "old-public-value", other: "keep" }),
    );
    const secretToken = makeInput("token", { secret: true });
    const withSecret = new VarsStore([port, secretToken], "/docs/legacy-secret");
    expect(withSecret.displayValue(secretToken)).toBe("");
    expect(withSecret.hasValues).toBe(false);
    expect(storage.getItem("docolin:vars:/docs/legacy-secret")).toBe(
      JSON.stringify({ other: "keep" }),
    );

    // Also scrubbed when the now-secret field is the only stored key.
    storage.setItem("docolin:vars:/docs/secret-only", JSON.stringify({ token: "old-value" }));
    const secretOnly = new VarsStore([secretToken], "/docs/secret-only");
    expect(secretOnly.displayValue(secretToken)).toBe("");
    expect(storage.getItem("docolin:vars:/docs/secret-only")).toBeNull();
  });

  it("handles boolean fields with and without defaults", () => {
    const withDefault = makeInput("tls", { type: "boolean", defaultValue: "false" });
    const withoutDefault = makeInput("debug", { type: "boolean", defaultValue: null });
    const store = new VarsStore([withDefault, withoutDefault], "/docs/bools");

    expect(store.hasValues).toBe(false);

    // Toggling a default=false switch on then off returns to default.
    store.setValue("tls", "true");
    expect(store.hasValues).toBe(true);
    store.setValue("tls", "false");
    expect(store.hasValues).toBe(false);

    // Toggling a no-default switch on then off leaves an explicit "false" (un-tainted),
    // so reset stays enabled to return it to the unfilled state.
    store.setValue("debug", "true");
    store.setValue("debug", "false");
    expect(store.hasValues).toBe(true);
    expect(store.resolved.tainted.has("debug")).toBe(false);

    store.reset();
    expect(store.hasValues).toBe(false);
    expect(store.resolved.tainted.has("debug")).toBe(true);
  });

  it("reactively updates touched validation state on blur and clears it on reset using client SvelteSet", async () => {
    const port = makeInput("port", { type: "number", min: 1, max: 65535, defaultValue: "8080" });
    const token = makeInput("token", { secret: true });
    const store = new VarsStore([port, token], "/docs/validation");

    // Guard against Bun resolving svelte/reactivity to the non-reactive server Set.
    expect(store.touched.constructor).not.toBe(Set);

    const validation = watchDerived(() =>
      store.touched.has(port.name) ? validateInputValue(port, store.displayValue(port)) : null,
    );
    await flush();

    // Invalid entry before blur stays silent.
    store.setValue("port", "99999");
    store.setValue("token", "sk-secret");
    await flush();
    expect(store.hasValues).toBe(true);
    expect(storage.getItem("docolin:vars:/docs/validation")).toBe(
      JSON.stringify({ port: "99999" }),
    );

    // Blur marks the field touched, surfacing the validation problem reactively.
    store.touched.add("port");
    await flush();

    // Reset clears values, secrets, and touched reactively.
    store.reset();
    await flush();
    expect(store.displayValue(token)).toBe("");
    expect(store.hasValues).toBe(false);
    expect(store.touched.size).toBe(0);
    expect(validation.observed).toEqual([null, "max", null]);

    validation.destroy();
  });

  it("does not shadow Object.prototype.valueOf and ignores non-own keys on restore", () => {
    const host = makeInput("host");
    storage.setItem(
      "docolin:vars:/docs/proto",
      '{"host":"docs.example.com","__proto__":{"polluted":"yes"}}',
    );
    const store = new VarsStore([host], "/docs/proto");

    expect(store.valueOf()).toBe(store);
    expect(Number(store)).toBeNaN();
    expect(store.displayValue(host)).toBe("docs.example.com");
  });

  it("wires InputsCard to store.displayValue with text number inputs and non-negative decimal inputmode", () => {
    const source = readFileSync(INPUTS_CARD_PATH, "utf8");
    const compiled = compile(source, { filename: INPUTS_CARD_PATH, runes: true });

    expect(compiled.js.code).toContain("displayValue");
    expect(compiled.js.code).not.toContain("Object.hasOwn");
    expect(source).toContain(
      'decl.type === "number" && decl.min !== null && decl.min >= 0 ? "decimal" : undefined',
    );
    expect(source).not.toContain('"number" : "text"');
  });
});
