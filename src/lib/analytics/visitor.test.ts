import { describe, expect, test } from "bun:test";
import { HLL_MAX_RANK, HLL_REGISTER_COUNT, type HllRegister } from "./hll";
import {
  docoVersionVisitorRegister,
  docoVisitorRegister,
  projectVisitorRegister,
  siteVisitorRegister,
  type VisitorInput,
} from "./visitor";

const SECRET = "test-secret-not-a-real-one";
const EPOCH = "2026";
const DOCO = "11111111-1111-4111-8111-111111111111";
const OTHER_DOCO = "22222222-2222-4222-8222-222222222222";
const VERSION = "33333333-3333-4333-8333-333333333333";
const OTHER_VERSION = "44444444-4444-4444-8444-444444444444";
const PROJECT = "55555555-5555-4555-8555-555555555555";

/** Narrows away the null the callers below never expect, without a non-null assertion. */
async function docoRegister(input: VisitorInput, secret = SECRET): Promise<HllRegister> {
  const register = await docoVisitorRegister(secret, input);
  if (register === null) throw new Error("expected a doco register");
  return register;
}

async function versionRegister(input: VisitorInput, secret = SECRET): Promise<HllRegister> {
  const register = await docoVersionVisitorRegister(secret, input);
  if (register === null) throw new Error("expected a version register");
  return register;
}

async function siteRegister(input: VisitorInput, secret = SECRET): Promise<HllRegister> {
  const register = await siteVisitorRegister(secret, input);
  if (register === null) throw new Error("expected a site register");
  return register;
}

describe("docoVisitorRegister", () => {
  test("is deterministic for the same reader, doco and epoch", async () => {
    const input = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser", docoId: DOCO };
    expect(await docoRegister(input)).toEqual(await docoRegister(input));
  });

  test("produces a register inside the pinned parameter space", async () => {
    for (let i = 0; i < 64; i += 1) {
      const register = await docoRegister({
        epoch: EPOCH,
        address: `203.0.113.${String(i)}`,
        uaClass: "browser",
        docoId: DOCO,
      });
      expect(register.index).toBeGreaterThanOrEqual(0);
      expect(register.index).toBeLessThan(HLL_REGISTER_COUNT);
      expect(register.rank).toBeGreaterThanOrEqual(1);
      expect(register.rank).toBeLessThanOrEqual(HLL_MAX_RANK);
    }
  });

  test("the same reader is uncorrelated across docos", async () => {
    // The doco id is inside the HMAC message, so nobody holding the secret and the whole
    // database can link these two observations back to one reader.
    const base = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser" };
    const a = await docoRegister({ ...base, docoId: DOCO });
    const b = await docoRegister({ ...base, docoId: OTHER_DOCO });
    expect(a).not.toEqual(b);
  });

  test("a new epoch re-partitions every reader", async () => {
    const base = { address: "203.0.113.7", uaClass: "browser", docoId: DOCO };
    expect(await docoRegister({ ...base, epoch: "2026" })).not.toEqual(
      await docoRegister({ ...base, epoch: "2027" }),
    );
  });

  test("a rotated secret re-partitions every reader", async () => {
    const input = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser", docoId: DOCO };
    expect(await docoRegister(input)).not.toEqual(await docoRegister(input, "a-different-secret"));
  });

  test("field boundaries are unambiguous", async () => {
    // Without a separator, address "203.0.113.4" + class "browser" would hash identically to
    // address "203.0.113.4b" + class "rowser". It must not.
    const a = await docoRegister({
      epoch: EPOCH,
      address: "203.0.113.4",
      uaClass: "browser",
      docoId: DOCO,
    });
    const b = await docoRegister({
      epoch: EPOCH,
      address: "203.0.113.4b",
      uaClass: "rowser",
      docoId: DOCO,
    });
    expect(a).not.toEqual(b);
  });

  test("refuses a field containing the separator rather than risk a collision", async () => {
    // No real address/class/doco can contain U+001F; this proves the guard refuses instead of
    // producing an ambiguous message if a future caller ever passed one.
    const withSeparator = await docoVisitorRegister(SECRET, {
      epoch: EPOCH,
      address: `203.0.113.4${String.fromCharCode(0x1f)}spoof`,
      uaClass: "browser",
      docoId: DOCO,
    });
    expect(withSeparator).toBeNull();
  });

  test("different clients behind one address count separately", async () => {
    const base = { epoch: EPOCH, address: "203.0.113.7", docoId: DOCO };
    expect(await docoRegister({ ...base, uaClass: "browser" })).not.toEqual(
      await docoRegister({ ...base, uaClass: "crawler" }),
    );
  });

  test("refuses to record rather than degrade to an unkeyed hash", async () => {
    const input = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser", docoId: DOCO };
    expect(await docoVisitorRegister(undefined, input)).toBeNull();
    expect(await docoVisitorRegister("", input)).toBeNull();
  });

  test("refuses an empty address or an absent doco", async () => {
    expect(
      await docoVisitorRegister(SECRET, {
        epoch: EPOCH,
        address: "",
        uaClass: "browser",
        docoId: DOCO,
      }),
    ).toBeNull();
    expect(
      await docoVisitorRegister(SECRET, {
        epoch: EPOCH,
        address: "203.0.113.7",
        uaClass: "browser",
      }),
    ).toBeNull();
  });
});

