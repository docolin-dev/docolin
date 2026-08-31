import { describe, expect, test } from "bun:test";
import { classifyMcpClient, classifyUserAgent, isHumanClass } from "./ua";

const CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

describe("classifyUserAgent", () => {
  test("real browsers are humans", () => {
    expect(classifyUserAgent(CHROME)).toEqual({ uaClass: "browser", botFamily: "" });
    expect(
      classifyUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15").uaClass,
    ).toBe("browser");
  });

  test("a CUBOT phone is a human, not a crawler", () => {
    // The trap: this Android UA contains the substring "bot". A naive includes("bot") would
    // erase these readers from the human readership of every Android doco.
    const cubot =
      "Mozilla/5.0 (Linux; Android 10; CUBOT NOTE 20) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/103.0.0.0 Mobile Safari/537.36";
    expect(classifyUserAgent(cubot)).toEqual({ uaClass: "browser", botFamily: "" });
    expect(isHumanClass(classifyUserAgent(cubot).uaClass)).toBe(true);
  });

  test("AI crawlers are separated from ordinary crawlers", () => {
    expect(
      classifyUserAgent("Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)"),
    ).toEqual({ uaClass: "ai-crawler", botFamily: "gptbot" });
    expect(classifyUserAgent("Mozilla/5.0 (compatible; ClaudeBot/1.0)").uaClass).toBe("ai-crawler");
    expect(classifyUserAgent("CCBot/2.0 (https://commoncrawl.org/faq/)").botFamily).toBe("ccbot");
  });

  test("Applebot-Extended is an AI crawler even though Applebot is not", () => {
    expect(classifyUserAgent("Mozilla/5.0 (compatible; Applebot-Extended/0.1)").uaClass).toBe(
      "ai-crawler",
    );
    expect(classifyUserAgent("Mozilla/5.0 (compatible; Applebot/0.1)").uaClass).toBe("crawler");
  });

  test("search and preview crawlers are labelled", () => {
    expect(classifyUserAgent("Mozilla/5.0 (compatible; Googlebot/2.1)").botFamily).toBe(
      "googlebot",
    );
    expect(classifyUserAgent("Mozilla/5.0 (compatible; bingbot/2.0)").uaClass).toBe("crawler");
    expect(classifyUserAgent("facebookexternalhit/1.1").uaClass).toBe("crawler");
  });

  test("command-line clients are crawlers, and the slash is stripped from the label", () => {
    expect(classifyUserAgent("curl/8.6.0")).toEqual({ uaClass: "crawler", botFamily: "curl" });
    expect(classifyUserAgent("python-requests/2.31.0").uaClass).toBe("crawler");
  });

  test("an unknown non-browser agent with a crawler token is a crawler", () => {
    expect(classifyUserAgent("SomeNewBot/1.0 (+https://example.com)").uaClass).toBe("crawler");
    expect(classifyUserAgent("acme-crawler").uaClass).toBe("crawler");
    expect(classifyUserAgent("SomeNewBot/1.0").botFamily).toBe("");
  });

  test("an unknown bot that spoofs a Mozilla prefix via 'compatible;' is a crawler", () => {
    // The common shape of a browser-spoofing bot. It must not inflate human readership.
    expect(
      classifyUserAgent("Mozilla/5.0 (compatible; SomeNewBot/1.0; +http://x.example)").uaClass,
    ).toBe("crawler");
    // But a real browser that happens to contain a bot-ish substring and no "compatible;" stays
    // a browser: the CUBOT phone again, guarded a second way.
    expect(
      classifyUserAgent(
        "Mozilla/5.0 (Linux; Android 12; CUBOT MAX 5) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
      ).uaClass,
    ).toBe("browser");
  });

  test("every crawler token earns its place in the list", () => {
    // Only "bot" had a fixture, so the other seven could be deleted with nothing failing. A
    // browser-spoofing crawler that matches none of them falls through to `browser`, which makes
    // it a human reader, and unique readers are the gate that opens every breakdown.
    for (const token of [
      "bot",
      "crawler",
      "spider",
      "crawl",
      "scraper",
      "fetcher",
      "monitor",
      "uptime",
    ]) {
      const agent = `Mozilla/5.0 (compatible; Acme${token}/1.0; +http://x.example)`;
      expect([token, classifyUserAgent(agent).uaClass]).toEqual([token, "crawler"]);
    }
  });

  test("an unknown agent that claims nothing is 'other', never a human", () => {
    expect(classifyUserAgent("")).toEqual({ uaClass: "other", botFamily: "" });
    expect(classifyUserAgent(null)).toEqual({ uaClass: "other", botFamily: "" });
    expect(classifyUserAgent("something-unrecognised/1.0").uaClass).toBe("other");
    expect(isHumanClass("other")).toBe(false);
  });

  test("classification is case-insensitive", () => {
    expect(classifyUserAgent("MOZILLA/5.0 (COMPATIBLE; GPTBOT/1.2)").botFamily).toBe("gptbot");
  });

  test("only browsers count as human", () => {
    expect(isHumanClass("browser")).toBe(true);
    expect(isHumanClass("ai-crawler")).toBe(false);
    expect(isHumanClass("crawler")).toBe(false);
  });
});

describe("classifyMcpClient", () => {
  test("reduces a self-declared name to an allowlisted family", () => {
    expect(classifyMcpClient("claude-code")).toBe("claude");
    expect(classifyMcpClient("Cursor")).toBe("cursor");
  });

  test("anything unrecognised is 'other', never stored verbatim", () => {
    expect(classifyMcpClient("acme-internal-agent-v3")).toBe("other");
    expect(classifyMcpClient("")).toBe("other");
    expect(classifyMcpClient(null)).toBe("other");
    expect(classifyMcpClient(undefined)).toBe("other");
  });
});
