// Coarse user-agent classification. docolin stores the CLASS, never the string.
//
// Nothing is blocked, ranked, rate-limited or hidden on the strength of this. It does decide one
// thing beyond a chart label: `isHumanClass` gates whether a unique-reader register is written at
// all, so calling a person a crawler quietly leaves them out of the unique counts. That matters,
// because user agents are self-declared and no classifier is correct.
//
// Cloudflare's `botManagement.score` would be better and is Enterprise-only, so it is not
// used. The load-bearing human/machine split does not come from here at all: it comes from
// which door the request arrived through. A POST to /api/mcp is an agent by construction, a
// /raw/* GET is a machine, and an HTML request followed by a dwell beacon is a browser that
// stayed twenty seconds. This file only labels the remainder.

export type UaClass = "browser" | "ai-crawler" | "crawler" | "other";

export interface UaClassification {
  readonly uaClass: UaClass;
  /** An allowlisted family token, or "" for browsers and unknown agents. */
  readonly botFamily: string;
}

/**
 * Crawlers that fetch on behalf of an AI system, whether for training, retrieval or a live
 * user query. Longest-first is not needed: these tokens do not prefix one another.
 */
const AI_CRAWLERS: readonly string[] = [
  "gptbot",
  "oai-searchbot",
  "chatgpt-user",
  "claudebot",
  "claude-user",
  "claude-searchbot",
  "anthropic-ai",
  "perplexitybot",
  "perplexity-user",
  "google-extended",
  "googleother",
  "bytespider",
  "ccbot",
  "amazonbot",
  "applebot-extended",
  "meta-externalagent",
  "meta-externalfetcher",
  "cohere-ai",
  "cohere-training-data-crawler",
  "diffbot",
  "timpibot",
  "youbot",
  "duckassistbot",
  "mistralai-user",
  "ai2bot",
  "omgili",
  "webzio-extended",
];

/** Conventional search, SEO and preview crawlers. Checked after the AI list. */
const KNOWN_CRAWLERS: readonly string[] = [
  "googlebot",
  "bingbot",
  "yandexbot",
  "duckduckbot",
  "baiduspider",
  "applebot",
  "slurp",
  "sogou",
  "exabot",
  "facebookexternalhit",
  "facebookbot",
  "twitterbot",
  "linkedinbot",
  "slackbot",
  "discordbot",
  "telegrambot",
  "whatsapp",
  "pinterestbot",
  "redditbot",
  "semrushbot",
  "ahrefsbot",
  "mj12bot",
  "dotbot",
  "petalbot",
  "seznambot",
  "screaming frog",
  "lighthouse",
  "headlesschrome",
  "curl/",
  "wget/",
  "python-requests",
  "go-http-client",
  "node-fetch",
  "axios/",
  "okhttp",
  "libwww-perl",
];

/**
 * Generic tokens for crawlers we have never heard of. Consulted only when the agent is not a
 * plausible real browser (see `looksCompatibleBot`), because plenty of real browsers contain
 * these substrings: Android phones from the manufacturer CUBOT send
 * `Mozilla/5.0 (Linux; Android 10; CUBOT NOTE 20) ...`, which a naive `includes("bot")` would
 * file as a crawler and quietly delete from the human readership of every doco about Android.
 */
const GENERIC_CRAWLER_TOKENS: readonly string[] = [
  "bot",
  "crawler",
  "spider",
  "crawl",
  "scraper",
  "fetcher",
  "monitor",
  "uptime",
];

const EMPTY: UaClassification = { uaClass: "other", botFamily: "" };

/**
 * Classifies a raw user-agent header. The header itself is never returned and must never be
 * stored; only the class and the allowlisted family token leave this function.
 */
export function classifyUserAgent(userAgent: string | null): UaClassification {
  if (userAgent === null || userAgent.length === 0) return EMPTY;
  const ua = userAgent.toLowerCase();

  for (const family of AI_CRAWLERS) {
    if (ua.includes(family)) return { uaClass: "ai-crawler", botFamily: family };
  }
  for (const family of KNOWN_CRAWLERS) {
    if (ua.includes(family)) return { uaClass: "crawler", botFamily: normaliseFamily(family) };
  }

  const claimsBrowser = ua.includes("mozilla");

  // A `Mozilla/... (compatible; SomethingBot/1.0)` string is the conventional shape of an
  // unknown bot that spoofs a browser prefix. Real Chrome/Firefox/Safari never send
  // "compatible;" (only long-dead IE did), so when both that marker and a generic bot token
  // are present, it is a crawler despite the Mozilla prefix. The CUBOT phone is unaffected: its
  // UA carries no "compatible;", so it stays a browser.
  const looksCompatibleBot = claimsBrowser && ua.includes("compatible;");

  if (!claimsBrowser || looksCompatibleBot) {
    for (const token of GENERIC_CRAWLER_TOKENS) {
      if (ua.includes(token)) return { uaClass: "crawler", botFamily: "" };
    }
  }

  if (claimsBrowser) return { uaClass: "browser", botFamily: "" };
  return EMPTY;
}

/** Strips the punctuation that makes a token unambiguous but an ugly public label. */
function normaliseFamily(family: string): string {
  if (family.endsWith("/")) return family.slice(0, -1);
  return family;
}

/**
 * Whether traffic from this class should count toward the published human readership.
 *
 * Takes a string, not `UaClass`: the classifier's callers hold one, but the rollup reads the same
 * value back as a stored column and must ask the same question of it. Anything unrecognised
 * answers no, which is the safe direction for a figure that gates a privacy floor.
 */
export function isHumanClass(uaClass: string): boolean {
  return uaClass === "browser";
}

/** MCP clients we are willing to name. Anything else is reported as "other". */
const MCP_CLIENT_FAMILIES: readonly string[] = [
  "claude",
  "cursor",
  "vscode",
  "zed",
  "cline",
  "windsurf",
  "codex",
  "goose",
];

/**
 * Reduces an MCP client's self-declared name to an allowlisted family, platform-wide only.
 * `clientInfo.name` is a user-agent by another name, so it is never stored verbatim and
 * never attached to a doco.
 */
export function classifyMcpClient(clientName: string | null | undefined): string {
  if (clientName === null || clientName === undefined || clientName.length === 0) return "other";
  const name = clientName.toLowerCase();
  for (const family of MCP_CLIENT_FAMILIES) {
    if (name.includes(family)) return family;
  }
  return "other";
}
