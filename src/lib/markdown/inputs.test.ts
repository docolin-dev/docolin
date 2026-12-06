import { describe, it, expect } from "bun:test";
import {
  inputFieldMode,
  inputFieldType,
  parseDeclarationLine,
  parseDeclarations,
  resolveVars,
  validateInputValue,
  isValidVarName,
  type InputDeclaration,
  type VarDeclaration,
} from "./inputs.ts";
import { evaluateExpression } from "./expr.ts";

describe("parseDeclarationLine", () => {
  it("parses a full input declaration", () => {
    const result = parseDeclarationLine(
      'api_key: API key { secret placeholder="sk-..." maxlen=128 }',
    );
    expect(result).toEqual({
      decl: {
        kind: "input",
        name: "api_key",
        label: "API key",
        type: "text",
        secret: true,
        placeholder: "sk-...",
        defaultValue: null,
        min: null,
        max: null,
        maxlen: 128,
        options: null,
      },
    });
  });

  it("parses select and boolean inputs", () => {
    expect(
      parseDeclarationLine('region: Region { type=select options="us-east|eu-west|ap-south" }'),
    ).toMatchObject({
      decl: { type: "select", options: ["us-east", "eu-west", "ap-south"] },
    });
    expect(parseDeclarationLine("tls: TLS { type=boolean default=true }")).toMatchObject({
      decl: { type: "boolean", defaultValue: "true" },
    });
  });

  it("parses a number input with bounds and default", () => {
    const result = parseDeclarationLine(
      "replicas: Replicas { type=number min=1 max=10 default=3 }",
    );
    expect(result).toMatchObject({
      decl: { kind: "input", type: "number", min: 1, max: 10, defaultValue: "3" },
    });
  });

  it("falls back to the name as label and text type", () => {
    expect(parseDeclarationLine("host:")).toMatchObject({
      decl: { kind: "input", name: "host", label: "host", type: "text", secret: false },
    });
  });

  it("parses a computed declaration, expression kept raw", () => {
    const result = parseDeclarationLine('endpoint := host + "/v1?key=" + urlencode(api_key)');
    expect(result).toEqual({
      decl: { kind: "computed", name: "endpoint", expr: 'host + "/v1?key=" + urlencode(api_key)' },
    });
  });

  // The problem text of a line that must NOT parse as a declaration.
  function problemOf(line: string): string {
    const result = parseDeclarationLine(line);
    if (!("problem" in result)) throw new Error(`expected a problem for: ${line}`);
    return result.problem;
  }

  it("reports author mistakes as problems, never throws", () => {
    expect(problemOf("just some text")).toContain("not a declaration");
    expect(problemOf("bad-name: Label")).toContain("invalid variable name");
    expect(problemOf("x: L { secrett }")).toContain('unknown attribute "secrett"');
    expect(problemOf("x: L { type=email }")).toContain("unknown input type");
    expect(problemOf("x :=")).toContain("no expression");
    expect(problemOf("x: L { type=select }")).toContain('needs options="a|b|c"');
    expect(problemOf('x: L { options="a|b" }')).toContain("requires type=select");
    expect(problemOf("x: L { type=boolean default=yes }")).toContain("default=true or");
  });

  it("unwraps autolinked URLs in attr values (canonicalizer round-trip)", () => {
    expect(parseDeclarationLine('host: Host { type=url default="<https://x.com>" }')).toMatchObject(
      { decl: { defaultValue: "https://x.com" } },
    );
  });

  it("unescapes markdown backslash-escapes (the canonicalizer escapes * and _)", () => {
    expect(parseDeclarationLine("total := a \\* b")).toEqual({
      decl: { kind: "computed", name: "total", expr: "a * b" },
    });
    expect(parseDeclarationLine("snake\\_case: Label")).toMatchObject({
      decl: { kind: "input", name: "snake_case" },
    });
  });

  it("reserves literal and function names", () => {
    expect(isValidVarName("round")).toBe(false);
    expect(isValidVarName("true")).toBe(false);
    expect(isValidVarName("port_2")).toBe(true);
    expect(isValidVarName("2port")).toBe(false);
    expect(isValidVarName("a.b")).toBe(false); // dotted can never be declared
  });

  it("rejects Object.prototype names (defense in depth for the resolver)", () => {
    for (const name of ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"]) {
      expect(isValidVarName(name)).toBe(false);
    }
  });
});

