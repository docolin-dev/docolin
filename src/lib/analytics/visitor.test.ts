import { describe, expect, test } from "bun:test";
import { HLL_MAX_RANK, HLL_REGISTER_COUNT, type HllRegister } from "./hll";
import { addressKey, visitorRegister, type VisitorInput } from "./visitor";

// Named per scope so each case below reads as the thing it is testing rather than as a string
// argument. The scope strings are the HMAC domain tags, so they are pinned by their own test.
type Register = (secret: string | undefined, input: VisitorInput) => Promise<HllRegister | null>;

const docoVisitorRegister: Register = (secret, input) => visitorRegister(secret, "doco", input);
const docoVersionVisitorRegister: Register = (secret, input) =>
  visitorRegister(secret, "doco-version", input);
const projectVisitorRegister: Register = (secret, input) =>
  visitorRegister(secret, "project", input);
const siteVisitorRegister: Register = (secret, input) => visitorRegister(secret, "site", input);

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

describe("addressKey", () => {
  // Tested directly, and with inputs that reach the arithmetic. Every `::` fixture below has a
  // head SHORTER than the prefix, because with a four-group head the zero padding never reaches
  // the cut and the expansion is exercised without being tested.
  test("counts the zeros `::` stands for before cutting", () => {
    // Two groups, then `::`, then four more. The prefix is the padding, not the tail.
    expect(addressKey("2a00:1450::1:2:3:4")).toBe("2a00:1450:0:0");
    expect(addressKey("2a00:1450:4001::9:8:7:6")).toBe("2a00:1450:4001:0");
    expect(addressKey("::2:3:4:5:6:7:8")).toBe("0:2:3:4");
    expect(addressKey("2001:db8::")).toBe("2001:db8:0:0");
  });

  test("keys one address the same however it is spelled", () => {
    // The whole point of the function is that one reader is one register, so two spellings of one
    // network must not become two people.
    const canonical = addressKey("2001:db8:ac10:fe01:1:2:3:4");
    expect(addressKey("2001:DB8:AC10:FE01:1:2:3:4")).toBe(canonical);
    expect(addressKey("2001:0db8:ac10:fe01::1")).toBe(canonical);
    expect(addressKey("2001:db8:ac10:fe01::1")).toBe(canonical);
  });

  test("keeps neighbouring networks apart", () => {
    // A /48 would merge these, which is a silent undercount of every unique figure on IPv6.
    expect(addressKey("2001:db8:ac10:fe01::1")).not.toBe(addressKey("2001:db8:ac10:fe02::1"));
  });

  test("survives addresses no edge would send", () => {
    expect(addressKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4");
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
  });
});

describe("which part of an address identifies a reader", () => {
  test("an IPv6 reader stays one reader when their suffix rotates", async () => {
    // Every major OS rotates the IPv6 interface identifier daily by default. Keying on the whole
    // address would count one laptop again on every rotation, so a 30-day unique count would
    // drift toward reader-days for IPv6 traffic while IPv4 readers stayed exact.
    const base = { epoch: EPOCH, uaClass: "browser", docoId: DOCO };
    const monday = await docoRegister({
      ...base,
      address: "2001:db8:ac10:fe01:1a2b:3c4d:5e6f:7a8b",
    });
    const tuesday = await docoRegister({
      ...base,
      address: "2001:db8:ac10:fe01:9999:8888:7777:6666",
    });

    expect(monday).toEqual(tuesday);
  });

  test("a different /64 is a different reader", async () => {
    const base = { epoch: EPOCH, uaClass: "browser", docoId: DOCO };
    expect(await docoRegister({ ...base, address: "2001:db8:ac10:fe01::1" })).not.toEqual(
      await docoRegister({ ...base, address: "2001:db8:ac10:fe02::1" }),
    );
  });

  test("IPv4 is taken whole, so CGNAT neighbours are not merged", async () => {
    // The protocols are not comparable: an IPv4 /24 can hide thousands of readers behind one
    // carrier NAT, while an IPv6 /64 is one LAN.
    const base = { epoch: EPOCH, uaClass: "browser", docoId: DOCO };
    expect(await docoRegister({ ...base, address: "203.0.113.7" })).not.toEqual(
      await docoRegister({ ...base, address: "203.0.113.8" }),
    );
  });

  test("an IPv4-mapped address is not collapsed onto one register", async () => {
    // Cutting `::ffff:a.b.c.d` to a /64 would put every mapped address on the same register.
    const base = { epoch: EPOCH, uaClass: "browser", docoId: DOCO };
    expect(await docoRegister({ ...base, address: "::ffff:203.0.113.7" })).not.toEqual(
      await docoRegister({ ...base, address: "::ffff:203.0.113.8" }),
    );
  });
});

describe("the HMAC message", () => {
  test("puts a known reader in exactly these registers", async () => {
    // Pinned values, not a property. The message is hashed, so changing any part of it, the
    // version prefix, a domain tag, the field order, or the separator, moves every reader to a
    // different register. Nothing downstream would fail: the sketches already written would
    // simply stop describing the same people, and no migration can repair that, only a salt
    // epoch rolling over. A change here has to be a deliberate MESSAGE_VERSION bump.
    const input = {
      epoch: "2026",
      address: "203.0.113.9",
      uaClass: "browser",
      docoId: "11111111-1111-4111-8111-111111111111",
      versionId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
    };

    expect(await visitorRegister("test-secret", "site", input)).toEqual({ index: 3826, rank: 3 });
    expect(await visitorRegister("test-secret", "doco", input)).toEqual({ index: 2142, rank: 1 });
    expect(await visitorRegister("test-secret", "doco-version", input)).toEqual({
      index: 3135,
      rank: 1,
    });
    expect(await visitorRegister("test-secret", "project", input)).toEqual({
      index: 3895,
      rank: 1,
    });
  });
});