describe("docoVersionVisitorRegister", () => {
  test("is deterministic for the same reader and exact version", async () => {
    const input = {
      epoch: EPOCH,
      address: "203.0.113.7",
      uaClass: "browser",
      docoId: DOCO,
      versionId: VERSION,
    };
    expect(await versionRegister(input)).toEqual(await versionRegister(input));
  });

  test("the same reader is uncorrelated across versions of one doco", async () => {
    const base = {
      epoch: EPOCH,
      address: "203.0.113.7",
      uaClass: "browser",
      docoId: DOCO,
    };
    expect(await versionRegister({ ...base, versionId: VERSION })).not.toEqual(
      await versionRegister({ ...base, versionId: OTHER_VERSION }),
    );
  });

  test("is domain-separated from the doco-wide register", async () => {
    const input = {
      epoch: EPOCH,
      address: "203.0.113.7",
      uaClass: "browser",
      docoId: DOCO,
      versionId: VERSION,
    };
    expect(await versionRegister(input)).not.toEqual(await docoRegister(input));
  });

  test("refuses an absent version rather than weakening its scope", async () => {
    expect(
      await docoVersionVisitorRegister(SECRET, {
        epoch: EPOCH,
        address: "203.0.113.7",
        uaClass: "browser",
        docoId: DOCO,
      }),
    ).toBeNull();
  });
});

describe("siteVisitorRegister", () => {
  test("ignores the doco entirely, so it is stable across a reader's whole visit", async () => {
    const base = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser" };
    expect(await siteRegister({ ...base, docoId: DOCO })).toEqual(
      await siteRegister({ ...base, docoId: OTHER_DOCO }),
    );
  });

  test("is domain-separated from the doco-scoped register", async () => {
    // Both messages contain the same fields; only the scope tag differs. If the tag were
    // missing, a site register could be mistaken for a doco register.
    const input = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser", docoId: DOCO };
    expect(await siteRegister(input)).not.toEqual(await docoRegister(input));
  });

  test("works without a doco and refuses without a secret", async () => {
    const input = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser" };
    expect(await siteVisitorRegister(SECRET, input)).not.toBeNull();
    expect(await siteVisitorRegister(undefined, input)).toBeNull();
  });
});

describe("projectVisitorRegister", () => {
  const base = { epoch: EPOCH, address: "203.0.113.7", uaClass: "browser" };

  test("is deterministic for the same reader, project and epoch", async () => {
    const input = { ...base, projectId: PROJECT };
    expect(await projectVisitorRegister(SECRET, input)).toEqual(
      await projectVisitorRegister(SECRET, input),
    );
  });

  test("is domain-separated from the doco and site registers", async () => {
    // The whole point of a separate project sketch: a reader's project register is unrelated to
    // their doco and site registers, so the counts can never be unioned into one another.
    const input = { ...base, docoId: DOCO, projectId: PROJECT };
    const project = await projectVisitorRegister(SECRET, input);
    expect(project).not.toBeNull();
    expect(project).not.toEqual(await docoVisitorRegister(SECRET, input));
    expect(project).not.toEqual(await siteVisitorRegister(SECRET, input));
  });

  test("refuses without a project id or a secret", async () => {
    expect(await projectVisitorRegister(SECRET, base)).toBeNull();
    expect(await projectVisitorRegister(SECRET, { ...base, projectId: "" })).toBeNull();
    expect(await projectVisitorRegister(undefined, { ...base, projectId: PROJECT })).toBeNull();
  });
});

describe("register distribution", () => {
  test("spreads readers across the register space rather than clustering", async () => {
    // A weak message construction (a missing field, a bad separator) usually shows up as a
    // collapsed register distribution long before it shows up as a wrong count.
    const seen = new Set<number>();
    for (let i = 0; i < 400; i += 1) {
      const register = await docoRegister({
        epoch: EPOCH,
        // 400 genuinely distinct addresses, not 256 recycled ones.
        address: `198.51.${String(Math.floor(i / 256))}.${String(i % 256)}`,
        uaClass: "browser",
        docoId: DOCO,
      });
      seen.add(register.index);
    }
    // 400 draws over 4096 registers: the collision expectation is
    // 4096 * (1 - (1 - 1/4096)^400) ~= 381 distinct. Well clear of 340 unless the message
    // construction has collapsed.
    expect(seen.size).toBeGreaterThan(340);
  });
});