describe("parseDeclarations", () => {
  it("keeps the first declaration on duplicates and reports the repeat", () => {
    const { declarations, problems } = parseDeclarations(["port: A { type=number }", "port: B"]);
    expect(declarations).toHaveLength(1);
    expect(declarations[0]).toMatchObject({ label: "A" });
    expect(problems[0]).toContain("declared twice");
  });
});

const evaluate = evaluateExpression;

function decls(lines: string[]): VarDeclaration[] {
  const parsed = parseDeclarations(lines);
  expect(parsed.problems).toEqual([]);
  return parsed.declarations;
}

describe("resolveVars", () => {
  it("resolves inputs, defaults, and computed values in dependency order", () => {
    const declarations = decls([
      "host: Host { default=example.com }",
      "port: Port { type=number default=8080 }",
      // Deliberately declared before its dependency resolves it anyway.
      'url := base + ":" + port',
      'base := "https://" + host',
    ]);
    const { values, errors, tainted } = resolveVars(declarations, {}, evaluate);
    expect(errors).toEqual({});
    expect(values.url).toBe("https://example.com:8080");
    expect(tainted.size).toBe(0);
  });

  it("taints an invalid non-empty input (a NaN must not render as filled)", () => {
    const declarations = decls(["n: N { type=number }", "site: S { type=hostname }"]);
    const { tainted } = resolveVars(declarations, { n: "abc", site: "-bad.example" }, evaluate);
    expect(tainted.has("n")).toBe(true);
    expect(tainted.has("site")).toBe(true);
    expect(resolveVars(declarations, { n: "   " }, evaluate).tainted.has("n")).toBe(true);
  });

  it("accepts a single locale decimal comma in number inputs and rejects thousands groupings or mixed separators", () => {
    const declarations = decls([
      "ratio: Ratio { type=number min=-10 max=10 }",
      "doubled := ratio * 2",
    ]);

    const pos = resolveVars(declarations, { ratio: "1,5" }, evaluate);
    expect(pos.tainted.size).toBe(0);
    expect(pos.values.ratio).toBe(1.5);
    expect(pos.values.doubled).toBe(3);

    const neg = resolveVars(declarations, { ratio: "-1,5" }, evaluate);
    expect(neg.tainted.size).toBe(0);
    expect(neg.values.ratio).toBe(-1.5);

    const small = resolveVars(declarations, { ratio: "0,125" }, evaluate);
    expect(small.tainted.size).toBe(0);
    expect(small.values.ratio).toBe(0.125);

    const sci = resolveVars(declarations, { ratio: "1,5e-1" }, evaluate);
    expect(sci.tainted.size).toBe(0);
    expect(sci.values.ratio).toBe(0.15);

    const outOfBounds = resolveVars(declarations, { ratio: "10,5" }, evaluate);
    expect(outOfBounds.tainted.has("ratio")).toBe(true);

    const ratioDecl = declarations[0] as InputDeclaration;
    for (const invalid of [
      "1,000",
      "4,096",
      "-12,345",
      "1,000e3",
      "1,000E-2",
      "1,000,000",
      "1,2.3",
      ",",
      "-,",
    ]) {
      expect(validateInputValue(ratioDecl, invalid)).toBe("number");
      expect(resolveVars(declarations, { ratio: invalid }, evaluate).tainted.has("ratio")).toBe(
        true,
      );
    }
  });

  it("selects validate against options and booleans coerce to real booleans", () => {
    const declarations = decls([
      'region: Region { type=select options="us-east|eu-west" default=us-east }',
      "tls: TLS { type=boolean default=true }",
      'scheme := tls ? "https" : "http"',
    ]);
    const ok = resolveVars(declarations, {}, evaluate);
    expect(ok.tainted.size).toBe(0);
    expect(ok.values.tls).toBe(true);
    expect(ok.values.scheme).toBe("https");
    const off = resolveVars(declarations, { tls: "false" }, evaluate);
    expect(off.values.scheme).toBe("http");
    const bad = resolveVars(declarations, { region: "mars-1" }, evaluate);
    expect(bad.tainted.has("region")).toBe(true);
  });

  it("validates color inputs via the shared strict color check", () => {
    const declarations = decls(["accent: Accent { type=color }"]);
    expect(resolveVars(declarations, { accent: "#76b900" }, evaluate).tainted.size).toBe(0);
    expect(resolveVars(declarations, { accent: "oklch(0.7 0.2 140)" }, evaluate).tainted.size).toBe(
      0,
    );
    expect(
      resolveVars(declarations, { accent: "not-a-color" }, evaluate).tainted.has("accent"),
    ).toBe(true);
  });

  it("taints everything derived from an unfilled input", () => {
    const declarations = decls([
      "key: Key",
      'q := "?key=" + key',
      "n: N { type=number default=2 }",
    ]);
    const { tainted, values } = resolveVars(declarations, {}, evaluate);
    expect(tainted.has("key")).toBe(true);
    expect(tainted.has("q")).toBe(true);
    expect(tainted.has("n")).toBe(false);
    expect(values.q).toBe("?key="); // still computed; presentation decides
  });

  it("reader input overrides the default and clears taint", () => {
    const declarations = decls(["key: Key", 'q := "?key=" + key']);
    const { tainted, values } = resolveVars(declarations, { key: "abc" }, evaluate);
    expect(tainted.size).toBe(0);
    expect(values.q).toBe("?key=abc");
  });

  it("reports cycles instead of spinning", () => {
    const declarations = decls(["a := b + 1", "b := a + 1"]);
    const { errors } = resolveVars(declarations, {}, evaluate);
    expect(errors.a).toContain("circular");
    expect(errors.b).toContain("circular");
  });

  it("reports undeclared references and bad expressions", () => {
    const declarations = decls(["a := nope + 1", "b := .Values.x"]);
    const { errors } = resolveVars(declarations, {}, evaluate);
    expect(errors.a).toContain('undeclared variable "nope"');
    expect(errors.b).toContain("not a valid expression");
  });

  it("propagates errors to dependents without evaluating them", () => {
    const declarations = decls(["a := nope + 1", "b := a + 1"]);
    const { errors, values } = resolveVars(declarations, {}, evaluate);
    expect(errors.b).toContain("depends on a variable with an error");
    expect("b" in values).toBe(false);
  });
});

describe("inputFieldType and inputFieldMode", () => {
  const inputDecl = (line: string): InputDeclaration => {
    const parsed = parseDeclarationLine(line);
    if ("problem" in parsed || parsed.decl.kind !== "input") {
      throw new Error(`expected input declaration: ${line}`);
    }
    return parsed.decl;
  };

  it("renders number and text fields as text, and masks secrets until revealed", () => {
    const num = inputDecl("port: Port { type=number min=1 max=65535 }");
    const txt = inputDecl("host: Host");
    const secret = inputDecl("token: Token { secret }");
    const secretNum = inputDecl("pin: PIN { type=number secret min=0 }");

    expect(inputFieldType(num, false)).toBe("text");
    expect(inputFieldType(txt, false)).toBe("text");
    expect(inputFieldType(secret, false)).toBe("password");
    expect(inputFieldType(secret, true)).toBe("text");
    expect(inputFieldType(secretNum, false)).toBe("password");
    expect(inputFieldType(secretNum, true)).toBe("text");
  });

  it("enables decimal inputmode only for numeric fields with non-negative bounds", () => {
    const zeroMin = inputDecl("count: Count { type=number min=0 }");
    const positiveMin = inputDecl("port: Port { type=number min=1 max=65535 }");
    const negativeMin = inputDecl("offset: Offset { type=number min=-100 max=100 }");
    const unbounded = inputDecl("delta: Delta { type=number }");
    const text = inputDecl("host: Host");
    const date = inputDecl("day: Day { type=date }");

    expect(inputFieldMode(zeroMin)).toBe("decimal");
    expect(inputFieldMode(positiveMin)).toBe("decimal");
    expect(inputFieldMode(negativeMin)).toBeUndefined();
    expect(inputFieldMode(unbounded)).toBeUndefined();
    expect(inputFieldMode(text)).toBeUndefined();
    expect(inputFieldMode(date)).toBeUndefined();
  });
});
